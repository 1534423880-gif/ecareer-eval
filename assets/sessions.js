/* =============================================================================
 * sessions.js —— 多轮会话识别（一行 = 一轮，首行高亮 = 会话起点）
 *
 * 业务背景
 *   真实评测数据里，一个 session 往往在表格中占好几行：
 *     · 第 1 行（高亮）= 会话头，带场景 / 首轮query / 画像 / 目标 / 首轮打分
 *     · 第 2..n 行（无底色）= 后续轮次，只填「对话内容」，其它列留空
 *   如果按行导入，一个 6 轮会话会被拆成 6 条评测，分数完全失真。
 *   本模块负责把这些行重新归并成「一个会话 = 一条评测记录」。
 *
 * 判定会话起点有三路证据，优先级从高到低：
 *   1) 单元格底色（fill）：首行被人工高亮 —— 最准确，对应「我会把首行高亮」
 *   2) 关键列非空：首轮query / 场景 / 目标这类列只在会话首行填写
 *      （CSV 导出会丢底色，靠这一路兜底）
 *   3) 都不成立 → 不分组，一行一条（保持旧行为，绝不误合并）
 *
 * 纯函数，无 DOM 依赖，可在 Node 下直接单测。
 * ========================================================================== */
(function (global) {
  'use strict';

  /* ---------- 颜色 ---------- */

  function hexOf(c) {
    if (!c) return '';
    if (typeof c.rgb === 'string' && /^[0-9a-f]{6,8}$/i.test(c.rgb)) {
      let h = c.rgb.toUpperCase();
      if (h.length === 8) h = h.slice(2);           /* ARGB → RGB */
      return h;
    }
    return '';
  }

  /* 读单元格填充。返回 null 表示「无填充/默认填充」。
     兼容两种 SheetJS 输出：扁平的 s.fgColor / s.patternType，以及 s.fill.{...}。 */
  function cellFill(cell) {
    const s = cell && cell.s;
    if (!s) return null;
    const st = (s.fill && typeof s.fill === 'object') ? s.fill : s;
    const rawPt = st.patternType != null ? st.patternType : s.patternType;
    if (rawPt == null) return null;
    const pt = String(rawPt).toLowerCase();
    if (pt === 'none' || pt === 'gray125') return null;
    const fg = st.fgColor || s.fgColor || null;
    const bg = st.bgColor || s.bgColor || null;
    const hex = hexOf(fg) || hexOf(bg);
    let theme = null, tint = 0;
    if (fg && fg.theme != null) { theme = +fg.theme; tint = +fg.tint || 0; }
    else if (bg && bg.theme != null) { theme = +bg.theme; tint = +bg.tint || 0; }
    let indexed = null;
    if (fg && fg.indexed != null) indexed = +fg.indexed;
    else if (bg && bg.indexed != null) indexed = +bg.indexed;
    return { pattern: pt, hex: hex, theme: theme, tint: tint, indexed: indexed };
  }

  /* 是否算「高亮」。白底/近白底不算；但带 tint 的浅色（Excel「白色，背景1，深色 15%」）算。 */
  function isHighlightFill(f) {
    if (!f) return false;
    if (f.hex) {
      const r = parseInt(f.hex.slice(0, 2), 16);
      const g = parseInt(f.hex.slice(2, 4), 16);
      const b = parseInt(f.hex.slice(4, 6), 16);
      if (Math.min(r, g, b) >= 246 && !f.tint) return false;  /* 纯白/近白 → 不算高亮 */
      return true;
    }
    /* OOXML 主题色序：0=dk1(黑) 1=lt1(白) 2=dk2 3=lt2 4..9=accent —— 只有纯白 1 不算 */
    if (f.theme != null) return !(f.theme === 1 && !f.tint);
    if (f.indexed != null) return f.indexed !== 1 && f.indexed !== 64;
    return true;                                    /* 其它无法判定 → 视为高亮 */
  }

  /* 读整表每行的填充情况。
   * 返回 { any: {行号:bool}, most: {行号:bool} }，行号是 0 基绝对行（与 ws['!ref'] 一致）。
   *   any  —— 行内至少一个非空单元格有底色
   *   most —— 行内 ≥50% 的非空单元格有底色（整行刷色，最可信） */
  function readRowFills(ws, XLSX) {
    const any = {}, most = {};
    if (!ws || !ws['!ref'] || !XLSX || !XLSX.utils) return { any: any, most: most };
    const rng = XLSX.utils.decode_range(ws['!ref']);
    for (let r = rng.s.r; r <= rng.e.r; r++) {
      let filled = 0, nonEmpty = 0;
      for (let c = rng.s.c; c <= rng.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r: r, c: c })];
        if (!cell) continue;
        const v = cell.v;
        if (v == null || String(v).trim() === '') continue;
        nonEmpty++;
        if (isHighlightFill(cellFill(cell))) filled++;
      }
      if (!nonEmpty) { any[r] = false; most[r] = false; continue; }
      any[r] = filled > 0;
      most[r] = filled / nonEmpty >= 0.5;
    }
    return { any: any, most: most };
  }

  /* ---------- 分组 ---------- */

  const MODE_LABEL = {
    auto: '自动识别',
    highlight: '按首行高亮',
    key: '按关键列非空',
    none: '不分组（一行一条）'
  };
  const BY_LABEL = {
    sid: '会话ID列',
    round: '轮次列',
    highlight: '首行高亮',
    key: '关键列非空',
    none: '未分组'
  };

  function ratio(arr) {
    if (!arr.length) return 0;
    return arr.filter(Boolean).length / arr.length;
  }

  /* 按「起点标记」切分。标记为 true 的行开新会话，其后连续 false 的行并入该会话。
     第一行永远开新会话（第一个边界隐含在表格开头之前）。 */
  function splitByStarts(flags) {
    const groups = [];
    let cur = null;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] || !cur) { cur = [i]; groups.push(cur); }
      else cur.push(i);
    }
    return groups;
  }

  /* 前缀修补：第一个高亮行之前的行，高亮给不出信息（它们本来就「不可能是后续行」的
     判断依据不足）。此时用关键列兜底：关键列非空 = 自己开一个会话，为空 = 并入前一个。
     这样「首行高亮但整表第一行的底色没读出来」不会把两个会话糊成一条。 */
  function repairPrefix(starts, keyNonEmpty) {
    if (!Array.isArray(keyNonEmpty) || keyNonEmpty.length !== starts.length) return starts;
    let first = starts.indexOf(true);
    if (first < 0) first = starts.length;
    for (let i = 0; i < first; i++) starts[i] = keyNonEmpty[i] ? true : (i === 0);
    if (starts.length) starts[0] = true;
    return starts;
  }

  /* 选哪一路证据做起点判定。证据优先级（auto）：
   *   会话ID列(sid) → 轮次列(round) → 首行高亮(highlight) → 关键列(key) → 不分组
   * 会话ID最可靠：线上导出的「一行一轮」表往往带 session_id / sno / sid，
   * CSV 导出后底色会丢，靠它才能把同一个会话的多行并回一条。
   * rows:  [{ hl: { any, most } }]
   * o:     { mode, keyNonEmpty, sidStarts, sidMulti, roundStarts, roundUsable }
   * 返回   { starts: bool[], by, fallback: 原因 } */
  function chooseStarts(rows, o) {
    const n = rows.length;
    const opt = o || {};
    const mode = opt.mode || 'auto';
    const allStart = rows.map(function () { return true; });
    if (!n) return { starts: [], by: 'none', fallback: '' };

    const hlMost = rows.map(function (r) { return !!(r.hl && r.hl.most); });
    const hlAny = rows.map(function (r) { return !!(r.hl && r.hl.any); });
    const key = Array.isArray(opt.keyNonEmpty) && opt.keyNonEmpty.length === n ? opt.keyNonEmpty : null;
    const keyUsable = !!(key && key.some(Boolean));
    const sid = Array.isArray(opt.sidStarts) && opt.sidStarts.length === n ? opt.sidStarts : null;
    const sidMulti = !!opt.sidMulti;
    const round = Array.isArray(opt.roundStarts) && opt.roundStarts.length === n ? opt.roundStarts : null;
    const roundUsable = !!opt.roundUsable;

    if (mode === 'none') return { starts: allStart, by: 'none', fallback: '' };
    if (mode === 'key') {
      if (keyUsable) return { starts: key, by: 'key', fallback: '' };
      return { starts: allStart, by: 'none', fallback: '关键列全为空，已退化为不分组' };
    }

    /* 高亮证据：整行刷色(most) 与 部分刷色(any) 取并集——真实表格里，
       同一批会话首行可能有的整行刷色、有的只刷了前两列。 */
    const hl = hlMost.map(function (v, i) { return v || hlAny[i]; });
    const hlCov = ratio(hl);
    const hlUsable = hlCov > 0 && hlCov < 0.98;

    if (mode === 'highlight') {
      if (hlUsable) return { starts: repairPrefix(hl.slice(), key), by: 'highlight', fallback: '' };
      if (sidMulti) return { starts: sid, by: 'sid', fallback: '未检测到可用的首行底色，已改用会话ID列' };
      if (roundUsable) return { starts: round, by: 'round', fallback: '未检测到可用的首行底色，已改用轮次列' };
      if (hlCov >= 0.98) {
        return { starts: keyUsable ? key : allStart, by: keyUsable ? 'key' : 'none', fallback: '全表几乎都是高亮色，无法区分首行，已改用关键列' };
      }
      return { starts: keyUsable ? key : allStart, by: keyUsable ? 'key' : 'none', fallback: '未检测到任何高亮行，已改用关键列' };
    }

    /* auto：先认会话ID / 轮次，再看高亮，最后关键列 */
    if (sidMulti) return { starts: sid, by: 'sid', fallback: '' };
    if (roundUsable) return { starts: round, by: 'round', fallback: '' };
    if (hlUsable) return { starts: repairPrefix(hl.slice(), key), by: 'highlight', fallback: '' };
    if (keyUsable) {
      return {
        starts: key,
        by: 'key',
        fallback: hlCov >= 0.98 ? '全表几乎都是高亮色，已改用关键列' : ''
      };
    }
    return { starts: allStart, by: 'none', fallback: '' };
  }

  /* 主入口：算出会话分组。
   * 入参：
   *   rows  [{ hl:{any,most} }]        按数据行顺序
   *   o     { mode, keyNonEmpty }
   * 出参：
   *   { groups: [[rowIdx...]], by, fallback, sessions, multi, maxRows } */
  function group(rows, o) {
    const pick = chooseStarts(rows || [], o);
    const groups = splitByStarts(pick.starts);
    const multi = groups.filter(function (g) { return g.length > 1; }).length;
    let maxRows = 0;
    groups.forEach(function (g) { if (g.length > maxRows) maxRows = g.length; });
    return {
      groups: groups,
      by: pick.by,
      fallback: pick.fallback,
      sessions: groups.length,
      rows: (rows || []).length,
      multi: multi,
      maxRows: maxRows
    };
  }

  /* ---------- 合并 ---------- */

  const USER_ROLE_RE = /^(用户|user|家长|学生|human|客户|咨询者|访客|提问者|parent|student)/i;
  const AI_ROLE_RE = /^(ai|assistant|助手|机器人|bot|客服|专家|agent|系统|模型)/i;
  const ROLE_COL_RE = /^(角色|role|说话人|发言人|speaker|发送方|类型|消息类型|from|who)$/i;
  const TURN_HEAD_RE = /^\s*(用户|家长|学生|user|human|AI|助手|assistant)\s*[:：]/i;

  /* 找出「角色」列（如果有），用于给每行文本补发言标记 */
  function findRolePos(headers) {
    for (let i = 0; i < headers.length; i++) {
      if (ROLE_COL_RE.test(String(headers[i]).trim())) return i;
    }
    return -1;
  }

  /* 把一行对话正文规范化：补上「用户：/AI：」标记（已有标记则不动） */
  function labelChunk(text, role) {
    const t = String(text == null ? '' : text).replace(/\s+$/, '');
    if (!t.trim()) return '';
    if (TURN_HEAD_RE.test(t)) return t;
    const r = String(role || '').trim();
    if (!r) return t;
    if (USER_ROLE_RE.test(r)) return '用户：' + t;
    /* 非用户角色一律按 AI 处理（顾问 / 老师 / 小涯 / 系统 这类自定义角色名），
       否则这行没有发言标记，会被并进上一轮，整段最后只剩 1 轮。 */
    return 'AI：' + t;
  }

  /* 合并一个会话的多行为一条记录。
   * 入参：
   *   parts  [{ text, role, cells: {列名:值} }]   按轮次顺序
   *   o      { transcriptKey }
   * 规则：
   *   · 对话记录列 = 各轮正文按顺序拼接（行内已有「用户：/AI：」的不重复加）
   *   · 其它列 = 首个非空值优先（首行是权威，缺失时用后续行补）
   * 出参：合并后的对象 */
  function mergeParts(parts, o) {
    const opt = o || {};
    const tk = opt.transcriptKey;
    const out = {};
    (parts || []).forEach(function (p) {
      const cells = p.cells || {};
      Object.keys(cells).forEach(function (k) {
        const v = cells[k] == null ? '' : String(cells[k]);
        if (k === tk) return;
        if (!String(out[k] || '').trim() && v.trim()) out[k] = v;
      });
      if (tk) {
        const chunk = labelChunk(p.text, p.role);
        if (chunk) out[tk] = String(out[tk] || '').trim() ? (out[tk] + '\n' + chunk) : chunk;
      }
    });
    if (tk && !out[tk]) out[tk] = '';
    return out;
  }

  /* ---------- 读工作表：网格 + 表头 + 有效列 + 每行底色 ---------- */

  /* 把工作表读成「可归并的行列表」。
   * opt: { textOf(单元格值)->字符串, headerScore(字符串数组)->数值 }
   * 返回 { ok, reason, r0, hi, headers, finalHeaders, keep, list }
   *   grid[i] 对应工作表绝对行 r0+i（blankrows:true 保证下标不错位，否则拿不到底色） */
  function readSheet(ws, XLSX, o) {
    const opt = o || {};
    const textOf = opt.textOf || function (v) { return v == null ? '' : String(v); };
    if (!ws) return { ok: false, reason: '工作表为空' };
    let grid = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false, blankrows: true });
    grid = grid.map(function (r) { return Array.isArray(r) ? r : [r]; });
    if (grid.length < 2) return { ok: false, reason: '该工作表不足两行（需表头 + 数据）' };

    const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
    const r0 = range.s.r;
    const fills = readRowFills(ws, XLSX);

    /* 智能找表头：前 8 行里得分最高的一行（兼容带标题行 / 说明行的 Excel） */
    let hi = 0, best = -1;
    const scan = Math.min(8, grid.length);
    for (let i = 0; i < scan; i++) {
      const sc = opt.headerScore ? opt.headerScore(grid[i].map(textOf)) : 0;
      if (sc > best) { best = sc; hi = i; }
    }

    const headers = grid[hi].map(function (h, i) {
      const t = textOf(h).trim();
      return t || ('列' + (i + 1));
    });

    /* 数据行（跳过全空行）→ 有效列（跳过全空列）→ 去重列名 */
    const rowIdx = [];
    for (let i = hi + 1; i < grid.length; i++) {
      if (grid[i] && grid[i].some(function (c) { return textOf(c).trim() !== ''; })) rowIdx.push(i);
    }
    const keep = [];
    for (let c = 0; c < headers.length; c++) {
      if (rowIdx.some(function (i) { return textOf(grid[i][c]).trim() !== ''; })) keep.push(c);
    }
    const finalHeaders = [], seen = {};
    keep.forEach(function (c) {
      let h = headers[c], n = 2;
      while (seen[h]) { h = headers[c] + '_' + (n++); }
      seen[h] = 1; finalHeaders.push(h);
    });
    if (!rowIdx.length || !finalHeaders.length) return { ok: false, reason: '该工作表没有有效数据行' };

    const list = rowIdx.map(function (i) {
      const abs = r0 + i;
      return {
        cells: keep.map(function (c) { return textOf(grid[i][c]); }),
        hl: { any: !!fills.any[abs], most: !!fills.most[abs] },
        rowNo: abs + 1
      };
    });

    return { ok: true, r0: r0, hi: hi, headers: headers, finalHeaders: finalHeaders, keep: keep, list: list };
  }

  /* ---------- 一站式：从「一行一条」的表格行，到「一条一个会话」的记录 ---------- */

  /* list: [{ cells:[按 finalHeaders 顺序的值], hl:{any,most}, rowNo:Excel 行号 }]
   * opt:  { finalHeaders, transcriptKey, mode, keyPos, sidPos, roundPos, userPos, aiPos }
   * 返回  { rows:[合并后的对象（带 __session）], stats }
   *   keyPos   = 关键列（场景/首轮query）下标
   *   sidPos   = 会话ID列（session_id / sno / sid…）下标，同一 ID 的所有行并为一个会话
   *   roundPos = 轮次列（current_round / 轮次…）下标，轮次回到 1 视为会话起点
   *   userPos / aiPos = 用户列与 AI 列，同时存在时按「用户：/AI：」拼成对话记录 */
  function buildRows(list, opt) {
    const o = opt || {};
    const headers = o.finalHeaders || [];
    const tk = o.transcriptKey || '';
    const mode = o.mode || 'auto';
    if (!list || !list.length) return { rows: [], stats: null };

    const keyPos = typeof o.keyPos === 'number' ? o.keyPos : -1;
    const sidPos = typeof o.sidPos === 'number' ? o.sidPos : -1;
    const roundPos = typeof o.roundPos === 'number' ? o.roundPos : -1;
    const userPos = typeof o.userPos === 'number' ? o.userPos : -1;
    const aiPos = typeof o.aiPos === 'number' ? o.aiPos : -1;
    const rolePos = findRolePos(headers);
    const keyNonEmpty = keyPos >= 0 ? list.map(function (x) { return String(x.cells[keyPos] || '').trim() !== ''; }) : null;

    /* 会话ID列：按 ID 值聚合（允许行不连续），首个出现的行记为会话起点 */
    const sidVals = sidPos >= 0 ? list.map(function (x) { return String(x.cells[sidPos] || '').trim(); }) : null;
    let sidGroups = null, sidStarts = null, sidMulti = false;
    if (sidVals) {
      const seen = Object.create(null), map = new Map();
      sidVals.forEach(function (v, i) {
        const k = v || ('__blank_' + i);
        if (!seen[k]) { seen[k] = 1; map.set(k, []); }
        map.get(k).push(i);
      });
      sidGroups = Array.from(map.values());
      sidMulti = sidGroups.some(function (g) { return g.length > 1; });
      const startsSet = new Set(sidGroups.map(function (g) { return g[0]; }));
      sidStarts = list.map(function (_, i) { return startsSet.has(i); });
    }

    /* 轮次列：1 或「不大于上一轮」即开新会话；若过半行都像起点则证据不可信 */
    let roundVals = null, roundStarts = null, roundUsable = false;
    if (roundPos >= 0) {
      roundVals = list.map(function (x) {
        const n = parseInt(String(x.cells[roundPos] || '').trim(), 10);
        return isFinite(n) ? n : null;
      });
      roundStarts = roundVals.map(function (v, i) {
        if (v === 1) return true;
        const prev = i > 0 ? roundVals[i - 1] : null;
        return v != null && prev != null && v <= prev;
      });
      roundUsable = roundStarts.some(Boolean) && ratio(roundStarts) < 0.6;
    }

    let groups, by, fallback;
    if (sidMulti && mode !== 'none' && mode !== 'key') {
      groups = sidGroups; by = 'sid'; fallback = '';
    } else {
      const g = group(list.map(function (x) { return { hl: x.hl || {} }; }), {
        mode: mode,
        keyNonEmpty: keyNonEmpty,
        sidStarts: sidMulti ? sidStarts : null,
        sidMulti: sidMulti,
        roundStarts: roundUsable ? roundStarts : null,
        roundUsable: roundUsable
      });
      groups = g.groups; by = g.by; fallback = g.fallback;
    }

    /* 双列对话：有「用户问题列 + AI回答列」但没有整段对话列时，拼成带发言标记的记录 */
    const userKey = userPos >= 0 ? headers[userPos] : '';
    const aiKey = aiPos >= 0 ? headers[aiPos] : '';
    const dual = !!(userKey && aiKey && aiKey !== userKey && (!tk || tk === userKey));
    const outTk = dual ? userKey : tk;

    const rows = [];
    groups.forEach(function (grp, si) {
      const parts = [];
      grp.forEach(function (ri) {
        const cells = {};
        headers.forEach(function (h, i) { cells[h] = list[ri].cells[i] || ''; });
        if (dual) {
          const u = String(cells[userKey] || '').trim();
          const a = String(cells[aiKey] || '').trim();
          if (u) parts.push({ text: u, role: '用户', cells: cells });
          if (a) parts.push({ text: a, role: 'AI', cells: {} });
          if (!u && !a) parts.push({ text: '', role: '', cells: cells });
        } else {
          parts.push({
            text: tk ? cells[tk] : '',
            role: rolePos >= 0 ? cells[headers[rolePos]] : '',
            cells: cells
          });
        }
      });
      const merged = mergeParts(parts, { transcriptKey: outTk });
      /* 双列拼对话时，对话正文会写进「用户列」，原「首轮提问」就被覆盖了。
         这里单独留一份首轮提问，供评测时当「用户问题」用（否则用户问题会变成整段对话）。 */
      if (dual) {
        const firstU = parts.filter(function (p) { return p.role === '用户' && String(p.text || '').trim(); })[0];
        merged.__question = firstU ? String(firstU.text).trim() : '';
      } else if (grp.length > 1) {
        /* 单列对话且**确实由多行归并**（一行一轮）时才推断首轮提问：
           否则「用户问题」会取该会话的首行内容 —— 首行可能是 AI 那一轮，
           明细页就会把模型回复显示成用户问题。
           一行就是完整会话（正文整段）的情况不动，交给引擎按发言标记解析。 */
        var roleOf = function (p) { return String(p.role || '').trim(); };
        var hasRole = parts.some(function (p) { return !!roleOf(p); });
        var firstUser = null;
        if (hasRole) {
          firstUser = parts.filter(function (p) {
            return USER_ROLE_RE.test(roleOf(p)) && String(p.text || '').trim();
          })[0];
          /* 角色列缺失或写得含糊时，用「AI 角色」反推：只要不是 AI，就当用户 */
          if (!firstUser) {
            firstUser = parts.filter(function (p) {
              return !AI_ROLE_RE.test(roleOf(p)) && String(p.text || '').trim();
            })[0];
          }
        } else {
          /* 完全没有角色信息：按「一问一答」交替推断，首轮视为用户提问 */
          firstUser = parts.filter(function (p) { return String(p.text || '').trim(); })[0];
        }
        if (firstUser) merged.__question = String(firstUser.text).trim();
      }
      /* 结构化轮次：把「一行一轮」拆出来的每段正文按角色留好。
         下游（引擎/详情抽屉）直接用它，不再依赖「用户：/AI：」文本标记能否解析，
         避免正文列没有标记时整段被当成一轮（历史 bug：多轮会话只显示 1 轮）。 */
      const withText = parts.filter(function (p) { return String(p.text || '').trim(); });
      if (withText.length && withText.every(function (p) { return !!String(p.role || '').trim(); })) {
        merged.__turns = withText.map(function (p) {
          return { role: USER_ROLE_RE.test(String(p.role)) ? 'user' : 'ai', text: String(p.text).trim() };
        });
      }
      merged.__session = {
        sid: 'S' + String(si + 1).padStart(3, '0'),
        srcSid: sidVals ? sidVals[grp[0]] : '',
        n: grp.length,
        start: list[grp[0]].rowNo,
        end: list[grp[grp.length - 1]].rowNo,
        by: by,
        rows: grp.map(function (ri) { return list[ri].rowNo; })
      };
      rows.push(merged);
    });

    let maxRows = 0, multi = 0;
    groups.forEach(function (g) { if (g.length > maxRows) maxRows = g.length; if (g.length > 1) multi++; });
    return {
      rows: rows,
      stats: {
        by: by,
        mode: mode,
        fallback: fallback,
        sessions: groups.length,
        rows: list.length,
        multi: multi,
        maxRows: maxRows,
        keyCol: keyPos >= 0 ? headers[keyPos] : '',
        sidCol: sidPos >= 0 ? headers[sidPos] : '',
        roundCol: roundPos >= 0 ? headers[roundPos] : '',
        userCol: userKey,
        aiCol: aiKey,
        dual: dual,
        roleCol: rolePos >= 0 ? headers[rolePos] : ''
      }
    };
  }

  const api = {
    MODE_LABEL: MODE_LABEL,
    BY_LABEL: BY_LABEL,
    USER_ROLE_RE: USER_ROLE_RE,
    AI_ROLE_RE: AI_ROLE_RE,
    TURN_HEAD_RE: TURN_HEAD_RE,
    hexOf: hexOf,
    cellFill: cellFill,
    isHighlightFill: isHighlightFill,
    readRowFills: readRowFills,
    splitByStarts: splitByStarts,
    repairPrefix: repairPrefix,
    chooseStarts: chooseStarts,
    group: group,
    findRolePos: findRolePos,
    labelChunk: labelChunk,
    mergeParts: mergeParts,
    readSheet: readSheet,
    buildRows: buildRows
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ECSession = api;
})(typeof window !== 'undefined' ? window : globalThis);
