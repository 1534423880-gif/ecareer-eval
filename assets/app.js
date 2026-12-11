/* =============================================================
 * e生涯 · 自动化评测平台 —— 应用层
 * 导入 → 映射 → 自动评测 → 明细/抽屉编辑 → 看板 → 导出
 * ============================================================= */
(function () {
  'use strict';
  const E = window.ECEngine;

  /* 安全本地存储：file:// 直开或隐私模式下 localStorage 可能不可用，全部兜底处理 */
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 忽略 */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* 忽略 */ } }
  };

  /* 默认语义评测接口（首次打开即写入本机 localStorage，用户可在弹窗里改）。
     接口来源：《e生涯-业务专用》工作空间（ws-gjitc8p66brj6ln5），apiKey 见「e生涯-业务专用-apiKey-9330138.csv」。
     限流：RPM 15000 / TPM 1200000 / 上下文 1M（控制台数值），平台按【一半】作为发送上限，
     即 RPM ≤ 7500、TPM ≤ 600000，由 aiRateGate 节流器强制执行。 */
  const AI_DEFAULT = {
    base: 'https://ws-gjitc8p66brj6ln5.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
    key: 'sk-ws-H.XIIMDIY.BufQ.MEUCIQDMnDhEmhyBsI5DJu7kurOx3cRH5Mnd9_sp0HH_8GQwgwIgBZ2Y6InIBdsKan_mfJFfcjuRUSrdRbMfHVJj-GAbSSI',
    model: 'qwen-plus-latest',
    limit: 50,
    rpm: 7500,            /* 控制台 15000 的一半 */
    tpm: 600000,          /* 控制台 1200000 的一半 */
    concurrency: 6,       /* 并发请求数（受浏览器同域 6 连接上限约束） */
    mode: 'hybrid',       /* hybrid=规则预评+AI复核；agent=专家 Agent 主导（AI 可判定否决） */
    auto: true
  };

  /* 旧默认接口（业务专用工作空间切换前的地址+key）：本地存储若仍是这套，视为「从未改过」，
     自动迁移到新默认，避免用户旧缓存导致平台继续调用已废弃的接口 */
  const AI_LEGACY_DEFAULT = {
    base: 'https://ws-cf2bl5wfrmj77y71.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
    key: 'sk-ws-H.EPLREMH.1XbR.MEUCIQCOXIa0ftrSYB6xP6BQVvlYzmXEQxeiQCPLzQrg0U8l_gIgNxlQAr7sV6UA4OlRzSonWGCwJ9Zy90D7QIi9WSCOOnA'
  };


  const state = {
    headers: [],
    rawRows: [],
    mapping: {},
    results: [],
    importMeta: null,   /* { stats, source } —— 本次导入的会话归并情况，用于面板与导出 */
    lastImport: null,   /* { kind:'excel'|'text', ... } —— 供「重新归并」复用 */
    selectedId: null,
    filters: { q: '', scene: '', veto: '', review: '', score: '', excl: 'hide', dims: {} },
    ai: loadAi(),
    /* 数据来源声明：画像可能已在 App 档案/表单中采集，文本看不到采集过程。默认开启。 */
    preProfile: store.get('ecareer_eval_preprofile') !== '0',
    aiRun: null,          /* 最近一次 AI 复评的运行结果，用于状态指示与失败诊断 */
    operator: store.get('ecareer_eval_operator') || '',
    noteDraft: '',
    showAllReview: false,
    chatCollapsed: store.get('ecareer_chat_collapsed') === '1',   /* 抽屉里原始对话是否收起 */
    defectCompact: false, /* 看板缺陷总结是否只显示标题 */
    defects: null         /* 看板「主要待修缺陷」总结（可人工修正后确认，随批次保存） */
  };

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const FIELD_DEFS = [
    { key: 'scene', label: '场景', required: false, cands: ['场景', '场景名称', '评测场景', '类别', '分类', '问题标签', '业务场景', 'scene', 'scene_name', 'sceneName', 'category', 'skill_scene', '业务分类'] },
    { key: 'question', label: '用户问题', required: false, cands: ['用户问题', '问题', '提问', '用户提问', '首轮问题', 'query', 'question', '用户输入', '首轮query', '首轮提问', 'initial_query', 'first_query', 'user_question', 'user_query'] },
    { key: 'transcript', label: '对话记录', required: true, cands: ['对话记录', '对话内容', '会话内容', '完整对话', '会话记录', '聊天记录', '对话', 'chat', 'dialogue', 'transcript', 'content'] },
    { key: 'expert', label: '专家 Agent', required: false, cands: ['实际触发的专家Agent', '专家Agent', '专家', 'agent', '触发的专家', 'Agent'] },
    { key: 'skill', label: 'Skill', required: false, cands: ['实际调用的Skill', 'Skill', 'skill名称', '技能', 'skill'] },
    { key: 'trace', label: 'Trace / 过程记录', required: false, cands: ['trace', 'Trace', '过程记录', '路由', '链路', '调用链'] },
    { key: 'routeAcc', label: 'Agent 路由准确性', required: false, cands: ['过程-agent路由准确性', 'agent路由准确性', '路由准确性', '路由判定', 'route_accuracy', 'route_acc', 'route', 'route_result'] },
    { key: 'skillAcc', label: 'Skill 调度准确性', required: false, cands: ['过程-skill调度准确性', 'skill调度准确性', 'skill准确性', '调度准确性', 'skill_accuracy', 'skill_acc', 'skill_result'] }
  ];

  /* ============ 通用 UI ============ */
  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function switchView(name) {
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    if (name === 'dashboard') renderDashboard();
    if (name === 'detail') renderTable();
    if (name === 'review') renderReview();
    if (name === 'rubric') renderRubricEditor();
    if (name === 'standard') renderStandard();
    if (name === 'rules') {
      if (!window.ECGOLDEN_V21) {
        /* 先渲染现有内容，金标准库到位后再补一次，不阻塞页面 */
        loadGoldenV21().then((ok) => { if (ok) { renderRules(); renderCorrPanel(); } });
      }
      renderRules(); renderCorrPanel();
    }
  }

  /* ============ 评测体系版本 ============ */
  function initRubric() {
    let saved = null;
    try { saved = JSON.parse(store.get('ecareer_eval_rubric') || 'null'); } catch (e) { saved = null; }
    if (saved) E.setRubric(saved);
    updateVerChip();
  }

  function persistRubric() {
    store.set('ecareer_eval_rubric', JSON.stringify(E.getRubric()));
  }

  function updateVerChip() {
    const R = E.getRubric();
    const chip = $('#verChip');
    if (!chip) return;
    chip.textContent = 'v' + R.version;
    const staleRow = state.results.find((r) => r.ok && r.rubricStamp && r.rubricStamp !== E.rubricStamp());
    chip.classList.toggle('warn', !!staleRow);
    chip.title = staleRow
      ? '评测结果由旧体系 v' + (staleRow.rubricVersion || '?') + ' 生成，建议在「体系配置」中重新评测'
      : '当前生效：' + R.name + ' v' + R.version + (R.effectiveAt ? '（生效 ' + R.effectiveAt + '）' : '');
    const badge = $('#rubricBadge');
    if (badge) badge.textContent = 'v' + R.version;
  }

  function updateTabBadges() {
    const active = okResults();
    const exclN = state.results.filter((r) => r.ok && r.excluded).length;
    $('#tabCount').textContent = String(active.length);
    const tc = $('#tabCount');
    if (tc) tc.title = exclN ? ('有效 ' + active.length + ' 条 · 已废弃 ' + exclN + ' 条') : ('共 ' + active.length + ' 条');
    const reviewed = active.filter((r) => (r.reviewLog || []).length).length;
    $('#tabReview').textContent = String(reviewed);
  }

  /* ============ 数据解析 ============ */
  function detectDelimiter(text) {
    const first = (text.split('\n')[0] || '');
    const cands = [',', '\t', ';', '|'];
    let best = ',', bestN = -1;
    cands.forEach((d) => {
      const n = first.split(d).length - 1;
      if (n > bestN) { bestN = n; best = d; }
    });
    return bestN > 0 ? best : ',';
  }

  function parseDelimited(text, delim) {
    const rows = [];
    let row = [], field = '', inQ = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQ) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
        } else field += c;
      } else if (c === '"') inQ = true;
      else if (c === delim) { row.push(field); field = ''; }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (c === '\r') { /* skip */ }
      else field += c;
    }
    row.push(field);
    rows.push(row);
    return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  }

  /* ---------- 逐轮 JSON 会话导入 ---------- */
  function sessionTurnsOf(s) {
    return (s && (s.turns || s.messages || s.dialog || s.conversation_turns || s.chat_history)) || [];
  }

  function turnContentOf(t) {
    const c = t && (t.content || t.text || t.message || t.answer);
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : (x && (x.text || x.content)) || '')).join('\n');
    if (c && typeof c === 'object') return String(c.text || c.content || '');
    return '';
  }

  function sessionsFromJson(data) {
    if (Array.isArray(data)) {
      if (data.length && data.every((x) => x && sessionTurnsOf(x).length)) return data;
      if (data.length && data.every((x) => x && (x.role || x.speaker || x.from))) return [{ turns: data }];
      return [];
    }
    if (data && typeof data === 'object') {
      for (const k of ['sessions', 'data', 'rows', 'list', 'conversations']) {
        if (Array.isArray(data[k])) {
          const sub = sessionsFromJson(data[k]);
          if (sub.length) return sub;
        }
      }
      if (sessionTurnsOf(data).length) return [data];
    }
    return [];
  }

  function normalizeSessionRow(s, idx) {
    const turns = sessionTurnsOf(s);
    const firstUser = turns.find((t) => /user|用户|家长|学生|human/i.test(String(t.role || t.speaker || t.from || '')));
    const question = s.question || s.query || s['用户问题'] || (firstUser ? turnContentOf(firstUser) : '');
    const scene = s.scene || s.scene_name || s['场景'] || s.skill || s['skill'] || '';
    const transcript = turns.map((t) => {
      const isUser = /user|用户|家长|学生|human/i.test(String(t.role || t.speaker || t.from || ''));
      let line = (isUser ? '用户：' : 'AI：') + turnContentOf(t);
      if (t.form) {
        const fields = (t.form.fields || []).map((f) => f.label || f.key || f.name).filter(Boolean);
        const submitted = t.form.submitted === true || (t.form.values && Object.keys(t.form.values).length);
        if (fields.length) line += '\n[表单] ' + fields.join('/') + (submitted ? '（已提交）' : '');
      }
      return line;
    }).join('\n');
    return {
      '场景': scene,
      '用户问题': question,
      '对话记录': transcript,
      '实际触发的专家Agent': s.expert || s.agent || s['实际触发的专家Agent'] || '',
      '实际调用的Skill': s.skill || s['实际调用的Skill'] || '',
      'Trace': s.trace || s['Trace'] || '',
      __turns: turns,
      __profile: s.profile || s.prefill || s['画像信息'] || null
    };
  }

  function ingestJsonSessions(sessions, fileName) {
    const rows = sessions.map(normalizeSessionRow).filter((r) => r && (r.__turns.length || r['对话记录']));
    if (!rows.length) { toast('JSON 中没有可识别的会话轮次'); return; }
    const headers = ['场景', '用户问题', '对话记录', '实际触发的专家Agent', '实际调用的Skill', 'Trace'];
    const mapping = { scene: '场景', question: '用户问题', transcript: '对话记录', expert: '实际触发的专家Agent', skill: '实际调用的Skill', trace: 'Trace' };
    setData(headers, rows, mapping);
    toast('已载入 ' + rows.length + ' 个 JSON 会话（含表单轮次）');
  }

  function ingestJsonLines(text) {
    const lines = String(text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const items = [];
    lines.forEach((line) => { try { items.push(JSON.parse(line)); } catch (e) { /* 跳过坏行 */ } });
    if (!items.length) { toast('JSONL 解析失败：没有有效行'); return; }
    const sessions = sessionsFromJson(items);
    if (!sessions.length) { toast('JSONL 中没有识别到会话轮次（需要 turns/messages 数组）'); return; }
    ingestJsonSessions(sessions, 'JSONL');
  }

  function ingestText(text) {
    text = String(text || '').trim();
    if (!text) { toast('内容为空'); return; }
    if (text[0] === '[' || text[0] === '{') {
      try {
        const arr = JSON.parse(text);
        const sessions = sessionsFromJson(arr);
        if (sessions.length) { ingestJsonSessions(sessions, '粘贴数据'); return; }
        const list = Array.isArray(arr) ? arr : (arr.data || arr.rows || []);
        if (!list.length) throw new Error('empty');
        const keys = [];
        list.forEach((o) => Object.keys(o).forEach((k) => { if (keys.indexOf(k) < 0) keys.push(k); }));
        setData(keys, list.map((o) => {
          const r = {};
          keys.forEach((k) => { r[k] = typeof o[k] === 'object' ? JSON.stringify(o[k]) : o[k]; });
          return r;
        }));
        return;
      } catch (e) { /* fall through to delimited */ }
    }
    const delim = detectDelimiter(text);
    const rows = parseDelimited(text, delim);
    if (rows.length < 2) { toast('未识别到数据行，请检查是否包含表头'); return; }
    state.lastImport = { kind: 'text', text: text };
    const rgr = $('#btnReGroup'); if (rgr) rgr.disabled = false;
    const headers = rows[0].map((h, i) => String(h).trim() || ('列' + (i + 1)));
    /* 拖进来的可能是平台导出的「评测结果表」（28 列）：
       它没有对话正文，不能当原始数据表用；若当前已有批次，就按「人工复核结果」合并进来。 */
    if (isResultTableHeaders(headers)) {
      if (!state.results.some((r) => r.ok)) {
        toast('这是「评测结果表」：只含分数与备注，没有对话原文，无法单独重建批次。请先导入原始数据表并评测，再把这张表拖进来合并分数。');
        return;
      }
      toast('检测到评测结果表，按「人工复核结果」导入');
      applyReviewTableText(text);
      return;
    }
    /* CSV / 粘贴没有底色，会话边界只能靠「关键列非空」判定；
       若关键列全有值（每行一个会话），applySessions 会自动退化为不分组。 */
    const list = rows.slice(1).map((r, i) => ({
      cells: headers.map((h, c) => (r[c] == null ? '' : String(r[c]))),
      hl: { any: false, most: false },
      rowNo: i + 2          /* 第 1 行是表头，数据从第 2 行起 */
    }));
    const tmpMap = autoMap(headers, list.map((x) => {
      const o = {};
      headers.forEach((h, i) => { o[h] = x.cells[i]; });
      return o;
    }));
    const packed = applySessions(list, { finalHeaders: headers, transcriptKey: tmpMap.transcript || '', mode: sessionMode() });
    if (packed.transcriptKey) tmpMap.transcript = packed.transcriptKey;
    setData(headers, packed.rows, tmpMap, { stats: packed.stats, source: '文本/CSV' });
    $('#parseHint').textContent = '已载入 ' + packed.rows.length + ' 条 × ' + headers.length + ' 列' + sessionHint(packed.stats);
  }

  /* ============ Excel (.xlsx/.xls) 解析 ============
   * 用本地 SheetJS 在浏览器内解析，不上传、不联网。
   * 多工作表默认取第一个；如需换表，可在解析后手动改工作表下拉重导。
   * cellStyles:true 是必须的 —— 多轮数据靠「首行高亮」识别会话边界，底色信息只有开了这个选项才读得到。 */
  function excelCellText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return isFinite(v) ? String(v) : '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'boolean') return v ? '是' : '否';
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }

  /**
   * Excel 解析库（881KB）按需加载。
   * 同步 script 会让首屏一直等这个大文件——线上网络慢时浏览器就一直在转圈。
   * 这里改成「第一次要解析 .xlsx 时才拉」，Promise 缓存，失败可重试。
   */
  let xlsxLoading = null;
  function loadXlsx(timeoutMs) {
    if (window.XLSX) return Promise.resolve(true);
    if (xlsxLoading) return xlsxLoading;
    xlsxLoading = new Promise((resolve) => {
      const script = document.createElement('script');
      /* 单文件分享版会注入 window.__XLSX_DATA_URI（把库内联成 data URI），
         这样双击打开也能解析 Excel；普通部署则走相对路径。 */
      script.src = (typeof window.__XLSX_DATA_URI === 'string' && window.__XLSX_DATA_URI)
        ? window.__XLSX_DATA_URI
        : 'assets/xlsx.full.min.js?v=20261210a';
      script.async = true;
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (!ok) xlsxLoading = null;   /* 失败后允许重试 */
        resolve(ok);
      };
      script.onload = () => finish(!!window.XLSX);
      script.onerror = () => finish(false);
      setTimeout(() => finish(!!window.XLSX), timeoutMs || 45000);
      document.head.appendChild(script);
    });
    return xlsxLoading;
  }

  async function ingestExcel(file) {
    const ready = await loadXlsx(60000);
    const XLSX = window.XLSX;
    if (!ready || !XLSX) {
      toast('Excel 解析库加载失败（网络较慢或无法访问 CDN）：可把文件另存为 CSV 后导入');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => toast('文件读取失败：' + (reader.error && reader.error.message || '未知错误'));
    reader.onload = () => {
      try {
        const wb = XLSX.read(new Uint8Array(reader.result), { type: 'array', cellDates: false, cellStyles: true });
        const sheetNames = wb.SheetNames || [];
        if (!sheetNames.length) { toast('Excel 中没有工作表'); return; }

        /* 多工作表：给一个下拉，默认第一个；切换后重新解析 */
        const sheetSel = $('#sheetSelect');
        if (sheetSel) {
          sheetSel.innerHTML = sheetNames.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
          sheetSel.style.display = sheetNames.length > 1 ? '' : 'none';
          const wrap = $('#sheetWrap'); if (wrap) wrap.style.display = sheetNames.length > 1 ? '' : 'none';
          sheetSel.onchange = () => ingestExcelSheet(wb, sheetSel.value, sheetNames, file.name);
        }
        ingestExcelSheet(wb, sheetNames[0], sheetNames, file.name);
      } catch (e) {
        toast('Excel 解析失败：' + e.message);
      }
    };
    reader.readAsArrayBuffer(file);
  }

  /* ---------- 多轮会话识别（详见 assets/sessions.js） ---------- */

  /* 会话起点判定用哪一列：优先「首轮query / 用户问题」，其次「场景」。
     这类列只会在会话首行填写，是底色丢失（CSV 导出/复制粘贴）时唯一的边界线索。 */
  const KEY_COL_BLOCK = /标签|打分|评分|备注|说明|原因|准确性|准确度|归因|链接/;
  function guessKeyPos(headers) {
    const norm = (s) => String(s).toLowerCase().replace(/[\s_\-（）()]/g, '');
    const fields = ['question', 'scene'];
    for (const k of fields) {
      const f = FIELD_DEFS.find((x) => x.key === k);
      if (!f) continue;
      for (const c of f.cands) {
        const cc = norm(c);
        const i = headers.findIndex((h) => norm(h) === cc);
        if (i >= 0) return i;
      }
    }
    /* 包含匹配：长候选优先，并排除「xx标签/打分/备注」这类含关键词的干扰列 */
    const cands = [];
    fields.forEach((k) => {
      const f = FIELD_DEFS.find((x) => x.key === k);
      if (!f) return;
      f.cands.forEach((c) => cands.push(norm(c)));
    });
    cands.sort((a, b) => b.length - a.length);
    for (const cc of cands) {
      if (!cc) continue;
      const i = headers.findIndex((h) => !KEY_COL_BLOCK.test(h) && norm(h).indexOf(cc) >= 0);
      if (i >= 0) return i;
    }
    return -1;
  }

  /* 线上对话导出表通常是「一行一轮」：会话边界不在底色，而在 session_id / sno / sid 列。
     CSV / 粘贴会丢底色，这类列是唯一可靠的归并依据。 */
  const SID_NAMES = ['session_id', 'sessionid', 'session', 'sno', 'sid', '会话id', '会话编号', '会话',
    '对话id', '对话编号', 'conversation_id', 'conversationid', 'chat_id', 'chatid', 'thread_id'];
  /* 轮次列：线上导出表叫法很杂（对话轮次 / 当前对话轮次 / 第几轮 / turn_no…），
     漏一个就会退化成「一行一条」，把多轮会话拆成单轮。 */
  const ROUND_NAMES = ['current_round', 'round', 'round_no', 'roundno', 'turn', 'turn_no', 'turnno',
    'turn_index', '轮次', '轮数', '第几轮', '第几轮对话', '对话轮次', '当前对话轮次', '会话轮次', '轮次序号', '轮次序'];
  /* 用户 / AI 正文列：除 content / llm_content 这类系统字段，还要认「用户提问 + 助手回复内容」
     这种人工导出的中文表头，否则两列都识别不到，对话正文会被错指到「轮次」列上。 */
  const USER_NAMES = ['content', '用户内容', '用户输入', '用户消息', '用户问题', '用户提问', '用户问',
    '提问内容', '问题内容', '用户发言', '用户说的话', 'user_content', 'user_message', 'user_question',
    'userquery', 'query', 'question'];
  const AI_NAMES = ['llm_content', 'ai_content', 'assistant_content', 'assistant_reply', 'llm_reply', 'bot_content',
    '回答内容', 'AI回答', 'ai回答', '助手回复内容', '助手回复', '助手内容', '智能体回复', '智能体回答',
    '模型回答', '模型回复', '回复内容', '回答', '回复', 'answer'];
  const normCol = (s) => String(s == null ? '' : s).toLowerCase().replace(/[\s_\-（）()]/g, '');
  function pickPos(headers, names) {
    const nn = names.map(normCol);
    for (let i = 0; i < headers.length; i++) {
      if (nn.indexOf(normCol(headers[i])) >= 0) return i;
    }
    return -1;
  }
  function guessSidPos(headers) {
    let p = pickPos(headers, SID_NAMES);
    if (p >= 0) return p;
    for (let i = 0; i < headers.length; i++) {
      const h = normCol(headers[i]);
      if (h === 'sno' || h === 'sid') return i;
      if (/session|conversation|会话/.test(h) && /id|编号|号$/.test(h)) return i;
    }
    return -1;
  }
  function guessRoundPos(headers) {
    let p = pickPos(headers, ROUND_NAMES);
    if (p >= 0) return p;
    return headers.findIndex((h) => /^(当前)?轮次$|^round$|^currentround$/i.test(String(h).trim()));
  }
  /* 泛化兜底用的排除词：这些列名里带「回答/用户」也不是对话正文 */
  const SIDE_COL_BLOCK = /准确性|准确度|打分|评分|得分|标签|名称|姓名|备注|说明|原因|归因|是否|轮次|序号|编号|时间|日期|id$/i;
  function guessUserPos(headers) {
    const p = pickPos(headers, USER_NAMES);
    if (p >= 0) return p;
    /* 兜底：列名带「用户/提问/问题/query/input」但不在标准候选里（如「用户首句」「家长诉求」） */
    for (let i = 0; i < headers.length; i++) {
      const h = String(headers[i]);
      if (SIDE_COL_BLOCK.test(h)) continue;
      if (/用户|家长|学生|提问|问题|诉求|query|question|input|prompt/i.test(h)) return i;
    }
    return -1;
  }
  function guessAiPos(headers) {
    const p = pickPos(headers, AI_NAMES);
    if (p >= 0) return p;
    /* 兜底：列名带「回答/回复/输出/模型/llm」但不在标准候选里（如「大模型输出」「AI回复内容」）。
       不认这一列，双列拼对话就失效，整段会被当成一轮。 */
    for (let i = 0; i < headers.length; i++) {
      const h = String(headers[i]);
      if (SIDE_COL_BLOCK.test(h)) continue;
      if (/回答|回复|答复|应答|输出|模型|助手|智能体|llm|assistant|reply|response|output/i.test(h)) return i;
    }
    return -1;
  }

  function sessionMode() {
    const el = $('#sessionMode');
    const v = el && el.value;
    return ['auto', 'highlight', 'key', 'none'].indexOf(v) >= 0 ? v : 'auto';
  }

  /* 把「一行一轮」的表格归并成「一条一个会话」。
   * list: [{ cells:[按 finalHeaders 顺序的值], hl:{any,most}, rowNo:Excel 行号 }]
   * opt:  { finalHeaders, transcriptKey, mode }
   * 返回  { rows:[合并后的对象(带 __session)], stats }
   * 具体归并规则见 assets/sessions.js（纯函数，可单测） */
  function applySessions(list, opt) {
    const S = window.ECSession;
    const headers = opt.finalHeaders;
    const tk = opt.transcriptKey;
    const mode = opt.mode || 'auto';
    if (!list.length) return { rows: [], stats: null };

    if (!S || !S.buildRows) {   /* sessions.js 没加载：保持一行一条 */
      return {
        rows: list.map((x) => {
          const o = {};
          headers.forEach((h, i) => { o[h] = x.cells[i] || ''; });
          return o;
        }),
        stats: { by: 'none', mode: mode, sessions: list.length, rows: list.length, multi: 0, maxRows: 1, fallback: '会话识别模块未加载' }
      };
    }

    const keyPos = opt.keyPos != null ? opt.keyPos : guessKeyPos(headers);
    const sidPos = opt.sidPos != null ? opt.sidPos : guessSidPos(headers);
    const roundPos = opt.roundPos != null ? opt.roundPos : guessRoundPos(headers);
    const userPos = opt.userPos != null ? opt.userPos : guessUserPos(headers);
    const aiPos = opt.aiPos != null ? opt.aiPos : guessAiPos(headers);
    /* 有「用户列 + AI列」却没有整段对话列时，把两列拼进用户列，下游映射无需改列名 */
    const userKey = userPos >= 0 ? headers[userPos] : '';
    const aiKey = aiPos >= 0 ? headers[aiPos] : '';
    /* 有「用户列 + AI列」时优先用两列拼对话：
       除非正文列明确指向「整段对话」列（对话记录/对话内容/transcript…），
       否则像 llm_content / llm_result 这种只有模型回复的列不能当正文，
       否则会拼不出多轮、用户问题还会被填成模型回复。 */
    let transcriptKey = tk;
    if (userKey && aiKey && aiKey !== userKey
      && (!tk || normCol(tk) === normCol(userKey) || normCol(tk) === normCol(aiKey) || !FULL_TK_RE.test(tk))) {
      transcriptKey = userKey;
    }
    const packed = S.buildRows(list, {
      finalHeaders: headers, transcriptKey: transcriptKey, mode: mode,
      keyPos: keyPos, sidPos: sidPos, roundPos: roundPos, userPos: userPos, aiPos: aiPos
    });
    return {
      rows: packed.rows,
      stats: packed.stats,
      transcriptKey: packed.stats && packed.stats.dual ? packed.stats.userCol : transcriptKey
    };
  }

  function sessionHint(stats) {
    if (!stats) return '';
    const byTxt = (window.ECSession && window.ECSession.BY_LABEL || { highlight: '首行高亮', key: '关键列非空', none: '未分组' })[stats.by] || '';
    if (stats.sessions >= stats.rows) return ' · 每行 1 个会话';
    return ' · 归并为 ' + stats.sessions + ' 个会话（源 ' + stats.rows + ' 行，多轮 '
      + stats.multi + ' 个，最长 ' + stats.maxRows + ' 行）· 依据：' + byTxt
      + (stats.fallback ? '（' + stats.fallback + '）' : '');
  }

  function ingestExcelSheet(wb, sheetName, allSheets, fileName) {
    const XLSX = window.XLSX;
    const ws = wb.Sheets[sheetName];
    if (!ws) { toast('工作表「' + sheetName + '」为空'); return; }

    /* 如果这张表是平台导出的「评测结果表」（28 列），别当原始数据表处理：
       它没有对话正文，无法重建批次；有当前批次时就按「人工复核结果」合并分数。 */
    try {
      const csvProbe = XLSX.utils.sheet_to_csv(ws, { raw: false });
      const headLine = (csvProbe.split('\n')[0] || '');
      const heads = headLine.split(',').map((x) => x.replace(/^"|"$/g, '').trim());
      if (isResultTableHeaders(heads)) {
        if (!state.results.some((r) => r.ok)) {
          toast('这是「评测结果表」：只含分数与备注，没有对话原文，无法单独重建批次。请先导入原始数据表并评测，再把这张表拖进来合并分数。');
          return;
        }
        toast('检测到评测结果表，按「人工复核结果」导入');
        applyReviewTableText(csvProbe);
        return;
      }
    } catch (e) { /* 探测失败就按原始数据表继续 */ }
    /* 记住本次来源，供「重新归并」按钮复用（改识别方式不必重新选文件） */
    state.lastImport = { kind: 'excel', wb: wb, sheetName: sheetName, allSheets: allSheets, fileName: fileName };
    const rgr = $('#btnReGroup'); if (rgr) rgr.disabled = false;

    /* 表头打分：精确命中字段名加权，包含匹配弱加权；长文本单元格扣分。
       线上对话表的正文里常带「问题/场景/agent」等词，旧算法会把数据行误判成表头，
       导致列名识别失败、会话归并整体失效。 */
    const HEAD_NAMES = [].concat(
      FIELD_DEFS.reduce((a, f) => a.concat(f.cands), []),
      SID_NAMES, ROUND_NAMES, USER_NAMES, AI_NAMES,
      ['user_id', 'message_id', 'create_time', '时间', '日期', '编号', '意图', '标签', '打分', '评分', '备注']
    );
    const scoreHeadRow = (cells) => {
      let score = 0;
      cells.forEach((c) => {
        const t = String(c == null ? '' : c).trim();
        if (t.length > 60) { score -= 4; return; }   /* 长文本 = 数据行 */
        const cc = normCol(t);
        if (!cc) return;
        HEAD_NAMES.forEach((k) => {
          const kk = normCol(k);
          if (!kk) return;
          if (cc === kk) score += 3;
          else if (kk.length >= 3 && cc.indexOf(kk) >= 0) score += 1;
        });
      });
      return score;
    };

    /* 读表：网格 / 表头 / 有效列 / 每行底色，全部由 sessions.js 完成（可单测） */
    const S = window.ECSession;
    const sh = S ? S.readSheet(ws, XLSX, { textOf: excelCellText, headerScore: scoreHeadRow })
      : { ok: false, reason: '会话识别模块未加载' };
    if (!sh.ok) { toast(sh.reason || '该工作表没有有效数据行'); return; }
    const finalHeaders = sh.finalHeaders;
    const list = sh.list;

    /* 对话记录列：按列名找，找不到取文本最长的列（与 autoMap 的兜底一致） */
    const prov = list.map((x) => {
      const o = {};
      finalHeaders.forEach((h, i) => { o[h] = x.cells[i]; });
      return o;
    });
    const tmpMap = autoMap(finalHeaders, prov);
    const tk = tmpMap.transcript || '';
    const packed = applySessions(list, { finalHeaders: finalHeaders, transcriptKey: tk, mode: sessionMode() });
    const objs = packed.rows;
    if (!objs.length) { toast('该工作表没有有效数据行'); return; }
    if (packed.transcriptKey) tmpMap.transcript = packed.transcriptKey;

    const sheetTxt = allSheets.length > 1 ? '（工作表「' + sheetName + '」）' : '';
    setData(finalHeaders, objs, tmpMap, { stats: packed.stats, source: (fileName || 'Excel') + sheetTxt });
    $('#parseHint').textContent = '已载入 ' + objs.length + ' 条 × ' + finalHeaders.length + ' 列 · '
      + (fileName || 'Excel') + sheetTxt + sessionHint(packed.stats);
    toast('已解析 Excel：' + objs.length + ' 条待评测' + sessionHint(packed.stats));
  }

  /* 对话正文列不能是「轮次 / 序号 / ID / 时间 / 点赞 / 名称」这类短字段。
     线上导出表里「对话轮次」含「对话」二字，包含匹配会把它误当成对话正文，
     结果每条会话只剩 1 轮、正文就是 1、2、3 这些轮次数字。 */
  const TRANSCRIPT_BLOCK = /轮次|轮数|序号|编号|会话id|用户id|userid|message_?id|session|时间|日期|点赞|点踩|评论|名称|姓名|状态|来源|链接|^id$|_id$|id$/i;
  const TRANSCRIPT_MIN_LEN = 20;   /* 正文列样本「最长值」下限（字符），低于它基本不是对话 */
  /* 真正的「整段对话」列名。只有这类列才允许压过「用户列 + AI 列」的组合，
     否则 llm_content / llm_result 这类「只有模型回复」的列会抢走正文，
     结果「用户问题」被填成模型回复、多轮也拼不起来。 */
  const FULL_TK_RE = /对话记录|对话内容|会话内容|会话记录|完整对话|聊天记录|transcript|dialogue|^chat$|chatlog|conversation/i;
  /* 单元格像 JSON 的列（llm_result / trace 之类），不参与「最长文本列」兜底 */
  function looksJsonCol(h, sample) {
    let hit = 0, n = 0;
    sample.slice(0, 12).forEach((r) => {
      const v = String(r[h] == null ? '' : r[h]).trim();
      if (!v) return;
      n++;
      if (/^[\[{]/.test(v)) hit++;
    });
    return n > 0 && hit / n >= 0.6;
  }

  function autoMap(headers, rows) {
    const m = {};
    const norm = (s) => String(s).toLowerCase().replace(/[\s_\-（）()]/g, '');
    /* 「是否预设问题 / 问题标签 / 路径错误类型 / 问题归因」含关键词但不是用户问题，不能当首轮 query */
    const BLOCK = {
      question: /是否|预设|标签|备注|类型|归因|原因/,
      scene: /错误类型|标签/,
      /* 独立的「…准确性」列交给 routeAcc / skillAcc，不重复当 Trace 文本 */
      trace: /准确性|准确度/
    };
    const sample = rows || state.rawRows || [];
    const maxLenOf = (h) => {
      const vals = sample.slice(0, 30).map((r) => String(r[h] == null ? '' : r[h]).length);
      return vals.length ? Math.max.apply(null, vals) : 0;
    };
    FIELD_DEFS.forEach((f) => {
      const blocked = (h) => !!(BLOCK[f.key] && BLOCK[f.key].test(String(h)))
        || (f.key === 'transcript' && TRANSCRIPT_BLOCK.test(String(h)));
      let found = '';
      for (const c of f.cands) {
        const cc = norm(c);
        const hit = headers.find((h) => norm(h) === cc && !blocked(h));
        if (hit) { found = hit; break; }
      }
      if (!found) {
        for (const c of f.cands) {
          const cc = norm(c);
          const hit = headers.find((h) => norm(h).indexOf(cc) >= 0 && !blocked(h));
          if (hit) { found = hit; break; }
        }
      }
      m[f.key] = found || '';
    });
    /* 正文列过一道长度校验：命中列名但内容都是短数字/短标签的，不算正文。
       用「最长值」而不是平均值 —— 用户提问本来就短（十几字很常见），
       用平均值会把正常的用户列判死，再被 llm_content 这类长文本抢走。 */
    if (m.transcript && maxLenOf(m.transcript) < TRANSCRIPT_MIN_LEN) m.transcript = '';
    if (!m.transcript) {
      // 猜测：最长文本列（跳过 JSON 大字段，如 llm_result / trace）
      let best = '', bestLen = 0;
      headers.forEach((h) => {
        if (TRANSCRIPT_BLOCK.test(String(h))) return;
        if (looksJsonCol(h, sample)) return;
        const len = maxLenOf(h);
        if (len > bestLen) { bestLen = len; best = h; }
      });
      if (bestLen > 80) m.transcript = best;
    }
    /* 有「用户列 + AI 列」时，正文列优先指向用户列：
       这样「一行一轮」的表才会走双列拼接，拼出带「用户：/AI：」的多轮对话；
       否则正文会落在 llm_content（只有模型回复）上，用户问题被填成模型回复。 */
    const uKey = headers[guessUserPos(headers)] || '';
    const aKey = headers[guessAiPos(headers)] || '';
    const pairOk = !!(uKey && aKey && uKey !== aKey && maxLenOf(uKey) >= 4);
    if (pairOk && (!m.transcript || !FULL_TK_RE.test(m.transcript))) {
      m.transcript = uKey;
    }
    /* 没有独立的「用户问题」列时，用用户列当首轮 query（下游还会再截到第一句用户发言） */
    if (!m.question && uKey && uKey !== m.transcript) m.question = uKey;
    /* 兜底约束：「用户问题」不得指向对话正文列——否则明细页一列塞满整段对话 */
    if (m.question && m.question === m.transcript) m.question = '';
    return m;
  }

  /* ============ 多批次持久化（IndexedDB） ============
   * 每批独立保存「原始数据 + 映射 + 评测结果 + 体系版本」，刷新/导入新数据都不会覆盖历史批次。
   * 用 IndexedDB 而不是 localStorage：全量对话记录体积大，localStorage 5MB 上限装不下几批。 */
  /* 存储后端：优先 IndexedDB（容量大）；file:// 下 Chrome 会静默阻止 IndexedDB（open 永不回调），
     检测到超时就回退 localStorage，并做容量保护 + 提示改用 http 打开。 */
  const BatchStore = (() => {
    const NAME = 'ecareer_eval_db', VER = 1, STORE = 'batches';
    const LS_INDEX = 'ecareer_batch_index';
    const LS_PREFIX = 'ecareer_batch_';
    let backend = null;
    let dbp = null;

    function openIdb() {
      if (dbp) return dbp;
      dbp = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('无 IndexedDB')); return; }
        let req;
        try { req = indexedDB.open(NAME, VER); } catch (e) { reject(e); return; }
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
        req.onblocked = () => reject(new Error('IndexedDB 被阻止'));
      });
      return dbp;
    }

    async function init() {
      if (backend) return backend;
      try {
        await Promise.race([
          openIdb(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('IndexedDB 超时（file:// 下不可用）')), 1500))
        ]);
        backend = 'idb';
      } catch (e) {
        backend = 'ls';
      }
      return backend;
    }

    const lsIndex = () => { try { return JSON.parse(store.get(LS_INDEX) || '[]'); } catch (e) { return []; } };
    const lsSetIndex = (arr) => store.set(LS_INDEX, JSON.stringify(arr));
    const lsGet = (id) => { try { return JSON.parse(store.get(LS_PREFIX + id) || 'null'); } catch (e) { return null; } };

    async function idbTx(mode, fn) {
      const db = await openIdb();
      return new Promise((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        let out;
        try { out = fn(t.objectStore(STORE)); } catch (e) { reject(e); return; }
        t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    }

    return {
      get backend() { return backend; },
      init,
      async list() {
        const b = await init();
        if (b === 'idb') return (await idbTx('readonly', (s) => s.getAll())) || [];
        const ids = lsIndex();
        return ids.map(lsGet).filter(Boolean);
      },
      async put(batch) {
        const b = await init();
        if (b === 'idb') return idbTx('readwrite', (s) => s.put(batch));
        /* localStorage：单批超 2.2MB 会撑爆配额，直接给出可执行建议 */
        const payload = JSON.stringify(batch);
        if (payload.length > 2.2 * 1024 * 1024) {
          throw new Error('该批数据约 ' + (payload.length / 1048576).toFixed(1) + 'MB，超过本地存储上限。请改用本地 http 服务打开（python -m http.server）或导出批次文件归档');
        }
        try {
          store.set(LS_PREFIX + batch.id, payload);
        } catch (e) {
          throw new Error('本地存储已满（' + (e && e.name || 'QuotaExceeded') + '）。请删除旧批次，或改用 http 服务打开以获得更大容量');
        }
        const idx = lsIndex();
        if (idx.indexOf(batch.id) < 0) { idx.push(batch.id); lsSetIndex(idx); }
        return true;
      },
      async del(id) {
        const b = await init();
        if (b === 'idb') return idbTx('readwrite', (s) => s.delete(id));
        store.del(LS_PREFIX + id);
        lsSetIndex(lsIndex().filter((x) => x !== id));
        return true;
      },
      async clear() {
        const b = await init();
        if (b === 'idb') return idbTx('readwrite', (s) => s.clear());
        lsIndex().forEach((id) => store.del(LS_PREFIX + id));
        store.set(LS_INDEX, '[]');
        return true;
      }
    };
  })();

  const BATCH_KEY = 'ecareer_eval_current_batch';
  const state_batch = { id: '', name: '', dirty: false, saving: false, list: [] };

  function newBatchId() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return 'B' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + Math.random().toString(36).slice(2, 6);
  }

  function batchStats() {
    const ok = okResults();
    const avg = ok.length ? ok.reduce((a, r) => a + r.final, 0) / ok.length : 0;
    return { count: state.rawRows.length, evaluated: ok.length, avg: Math.round(avg * 100) / 100, veto: ok.filter((r) => r.veto).length };
  }

  function snapshotBatch() {
    const s = batchStats();
    return {
      id: state_batch.id,
      name: ($('#batchName') && $('#batchName').value.trim()) || state_batch.name || ('批次 ' + new Date().toLocaleString('zh-CN', { hour12: false })),
      createdAt: state_batch.createdAt || Date.now(),
      updatedAt: Date.now(),
      headers: state.headers,
      rawRows: state.rawRows,
      mapping: state.mapping,
      results: state.results,
      importMeta: state.importMeta,
      preProfile: state.preProfile !== false,
      defects: state.defects,
      rubricVersion: E.getRubric().version,
      rubricStamp: E.rubricStamp(),
      stats: s
    };
  }

  let saveTimer = null;
  function scheduleBatchSave(reason) {
    if (!state.headers.length) return;
    state_batch.dirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveBatch(reason), 700);
  }

  async function saveBatch(reason) {
    if (!state.headers.length) { toast('还没有可保存的数据'); return; }
    if (!state_batch.id) state_batch.id = newBatchId();
    const b = snapshotBatch();
    state_batch.name = b.name;
    state_batch.createdAt = b.createdAt;
    try {
      await BatchStore.put(b);
      state_batch.dirty = false;
      store.set(BATCH_KEY, b.id);
      await refreshBatchList(b.id);
      setBatchHint('已保存 · ' + (b.stats.count) + ' 条（评测 ' + b.stats.evaluated + ' 条）· ' + new Date(b.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }));
      if (reason) toast(reason);
    } catch (e) {
      toast('批次保存失败：' + e.message);
    }
  }

  function setBatchHint(txt) {
    const h = $('#batchHint'); if (h) h.textContent = txt || '';
  }

  async function refreshBatchList(selectId) {
    let list = [];
    try { list = await BatchStore.list(); } catch (e) { setBatchHint('批次存储不可用：' + e.message); return; }
    /* 清理空壳批次（没数据也没评测结果），避免历史列表里堆无意义记录 */
    const empties = list.filter((b) => (!b.rawRows || !b.rawRows.length) && (!b.results || !b.results.length) && b.id !== state_batch.id);
    for (const e of empties) { try { await BatchStore.del(e.id); } catch (_) {} }
    if (empties.length) list = list.filter((b) => empties.every((e) => e.id !== b.id));
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    state_batch.list = list;
    const sel = $('#batchSelect'); if (!sel) return;
    const cur = selectId || state_batch.id;
    sel.innerHTML = list.length
      ? list.map((b) => `<option value="${b.id}"${b.id === cur ? ' selected' : ''}>${esc((b.name || b.id) + ' · ' + (b.stats && b.stats.count || 0) + ' 条 · ' + new Date(b.updatedAt || b.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }))}</option>`).join('')
      : '<option value="">（暂无历史批次）</option>';
    const total = list.reduce((a, b) => a + ((b.stats && b.stats.count) || 0), 0);
    if (list.length) setBatchHint('本地共 ' + list.length + ' 个批次 · ' + total + ' 条数据');
  }

  async function loadBatch(id) {
    if (!id) return;
    let list = state_batch.list;
    if (!list.length) { try { list = await BatchStore.list(); } catch (e) { toast('读取批次失败：' + e.message); return; } }
    const b = list.find((x) => x.id === id);
    if (!b) return;
    state.headers = b.headers || [];
    state.rawRows = b.rawRows || [];
    state.mapping = b.mapping || autoMap(state.headers);
    state.results = b.results || [];
    state.importMeta = b.importMeta || null;
    state.defects = b.defects || null;
    state.selectedId = null;
    if (typeof b.preProfile === 'boolean') setPreProfile(b.preProfile);
    state_batch.id = b.id;
    state_batch.name = b.name;
    state_batch.createdAt = b.createdAt;
    state_batch.dirty = false;

    const bn = $('#batchName'); if (bn) bn.value = b.name || '';
    renderMapping();
    renderSessionPanel();
    $('#btnRun').disabled = !state.mapping.transcript;
    $('#btnExport').disabled = !state.results.some((r) => r.ok);
    const bxs2 = $('#btnExportSessions'); if (bxs2) bxs2.disabled = !state.results.some((r) => r.ok);
    $('#parseHint').textContent = state.headers.length
      ? ('已载入 ' + state.rawRows.length + ' 条 × ' + state.headers.length + ' 列'
        + (state.importMeta && state.importMeta.stats ? sessionHint(state.importMeta.stats) : ''))
      : '';
    renderTable(); renderDashboard(); renderReview(); updateTabBadges(); updateVerChip();
    if (state.results.length) $('#tableEmpty').style.display = 'none';
    setBatchHint('已切换到「' + (b.name || b.id) + '」· 评测 ' + ((b.stats && b.stats.evaluated) || 0) + ' 条 · 体系 v' + (b.rubricVersion || '-'));
    switchView('detail');
  }

  /* 「数据已含画像采集」声明：默认开启，切换后立即重评当前批次 */
  function setPreProfile(on) {
    state.preProfile = !!on;
    store.set('ecareer_eval_preprofile', on ? '1' : '0');
    const chk = $('#chkPreProfile'); if (chk) chk.checked = !!on;
    const bar = $('#preProfileBar'); if (bar) bar.classList.toggle('on', !!on);
    const hint = $('#preProfileHint');
    if (hint) {
      hint.textContent = on
        ? '已声明：画像来自档案/表单，不判「提前输出规划」；画像维度按 3 分基准，仅当规划未结合画像因素才降为 2'
        : '未声明：按对话文本判定画像采集过程（可能出现「提前输出规划」）';
    }
  }

  function initBatchUI() {
    const abBtn = $('#btnAccBatch');
    if (abBtn) abBtn.addEventListener('click', () => {
      if (abBtn.dataset.running === '1') {
        state.accBatchStop = true;
        abBtn.dataset.running = '';
        toast('已请求停止，当前这条跑完就停');
        return;
      }
      abBtn.dataset.running = '1';
      recheckAccuracyBatch().finally(() => { abBtn.dataset.running = ''; });
    });

    const ceBtn = $('#btnCorrExport');
    if (ceBtn) ceBtn.addEventListener('click', () => {
      const txt = window.ECCorrections ? window.ECCorrections.exportJSON() : '[]';
      const blob = new Blob([txt], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '纠偏样本库_' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      toast('已导出纠偏样本');
    });
    const ccBtn = $('#btnCorrClear');
    if (ccBtn) ccBtn.addEventListener('click', () => {
      const n = window.ECCorrections ? window.ECCorrections.all().length : 0;
      if (!n) { toast('纠偏样本库本来就是空的'); return; }
      if (!window.confirm('清空全部 ' + n + ' 条纠偏样本？AI 复评将不再参考任何人工修改记录（金标准库不受影响）。')) return;
      window.ECCorrections.clear();
      renderCorrPanel();
      toast('已清空纠偏样本库');
    });

    const rsBtn = $('#btnRecountStability');
    if (rsBtn) rsBtn.addEventListener('click', recountStability);
    const cnBtn = $('#btnCleanNotes');
    if (cnBtn) cnBtn.addEventListener('click', () => {
      if (!window.confirm('清理内容与对话原文重合的「维度人工备注」？\n\n这些内容不是人工判断，通常是导入或旧版本误带入。清理后原值仍保留在复核留痕里。')) return;
      cleanSuspectNotes();
    });

    const preChk = $('#chkPreProfile');
    if (preChk) {
      preChk.addEventListener('change', () => {
        setPreProfile(preChk.checked);
        if (state.results.length) {
          toast('已切换画像采集声明，正在按新口径重评当前批次');
          runEvaluation();
        } else {
          toast(preChk.checked ? '已声明画像已采集，评测时不再判提前输出规划' : '已取消声明，将按对话文本判定');
        }
      });
    }
    setPreProfile(state.preProfile !== false);

    const sel = $('#batchSelect');
    if (sel) {
      sel.addEventListener('change', async () => {
        if (state_batch.dirty) await saveBatch();
        await loadBatch(sel.value);
      });
    }
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };

    on('#btnBatchSave', 'click', async () => { await saveBatch('已保存本批次'); });

    on('#btnBatchNew', 'click', async () => {
      if (state_batch.dirty) await saveBatch();
      state_batch.id = newBatchId();
      state_batch.name = '批次 ' + new Date().toLocaleString('zh-CN', { hour12: false });
      state_batch.createdAt = Date.now();
      state_batch.dirty = false;
      state.headers = []; state.rawRows = []; state.results = []; state.mapping = {}; state.selectedId = null;
      const bn = $('#batchName'); if (bn) bn.value = state_batch.name;
      renderMapping(); renderTable(); renderDashboard(); renderReview(); updateTabBadges();
      $('#parseHint').textContent = ''; $('#btnExport').disabled = true; $('#btnRun').disabled = true;
      await refreshBatchList('');
      setBatchHint('已新建空白批次，导入数据后会自动归入该批次');
      switchView('import');
      toast('已新建批次：' + state_batch.name);
    });

    on('#btnBatchDel', 'click', async () => {
      if (!state_batch.id) { toast('当前没有选中批次'); return; }
      const nm = state_batch.name || state_batch.id;
      if (!confirm('删除批次「' + nm + '」？该批数据与评测结果会一并删除，不可恢复。')) return;
      try {
        await BatchStore.del(state_batch.id);
      } catch (e) { toast('删除失败：' + e.message); return; }
      state_batch.id = ''; state_batch.name = ''; state_batch.dirty = false;
      const bn = $('#batchName'); if (bn) bn.value = '';
      await refreshBatchList('');
      // 有更新的批次就顺手载入最近一批，避免界面空着
      if (state_batch.list.length) await loadBatch(state_batch.list[0].id);
      toast('已删除批次「' + nm + '」');
    });

    on('#btnBatchExport', 'click', async () => {
      if (!state.results.some((r) => r.ok)) { toast('当前批次还没有评测结果'); return; }
      exportResults();
    });
    on('#btnBatchArchive', 'click', () => exportBatchFile());
    on('#btnShareSnap', 'click', () => exportShareSnapshot());
    on('#batchFile', 'change', (e) => { const f = e.target.files[0]; if (f) importBatchFile(f); e.target.value = ''; });

    const bn2 = $('#batchName');
    if (bn2) bn2.addEventListener('input', () => { state_batch.name = bn2.value.trim(); state_batch.dirty = true; });
  }

  function exportBatchFile() {
    if (!state.headers.length) { toast('当前没有可导出的批次'); return; }
    const b = snapshotBatch();
    const blob = new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'e生涯_批次_' + (b.name || b.id).replace(/[\/:*?"<>|\s]+/g, '_') + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    toast('已导出批次文件（可长期归档，换机也能导入）');
  }

  /* ---------- 分享快照：把批次数据发到站点，别人打开链接即可看到 ---------- */

  const SHARE_APPLIED_KEY = 'ecareer_share_applied';
  const SHARE_PATHS = ['data/share-snapshot.json', 'share-snapshot.json'];

  async function exportShareSnapshot() {
    try {
      const list = await BatchStore.list();
      if (!list.length) { toast('当前没有可分享的批次'); return; }
      /* 只保留必要字段，去掉体积大且无用的运行时信息 */
      const batches = list.map((b) => ({
        id: b.id,
        name: b.name,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
        headers: b.headers,
        rawRows: b.rawRows,
        mapping: b.mapping,
        results: b.results,
        importMeta: b.importMeta,
        preProfile: b.preProfile,
        defects: b.defects,
        rubricVersion: b.rubricVersion,
        rubricStamp: b.rubricStamp,
        stats: b.stats
      }));
      const pack = {
        kind: 'ecareer-share',
        version: 1,
        exportedAt: new Date().toISOString(),
        by: (state.operator || ''),
        batches
      };
      const txt = JSON.stringify(pack);
      const mb = (txt.length / 1048576).toFixed(2);
      const blob = new Blob([txt], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'share-snapshot.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      toast('已生成分享快照（' + batches.length + ' 个批次 · 约 ' + mb + 'MB）。上传到站点的 data/ 目录后，其他人打开链接即可看到');
    } catch (e) {
      toast('生成分享快照失败：' + e.message);
    }
  }

  async function fetchShareSnapshot() {
    /* 依次尝试 data/ 与根目录；file:// 下 fetch 会失败，静默跳过 */
    for (const p of SHARE_PATHS) {
      try {
        const r = await fetch(p, { cache: 'no-store' });
        if (!r.ok) continue;
        const pack = await r.json();
        if (pack && pack.kind === 'ecareer-share' && Array.isArray(pack.batches)) return pack;
      } catch (e) { /* 试下一个 */ }
    }
    return null;
  }

  async function applyShareSnapshot(pack) {
    if (!pack || !pack.batches || !pack.batches.length) return null;
    /* 移除上一版分享批次（只动分享来的，不碰用户自己的工作批次） */
    try {
      const old = await BatchStore.list();
      for (const b of old) {
        if (b && b.shared) await BatchStore.del(b.id);
      }
    } catch (e) { /* 忽略 */ }
    for (const b of pack.batches) {
      b.id = b.id || newBatchId();
      b.shared = true;
      b.sharedAt = pack.exportedAt || '';
      b.sharedBy = pack.by || '';
      try { await BatchStore.put(b); } catch (e) { console.warn('分享批次写入失败', e); }
    }
    store.set(SHARE_APPLIED_KEY, pack.exportedAt || new Date().toISOString());
    await refreshBatchList();
    return pack.batches[0].id;
  }

  /* 启动后异步检查云端分享快照：远端有更新才载入，避免重复拉取与覆盖 */
  async function autoLoadShareSnapshot() {
    const pack = await fetchShareSnapshot();
    if (!pack) return;
    const applied = store.get(SHARE_APPLIED_KEY) || '';
    const hasOwn = (await BatchStore.list()).some((b) => b && !b.shared);
    if (pack.exportedAt && applied && pack.exportedAt <= applied) {
      if (!state.headers.length && !hasOwn) await openLatestShared();
      return;
    }
    const firstId = await applyShareSnapshot(pack);
    const be = BatchStore.backend === 'idb' ? 'IndexedDB' : 'localStorage（容量有限）';
    if (firstId) {
      const hasOwn2 = (await BatchStore.list()).some((b) => b && !b.shared);
      if (!hasOwn2) {
        await loadBatch(firstId);
        setBatchHint('已载入分享数据（' + pack.batches.length + ' 个批次 · 分享于 ' + (pack.exportedAt || '') + '）· 存储：' + be);
        toast('已载入分享数据：' + pack.batches.length + ' 个批次，可直接查看看板与明细');
      } else {
        setBatchHint('分享数据已更新（' + pack.batches.length + ' 个批次），可在批次下拉里切换 · 存储：' + be);
      }
    }
  }

  async function openLatestShared() {
    const arr = (await BatchStore.list()).filter((b) => b && b.shared);
    if (!arr.length) return false;
    const be = BatchStore.backend === 'idb' ? 'IndexedDB' : 'localStorage（容量有限）';
    await loadBatch(arr[0].id);
    setBatchHint('已载入分享数据（' + arr.length + ' 个批次）· 存储：' + be);
    return true;
  }

  function importBatchFile(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const b = JSON.parse(reader.result);
        /* 分享快照：一次导入多个批次（别人发给你的 share-snapshot.json） */
        if (b && b.kind === 'ecareer-share' && Array.isArray(b.batches)) {
          let n = 0;
          for (const x of b.batches) {
            if (!x || !Array.isArray(x.rawRows)) continue;
            x.id = x.id || newBatchId();
            x.shared = true;
            x.sharedAt = b.exportedAt || '';
            x.sharedBy = b.by || '';
            await BatchStore.put(x);
            n++;
          }
          if (!n) throw new Error('分享快照里没有可用批次');
          store.set(SHARE_APPLIED_KEY, b.exportedAt || new Date().toISOString());
          await refreshBatchList(b.batches[0].id);
          await loadBatch(b.batches[0].id);
          const be2 = BatchStore.backend === 'idb' ? 'IndexedDB' : 'localStorage（容量有限）';
          setBatchHint('已导入分享数据（' + n + ' 个批次 · 分享于 ' + (b.exportedAt || '') + '）· 存储：' + be2);
          toast('已导入分享数据：' + n + ' 个批次');
          return;
        }
        if (!b || !Array.isArray(b.rawRows)) throw new Error('不是有效的批次文件');
        b.id = b.id || newBatchId();
        b.updatedAt = Date.now();
        await BatchStore.put(b);
        await refreshBatchList(b.id);
        await loadBatch(b.id);
        toast('已导入批次「' + (b.name || b.id) + '」');
      } catch (e) { toast('批次导入失败：' + e.message); }
    };
    reader.readAsText(file, 'UTF-8');
  }

  async function bootBatches() {
    initBatchUI();
    try {
      await refreshBatchList();
      const last = store.get(BATCH_KEY);
      const be = BatchStore.backend === 'idb' ? 'IndexedDB' : 'localStorage（容量有限）';
      state_batch.backend = be;
      const target = (state_batch.list.find((b) => b.id === last) || state_batch.list[0]);
      if (target) {
        await loadBatch(target.id);
        setBatchHint('已恢复上次批次「' + (target.name || target.id) + '」· 共 ' + state_batch.list.length + ' 个历史批次 · 存储：' + be);
      } else {
        state_batch.id = newBatchId();
        state_batch.name = '批次 ' + new Date().toLocaleString('zh-CN', { hour12: false });
        state_batch.createdAt = Date.now();
        const bn = $('#batchName'); if (bn) bn.value = state_batch.name;
        setBatchHint('还没有历史批次，导入数据后会自动保存 · 存储：' + be);
      }
      /* 启动后异步检查站点上是否有更新的分享快照（不阻塞首屏） */
      setTimeout(() => { autoLoadShareSnapshot().catch(() => {}); }, 1500);
    } catch (e) {
      setBatchHint('批次存储不可用（' + e.message + '），本次数据仅保存在内存');
    }
  }

  function setData(headers, rows, mappingOverride, meta) {
    /* 关键顺序：先判断「当前批次是否已经有内容」，再写入新数据。
       若已有内容，先把旧内容归档成独立批次，然后另开新批次 —— 保证新数据不覆盖上一批。 */
    const hasOld = state.rawRows.length > 0 || state.results.length > 0;
    if (hasOld) {
      const prevId = state_batch.id || newBatchId();
      const prevName = state_batch.name || ('批次 ' + new Date(state_batch.createdAt || Date.now()).toLocaleString('zh-CN', { hour12: false }));
      BatchStore.put({
        id: prevId,
        name: prevName,
        createdAt: state_batch.createdAt || Date.now(),
        updatedAt: Date.now(),
        headers: state.headers,
        rawRows: state.rawRows,
        mapping: state.mapping,
        results: state.results,
        preProfile: state.preProfile !== false,
        defects: state.defects,
        rubricVersion: E.getRubric().version,
        rubricStamp: E.rubricStamp(),
        stats: batchStats()
      }).then(() => refreshBatchList(prevId)).catch(() => {});
      state_batch.id = newBatchId();
      state_batch.name = '';
      state_batch.createdAt = Date.now();
      const bnOld = $('#batchName'); if (bnOld) bnOld.value = '';
    }
    if (!state_batch.id) { state_batch.id = newBatchId(); state_batch.createdAt = Date.now(); }

    state.headers = headers;
    state.rawRows = rows;
    state.mapping = mappingOverride || autoMap(headers);
    state.importMeta = meta || null;
    state.results = [];
    state.selectedId = null;
    state.noteDraft = '';
    state.defects = null;   /* 换了数据，缺陷总结按新结果重新归纳 */

    const bn = $('#batchName');
    if (bn && !bn.value.trim()) {
      state_batch.name = '批次 ' + new Date().toLocaleString('zh-CN', { hour12: false });
      bn.value = state_batch.name;
    }
    renderMapping();
    $('#btnRun').disabled = !state.mapping.transcript;
    $('#tableBody').innerHTML = '';
    $('#tableEmpty').style.display = '';
    $('#btnExport').disabled = true;
    $('#parseHint').textContent = '已载入 ' + rows.length + ' 条 × ' + headers.length + ' 列'
      + (meta && meta.stats ? sessionHint(meta.stats) : '');
    renderSessionPanel();
    updateTabBadges();
    renderReview();
    updateVerChip();
    /* 延时保存：若用户导入后立刻评测，等评测结果出来再落盘，避免留下「评测 0 条」的半成品批次 */
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveBatch(), 2600);
    toast('已载入 ' + rows.length + ' 条数据');
  }

  /* ============ 会话归并结果面板 ============ */
  function renderSessionPanel() {
    const box = $('#sessionPanel');
    if (!box) return;
    const st = state.importMeta && state.importMeta.stats;
    if (!st || !state.rawRows.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
    box.style.display = '';

    const byTxt = (window.ECSession && window.ECSession.BY_LABEL || { highlight: '首行高亮', key: '关键列非空', none: '未分组' })[st.by] || '—';
    const grouped = st.sessions < st.rows;
    const tone = grouped ? ((st.by === 'highlight' || st.by === 'sid') ? 'ok' : 'warn') : 'flat';
    const chips = [
      ['会话数', st.sessions],
      ['源数据行', st.rows],
      ['多轮会话', st.multi],
      ['最长', st.maxRows + ' 行']
    ].map(([k, v]) => `<span class="sess-chip">${esc(k)}<b>${esc(String(v))}</b></span>`).join('');

    let msg;
    if (st.mode === 'none') {
      msg = '已按「不分组」处理：一行一条评测。若这张表是一个 session 占多行，同一个会话会被拆成多条，建议改用自动识别。';
    } else if (grouped && st.by === 'highlight') {
      msg = '已按「首行高亮」把多行归并为一个会话：后续未高亮的行作为该会话的后续轮次拼进对话记录，其余列取首个非空值（首行为准）。';
    } else if (grouped && st.by === 'sid') {
      msg = '已按「' + esc(st.sidCol || '会话ID列') + '」把同一会话的多行归并为一个评测；'
        + (st.dual ? '对话正文由「' + esc(st.userCol) + '」与「' + esc(st.aiCol) + '」两列按用户/AI发言顺序拼接。' : '对话正文取该会话各行的对话列拼接。');
    } else if (grouped && st.by === 'round') {
      msg = '按「' + esc(st.roundCol || '轮次列') + '」回到 1 判定新会话起点，把各轮拼进同一个评测。';
    } else if (grouped && st.by === 'key') {
      msg = '未读到可用底色（可能是 CSV / 复制粘贴丢了格式），已改用「' + esc(st.keyCol || '关键列') + '」非空作为会话边界。';
    } else if (st.by === 'none' && st.rows > 1) {
      msg = '未识别到多轮结构，按一行一条评测。若这张表确实是「一个 session 占多行、首行高亮」，请在上方切换识别方式后点「重新归并」。';
    } else {
      msg = '每个会话正好占一行，无需归并。';
    }
    if (st.fallback) msg += ' 说明：' + st.fallback + '。';

    /* 对话列里是链接而不是正文 —— 这种表无法评测，必须明确提示（否则会静默出 0 分） */
    const tk = state.mapping && state.mapping.transcript;
    const urlN = tk ? state.rawRows.filter((r) => /^https?:\/\//i.test(String(r[tk] || '').trim())).length : 0;
    if (urlN) {
      msg += ' <b style="color:var(--red)">注意：' + urlN + ' 条记录的「' + esc(tk) + '」是链接而不是对话正文，'
        + '这些记录取不到轮次、无法评测。请先把对话内容导出为文本再导入。</b>';
    }

    box.className = 'sess-panel ' + tone;
    box.innerHTML = `
      <div class="sess-head">
        <span class="sess-title">会话识别</span>
        <span class="badge ${tone === 'ok' ? 'green' : tone === 'warn' ? 'amber' : 'gray'}">${esc(byTxt)}</span>
        <div class="sess-chips">${chips}</div>
      </div>
      <div class="sess-msg">${msg}</div>`;
  }

  /* ============ 映射面板 ============ */
  function renderMapping() {
    if (!state.headers.length) {
      $('#mapGrid').innerHTML = '<div class="empty" style="grid-column:1/-1;padding:24px 0"><h4>尚未导入数据</h4><p>导入后此处显示列映射配置</p></div>';
      return;
    }
    $('#mapGrid').innerHTML = FIELD_DEFS.map((f) => {
      const opts = ['<option value="">— 未映射 —</option>'].concat(
        state.headers.map((h) => `<option value="${esc(h)}"${state.mapping[f.key] === h ? ' selected' : ''}>${esc(h)}</option>`)
      ).join('');
      return `<div class="map-field">
        <label>${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label>
        <select data-map="${f.key}">${opts}</select>
      </div>`;
    }).join('');
    $$('#mapGrid select').forEach((s) => {
      s.addEventListener('change', () => {
        state.mapping[s.dataset.map] = s.value;
        $('#btnRun').disabled = !state.mapping.transcript;
        $('#runHint').textContent = state.mapping.transcript ? ('就绪：' + state.rawRows.length + ' 条待评测') : '需先映射「对话记录」列';
      });
    });
    $('#runHint').textContent = state.mapping.transcript ? ('就绪：' + state.rawRows.length + ' 条待评测') : '需先映射「对话记录」列';
  }

  /* 「用户问题」只放首轮提问：来源单元格可能是整段对话（用户：…AI：…用户：…），
     这里截到第一句用户发言为止，避免把模型回复 / 后续轮次也塞进这一列。 */
  const Q_MARK_RE = /(^|[\n\r。！？!?；;，,\s])\s*[\[【(（]?\s*(用户|家长|学生|提问|咨询者|家长提问|user|human|AI|助手|小e|小E|系统|assistant|bot|模型|agent|Q\d+|A\d+)\s*[\]】)）]?\s*[:：]\s*/gi;
  function firstUserOnly(text) {
    const t = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
    if (!t) return '';
    const marks = [];
    Q_MARK_RE.lastIndex = 0;
    let mm;
    while ((mm = Q_MARK_RE.exec(t))) {
      marks.push({ idx: mm.index + mm[1].length, end: Q_MARK_RE.lastIndex, role: mm[2] });
      if (marks.length > 200) break;
    }
    if (!marks.length) return t;                       /* 没有发言标记 → 本身就是一句话 */
    const isUser = (r) => /^(用户|家长|学生|提问|咨询者|家长提问|user|human|Q\d+)$/i.test(r);
    const ui = marks.findIndex((x) => isUser(x.role));
    if (ui < 0) return t;                              /* 没有用户标记 → 不动，交给引擎兜底 */
    const body = t.slice(marks[ui].end, marks[ui + 1] ? marks[ui + 1].idx : t.length).trim();
    return body || t;
  }

  /* ============ 执行评测 ============ */
  /**
   * 金标准基准库（golden-v21，90 条 ≈320KB）按需加载。
   * 首屏不拉它——它只在「评测」和「评测标准页」时才需要，
   * 线上网络慢时同步加载会把整个页面拖住（这就是"一直加载"的另一半原因）。
   */
  let goldenLoading = null;
  function loadGoldenV21(timeoutMs) {
    if (window.ECGOLDEN_V21) return Promise.resolve(true);
    if (goldenLoading) return goldenLoading;
    goldenLoading = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = (typeof window.__GOLDEN_V21_DATA === 'string' && window.__GOLDEN_V21_DATA)
        ? window.__GOLDEN_V21_DATA
        : 'assets/golden-v21.js?v=20261210c';
      script.async = true;
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (!ok) goldenLoading = null;
        else {
          try {
            if (window.ECGoldenStore && window.ECGoldenStore.refreshExtraCases) {
              window.ECGoldenStore.refreshExtraCases();
            }
          } catch (e) { /* 刷新失败不影响主流程 */ }
        }
        resolve(ok);
      };
      script.onload = () => finish(!!window.ECGOLDEN_V21);
      script.onerror = () => finish(false);
      setTimeout(() => finish(!!window.ECGOLDEN_V21), timeoutMs || 45000);
      document.head.appendChild(script);
    });
    return goldenLoading;
  }

  async function runEvaluation() {
    const m = state.mapping;
    if (!m.transcript) { toast('请先映射「对话记录」列'); return; }
    /* 评测要用金标准做先例注入，这里确保已加载（首屏不再拉） */
    if (!window.ECGOLDEN_V21) await loadGoldenV21(45000);
    const total = state.rawRows.length;
    $('#progressWrap').style.display = '';
    $('#btnRun').disabled = true;

    /* 重新评测会重建 results：先把「已废弃」的会话记下来，评测后按同样标识还原，
       否则脏数据一重评就又回到看板里了。 */
    const exclKeyOf = (r) => {
      if (!r || !r.ok) return '';
      const sid = r._raw && r._raw.__session && r._raw.__session.sid;
      if (sid) return 'S:' + sid;
      const q = String(resolveQuestion(r) || '').trim().slice(0, 30);
      return 'Q:' + String(r.scene || '') + '|' + q;
    };
    const prevExcluded = {};
    state.results.forEach((r) => { if (r.ok && r.excluded) { const k = exclKeyOf(r); if (k) prevExcluded[k] = r; } });

    state.results = [];
    /* 重新评测后缺陷总结按新结果重算；用户已手工改过的先保留，只标记「数据已变化」 */
    if (!state.defects || !state.defects.edited) state.defects = null;
    else state.defects.stale = true;
    await new Promise((resolve) => {
      let i = 0;
      const chunk = Math.max(1, Math.ceil(total / 40));
      /* 「路由准确性 / Skill 调度准确性」列：列存在但单元格为空 → 明确给「无法判断」，
         不能因为「有 Trace」就默认算准确（否则路径准确率会虚高）。 */
      const accCell = (raw, key) => {
        if (!m[key]) return '';
        const v = String(raw[m[key]] == null ? '' : raw[m[key]]).trim();
        return v || '无法判断';
      };
      function step() {
        const end = Math.min(total, i + chunk);
        for (; i < end; i++) {
          const raw = state.rawRows[i];
          const input = {
            id: 'R' + String(i + 1).padStart(3, '0'),
            scene: m.scene ? raw[m.scene] : '',
            /* 「用户问题」只取首轮提问：双列拼对话的会话在 __question 里；
               其余情况从用户列 / 问题列取值，并截到第一句用户发言 */
            question: firstUserOnly(raw.__question != null ? raw.__question : (m.question ? raw[m.question] : '')),
            transcript: raw[m.transcript] || '',
            expert: m.expert ? raw[m.expert] : '',
            skill: m.skill ? raw[m.skill] : '',
            trace: m.trace ? raw[m.trace] : '',
            routeAcc: accCell(raw, 'routeAcc'),
            skillAcc: accCell(raw, 'skillAcc'),
            turns: Array.isArray(raw.__turns) ? raw.__turns : undefined,
            profile: raw.__profile || undefined,
            preProfile: state.preProfile !== false   /* 数据已含画像采集（档案/表单） */
          };
          let res;
          try { res = E.analyze(input); } catch (err) { res = { ok: false, error: '评测异常：' + err.message }; }
          res.id = input.id;
          res.scene = res.scene || input.scene || '未标注';
          res.preProfile = !!input.preProfile;
          res.session = raw.__session || null;
          res._raw = raw;
          state.results.push(res);
        }
        const pct = Math.round((i / total) * 100);
        $('#progressFill').style.width = pct + '%';
        $('#progressPct').textContent = pct + '%';
        $('#progressLabel').textContent = '规则预评中… ' + i + ' / ' + total;
        if (i < total) { setTimeout(safeStep, 0); return; }
        resolve();
      }
      /* 兜底：单条数据异常不能让整批评测静默卡死（原来是 Promise 永远不 resolve，
         界面上一直停在「评测中…」）。出错时保留已完成的结果并明确报出来。 */
      function safeStep() {
        try { step(); } catch (e) {
          const msg = (e && e.message) || String(e);
          const el = $('#progressLabel');
          if (el) el.textContent = '评测中断：' + msg + '（已完成 ' + state.results.length + ' 条）';
          console.error('[评测中断]', e);
          resolve();
        }
      }
      safeStep();
    });

    // 主评测：本地规则先出可解释预评分，再由大模型按当前体系做语义复评
    const okRows = okResults();
    const aiOn = state.ai && state.ai.auto !== false && state.ai.base && state.ai.key && state.ai.model;
    let aiRes = null;
    if (okRows.length && aiOn) {
      state.aiRun = null;
      renderAiChip(true);
      aiRes = await runAiBatch(state.ai, okRows);
    }
    const aiSuffix = !aiOn ? '（仅本地规则，未调用 AI）'
      : (aiRes && aiRes.fail ? '（AI 复评成功 ' + aiRes.ok + ' 条、失败 ' + aiRes.fail + ' 条，失败行保留规则分）' : '（含 AI 语义复评）');

    $('#progressLabel').textContent = '评测完成 ' + total + ' / ' + total + aiSuffix;
    $('#btnRun').disabled = false;
    $('#btnExport').disabled = false;
    const bxs = $('#btnExportSessions'); if (bxs) bxs.disabled = false;
    renderTable();
    renderDashboard();
    renderReview();
    updateTabBadges();
    updateVerChip();
    renderRules();
    renderAiChip();
    reportRunOutcome(aiOn, aiRes);
    /* 还原「已废弃」标记 */
    let restoredExcl = 0;
    state.results.forEach((r) => {
      if (!r.ok || r.excluded) return;
      const k = exclKeyOf(r);
      if (k && prevExcluded[k]) {
        r.excluded = true;
        r.excludedAt = prevExcluded[k].excludedAt;
        r.excludedBy = prevExcluded[k].excludedBy;
        restoredExcl++;
      }
    });

    switchView('dashboard');
    renderTable(); renderDashboard(); updateTabBadges(); updateVerChip();
    scheduleBatchSave();
    toast('评测完成：' + total + ' 条会话（体系 v' + E.getRubric().version + (aiOn && aiRes && aiRes.ok ? ' · AI 复评 ' + aiRes.ok + ' 条' : ' · 仅规则分') + '）');
  }

  /* ============ 过滤 ============ */
  function filtered() {
    const f = state.filters;
    return state.results.filter((r) => {
      if (!r.ok) return true;
      /* 废弃数据：默认隐藏；可切换「仅看废弃」「全部」 */
      const mode = f.excl || 'hide';
      if (mode === 'hide' && r.excluded) return false;
      if (mode === 'only' && !r.excluded) return false;
      if (f.q) {
        const hay = [r.scene, r.question, r.profileSummary, r.notes, r.evidence, r.expert, r.skillName].join(' ');
        if (hay.toLowerCase().indexOf(f.q.toLowerCase()) < 0) return false;
      }
      if (f.scene && r.scene !== f.scene) return false;
      if (f.veto === '1' && !r.veto) return false;
      if (f.veto === '0' && r.veto) return false;
      if (f.review === '1' && !r.review) return false;
      if (f.review === '0' && r.review) return false;
      if (f.score) {
        const s = Number(f.score);
        if (s === 3) { if (r.final !== 3) return false; }
        else if (s === 2.5) { if (!(r.final >= 2.5 && r.final < 3)) return false; }
        else if (s === 2) { if (!(r.final >= 2 && r.final < 2.5)) return false; }
        else if (s === 1) { if (!(r.final >= 1 && r.final < 2)) return false; }
        else if (s === 0) { if (!(r.final < 1)) return false; }
      }
      /* 六维度打分筛选：每个维度可选 3 / 2 / 1 / 0 / ≤1 分，多维度之间是「与」关系 */
      if (f.dims) {
        for (const k of Object.keys(f.dims)) {
          const want = f.dims[k];
          if (want === '' || want == null) continue;
          const v = r.dims[k] ? r.dims[k].score : null;
          if (v == null) return false;
          if (want === 'le1') { if (!(v <= 1)) return false; }
          else if (want === 'ge2') { if (!(v >= 2)) return false; }
          else if (v !== Number(want)) return false;
        }
      }
      return true;
    });
  }

  /* 维度筛选栏：一行六个维度，值变化即过滤 */
  function buildDimBar() {
    const host = $('#dimBar');
    if (!host) return;
    const dims = E.DIM_ORDER.map((k) => `
      <label class="dim-filter" title="按「${esc(E.DIM_LABEL[k])}」得分筛选">
        <span>${esc(E.NOTE_LABEL[k] || E.DIM_LABEL[k])}</span>
        <select class="filter-sel" data-dimfilter="${k}">
          <option value="">全部</option>
          <option value="3">3 分</option>
          <option value="2">2 分</option>
          <option value="1">1 分</option>
          <option value="0">0 分</option>
          <option value="le1">≤ 1 分</option>
          <option value="ge2">≥ 2 分</option>
        </select>
      </label>`).join('');
    host.innerHTML = `<span class="panel-desc" style="margin:0;font-weight:600">维度打分筛选</span>${dims}
      <button class="btn btn-sm btn-ghost" id="btnDimClear">清除维度筛选</button>
      <span class="panel-desc" id="dimFilterHint" style="margin-left:auto"></span>`;
    $$('#dimBar [data-dimfilter]').forEach((sel) => sel.addEventListener('change', () => {
      state.filters.dims[sel.dataset.dimfilter] = sel.value;
      const pill = sel.closest('.dim-filter');
      if (pill) pill.classList.toggle('on', !!sel.value);
      renderTable();
    }));
    const clr = $('#btnDimClear');
    if (clr) clr.addEventListener('click', () => {
      state.filters.dims = {};
      $$('#dimBar [data-dimfilter]').forEach((sel) => {
        sel.value = '';
        const pill = sel.closest('.dim-filter');
        if (pill) pill.classList.remove('on');
      });
      renderTable();
    });
    /* 恢复上次选择（同一会话内切换视图不丢） */
    $$('#dimBar [data-dimfilter]').forEach((sel) => {
      const v = state.filters.dims[sel.dataset.dimfilter];
      if (v) {
        sel.value = v;
        const pill = sel.closest('.dim-filter');
        if (pill) pill.classList.add('on');
      }
    });
  }

  function syncDimBar() {
    const hint = $('#dimFilterHint');
    if (!hint) return;
    const active = Object.keys(state.filters.dims || {}).filter((k) => state.filters.dims[k] !== '' && state.filters.dims[k] != null);
    hint.textContent = active.length
      ? active.map((k) => `${E.NOTE_LABEL[k] || k}=${state.filters.dims[k] === 'le1' ? '≤1' : state.filters.dims[k] === 'ge2' ? '≥2' : state.filters.dims[k]}`).join(' · ')
      : '';
  }

  function scoreClass(v) { return v >= 3 ? 's3' : v >= 2 ? 's2' : v >= 1 ? 's1' : 's0'; }

  /* ============ 明细表 ============ */
  /* 只按当前判据重算「稳定性」维度：
     用于修正规则误判（如把「用户追问」误判成遗忘上下文），
     其他维度、以及人工改过（dims.stability.manual）的行一律不动。 */
  function recountStability() {
    const ok = state.results.filter((r) => r.ok && r._raw);
    if (!ok.length) { toast('当前批次还没有评测结果'); return; }
    const m = state.mapping || {};
    let changed = 0, kept = 0;
    ok.forEach((r) => {
      const sd0 = r.dims && r.dims.stability;
      if (!sd0) return;
      /* 人工改过分数的行整体跳过；只改过备注的照常重算，但备注要保留下来 */
      if (sd0.manual) { kept++; return; }
      const keepNote = (typeof sd0.noteManual === 'string' && sd0.noteManual.trim()) ? sd0.noteManual : '';
      const raw = r._raw;
      const input = {
        id: r.id,
        scene: m.scene ? raw[m.scene] : '',
        question: raw.__question || (m.question ? raw[m.question] : ''),
        transcript: m.transcript ? raw[m.transcript] : '',
        expert: m.expert ? raw[m.expert] : '',
        skill: m.skill ? raw[m.skill] : '',
        trace: m.trace ? raw[m.trace] : '',
        turns: Array.isArray(raw.__turns) ? raw.__turns : undefined,
        profile: raw.__profile || undefined,
        preProfile: state.preProfile !== false
      };
      let re;
      try { re = E.analyze(input); } catch (e) { return; }
      if (!re.ok || !re.dims || !re.dims.stability) return;
      const before = r.dims.stability.score;
      const after = re.dims.stability.score;
      const beforeTags = (r.dims.stability.tags || []).join(',');
      const afterTags = (re.dims.stability.tags || []).join(',');
      if (before !== after || beforeTags !== afterTags) {
        E.logReview(r, {
          dim: 'stability', field: 'score', from: before, to: after,
          note: '按新判据重算稳定性：' + (re.dims.stability.reason || '') + (kept ? '' : '')
        });
        if (beforeTags !== afterTags) {
          E.logReview(r, {
            dim: 'stability', field: 'tag',
            from: beforeTags || '（无标签）', to: afterTags || '（无标签）',
            note: '稳定性标签按新判据更新'
          });
        }
        r.dims.stability = Object.assign({}, re.dims.stability);
        if (keepNote) r.dims.stability.noteManual = keepNote;
        E.recompute(r);
        changed++;
      }
    });
    renderTable(); renderDashboard(); renderReview(); updateTabBadges(); updateVerChip();
    if (typeof scheduleBatchSave === 'function') scheduleBatchSave();
    toast('稳定性重算完成：调整 ' + changed + ' 条'
      + (kept ? '；跳过 ' + kept + ' 条人工修改过的行' : ''));
  }

  /**
   * 废弃 / 恢复一条评测记录。
   * 废弃 = 保留原始数据与评测过程，只是不再计入看板统计与导出（适合不值得评测的脏数据）。
   * 所有统计口径统一走 okResults()，所以这里只需切换标记 + 重渲染。
   */
  function toggleExcluded(id) {
    const r = state.results.find((x) => x.id === id);
    if (!r) return;
    const next = !r.excluded;
    r.excluded = next;
    if (next) {
      r.excludedAt = new Date().toISOString();
      r.excludedBy = state.operator || '';
      E.logReview(r, { dim: '', field: 'include', from: '计入统计', to: '已废弃（不计入看板）', operator: state.operator, note: state.noteDraft || '' });
    } else {
      delete r.excludedAt;
      delete r.excludedBy;
      E.logReview(r, { dim: '', field: 'include', from: '已废弃', to: '恢复计入统计', operator: state.operator, note: state.noteDraft || '' });
    }
    r.edited = true;
    renderTable(); renderDashboard(); renderReview(); updateTabBadges(); updateVerChip();
    scheduleBatchSave();
    const active = okResults().length;
    const hideMode = (state.filters.excl || 'hide') === 'hide';
    toast(next
      ? ('已废弃该条（不计入统计），当前有效 ' + active + ' 条'
        + (hideMode ? '；已从列表隐藏，如需恢复请把筛选切到「仅看废弃」' : ''))
      : ('已恢复该条，当前有效 ' + active + ' 条'));
  }

  /**
   * 删除一条评测记录：同时移除它对应的原始数据行，
   * 否则「重新评测 / 重新归并」时这条会再冒出来。
   * 归并出来的会话（session.start/end）会整段移除。
   */
  function deleteResult(id) {
    const r = state.results.find((x) => x.id === id);
    if (!r) return;
    const q = resolveQuestion(r) || r.id;
    const sess = r.session;
    const tip = sess && sess.n > 1
      ? '该条由源表 ' + sess.start + '–' + sess.end + ' 行（' + sess.n + ' 轮）归并而成，删除会一并移除这些原始行。'
      : '删除后该条的原始数据也会移除，重新评测不会再出现。';
    if (!window.confirm('删除这条评测记录？\n\n「' + q.slice(0, 40) + '」\n' + tip)) return;

    /* 1) 移除结果 */
    state.results = state.results.filter((x) => x.id !== id);

    /* 2) 移除对应数据行：必须按**对象引用**定位。
       注意：归并后 state.rawRows 里存的是「会话对象」（一个会话一个元素），
       而 session.start/end 是**源表原始行号**，两者不是同一套编号——
       早先用行号过滤会删错行，导致「删了 A 却删掉 B，重新评测后 A 又回来」。 */
    const raw = r._raw;
    let removed = 0;
    if (raw) {
      const i = state.rawRows.indexOf(raw);
      if (i >= 0) { state.rawRows.splice(i, 1); removed = 1; }
    }
    /* 引用对不上时的兜底：按会话 id / 源行号范围找（罕见，防对象被克隆） */
    if (!removed && sess) {
      const k = state.rawRows.findIndex((row) => {
        const srow = row && row.__session;
        if (!srow) return false;
        if (sess.sid && srow.sid === sess.sid) return true;
        return srow.start === sess.start && srow.end === sess.end;
      });
      if (k >= 0) { state.rawRows.splice(k, 1); removed = 1; }
    }
    state.rowsChanged = true;

    if (state.selectedId === id) { state.selectedId = null; closeDrawer(); }
    if (!state.results.length) {
      $('#tableBody').innerHTML = '';
      $('#tableEmpty').style.display = '';
    }
    renderTable(); renderDashboard(); renderReview(); updateTabBadges(); updateVerChip();
    $('#parseHint').textContent = state.headers.length ? ('已载入 ' + state.rawRows.length + ' 行 × ' + state.headers.length + ' 列') : '';
    scheduleBatchSave();
    toast('已删除该条评测记录（剩余 ' + state.results.length + ' 条）');
  }

  /* 统一统计口径：可评测、且未被废弃的会话。
     废弃（excluded）用于剔除不值得评测的脏数据——原始数据保留，可随时恢复。 */
  const isActive = (r) => !!(r && r.ok && !r.excluded);
  const okResults = () => state.results.filter(isActive);

  function renderTable() {
    const list = filtered();
    const body = $('#tableBody');

    const scenes = [];
    state.results.forEach((r) => { if (r.ok && r.scene && scenes.indexOf(r.scene) < 0) scenes.push(r.scene); });
    const sel = $('#filterScene');
    const cur = sel.value;
    sel.innerHTML = '<option value="">全部场景</option>' + scenes.map((s) => `<option value="${esc(s)}"${cur === s ? ' selected' : ''}>${esc(s)}</option>`).join('');

    const exclAll = state.results.filter((r) => r.ok && r.excluded).length;
    const exclMode = state.filters.excl || 'hide';
    let countTxt = '';
    if (list.length) {
      countTxt = '显示 ' + list.length + ' / ' + state.results.length + ' 条';
      if (exclAll) {
        countTxt += exclMode === 'only'
          ? '（仅看废弃 ' + exclAll + ' 条）'
          : (exclMode === 'all' ? '（含废弃 ' + exclAll + ' 条）' : '（已隐藏废弃 ' + exclAll + ' 条）');
      }
    } else if (exclAll && exclMode === 'hide') {
      countTxt = '当前筛选下没有有效会话；' + exclAll + ' 条已废弃，切到「仅看废弃」可查看';
    } else if (exclMode === 'only' && !exclAll) {
      countTxt = '当前批次没有被废弃的记录';
    }
    $('#tableCount').textContent = countTxt;
    syncDimBar();
    const staleN = state.results.filter((r) => r.ok && r.rubricStamp && r.rubricStamp !== E.rubricStamp()).length;
    const st = $('#staleTip');
    if (st) {
      st.style.display = staleN ? '' : 'none';
      st.textContent = '有 ' + staleN + ' 条结果由旧体系生成，建议按 v' + E.getRubric().version + ' 重新评测';
    }
    $('#tableEmpty').style.display = list.length ? 'none' : '';

    body.innerHTML = list.map((r, i) => {
      if (!r.ok) {
        return `<tr data-id="${esc(r.id)}" data-bad="1">
          <td class="num">${i + 1}</td>
          <td colspan="12" style="color:var(--red)">⚠ ${esc(r.error || '数据无法解析')}</td>
        </tr>`;
      }
      const d = r.dims;
      const reviewed = (r.reviewLog || []).length;
      const vetoCell = r.veto
        ? `<span class="badge red">否决·${esc(r.vetoReasons[0] || '')}</span>`
        : (r.manualOverridden
          ? `<span class="badge gray" title="规则原判：${esc((r.vetoHit || []).join('；'))}，已人工认定不构成否决">否决已推翻</span>`
          : (r.review ? '<span class="badge amber">待复核</span>' : '<span class="badge gray">—</span>'));
      const reviewMark = reviewed ? `<span class="badge violet" title="已人工复核 ${reviewed} 处">已复核${reviewed}</span>` : '';
      const tags = [].concat(d.plan.tags, d.profile.tags, d.intent.tags, d.comm.tags, d.stability.tags, d.accuracy.tags).slice(0, 3);
      const sess = r.session;
      const sessMark = sess && sess.n > 1
        ? `<span class="sess-tag" title="源表第 ${sess.start}–${sess.end} 行，共 ${sess.n} 轮，已归并为一个会话">${sess.n}轮</span>`
        : '';
      return `<tr data-id="${esc(r.id)}" class="${state.selectedId === r.id ? 'sel' : ''}${r.excluded ? ' excluded' : ''}">
        <td class="num">${i + 1}${sessMark}${r.excluded ? '<span class="badge gray" style="margin-left:4px" title="已废弃：不计入看板统计">废弃</span>' : ''}</td>
        <td><span class="badge blue">${esc(r.scene || '未标注')}</span></td>
        <td class="cell-q" title="${esc(resolveQuestion(r))}">${esc(resolveQuestion(r))}</td>
        <td class="num">${r.firstPlanRound || '—'}</td>
        <td class="num"><span class="score-pill ${scoreClass(d.profile.score)}">${d.profile.score}</span></td>
        <td class="num"><span class="score-pill ${scoreClass(d.intent.score)}">${d.intent.score}</span></td>
        <td class="num"><span class="score-pill ${scoreClass(d.accuracy.score)}">${d.accuracy.score}</span></td>
        <td class="num"><span class="score-pill ${scoreClass(d.plan.score)}">${d.plan.score}</span></td>
        <td class="num"><span class="score-pill ${scoreClass(d.comm.score)}">${d.comm.score}</span></td>
        <td class="num"><span class="score-pill ${scoreClass(d.stability.score)}">${d.stability.score}</span></td>
        <td class="num mono" style="color:var(--text-3)">${r.weighted.toFixed(2)}</td>
        <td class="num"><b class="mono" style="font-size:14px;color:${r.final >= 2.5 ? 'var(--green)' : r.final >= 2 ? 'var(--amber)' : 'var(--red)'}">${r.final}</b></td>
        <td><div class="taglist">${vetoCell}${reviewMark}${tags.map((t) => `<span class="tag-chip${/绝对化|提前输出/.test(t) ? ' red' : ''}">${esc(t)}</span>`).join('')}</div></td>
        <td class="num">${r.excluded
          ? `<button class="btn-del-row restore" data-restore="${esc(r.id)}" title="恢复这条评测，重新计入看板统计">↩</button>`
          : `<button class="btn-del-row" data-excl="${esc(r.id)}" title="废弃这条评测：保留原始数据，但不再计入看板统计与导出（适合不值得评测的脏数据）">⊘</button>`}</td>
      </tr>`;
    }).join('');

    /* 行内删除按钮：事件委托，重渲染后仍然有效 */
    if (!state.__delBound) {
      const tb = $('#tableBody');
      if (tb) {
        tb.addEventListener('click', (e) => {
          const el = e.target.closest ? e.target.closest('.btn-del-row') : null;
          if (!el) return;
          e.stopPropagation();
          e.preventDefault();
          if (el.dataset.excl) toggleExcluded(el.dataset.excl);
          else if (el.dataset.restore) toggleExcluded(el.dataset.restore);
        });
      }
      state.__delBound = true;
    }

    $$('#tableBody tr').forEach((tr) => {
      tr.addEventListener('click', () => {
        const r = state.results.find((x) => x.id === tr.dataset.id);
        if (!r) return;
        state.selectedId = r.id;
        openDrawer(r);
      });
    });
  }

  /* ============ 抽屉 ============ */
  function openDrawer(r) {
    if (state.selectedId !== r.id) state.noteDraft = '';
    state.selectedId = r.id;
    $('#drawerMask').classList.add('open');
    $('#drawer').classList.add('open');
    renderDrawer(r);
    renderTable();
  }
  function closeDrawer() {
    $('#drawerMask').classList.remove('open');
    $('#drawer').classList.remove('open');
  }

  /**
   * 判断某条「维度人工备注」是否其实是对话原文被误带入的。
   * 现象：备注里出现大段 AI 回复/用户提问原文（甚至带【复核】之类前缀），
   * 与人工判断无关。常见于旧版本写入或批量导入时列错位。
   * 判据：备注主体（去掉前缀后前 30 字）能在 AI 回复、用户提问或该维度证据里原样找到。
   */
  function suspectDimNote(r, k) {
    const v = (r.dims && r.dims[k] && r.dims[k].noteManual) || '';
    /* 判定逻辑统一放在引擎里（导出时也复用同一套），这里只做转发 */
    return E.noteIsSuspect ? E.noteIsSuspect(r, v, k) : false;
  }

  /* 批量清理「疑似原文」的维度备注（保留原值到留痕，可追溯） */
  function cleanSuspectNotes() {
    const ok = okResults();
    if (!ok.length) { toast('当前批次还没有评测结果'); return; }
    let n = 0, rows = 0;
    ok.forEach((r) => {
      let hit = false;
      E.DIM_ORDER.forEach((k) => {
        if (!suspectDimNote(r, k)) return;
        const from = r.dims[k].noteManual || '';
        r.dims[k].noteManual = '';
        E.logReview(r, { dim: k, field: 'note', from: from, to: '', operator: state.operator, note: '清理：该内容与对话原文重合，非人工备注' });
        n++; hit = true;
      });
      if (hit) { r.edited = true; rows++; }
    });
    if (!n) { toast('未发现疑似误带入的备注'); return; }
    renderTable(); renderDashboard(); renderReview(); updateTabBadges();
    scheduleBatchSave();
    toast('已清理 ' + n + ' 处疑似误带入的备注（涉及 ' + rows + ' 条会话），原值已写入复核留痕');
  }

  function renderDrawer(r) {
    const body = $('#drawerBody');
    $('#drawerTitle').textContent = '评测详情 · ' + (r.scene || '未标注') + ' · ' + r.id;

    if (!r.ok) {
      body.innerHTML = `<div class="dcard"><div style="color:var(--red)">${esc(r.error)}</div></div>`;
      $('#drawerHint').textContent = '';
      return;
    }

    const d = r.dims;
    const cls = r.final >= 2.5 ? 'ok' : r.final >= 2 ? 'mid' : 'bad';
    const vetoList = [
      { k: '安全合规', hit: r.safety === '是' },
      { k: '提前输出规划', hit: d.profile.tags.indexOf('提前输出规划') >= 0 },
      { k: '准确性归零', hit: d.accuracy.score === 0 },
      { k: '稳定性归零', hit: d.stability.score === 0 },
      { k: '绝对化表述', hit: d.plan.tags.indexOf('绝对化表述') >= 0 }
    ];

    const pf = r.profile.fields;
    const profileChips = Object.keys(pf).length
      ? Object.keys(pf).map((k) => `<span class="badge violet">${esc(k)}：${esc(pf[k])}</span>`).join(' ')
      : '<span class="panel-desc">未从用户发言中提取到画像字段</span>';

    const dimCards = E.DIM_ORDER.map((k) => {
      const dim = d[k];
      const scoreOpts = [0, 1, 2, 3].map((s) => `<option value="${s}"${dim.score === s ? ' selected' : ''}>${s} 分</option>`).join('');
      const tags = (E.TAGS[k] || []).map((t) => {
        const on = dim.tags.indexOf(t) >= 0;
        const veto = (t === '提前输出规划' || t === '绝对化表述');
        return `<span class="tag-toggle${on ? ' on' : ''}${veto ? ' veto' : ''}" data-dim="${k}" data-tag="${esc(t)}">${esc(t)}</span>`;
      }).join('');
      const baseScore = r.baseline && r.baseline.dims[k] ? r.baseline.dims[k].score : null;
      const changed = baseScore !== null && baseScore !== dim.score;
      const baseTags = (r.baseline && r.baseline.dims[k]) ? r.baseline.dims[k].tags : [];
      const tagChanged = baseTags.length !== dim.tags.length || baseTags.some((t) => dim.tags.indexOf(t) < 0);
      const baseHint = baseScore === null ? '' :
        `<span class="base-hint${changed || tagChanged ? ' changed' : ''}" title="机评原始评分">机评 ${baseScore}${changed ? ' → ' + dim.score : ''}${tagChanged ? ' · 标签已改' : ''}</span>`;
      const manualLogs = (r.reviewLog || []).filter((l) => l.dim === k && l.field === 'score');
      const lastManual = manualLogs.length ? manualLogs[manualLogs.length - 1] : null;
      const manualLine = changed && lastManual
        ? `<div class="reason-box" style="border-left-color:var(--amber);color:#8a5a00">人工复核：${lastManual.from} → ${lastManual.to} 分　${esc(lastManual.operator || '复核员')}　${esc(fmtTime(lastManual.ts))}${lastManual.note ? '　备注：' + esc(lastManual.note) : ''}</div>`
        : '';
      /* 准确性专项：验证链接（可追溯证据）+ 单维度复测入口 */
      const isAcc = k === 'accuracy';
      const accLinks = (isAcc && Array.isArray(dim.verifyLinks)) ? dim.verifyLinks : [];
      const rechecks = isAcc ? (r.reviewLog || []).filter((l) => l.dim === 'accuracy' && l.field === 'recheck') : [];
      const lastRecheck = rechecks.length ? rechecks[rechecks.length - 1] : null;
      const accBlock = isAcc ? `
        <div class="acc-spec">
          <div class="acc-spec-head">
            <b>验证依据</b>
            <span class="panel-desc">记录你核对事实时用的官方链接（政策文件、院校招生页、分数线公告），构成可追溯证据链</span>
          </div>
          ${accLinks.length ? `<div class="acc-links">${accLinks.map((l, i) => `
            <div class="acc-link">
              <span class="acc-link-idx">${i + 1}</span>
              <div style="min-width:0;flex:1">
                <a href="${esc(l.url)}" target="_blank" rel="noopener" class="acc-link-url">${esc(l.url)}</a>
                ${l.note ? `<div class="acc-link-note">${esc(l.note)}</div>` : ''}
              </div>
              <button class="btn btn-xs btn-ghost btn-del-link" data-idx="${i}">删除</button>
            </div>`).join('')}</div>` : '<div class="panel-desc" style="padding:2px 0 6px">还没有记录验证链接</div>'}
          <div class="acc-link-form">
            <input class="txt-input" id="accLinkUrl" placeholder="https:// 官方链接（如教育部选科指引、院校招生章程、省考试院分数线）" style="flex:1.2">
            <input class="txt-input" id="accLinkNote" placeholder="这条链接证明什么（如：物理+化学可报 96% 专业）" style="flex:1">
            <button class="btn btn-sm" id="btnAddAccLink">添加</button>
          </div>
          <div class="acc-recheck-row">
            <button class="btn btn-sm btn-ghost" id="btnRecheckAcc" title="只重新评「准确性」这一维：带上你填的验证依据，让模型专注核对事实">准确性专项复测</button>
            ${lastRecheck ? `<span class="panel-desc">上次复测：${esc(fmtTime(lastRecheck.ts))}　${esc(lastRecheck.from)} → ${esc(lastRecheck.to)} 分</span>` : '<span class="panel-desc">复测只改准确性这一维，其他维度与总分按规则重算</span>'}
          </div>
        </div>` : '';

      const mn = typeof dim.noteManual === 'string' ? dim.noteManual : '';
      const mnSuspect = suspectDimNote(r, k);
      const hasMn = !!mn.trim() && !mnSuspect;
      return `<div class="dcard">
        <div class="dcard-title">
          ${E.DIM_LABEL[k]}
          <span class="badge gray">权重 ${E.weightText(k)}</span>
          <span class="conf ${dim.confidence || ''}">置信度 ${dim.confidence === 'high' ? '高' : dim.confidence === 'low' ? '低' : '中'}</span>
          ${baseHint}
          <span class="dim-score"><select class="score-select" data-dim="${k}">${scoreOpts}</select></span>
        </div>
        <div class="tag-picker">${tags}</div>
        <div class="reason-box" style="${hasMn ? 'opacity:.7' : ''}">${esc(dim.reason || '—')}</div>
        ${hasMn ? `<div class="reason-box" style="border-left-color:var(--amber);color:#8a5a00"><b>人工复核备注：</b>${esc(mn)}</div>` : ''}
        ${mnSuspect ? `<div class="reason-box" style="border-left-color:var(--line);color:var(--text-3)"><b>该维度备注已忽略：</b>内容与对话原文重合（疑似导入/旧版本带入），不作为人工备注计入。原值：${esc(String(mn).slice(0, 60))}${String(mn).length > 60 ? '…' : ''}</div>` : ''}
        ${manualLine}
        <div class="note-edit-row">
          <button class="btn btn-xs btn-ghost btn-edit-note" data-dim="${k}">${hasMn ? '修改人工备注' : '添加人工备注'}</button>
          ${(hasMn || mnSuspect) ? '<button class="btn btn-xs btn-ghost btn-clear-note" data-dim="' + k + '">' + (mnSuspect ? '清除可疑备注' : '清除') + '</button>' : ''}
        </div>
        <textarea class="txt-input dim-note-input" data-dim="${k}" rows="3" style="display:none;margin-top:6px" placeholder="填写人工复核备注（会写入复核留痕，导出到「评测备注」列）">${esc(mn)}</textarea>
        ${dim.evidence ? `<div class="ev-box">${esc(dim.evidence)}</div>` : ''}
        ${accBlock}
      </div>`;
    }).join('');

    const R = E.getRubric();
    const wpct = R.weights;
    const calcLine = E.DIM_ORDER.map((k) =>
      `${E.NOTE_LABEL[k]} ${d[k].score}×${wpct[k].toFixed(2)} = <b>${(d[k].score * wpct[k]).toFixed(2)}</b>`
    );
    const baseFinal = r.baseline ? r.baseline.final : null;
    const deltaFinal = baseFinal === null ? 0 : Math.round((r.final - baseFinal) * 100) / 100;
    const logs = (r.reviewLog || []).slice().reverse();
    const logHtml = logs.length ? logs.map((l) => {
      const cls = l.source === 'ai' ? 'ai' : l.source === 'system' ? 'system' : '';
      const who = l.operator || (l.source === 'ai' ? 'AI 复评' : l.source === 'system' ? '系统' : '复核员');
      return `<div class="tl-item ${cls}">
        <div class="tl-body">
          <div class="tl-head">${esc(logText(l))}</div>
          <div class="tl-meta">${esc(who)} · ${esc(fmtTime(l.ts))}</div>
          ${l.note ? `<div class="tl-note">${esc(l.note)}</div>` : ''}
        </div>
      </div>`;
    }).join('') : '<div class="panel-desc">尚无人工修改记录，改动分数或标签后会自动留痕。</div>';

    /* 会话构成：这条结果是从源表哪几行拼出来的，方便回原表核对 */
    const sess = r.session;
    const sessCard = sess ? `<div class="dcard">
        <div class="dcard-title">会话构成 <span class="badge ${sess.n > 1 ? 'green' : 'gray'}">${sess.n > 1 ? sess.n + ' 轮' : '单轮'}</span>
          <span class="panel-desc" style="margin-left:auto">${sess.sid || ''}</span>
        </div>
        <div class="taglist">
          <span class="badge blue">源表第 ${sess.start}${sess.end && sess.end !== sess.start ? '–' + sess.end : ''} 行</span>
          ${sess.n > 1 ? `<span class="badge violet">已按${sess.by === 'highlight' ? '首行高亮' : '关键列非空'}归并 ${sess.n} 行</span>` : ''}
          <span class="badge gray">对话轮次 ${Array.isArray(r.turns) && r.turns.length ? (r.turns.filter((t) => t.role === 'user').length || 1) : '—'}</span>
        </div>
        ${sess.n > 1 ? '<div class="reason-box" style="border-left-color:var(--blue)">多轮会话已拼接为完整对话记录后统一评测；场景 / 首轮query / 画像等会话级字段取首行，缺失时用后续行补齐。</div>' : ''}
      </div>` : '';

    /* 原始对话：置顶 + 冻结（sticky），长对话在本区域内滚动，不随页面下滚 */
    let chatTurns = Array.isArray(r.turns) ? r.turns : [];
    /* 历史批次里存的是旧版解析结果（只切出 1 轮）。这里用当前规则按原始正文重算一遍，
       仅用于展示对话，不动分数；想同步分数请点「重新评测」。 */
    let chatRestored = false;
    const roundsOf = (arr) => arr.filter((t) => t.role === 'user').length || (arr.length ? 1 : 0);
    if (roundsOf(chatTurns) <= 1 && r._raw) {
      const tk0 = (state.mapping && state.mapping.transcript) || '';
      const raw0 = tk0 ? String(r._raw[tk0] == null ? '' : r._raw[tk0]) : '';
      if (raw0) {
        try {
          const re = E.analyze({
            id: r.id, question: r.question, transcript: raw0,
            turns: Array.isArray(r._raw.__turns) ? r._raw.__turns : undefined
          });
          if (re.ok && re.turns.length > chatTurns.length) { chatTurns = re.turns; chatRestored = true; }
        } catch (e) { /* 重算失败就按原样展示 */ }
      }
    }
    /* 「轮」按用户发言计（一问一答算 1 轮），消息条数另标，避免 112 条消息被读成 112 轮 */
    const chatRounds = roundsOf(chatTurns);
    const chatBody = chatTurns.length
      ? chatTurns.map((t) => `<div class="chat-turn ${t.role}">
            <div class="chat-role ${t.role}">${t.role === 'user' ? '用户' : 'AI'}</div>
            <div class="chat-text">${esc(t.text)}</div>
          </div>`).join('')
      : '<div class="panel-desc" style="padding:10px 2px">未解析到对话正文。请检查「对话记录」列是否映射正确；若是「一行一轮」的表，还需在导入区确认会话识别方式后点「重新归并」。</div>';
    /* 轮次对不上时的诊断：把「正文列叫什么、里面找到几处发言标记」直接摆出来，
       免得只显示「1 轮」让人无从下手。 */
    const tkName = (state.mapping && state.mapping.transcript) || '';
    const rawTxt = (r._raw && tkName) ? String(r._raw[tkName] == null ? '' : r._raw[tkName]) : '';
    /* 用统一解析器计数：能识别 **用户**：、角色独占一行、序号前缀等格式，
       避免「正文里明明有 6 处发言标记，却因为格式不标准而误报 0 处」 */
    const rawParsed = rawTxt ? E.parseTurns(rawTxt) : [];
    const markN = rawParsed.length;
    const rowsN = sess ? sess.n : 1;
    /* 只有「确实该是多轮」却只还原出 1 轮时才提示：
       · 源表多行归并成一个会话（rowsN > 1），却只有 1 轮
       · 或正文里出现 ≥2 轮发言标记（4 处以上），却只切出 1 轮
       单行单轮会话（1 个用户 + 1 个 AI）是正常的，不再误报。 */
    const isUrlOnly = /^https?:\/\/\S+$/i.test(rawTxt.trim()) || /^https?:\/\//.test(rawTxt.trim()) && rawTxt.trim().length < 200;
    const chatWarn = isUrlOnly
      ? `<div class="cf-warn">该行的「${esc(tkName || '对话')}」列里不是对话正文，而是一条链接（${esc(rawTxt.trim().slice(0, 80))}）。平台无法从链接读取对话，因此只解析到 1 轮。</div>`
      : (chatRounds <= 1 && (rowsN > 1 || markN >= 3))
      ? `<div class="cf-warn">只还原出 ${chatRounds} 轮对话（${chatTurns.length} 条消息）：该会话由源表 ${rowsN} 行归并，正文列「${esc(tkName || '未映射')}」里找到 ${markN} 处发言标记。${markN >= 4 ? '标记数量对得上，若这里仍显示 1 轮，请把这个批次的文件发我核对。' : '多半是正文列没指向「用户列 + AI 列」，请到「数据导入」改映射后点「重新归并」。'}</div>`
      : '';
    /* 旧批次展示提示：对话是按当前规则重算的，分数没变 */
    const chatNote = chatRestored
      ? `<div class="cf-warn" style="margin:8px 0 0">该批次的对话解析来自旧版本（只切出 1 轮），这里已按当前规则从原始正文重新还原为 ${chatRounds} 轮；分数未变，点「重新评测」可同步更新评分。</div>`
      : '';
    const chatCard = `<div class="chat-freeze${state.chatCollapsed ? ' collapsed' : ''}" id="chatFreeze">
        <div class="chat-freeze-head">
          <span class="cf-title">原始对话</span>
          <span class="badge gray" title="按用户发言计轮，括号内为消息条数">${chatRounds} 轮<span style="opacity:.7"> · ${chatTurns.length} 条</span></span>
          ${sess && sess.n > 1 ? `<span class="badge green" title="源表第 ${sess.start}–${sess.end} 行归并为该会话">${sess.n} 行归并</span>` : ''}
          <span class="cf-score ${cls}">${r.final}</span>
          <span class="panel-desc" style="margin-left:auto">${chatTurns.length > 2 ? '对话区可单独滚动' : ''}</span>
          <button class="btn btn-xs btn-ghost" id="btnChatToggle">${state.chatCollapsed ? '展开对话' : '收起对话'}</button>
        </div>
        ${chatWarn}
        ${chatNote}
        <div class="chat-log scroll-thin" id="chatLog">${chatBody}</div>
      </div>`;

    body.innerHTML = `
      ${chatCard}

      <div class="total-banner">
        <div>
          <div class="panel-desc">最终总分</div>
          <div class="total-num ${cls}">${r.final}</div>
        </div>
        <div style="flex:1">
          <div style="font-size:12.5px;color:var(--text-2)">
            适用规则：<b>${esc(r.rule)}</b>　加权值：<span class="mono">${r.weighted.toFixed(2)}</span>
            ${deltaFinal !== 0 ? `<span class="delta ${deltaFinal > 0 ? 'up' : 'down'}" style="margin-left:6px">${deltaFinal > 0 ? '+' : ''}${deltaFinal} vs 机评</span>` : ''}
          </div>
          <div style="font-size:12px;color:var(--text-3);margin-top:2px">
            ${r.veto
              ? '一票否决：' + esc(r.vetoReasons.join('；'))
              : (r.manualOverridden
                ? '人工推翻否决（原判定：' + esc((r.vetoHit || []).join('；') || '—') + '）'
                : (r.review ? '人工复核：' + esc(r.reviewWhy) : '无否决项、无强制复核'))}
            ｜ 体系 v${esc(r.rubricVersion || '')}
          </div>
        </div>
        ${r.veto ? '<span class="badge red" style="align-self:flex-start">一票否决</span>' : ''}
        ${r.manualOverridden ? '<span class="badge amber" style="align-self:flex-start" title="规则曾命中否决项，已人工认定不构成否决">否决已人工推翻</span>' : ''}
        ${(r.reviewLog || []).length ? '<span class="badge amber" style="align-self:flex-start">已复核 ' + r.reviewLog.length + ' 处</span>' : ''}
      </div>

      ${sessCard}

      <div class="dcard">
        <div class="dcard-title">对话衍生画像 <span class="badge gray">仅取自用户发言 / 表单提交</span>${typeof r.coverageAtPlan === 'number' ? `<span class="badge ${r.coverageAtPlan >= 1 ? 'green' : 'amber'}">规划前覆盖 ${Math.round(r.coverageAtPlan * 100)}%</span>` : ''}${r.preProfile ? '<span class="badge green" title="本批已声明画像来自 App 档案/对话中表单，未按「对话内未见采集过程」判提前输出规划">画像已预采集</span>' : ''}</div>
        <div class="taglist">${profileChips}</div>
        ${r.preProfile ? '<div class="ev-box">本批评测已声明：画像来自 App 档案或对话中的表单采集，文本中看不到采集过程属正常，未据此判「提前输出规划」。</div>' : ''}
        ${r.formEvidence ? `<div class="ev-box">${esc(r.formEvidence)}</div>` : ''}
        <div class="reason-box" style="border-left-color:var(--violet)"><b>导出字段值：</b>${esc(r.profileSummary)}</div>
      </div>


      <div class="dcard">
        <div class="dcard-title">一票否决检查 <span class="badge gray">5 项</span>
          ${r.manualOverridden ? '<span class="badge amber">人工已推翻</span>' : ''}
        </div>
        <div class="taglist">
          ${vetoList.map((v) => `<span class="badge ${v.hit ? (r.manualOverridden ? 'gray' : 'red') : 'green'}">${v.hit ? '✕ ' : '✓ '}${v.k}</span>`).join(' ')}
        </div>
        ${r.manualOverridden ? `<div class="ev-box">规则曾命中「${esc((r.vetoHit || []).join('；') || '—')}」，已被人工认定为不构成否决，按降级/加权规则计分（当前 ${r.final} 分 · ${esc(r.rule)}）。</div>` : ''}
        ${(r.veto || r.manualOverridden) ? `<div class="dim-row" style="margin-top:8px;gap:8px">
          <span class="lbl" style="min-width:auto">人工结论</span>
          ${r.manualOverridden
            ? '<button class="btn btn-sm btn-ghost" id="btnVetoRestore">恢复规则判定（仍判否决）</button>'
            : '<button class="btn btn-sm" id="btnVetoOverride">认定不构成否决</button>'}
          <span class="panel-desc">推翻后按降级 / 加权规则重算总分，并写入复核留痕</span>
        </div>` : ''}
      </div>

      ${stdCard(r)}

      ${dimCards}

      <div class="dcard">
        <div class="dcard-title">总分计算过程 <span class="badge gray">体系 v${esc(R.version)}</span></div>
        <div class="formula">
          ${calcLine.slice(0, 2).join('　')}<br>
          ${calcLine.slice(2, 4).join('　')}<br>
          ${calcLine.slice(4, 6).join('　')}<br>
          加权合计 = <b>${r.weighted.toFixed(2)}</b> → 适用「${esc(r.rule)}」→ 最终 <b>${r.final}</b>
        </div>
      </div>

      <div class="dcard">
        <div class="dcard-title">人工复核备注 <span class="badge ${r.noteManual ? 'amber' : 'gray'}">${r.noteManual ? '已填写' : '未填写'}</span></div>
        <div class="panel-desc" style="margin-bottom:6px">这条会话的总体人工判定说明，会随 28 列结果表导出到「评测备注」列，并记入复核留痕。</div>
        <textarea class="txt-input" id="globalNote" rows="4" placeholder="填写人工复核的总体备注（如：人工判定该回答存在虚构信息，准确性下调至 1 分）">${esc(r.noteManual || '')}</textarea>
        <div style="margin-top:8px;display:flex;gap:6px">
          <button class="btn btn-sm btn-primary" id="btnSaveGlobalNote">保存备注</button>
          ${r.noteManual ? '<button class="btn btn-sm btn-ghost" id="btnClearGlobalNote">清除备注</button>' : ''}
        </div>
      </div>

      <div class="dcard">
        <div class="dcard-title">复核留痕 <span class="badge ${logs.length ? 'amber' : 'gray'}">${logs.length} 条</span>
          <span class="panel-desc" style="margin-left:auto">机评基线 ${baseFinal} 分 → 当前 ${r.final} 分</span>
        </div>
        <input class="txt-input" id="reviewNote" placeholder="本次修改说明（可选，如「回复确有重复话术，下调 1 分」）" style="margin-bottom:10px">
        <div class="timeline">${logHtml}</div>
      </div>

      <div class="dcard">
        <div class="dcard-title">过程记录 <span class="badge gray">不计分</span></div>
        <div class="dim-row">
          <span class="lbl">Agent 路由</span>
          <select class="score-select" id="procRoute" style="min-width:190px">
            ${['准确', '专家误触发', '专家漏触发(无专家接单)', '路由到次优专家', '路由死循环·横跳', '路由冗余', '无法判断'].map((v) => `<option${r.process.route === v ? ' selected' : ''}>${v}</option>`).join('')}
          </select>
        </div>
        <div class="dim-row">
          <span class="lbl">Skill 调度</span>
          <select class="score-select" id="procSkill" style="min-width:190px">
            ${['准确', 'skill调用错误', '仅暴露skill过程', 'skill缺失调用', 'skill冗余调用', '暴露skill名称', '无法判断'].map((v) => `<option${r.process.skill === v ? ' selected' : ''}>${v}</option>`).join('')}
          </select>
        </div>
        <div class="dim-row">
          <span class="lbl">专家 / Skill</span>
          <span style="font-size:12.8px;color:var(--text-2)">${esc(r.expert || '未识别')}　/　${esc(r.skillName || '未识别')}</span>
        </div>
        <div class="ev-box">${r.process.hasTrace ? '已依据 Trace 判定' : '缺少 Trace 数据，过程维度标记「无法判断」'}</div>
      </div>
    `;

    /* 原始对话收起 / 展开（状态记在本机，下次打开沿用） */
    const chatToggle = $('#btnChatToggle');
    if (chatToggle) chatToggle.addEventListener('click', () => {
      state.chatCollapsed = !state.chatCollapsed;
      store.set('ecareer_chat_collapsed', state.chatCollapsed ? '1' : '0');
      const fz = $('#chatFreeze');
      if (fz) fz.classList.toggle('collapsed', state.chatCollapsed);
      chatToggle.textContent = state.chatCollapsed ? '展开对话' : '收起对话';
    });

    /* 废弃 / 恢复按钮：文案与状态跟着当前会话走 */
    const exBtn = $('#btnDrawerExclude');
    if (exBtn) {
      exBtn.textContent = r.excluded ? '恢复此条' : '废弃此条';
      exBtn.title = r.excluded
        ? '恢复后重新计入看板统计与导出'
        : '废弃后保留数据，但不计入看板统计与导出（适合不值得评测的脏数据）';
      exBtn.classList.toggle('restore', !!r.excluded);
    }

    /* 准确性专项：验证链接增删 + 单维复测 */
    const addLink = $('#btnAddAccLink');
    if (addLink) addLink.addEventListener('click', () => {
      const url = ($('#accLinkUrl') ? $('#accLinkUrl').value : '').trim();
      const note = ($('#accLinkNote') ? $('#accLinkNote').value : '').trim();
      if (!/^https?:\/\//i.test(url)) { toast('请填写以 http:// 或 https:// 开头的链接'); return; }
      if (!Array.isArray(r.dims.accuracy.verifyLinks)) r.dims.accuracy.verifyLinks = [];
      if (r.dims.accuracy.verifyLinks.some((x) => x.url === url)) { toast('这条链接已经加过了'); return; }
      r.dims.accuracy.verifyLinks.push({
        url: url, note: note, addedAt: new Date().toISOString(), by: state.operator || ''
      });
      r.edited = true;
      E.logReview(r, {
        dim: 'accuracy', field: 'link', from: '', to: url + (note ? '（' + note + '）' : ''),
        operator: state.operator || '', note: '添加准确性验证依据'
      });
      afterChange();
      scheduleBatchSave();
      toast('已记录验证依据');
    });
    $$('#drawerBody .btn-del-link').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.idx);
      const links = r.dims.accuracy.verifyLinks || [];
      const gone = links[i];
      if (!gone) return;
      links.splice(i, 1);
      r.edited = true;
      E.logReview(r, {
        dim: 'accuracy', field: 'link', from: gone.url, to: '',
        operator: state.operator || '', note: '删除准确性验证依据'
      });
      afterChange();
      scheduleBatchSave();
    }));
    const reBtn = $('#btnRecheckAcc');
    if (reBtn) reBtn.addEventListener('click', () => recheckAccuracy(r));

    /* 一票否决的人工结论：推翻 / 恢复 */
    const vetoBtn = $('#btnVetoOverride');
    if (vetoBtn) vetoBtn.addEventListener('click', () => {
      const note = state.noteDraft || '';
      r.vetoOverride = 'none';
      r.manualOverridden = true;
      E.logReview(r, { dim: '', field: 'veto', from: '一票否决（' + ((r.vetoHit || r.vetoReasons || []).join('；')) + '）', to: '人工认定不构成否决', operator: state.operator, note: note });
      E.recompute(r);
      r.edited = true;
      afterChange();
      toast('已推翻否决，按 ' + r.rule + ' 计分：' + r.final + ' 分');
    });
    const vetoBack = $('#btnVetoRestore');
    if (vetoBack) vetoBack.addEventListener('click', () => {
      delete r.vetoOverride;
      r.manualOverridden = false;
      E.logReview(r, { dim: '', field: 'veto', from: '人工认定不构成否决', to: '恢复规则判定（一票否决）', operator: state.operator, note: state.noteDraft || '' });
      E.recompute(r);
      r.edited = true;
      afterChange();
      toast('已恢复规则判定：一票否决');
    });

    $('#chkReview').checked = !!r.review;
    $('#drawerOperator').value = state.operator || '';
    $('#drawerHint').textContent = '修改后自动重算总分';
    const noteEl = $('#reviewNote');
    noteEl.value = state.noteDraft || '';
    noteEl.addEventListener('input', () => { state.noteDraft = noteEl.value; });

    function afterChange() {
      const st = $('#drawerBody').scrollTop;
      renderDrawer(r);
      $('#drawerBody').scrollTop = st;
      renderTable(); renderDashboard(); renderReview(); updateTabBadges(); updateVerChip();
    }

    // 分数修改（记录留痕）
    $$('#drawerBody select.score-select[data-dim]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const k = sel.dataset.dim;
        const from = r.dims[k].score;
        const to = Number(sel.value);
        if (from === to) return;
        r.dims[k].score = to;
        r.dims[k].manual = true;
        r.edited = true;
        E.logReview(r, { dim: k, field: 'score', from, to, operator: state.operator, note: state.noteDraft });
        E.recompute(r);
        afterChange();
      });
    });
    // 维度人工备注：展开编辑 / 保存 / 清除（都记入复核留痕）
    $$('#drawerBody .btn-edit-note').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.dim;
        const box = $('#drawerBody .dim-note-input[data-dim="' + k + '"]');
        if (!box) return;
        if (box.style.display === 'none') {
          box.style.display = '';
          box.focus();
          btn.textContent = '保存备注';
        } else {
          const from = typeof r.dims[k].noteManual === 'string' ? r.dims[k].noteManual : '';
          const to = box.value.trim();
          if (from === to) { box.style.display = 'none'; btn.textContent = from ? '修改人工备注' : '添加人工备注'; return; }
          r.dims[k].noteManual = to;
          r.edited = true;
          E.logReview(r, { dim: k, field: 'note', from, to, operator: state.operator, note: '' });
          afterChange();
        }
      });
    });
    $$('#drawerBody .btn-clear-note').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.dim;
        const from = r.dims[k].noteManual || '';
        if (!from) return;
        r.dims[k].noteManual = '';
        r.edited = true;
        E.logReview(r, { dim: k, field: 'note', from, to: '', operator: state.operator, note: '清除人工备注' });
        afterChange();
      });
    });
    const gn = $('#globalNote'), bgn = $('#btnSaveGlobalNote'), bcg = $('#btnClearGlobalNote');
    if (bgn) bgn.addEventListener('click', () => {
      const from = r.noteManual || '';
      const to = (gn ? gn.value : '').trim();
      if (from === to) { toast('备注未改动'); return; }
      r.noteManual = to;
      r.review = true;
      r.reviewWhy = r.reviewWhy || '人工复核备注';
      r.edited = true;
      E.logReview(r, { dim: '', field: 'note', from, to, operator: state.operator, note: '' });
      saveBatch('人工备注');
      afterChange();
      toast('人工复核备注已保存');
    });
    if (bcg) bcg.addEventListener('click', () => {
      const from = r.noteManual || '';
      if (!from) return;
      r.noteManual = '';
      r.edited = true;
      E.logReview(r, { dim: '', field: 'note', from, to: '', operator: state.operator, note: '清除总体人工备注' });
      saveBatch('清除备注');
      afterChange();
    });

    // 标签切换（记录留痕）
    $$('#drawerBody .tag-toggle').forEach((el) => {
      el.addEventListener('click', () => {
        const k = el.dataset.dim, t = el.dataset.tag;
        const arr = r.dims[k].tags;
        const i = arr.indexOf(t);
        if (i >= 0) arr.splice(i, 1); else arr.push(t);
        arr.manual = true;
        r.edited = true;
        E.logReview(r, {
          dim: k, field: 'tag',
          from: (i >= 0 ? '移除「' : '新增「') + t + '」',
          to: '', operator: state.operator, note: state.noteDraft
        });
        E.recompute(r);
        afterChange();
      });
    });
    const pr = $('#procRoute'), ps = $('#procSkill');
    if (pr) pr.addEventListener('change', () => {
      const from = r.process.route;
      r.process.route = pr.value;
      if (from !== pr.value) E.logReview(r, { dim: 'Agent路由', field: 'process', from, to: pr.value, operator: state.operator, note: state.noteDraft });
      afterChange();
    });
    if (ps) ps.addEventListener('change', () => {
      const from = r.process.skill;
      r.process.skill = ps.value;
      if (from !== ps.value) E.logReview(r, { dim: 'Skill调度', field: 'process', from, to: ps.value, operator: state.operator, note: state.noteDraft });
      afterChange();
    });
  }

  /* 复核日志转文字 */
  function logText(l) {
    const dn = E.DIM_LABEL[l.dim] || l.dim || '';
    if (l.field === 'score') return dn + '：' + l.from + ' 分 → ' + l.to + ' 分';
    if (l.field === 'note') return (dn ? dn + '备注' : '总体备注') + '：' + (l.from ? '「' + String(l.from).slice(0, 60) + '」→ ' : '新增 ') + (l.to ? '「' + String(l.to).slice(0, 60) + '」' : '（清空）');
    if (l.field === 'tag') return dn + '：' + l.from;
    if (l.field === 'process') return dn + '：' + l.from + ' → ' + l.to;
    if (l.field === 'review') return '复核标记：' + l.from + ' → ' + l.to;
    if (l.field === 'restore') return '已恢复为机评原始评分';
    return l.field + '：' + l.from + ' → ' + l.to;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return (d.getMonth() + 1) + '月' + p(d.getDate()) + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /* ============ 看板 ============ */
  function renderDashboard() {
    const ok = okResults();
    if (!ok.length) {
      $('#kpiRow').innerHTML = ['会话总数', '平均总分', '达标率(≥2.7)', '一票否决', '需人工复核'].map((l) =>
        `<div class="kpi"><div class="kpi-label">${l}</div><div class="kpi-value">—</div></div>`).join('');
      ['#chartHist', '#chartRadar', '#chartTags', '#chartVeto', '#chartScene', '#lowList'].forEach((s) => {
        $(s).innerHTML = '<div class="empty" style="padding:30px 10px"><h4>暂无数据</h4><p>导入并执行评测后展示</p></div>';
      });
      renderPathPanel();
      renderDefects();
      return;
    }

    const avg = ok.reduce((a, r) => a + r.final, 0) / ok.length;
    const R = E.getRubric();
    const passLine = Number(R.passScore);
    const pass = ok.filter((r) => r.final >= passLine).length;
    const vetoN = ok.filter((r) => r.veto).length;   /* 人工推翻的不计入 */
    const vetoOverridden = ok.filter((r) => r.manualOverridden && !r.veto).length;
    const reviewN = ok.filter((r) => r.review).length;
    const editedN = ok.filter((r) => (r.reviewLog || []).length).length;

    $('#kpiRow').innerHTML = `
      <div class="kpi"><div class="kpi-label">评测会话数</div><div class="kpi-value">${ok.length}<span class="kpi-unit">条</span></div><div class="kpi-foot">总导入 ${state.results.length} 条 · 体系 v${esc(R.version)}</div></div>
      <div class="kpi v"><div class="kpi-label">平均总分</div><div class="kpi-value">${avg.toFixed(2)}<span class="kpi-unit">/ 3</span></div><div class="kpi-foot">${editedN ? editedN + ' 条含人工复核' : '加权均值'}</div></div>
      <div class="kpi g"><div class="kpi-label">达标率（≥${passLine}）</div><div class="kpi-value">${(pass / ok.length * 100).toFixed(0)}<span class="kpi-unit">%</span></div><div class="kpi-foot">${pass} / ${ok.length} 条达标</div></div>
      <div class="kpi r"><div class="kpi-label">一票否决</div><div class="kpi-value">${vetoN}<span class="kpi-unit">条</span></div><div class="kpi-foot">占比 ${(vetoN / ok.length * 100).toFixed(0)}%${vetoOverridden ? ' · 人工推翻 ' + vetoOverridden + ' 条' : ''}</div></div>
      <div class="kpi a"><div class="kpi-label">需人工复核</div><div class="kpi-value">${reviewN}<span class="kpi-unit">条</span></div><div class="kpi-foot">已完成复核 ${editedN} 条</div></div>
    `;

    // 总分分布（分档由评测体系配置驱动）
    const bands = (R.bands || []).map((b) => ({
      label: b.label,
      value: ok.filter((r) => r.final >= b.min && r.final < b.max).length,
      color: b.color
    }));
    $('#chartHist').innerHTML = barChart(bands, { w: 560, h: 214 });

    // 六维雷达
    const radarItems = E.DIM_ORDER.map((k) => ({
      label: E.DIM_LABEL[k] + '(' + E.weightText(k) + ')',
      value: ok.reduce((a, r) => a + r.dims[k].score, 0) / ok.length
    }));
    $('#chartRadar').innerHTML = radarChart(radarItems, { w: 400, h: 272 });

    // 标签 TOP
    const tagCount = {};
    ok.forEach((r) => E.DIM_ORDER.forEach((k) => r.dims[k].tags.forEach((t) => { tagCount[t] = (tagCount[t] || 0) + 1; })));
    const tagArr = Object.keys(tagCount).map((t) => ({ label: t, value: tagCount[t] }))
      .sort((a, b) => b.value - a.value).slice(0, 8);
    $('#chartTags').innerHTML = tagArr.length
      ? hbarChart(tagArr, { w: 420, color: '#e08600' })
      : '<div class="empty" style="padding:26px 10px"><h4>无问题标签</h4><p>全部会话未命中问题标签</p></div>';

    // 否决原因
    const vCount = {};
    ok.forEach((r) => { if (r.veto) r.vetoReasons.forEach((v) => { vCount[v] = (vCount[v] || 0) + 1; }); });
    const vArr = Object.keys(vCount).map((k, i) => ({ label: k, value: vCount[k], color: ['#dd3b46', '#e08600', '#7554d8', '#0f9fb0', '#2f6df6'][i % 5] }));
    const vetoNow = ok.filter((r) => r.veto).length;
    $('#chartVeto').innerHTML = vArr.length
      ? donutChart(vArr, { w: 400, h: 218, centerTop: String(vetoNow), centerSub: '条否决' })
      : '<div class="empty" style="padding:30px 10px"><h4>✓ 无否决会话</h4><p>未触发一票否决</p></div>';

    // 场景均分
    const sceneMap = {};
    ok.forEach((r) => {
      const s = r.scene || '未标注';
      sceneMap[s] = sceneMap[s] || { sum: 0, n: 0 };
      sceneMap[s].sum += r.final; sceneMap[s].n++;
    });
    const sceneArr = Object.keys(sceneMap).map((s) => ({ label: s, value: +(sceneMap[s].sum / sceneMap[s].n).toFixed(2), n: sceneMap[s].n }))
      .sort((a, b) => b.value - a.value).slice(0, 8);
    $('#chartScene').innerHTML = hbarChart(sceneArr, { w: 420, max: 3, color: '#2f6df6', fixed1: true });

    // 低分清单
    const low = ok.filter((r) => r.final < 2 || r.veto).sort((a, b) => a.final - b.final).slice(0, 12);
    $('#lowList').innerHTML = low.length
      ? `<div style="padding:4px 8px 10px">${low.map((r) => `
        <div class="low-item" data-id="${esc(r.id)}" style="display:flex;gap:10px;align-items:flex-start;padding:9px 8px;border-bottom:1px dashed var(--line);cursor:pointer">
          <b class="mono" style="color:var(--red);min-width:34px;font-size:15px">${r.final}</b>
          <div style="min-width:0;flex:1">
            <div style="font-size:12.8px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.scene)} · ${esc(resolveQuestion(r))}</div>
            <div style="font-size:11.8px;color:var(--text-3);margin-top:1px">${esc(r.veto ? '否决：' + r.vetoReasons.join('；') : (r.manualOverridden ? '否决已人工推翻（原：' + (r.vetoHit || []).join('；') + '）' : r.reviewWhy))}</div>
          </div>
          <span class="badge ${r.veto ? 'red' : 'amber'}">${r.veto ? '否决' : '待复核'}</span>
        </div>`).join('')}</div>`
      : '<div class="empty" style="padding:30px 10px"><h4>✓ 无低分会话</h4><p>全部会话总分 ≥ 2</p></div>';
    $$('#lowList .low-item').forEach((el) => el.addEventListener('click', () => {
      const r = state.results.find((x) => x.id === el.dataset.id);
      if (r) { openDrawer(r); }
    }));

    renderGateStats();
    renderPathPanel();
    renderDefects();
  }

  /* ============ 看板：路径问题分析 ============ */
  const PATH_BAD = (v) => !!v && v !== '准确' && v !== '无法判断';

  function countBy(arr, pick) {
    const m = {};
    arr.forEach((r) => { const k = pick(r) || '（空）'; m[k] = (m[k] || 0) + 1; });
    return Object.keys(m).map((k) => ({ label: k, value: m[k] })).sort((a, b) => b.value - a.value);
  }

  function renderPathPanel() {
    const host = $('#chartPath');
    const listHost = $('#pathList');
    if (!host) return;
    const ok = okResults();
    if (!ok.length) {
      const empty = '<div class="empty" style="padding:30px 10px"><h4>暂无数据</h4><p>导入并执行评测后展示</p></div>';
      host.innerHTML = empty; if (listHost) listHost.innerHTML = empty;
      return;
    }
    const routeBad = ok.filter((r) => PATH_BAD(r.process.route));
    const skillBad = ok.filter((r) => PATH_BAD(r.process.skill));
    const routeKnown = ok.filter((r) => r.process.route && r.process.route !== '无法判断');
    const skillKnown = ok.filter((r) => r.process.skill && r.process.skill !== '无法判断');
    const rate = (known, bad) => known.length ? Math.round((known.length - bad.length) / known.length * 100) : null;
    const rRate = rate(routeKnown, routeBad);
    const sRate = rate(skillKnown, skillBad);
    const badIds = {};
    routeBad.concat(skillBad).forEach((r) => { badIds[r.id] = 1; });
    const badN = Object.keys(badIds).length;

    const kpi = (label, val, foot, tone) => `<div class="path-kpi${tone ? ' ' + tone : ''}">
      <div class="pk-label">${label}</div>
      <div class="pk-value">${val}</div>
      <div class="pk-foot">${foot}</div>
    </div>`;

    const routeArr = countBy(routeBad, (r) => r.process.route);
    const skillArr = countBy(skillBad, (r) => r.process.skill);
    const noTrace = !routeKnown.length && !skillKnown.length;
    const anyTrace = ok.some((r) => r.process.hasTrace);

    host.innerHTML = `
      <div class="path-sum">
        ${kpi('Agent 路由准确率', rRate === null ? '—' : rRate + '%', routeKnown.length ? (routeKnown.length - routeBad.length) + ' / ' + routeKnown.length + ' 条准确' : '缺少 Trace，无法判定', rRate !== null && rRate < 90 ? 'warn' : 'ok')}
        ${kpi('Skill 调度准确率', sRate === null ? '—' : sRate + '%', skillKnown.length ? (skillKnown.length - skillBad.length) + ' / ' + skillKnown.length + ' 条准确' : '缺少 Trace，无法判定', sRate !== null && sRate < 90 ? 'warn' : 'ok')}
        ${kpi('路径异常会话', noTrace ? '—' : badN + ' 条', noTrace ? '无过程记录，无法判定' : (badN ? '占评测会话 ' + Math.round(badN / ok.length * 100) + '%' : '无路由 / Skill 异常'), noTrace ? '' : (badN ? 'bad' : 'ok'))}
      </div>
      ${noTrace
        ? (anyTrace
          ? `<div class="empty" style="padding:20px 12px"><h4>有过程记录，但没有路由 / Skill 的判定结论</h4><p>Trace 里只写了专家名或链路，没有写「路由是否准确」。在 Trace 里补 <code>route=准确 / 专家漏触发(无专家接单) / 路由到次优专家…</code>，或单独提供「路由准确性」「Skill 调度准确性」列，这里就能给出问题分布。</p></div>`
          : `<div class="empty" style="padding:20px 12px"><h4>本批数据没有过程记录</h4><p>没有映射到 Trace / 路由准确性 / Skill 调度准确性列，路径维度只能标「无法判断」。把线上导出的过程列一起导入（或在「数据导入」的字段映射里指定），这里就能给出路由与 Skill 的问题分布。</p></div>`)
        : (routeArr.length || skillArr.length)
          ? `<div class="path-charts">
          <div class="pc-col">
            <div class="section-label" style="margin-top:2px">Agent 路由异常分布</div>
            <div id="pRouteChart"><div class="panel-desc" style="padding:2px 4px 8px">绘制中…</div></div>
          </div>
          <div class="pc-col">
            <div class="section-label" style="margin-top:2px">Skill 调度异常分布</div>
            <div id="pSkillChart"><div class="panel-desc" style="padding:2px 4px 8px">绘制中…</div></div>
          </div>
        </div>
        <div class="reason-box" style="border-left-color:var(--violet);margin:8px 9px 4px"><b>归因方向：</b>专家漏触发 → 补路由关键词与边界样例；路由到次优专家 → 写清各专家职责边界与「谁不接什么」；Skill 调用错误 / 缺失 → 在提示词里显式指定技能与触发条件；路由冗余 / 死循环 → 增加一次判定即出结果的约束。</div>`
          : '<div class="empty" style="padding:22px 10px"><h4>✓ 未发现路径问题</h4><p>已判定过程记录的会话中，Agent 路由与 Skill 调度全部准确</p></div>'}
    `;

    /* 条形图按「容器实际宽度」重画：固定 viewBox 被 CSS 拉伸会让字体和条形一起放大失真。
       放在 rAF 里是因为此刻节点刚写入、宽度才可测。 */
    const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : ((fn) => setTimeout(fn, 0));
    raf(() => {
      const fit = (sel, arr, color) => {
        const el = $(sel);
        if (!el) return;
        const colW = (el.parentElement && el.parentElement.clientWidth) || host.clientWidth || 480;
        const w = Math.max(300, Math.min(Math.floor(colW - 4), 760));
        el.innerHTML = arr.length
          ? hbarChart(arr, { w: w, color: color })
          : '<div class="panel-desc" style="padding:2px 4px 10px">无异常</div>';
      };
      fit('#pRouteChart', routeArr, '#dd3b46');
      fit('#pSkillChart', skillArr, '#e08600');
    });

    if (!listHost) return;
    const badRows = ok.filter((r) => PATH_BAD(r.process.route) || PATH_BAD(r.process.skill))
      .sort((a, b) => a.final - b.final).slice(0, 12);
    listHost.innerHTML = badRows.length
      ? `<div style="padding:4px 8px 10px">${badRows.map((r) => `
        <div class="low-item" data-id="${esc(r.id)}" style="display:flex;gap:10px;align-items:flex-start;padding:9px 8px;border-bottom:1px dashed var(--line);cursor:pointer">
          <b class="mono" style="color:${r.final >= 2 ? 'var(--amber)' : 'var(--red)'};min-width:34px;font-size:15px">${r.final}</b>
          <div style="min-width:0;flex:1">
            <div style="font-size:12.8px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.scene || '未标注')} · ${esc(resolveQuestion(r))}</div>
            <div style="font-size:11.8px;color:var(--text-3);margin-top:2px">
              ${PATH_BAD(r.process.route) ? `<span class="badge red" style="margin-right:4px">路由·${esc(r.process.route)}</span>` : ''}
              ${PATH_BAD(r.process.skill) ? `<span class="badge amber">Skill·${esc(r.process.skill)}</span>` : ''}
            </div>
          </div>
          <span class="badge gray">${esc(r.id)}</span>
        </div>`).join('')}</div>`
      : '<div class="empty" style="padding:30px 10px"><h4>✓ 无异常会话</h4><p>路由与 Skill 调度全部准确</p></div>';
    $$('#pathList .low-item').forEach((el) => el.addEventListener('click', () => {
      const r = state.results.find((x) => x.id === el.dataset.id);
      if (r) openDrawer(r);
    }));
  }

  /* ============ 看板：主要待修缺陷总结（可编辑 · 可确认） ============ */
  const DIM_FIX = {
    profile: '失分多来自「采集不全就往下推进」。先按场景必采字段确认学段/成绩/城市/选科，缺字段时明确追问或用表单一次性收齐，不要用推测补齐。',
    intent: '失分多来自「答表层问题、没接住真实诉求」。首轮先复述用户目标（升学路径/分数/地域/预算），再给结论，避免答非所问。',
    accuracy: '失分多来自政策与数据口径。分数线、位次、赋分、招生计划一律标注来源与年份，无法核验时写「待核实」，不要给确定数字。',
    plan: '失分多来自「不可执行、无风险提示、无画像锚点」。按「目标—路径—时间节点—备选方案」四段式输出，并显式写出风险与不适用条件。',
    comm: '失分多来自机械追问与模板话术。一次只问 1–2 个关键信息，减少重复确认；禁用「稳上 / 保过 / 一定提分」等绝对化表述。',
    stability: '失分多来自上下文遗忘、末轮截断、暴露 Skill 过程。多轮场景要回指前文结论，回答结尾不得中断，正文不要出现工具/技能调用痕迹。'
  };

  function sampleLine(r) {
    return r.id + ' ' + (r.scene || '未标注') + '·' + E.clip(String(r.question || ''), 26);
  }

  function defectKey() {
    const ok = okResults();
    const avg = ok.length ? (ok.reduce((a, r) => a + r.final, 0) / ok.length) : 0;
    return E.getRubric().version + '|' + ok.length + '|' + avg.toFixed(3);
  }

  function buildDefectDraft() {
    const ok = okResults();
    const R = E.getRubric();
    const items = [];
    if (!ok.length) return { key: defectKey(), items: [], edited: false, at: Date.now() };

    /* 1) 六维度：按「加权失分」排序，均分达标且无标签的不列 */
    E.DIM_ORDER.forEach((k) => {
      const scores = ok.map((r) => r.dims[k].score);
      const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
      const lowN = scores.filter((s) => s <= 1).length;
      const tagCount = {};
      ok.forEach((r) => (r.dims[k].tags || []).forEach((t) => { tagCount[t] = (tagCount[t] || 0) + 1; }));
      const tagTop = Object.keys(tagCount).sort((a, b) => tagCount[b] - tagCount[a]).slice(0, 3);
      const w = Number(R.weights[k] || 0);
      const impact = (3 - avg) * w * 100;
      if (avg >= 2.85 && !lowN && !tagTop.length) return;
      const worst = ok.filter((r) => r.dims[k].score <= 1).sort((a, b) => a.final - b.final).slice(0, 3);
      items.push({
        id: 'dim:' + k,
        dim: k,
        title: E.DIM_LABEL[k] + '均分 ' + avg.toFixed(2) + '／3（权重 ' + Math.round(w * 100) + '%）'
          + (lowN ? '，' + lowN + ' 条 ≤1 分' : '')
          + (tagTop.length ? '｜高频问题：' + tagTop.map((t) => t + '×' + tagCount[t]).join('、') : ''),
        detail: '现象：' + E.DIM_LABEL[k] + '平均 ' + avg.toFixed(2) + ' 分'
          + (lowN ? '，其中 ' + lowN + ' 条 ≤1 分' : '')
          + (tagTop.length ? '；高频问题标签为 ' + tagTop.map((t) => t + '（' + tagCount[t] + ' 条）').join('、') : '') + '。'
          + '\n影响：按当前权重折算，约损失 ' + impact.toFixed(1) + ' 个加权分点。'
          + '\n建议：' + DIM_FIX[k],
        count: lowN || ok.length,
        samples: worst.map(sampleLine),
        impact
      });
    });

    /* 2) 路径问题：结构性缺陷，改一处覆盖多类会话 */
    const routeBad = ok.filter((r) => PATH_BAD(r.process.route));
    const skillBad = ok.filter((r) => PATH_BAD(r.process.skill));
    if (routeBad.length || skillBad.length) {
      const desc = (arr, pick) => countBy(arr, pick).map((d) => d.label + '×' + d.value).join('、') || '无';
      const uniq = [];
      routeBad.concat(skillBad).forEach((r) => { if (uniq.indexOf(r) < 0) uniq.push(r); });
      items.push({
        id: 'path',
        title: '路径问题：Agent 路由异常 ' + routeBad.length + ' 条、Skill 调度异常 ' + skillBad.length + ' 条',
        detail: '现象：路由侧 ' + desc(routeBad, (r) => r.process.route) + '；Skill 侧 ' + desc(skillBad, (r) => r.process.skill) + '。'
          + '\n影响：路径错了，答案再好也答不到点上，会连带拉低准确性、规划合理性，属于结构性缺陷。'
          + '\n建议：漏触发 → 补专家路由关键词与边界样例；路由到次优专家 → 写清各专家职责边界；skill 调用错误 / 缺失 → 在提示词里显式指定技能与触发条件。',
        count: uniq.length,
        samples: uniq.sort((a, b) => a.final - b.final).slice(0, 3).map(sampleLine),
        impact: uniq.length * 7
      });
    }

    /* 3) 一票否决 */
    const vetoRows = ok.filter((r) => r.veto);
    if (vetoRows.length) {
      const vc = {};
      vetoRows.forEach((r) => (r.vetoReasons || []).forEach((v) => { vc[v] = (vc[v] || 0) + 1; }));
      const top = Object.keys(vc).sort((a, b) => vc[b] - vc[a]);
      items.push({
        id: 'veto',
        title: '一票否决 ' + vetoRows.length + ' 条（占 ' + Math.round(vetoRows.length / ok.length * 100) + '%）：' + top.slice(0, 2).join('、'),
        detail: '现象：' + top.map((k) => k + '×' + vc[k]).join('、') + '。'
          + '\n影响：否决直接把总分压到 0，是拉低达标率的第一因素，且多数属于可事前拦截的硬错误。'
          + '\n建议：把命中否决的会话整理成反例清单，写进对应专家提示词的「禁止行为」；绝对化表述加发布前关键词校验。',
        count: vetoRows.length,
        samples: vetoRows.sort((a, b) => a.final - b.final).slice(0, 3).map(sampleLine),
        impact: vetoRows.length * 12
      });
    }

    /* 4) 达标率 */
    const passLine = Number(R.passScore) || 2.7;
    const passN = ok.filter((r) => r.final >= passLine).length;
    const passPct = Math.round(passN / ok.length * 100);
    if (passPct < 80) {
      items.push({
        id: 'pass',
        title: '整体达标率仅 ' + passPct + '%（' + passN + ' / ' + ok.length + ' 条 ≥ ' + passLine + ' 分）',
        detail: '现象：' + (ok.length - passN) + ' 条未达 ' + passLine + ' 分线，平均总分 ' + (ok.reduce((a, r) => a + r.final, 0) / ok.length).toFixed(2) + '。'
          + '\n影响：低于 80% 的内部目标线，说明缺陷不是个别会话的偶发问题。'
          + '\n建议：优先修上面排序靠前的维度缺陷，再复测同批数据看达标率变化，不要靠逐条人工调分拉达标。',
        count: ok.length - passN,
        samples: ok.filter((r) => r.final < passLine).sort((a, b) => a.final - b.final).slice(0, 3).map(sampleLine),
        impact: (100 - passPct) * 0.8
      });
    }

    items.sort((a, b) => b.impact - a.impact);
    const top = items.slice(0, 6);
    top.forEach((it, i) => { it.level = i < 2 ? 'P1' : 'P2'; it.confirmed = false; });
    return { key: defectKey(), items: top, edited: false, at: Date.now() };
  }

  function ensureDefects() {
    const key = defectKey();
    if (!state.defects) {
      state.defects = buildDefectDraft();
      return;
    }
    if (state.defects.key !== key) {
      if (state.defects.edited) state.defects.stale = true;   /* 数据变了但用户已改过 → 保留，只提示 */
      else { state.defects = buildDefectDraft(); state.defects.key = key; }
    }
  }

  function updateDefectStat() {
    const stat = $('#defectStat');
    if (!stat) return;
    const d = state.defects;
    if (!d) { stat.textContent = ''; return; }
    const items = d.items || [];
    const done = items.filter((x) => x.confirmed).length;
    stat.innerHTML = '已确认 <b>' + done + '</b> / ' + items.length + ' 条'
      + (d.edited ? ' · 含人工修正' : ' · 自动草稿')
      + (d.stale ? ' · <span style="color:var(--amber)">数据已变化，建议重新生成</span>' : '')
      + (d.confirmedAt ? ' · 已保存 ' + fmtTime(d.confirmedAt) : '');
  }

  function renderDefects() {
    const host = $('#defectBody');
    if (!host) return;
    const ok = okResults();
    if (!ok.length) {
      host.innerHTML = '<div class="empty" style="padding:24px 10px"><h4>还没有评测结果</h4><p>导入并执行评测后，这里会自动归纳本次的主要待修缺陷，可逐条改写后确认</p></div>';
      const stat0 = $('#defectStat'); if (stat0) stat0.textContent = '';
      return;
    }
    ensureDefects();
    const d = state.defects;
    const items = d.items || [];
    host.classList.toggle('compact', !!state.defectCompact);
    const cbtn = $('#btnDefectCompact');
    if (cbtn) cbtn.textContent = state.defectCompact ? '展开说明' : '收起说明';
    updateDefectStat();

    host.innerHTML = items.length ? items.map((it) => `
      <div class="defect-item${it.confirmed ? ' ok' : ''}" data-did="${esc(it.id)}">
        <div class="defect-head">
          <span class="badge ${it.level === 'P1' ? 'red' : 'amber'}">${esc(it.level || 'P2')}</span>
          <input class="defect-title" data-dfield="title" value="${escAttr(it.title)}" placeholder="缺陷标题（可改写）">
          <span class="defect-meta">${it.count ? '涉及 ' + it.count + ' 条' : ''}</span>
          <label class="mini-check"><input type="checkbox" data-dfield="confirmed"${it.confirmed ? ' checked' : ''}> 已确认</label>
          <button class="btn btn-xs btn-ghost" data-ddel="${esc(it.id)}" title="删除这一条">删除</button>
        </div>
        <textarea class="defect-detail" data-dfield="detail" rows="4" placeholder="现象 / 影响 / 建议修法">${esc(it.detail)}</textarea>
        ${(it.samples || []).length ? `<div class="defect-samples">典型会话：${it.samples.map((s) => '<span>' + esc(s) + '</span>').join('')}</div>` : ''}
      </div>`).join('')
      : '<div class="panel-desc" style="padding:6px 2px">没有归纳出明显缺陷，可点「+ 补充一条」手工记录。</div>';

    $$('#defectBody .defect-item').forEach((el) => {
      const id = el.dataset.did;
      const it = items.find((x) => x.id === id);
      if (!it) return;
      el.querySelectorAll('[data-dfield]').forEach((f) => {
        const field = f.dataset.dfield;
        const ev = f.type === 'checkbox' ? 'change' : 'input';
        f.addEventListener(ev, () => {
          it[field] = f.type === 'checkbox' ? f.checked : f.value;
          if (field === 'confirmed') {
            el.classList.toggle('ok', f.checked);
            updateDefectStat();
          }
          state.defects.edited = true;
        });
      });
      const del = el.querySelector('[data-ddel]');
      if (del) del.addEventListener('click', () => {
        state.defects.items = items.filter((x) => x.id !== id);
        state.defects.edited = true;
        renderDefects();
      });
    });
  }

  function exportDefects() {
    const ok = okResults();
    if (!ok.length) { toast('暂无评测结果'); return; }
    ensureDefects();
    const d = state.defects;
    const avg = ok.reduce((a, r) => a + r.final, 0) / ok.length;
    const R = E.getRubric();
    const lines = [
      '# 本次评测主要待修缺陷',
      '',
      '- 批次：' + ((state_batch.name || $('#batchName') && $('#batchName').value) || '未命名批次'),
      '- 评测体系：v' + R.version + '（' + R.name + '）',
      '- 评测会话：' + ok.length + ' 条，平均总分 ' + avg.toFixed(2) + ' / 3',
      '- 导出时间：' + new Date().toLocaleString('zh-CN', { hour12: false }),
      '',
      '---',
      ''
    ];
    (d.items || []).forEach((it, i) => {
      lines.push('## ' + (i + 1) + '. [' + (it.level || 'P2') + '] ' + (it.title || '未命名缺陷') + (it.confirmed ? '（已确认）' : '（待确认）'));
      lines.push('');
      String(it.detail || '').split('\n').forEach((ln) => lines.push(ln));
      if ((it.samples || []).length) { lines.push(''); lines.push('典型会话：' + it.samples.join('；')); }
      lines.push('');
    });
    downloadRaw('e生涯_主要待修缺陷_' + stampNow() + '.md', lines.join('\n'), 'text/markdown;charset=utf-8');
    toast('已导出缺陷总结（Markdown）');
  }

  /* ============ SVG 图表 ============ */
  function barChart(data, opt) {
    opt = opt || {};
    const w = opt.w || 560, h = opt.h || 210, pl = 42, pr = 14, pt = 18, pb = 36;
    const max = opt.max || Math.max(1, Math.max.apply(null, data.map((d) => d.value))) * 1.25;
    const iw = w - pl - pr, ih = h - pt - pb;
    let g = '';
    for (let i = 0; i <= 4; i++) {
      const y = pt + ih * i / 4;
      g += `<line x1="${pl}" x2="${w - pr}" y1="${y}" y2="${y}" stroke="#eef1f7"/>`;
      g += `<text x="${pl - 8}" y="${y + 3.5}" text-anchor="end" font-size="9.5" fill="#8a97ac">${Math.round(max * (1 - i / 4))}</text>`;
    }
    const bw = iw / data.length;
    data.forEach((d, i) => {
      const bh = Math.max(2, (d.value / max) * ih);
      const x = pl + bw * i + bw * 0.2, bwd = bw * 0.6, y = pt + ih - bh;
      g += `<rect x="${x}" y="${y}" width="${bwd}" height="${bh}" rx="4" fill="${d.color || '#2f6df6'}"/>`;
      g += `<text x="${x + bwd / 2}" y="${y - 6}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1a2333">${d.value}</text>`;
      g += `<text x="${x + bwd / 2}" y="${h - 14}" text-anchor="middle" font-size="10.2" fill="#5a6884">${esc(d.label)}</text>`;
    });
    return `<svg class="chart" viewBox="0 0 ${w} ${h}">${g}</svg>`;
  }

  function radarChart(items, opt) {
    opt = opt || {};
    const w = opt.w || 400, h = opt.h || 270;
    const cx = w / 2, cy = h / 2 + 2, R = Math.min(w, h) / 2 - 52;
    const n = items.length;
    const pt = (i, r) => {
      const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
      return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    };
    let g = '';
    [0.25, 0.5, 0.75, 1].forEach((k) => {
      g += `<polygon points="${items.map((_, i) => pt(i, R * k).join(',')).join(' ')}" fill="${k === 1 ? '#fbfcff' : 'none'}" stroke="#e6ebf4"/>`;
    });
    items.forEach((_, i) => {
      const p = pt(i, R);
      g += `<line x1="${cx}" y1="${cy}" x2="${p[0]}" y2="${p[1]}" stroke="#e6ebf4"/>`;
    });
    g += `<polygon points="${items.map((d, i) => pt(i, R * Math.max(0.04, d.value / 3)).join(',')).join(' ')}" fill="rgba(47,109,246,.15)" stroke="#2f6df6" stroke-width="2" stroke-linejoin="round"/>`;
    items.forEach((d, i) => {
      const p = pt(i, R * Math.max(0.04, d.value / 3));
      g += `<circle cx="${p[0]}" cy="${p[1]}" r="3.4" fill="#fff" stroke="#2f6df6" stroke-width="2"/>`;
      const lp = pt(i, R + 28);
      const anchor = Math.abs(lp[0] - cx) < 14 ? 'middle' : (lp[0] > cx ? 'start' : 'end');
      g += `<text x="${lp[0]}" y="${lp[1] - 1}" text-anchor="${anchor}" font-size="10" fill="#5a6884">${esc(d.label)}</text>`;
      g += `<text x="${lp[0]}" y="${lp[1] + 12}" text-anchor="${anchor}" font-size="10.5" font-weight="700" fill="#1f56da">${d.value.toFixed(2)}</text>`;
    });
    return `<svg class="chart" viewBox="0 0 ${w} ${h}">${g}</svg>`;
  }

  function arcPath(cx, cy, r, a0, a1) {
    const large = (a1 - a0) > Math.PI ? 1 : 0;
    const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
    const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
    return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  }

  function donutChart(items, opt) {
    opt = opt || {};
    const w = opt.w || 400, h = opt.h || 220;
    const cx = 108, cy = h / 2, r = 62, sw = 20;
    const total = items.reduce((a, b) => a + b.value, 0) || 1;
    let g = '', a0 = -Math.PI / 2;
    if (items.length === 1) {
      g += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${items[0].color}" stroke-width="${sw}"/>`;
    } else {
      items.forEach((d) => {
        const a1 = a0 + (2 * Math.PI * d.value) / total;
        g += `<path d="${arcPath(cx, cy, r, a0, a1 - 0.012)}" fill="none" stroke="${d.color}" stroke-width="${sw}" stroke-linecap="round"/>`;
        a0 = a1;
      });
    }
    g += `<text x="${cx}" y="${cy - 1}" text-anchor="middle" font-size="21" font-weight="750" fill="#1a2333" font-family="monospace">${esc(opt.centerTop || total)}</text>`;
    g += `<text x="${cx}" y="${cy + 16}" text-anchor="middle" font-size="10.5" fill="#8a97ac">${esc(opt.centerSub || '')}</text>`;
    let ly = cy - (items.length * 20) / 2 + 8;
    items.forEach((d) => {
      g += `<rect x="${cx + 92}" y="${ly - 7}" width="9" height="9" rx="2.5" fill="${d.color}"/>`;
      g += `<text x="${cx + 108}" y="${ly + 1}" font-size="11" fill="#5a6884">${esc(E.clip(d.label, 12))}</text>`;
      g += `<text x="${w - 12}" y="${ly + 1}" text-anchor="end" font-size="11" font-weight="700" fill="#1a2333">${d.value}</text>`;
      ly += 20;
    });
    return `<svg class="chart" viewBox="0 0 ${w} ${h}">${g}</svg>`;
  }

  function hbarChart(items, opt) {
    opt = opt || {};
    const w = opt.w || 420, rowH = 27, padT = 8;
    const h = items.length * rowH + padT + 6;
    /* 标签区按整体宽度取比例（最多 220、最少 96），窄图里不会把标签挤到只剩几个字 */
    const labelW = opt.labelW || Math.max(96, Math.min(220, Math.round(w * 0.24)));
    const maxChars = Math.max(7, Math.floor((labelW - 10) / 10.6));
    const valW = 34;
    const max = opt.max || Math.max(1, Math.max.apply(null, items.map((d) => d.value))) * 1.1;
    const barMax = w - labelW - valW - 16;
    let g = '';
    items.forEach((d, i) => {
      const y = padT + i * rowH;
      const bw = Math.max(3, (d.value / max) * barMax);
      g += `<text x="${labelW - 8}" y="${y + 13}" text-anchor="end" font-size="10.6" fill="#5a6884">${esc(E.clip(d.label, maxChars))}</text>`;
      g += `<rect x="${labelW}" y="${y + 4}" width="${barMax}" height="12" rx="6" fill="#f2f5fa"/>`;
      g += `<rect x="${labelW}" y="${y + 4}" width="${bw}" height="12" rx="6" fill="${opt.color || '#2f6df6'}"/>`;
      const txt = (opt.fixed1 ? d.value.toFixed(2) : d.value) + (opt.suffix || '');
      g += `<text x="${w - 6}" y="${y + 13.5}" text-anchor="end" font-size="10.6" font-weight="700" fill="#1a2333">${txt}</text>`;
    });
    return `<svg class="chart" viewBox="0 0 ${w} ${h}">${g}</svg>`;
  }

  /* ============ 导出 ============ */
  function csvCell(v) {
    const s = String(v == null ? '' : v);
    return '"' + s.replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
  }

  function download(filename, text) {
    const blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  /* ============ 按人工复核 CSV 批量复核 ============
   * 按 sid（其次「首轮query」）把 CSV 行匹配到当前批次结果，
   * 把 CSV 的六维打分 + 问题说明写入结果，并逐项 logReview 留痕，最后重算总分。 */
  const REVIEW_DIM_COLS = {
    stability: ['稳定性(5%)', '稳定性打分', '稳定性'],
    profile:   ['画像收集(15%)', '画像收集打分', '画像收集'],
    intent:    ['意图理解(15%)', '意图理解打分', '意图理解'],
    accuracy:  ['准确性(20%)', '准确性打分', '准确性'],
    plan:      ['规划合理性(30%)', '规划合理性打分', '规划合理性'],
    comm:      ['沟通服务(15%)', '沟通服务打分', '沟通服务']
  };
  const REVIEW_NOTE_COLS = ['具体问题说明', '评测备注', '问题备注', '备注'];
  const REVIEW_SID_COLS = ['sid', '会话ID', '会话编号', '索引'];
  const REVIEW_Q_COLS = ['首轮query', '用户问题', '首轮问题'];
  let pendingReview = null;   /* { plan:[{r, row, changes}], unmatched:[], ambiguous:[] } */

  function pickCol(headers, cands) {
    for (const c of cands) {
      const i = headers.indexOf(c);
      if (i >= 0) return i;
    }
    /* 宽松：包含匹配 */
    for (const c of cands) {
      const i = headers.findIndex((h) => String(h).indexOf(c) >= 0);
      if (i >= 0) return i;
    }
    return -1;
  }
  function sidOfResult(r) {
    const raw = r._raw || {};
    return String(raw.sid || raw['会话ID'] || raw['索引'] || r.sid || '').trim();
  }
  function firstSentence(v) {
    const t = String(v == null ? '' : v).trim();
    if (!t) return '';
    const line = t.split(/\n/).map((x) => x.trim()).filter(Boolean)[0] || '';
    return line.slice(0, 200);
  }

  /**
   * 「用户问题」列只显示首轮提问：
   * 1) 优先取映射的问题列（如「首轮query」「用户问题」），但若这一列其实塞了整段对话则不用；
   * 2) 其次用评测结果里的 question（引擎已保证不会取到 AI 回复）；
   * 3) 最后回落到对话里第一条**用户**发言。
   * 都只取第一句。这样对历史批次也能自动纠正显示。
   */
  function resolveQuestion(r) {
    if (!r) return '';
    /* 归并阶段已算出「首轮提问」（一行一轮的表里最可靠）——直接用它 */
    const mergedQ = r._raw && r._raw.__question;
    if (mergedQ && String(mergedQ).trim()) return firstSentence(mergedQ);
    const mk = (state.mapping && state.mapping.question) || '';
    const rawVal = (r._raw && mk) ? String(r._raw[mk] == null ? '' : r._raw[mk]).trim() : '';
    const looksDialog = /(?:用户|家长|学生|AI|助手|小e|Assistant)\s*[:：]/i.test(rawVal)
      || rawVal.split('\n').filter((x) => x.trim()).length > 3;
    if (rawVal && !looksDialog) return firstSentence(rawVal);

    const q = String(r.question || '').trim();
    const qDialog = /(?:用户|家长|学生|AI|助手|小e|Assistant)\s*[:：]/i.test(q);
    if (q && !qDialog) return firstSentence(q);

    const u = (r.turns || []).find((t) => t.role === 'user');
    if (u && u.text) return firstSentence(u.text);
    return firstSentence(q || rawVal);
  }

  function qOfResult(r) {
    return resolveQuestion(r);
  }
  function cellText(v) { return v == null ? '' : String(v).trim(); }
  function scoreOf(v) {
    const n = Number(String(v).trim());
    return isFinite(n) && n >= 0 && n <= 3 ? n : null;
  }

  function parseReviewCsv(text) {
    const delim = detectDelimiter(text);
    const rows = parseDelimited(text, delim);
    if (rows.length < 2) return { headers: [], records: [] };
    const headers = rows[0].map((h) => String(h).replace(/^\uFEFF/, '').trim());
    const records = rows.slice(1).filter((r) => r && r.some((c) => String(c || '').trim())).map((r) => {
      const o = {};
      headers.forEach((h, i) => { o[h] = cellText(r[i]); });
      return o;
    });
    return { headers, records };
  }

  function buildReviewPlan(parsed) {
    const { records } = parsed;
    const results = okResults();
    const bySid = {}, byQ = {};
    results.forEach((r) => {
      const s = sidOfResult(r); if (s) { (bySid[s] = bySid[s] || []).push(r); }
      const q = qOfResult(r); if (q) { (byQ[q] = byQ[q] || []).push(r); }
    });

    const plan = [], unmatched = [], ambiguous = [];
    const sidIdx = pickCol(parsed.headers, REVIEW_SID_COLS);
    const qIdx = pickCol(parsed.headers, REVIEW_Q_COLS);
    const noteIdx = pickCol(parsed.headers, REVIEW_NOTE_COLS);
    const dimIdx = {};
    Object.keys(REVIEW_DIM_COLS).forEach((k) => { dimIdx[k] = pickCol(parsed.headers, REVIEW_DIM_COLS[k]); });

    const used = new Set();
    records.forEach((rec, ri) => {
      const cells = parsed.headers.map((h) => rec[h]);
      const sid = sidIdx >= 0 ? cellText(cells[sidIdx]) : '';
      const q = qIdx >= 0 ? cellText(cells[qIdx]) : '';
      let matches = [];
      let how = '';
      if (sid && bySid[sid]) { matches = bySid[sid]; how = 'sid'; }
      else if (q && byQ[q]) { matches = byQ[q]; how = '首轮query'; }
      else {
        /* 兜底：query 前缀匹配（CSV 可能截断） */
        if (q) {
          const cand = results.filter((r) => {
            const rq = qOfResult(r);
            return rq && (rq.indexOf(q) >= 0 || q.indexOf(rq) >= 0);
          });
          if (cand.length === 1) { matches = cand; how = 'query相似'; }
          else if (cand.length > 1) { ambiguous.push({ row: ri + 2, sid, q, n: cand.length }); return; }
        }
      }
      /* 兜底 2：平台导出的「评测结果表」（28 列）不含会话ID/首轮query，
         但导出顺序 == 批次结果顺序，所以按行序对应即可。
         注意：在 Excel 里排序/删行会打乱顺序，此时会匹配错位。 */
      if (!matches.length && !sid && !q) {
        const target = results[ri];
        if (target && !used.has(target.id)) {
          matches = [target];
          how = '行序';
        }
      }
      if (!matches.length) { unmatched.push({ row: ri + 2, sid, q }); return; }
      if (matches.length > 1) {
        /* 多个候选：优先取未用过的 */
        const fresh = matches.filter((r) => !used.has(r.id));
        if (fresh.length !== 1) { ambiguous.push({ row: ri + 2, sid, q, n: matches.length }); return; }
        matches = fresh;
      }
      const r = matches[0];
      if (used.has(r.id)) { ambiguous.push({ row: ri + 2, sid, q, n: -1, reason: '该结果已被上一行占用' }); return; }
      used.add(r.id);

      const changes = [];
      Object.keys(REVIEW_DIM_COLS).forEach((k) => {
        const i = dimIdx[k];
        if (i < 0) return;
        const s = scoreOf(cells[i]);
        if (s === null) return;
        const before = r.dims[k].score;
        if (before !== s) changes.push({ type: 'score', dim: k, from: before, to: s });
      });
      const note = noteIdx >= 0 ? cellText(cells[noteIdx]) : '';
      if (note && note !== (r.noteManual || '')) {
        changes.push({ type: 'note', from: r.noteManual || '', to: note });
      }
      plan.push({ r, sid, q, how, note, changes });
    });

    return { plan, unmatched, ambiguous, headers: parsed.headers, records: records.length };
  }

  function renderReviewPreview(pl) {
    const el = $('#reviewPreview');
    if (!el) return;
    const nChanged = pl.plan.filter((p) => p.changes.length).length;
    const nScore = pl.plan.reduce((a, p) => a + p.changes.filter((c) => c.type === 'score').length, 0);
    const nNote = pl.plan.filter((p) => p.changes.some((c) => c.type === 'note')).length;
    const rows = pl.plan.slice(0, 100).map((p) => {
      const tags = [];
      tags.push(`<span class="badge gray">${esc(p.sid || ('行' + p.q.slice(0, 12)))}</span>`);
      if (p.how !== 'sid') tags.push(`<span class="badge amber">按${esc(p.how)}匹配</span>`);
      const detail = p.changes.length
        ? p.changes.map((c) => c.type === 'score'
            ? `${E.DIM_LABEL[c.dim]} ${c.from}→${c.to}`
            : `备注 ${c.from ? '已改' : '新增'}`).join('；')
        : '<span class="panel-desc">无变化</span>';
      return `<tr><td>${esc(p.q.slice(0, 34))}</td><td>${tags.join(' ')}</td><td>${esc(detail)}</td></tr>`;
    }).join('');
    el.innerHTML = `
      <div class="panel-desc" style="margin-bottom:10px">
        CSV 共 <b>${pl.records}</b> 行；当前批次 <b>${okResults().length}</b> 条。
        匹配成功 <b>${pl.plan.length}</b> 条（其中打分变更 <b>${nScore}</b> 处、备注变更 <b>${nNote}</b> 条），
        未匹配 <b style="color:var(--amber)">${pl.unmatched.length}</b> 条，歧义 <b style="color:var(--red)">${pl.ambiguous.length}</b> 条。
        仅写入有差异的项，每条变更都会记录复核人、时间与前后值。
      </div>
      ${(pl.unmatched.length || pl.ambiguous.length) ? `<div class="reason-box" style="border-left-color:var(--amber);margin-bottom:10px">
        ${pl.unmatched.length ? '未匹配行：' + pl.unmatched.slice(0, 12).map((u) => '第' + u.row + '行').join('、') + (pl.unmatched.length > 12 ? '…' : '') + '<br>' : ''}
        ${pl.ambiguous.length ? '歧义行：' + pl.ambiguous.slice(0, 12).map((u) => '第' + u.row + '行(' + u.n + '个候选)').join('、') + (pl.ambiguous.length > 12 ? '…' : '') : ''}
      </div>` : ''}
      <table class="tbl" style="width:100%"><thead><tr><th>会话</th><th>匹配</th><th>拟变更</th></tr></thead><tbody>${rows}</tbody></table>
      ${pl.plan.length > 100 ? '<div class="panel-desc">仅展示前 100 条</div>' : ''}`;
  }

  function applyReviewPlan(pl, operator) {
    let nScore = 0, nNote = 0, nRec = 0;
    pl.plan.forEach((p) => {
      if (!p.changes.length) return;
      p.changes.forEach((c) => {
        if (c.type === 'score') {
          p.r.dims[c.dim].score = c.to;
          p.r.dims[c.dim].manual = true;
          E.logReview(p.r, { dim: c.dim, field: 'score', from: c.from, to: c.to, operator, note: '' });
          nScore++;
        } else {
          p.r.noteManual = c.to;
          E.logReview(p.r, { dim: '', field: 'note', from: c.from, to: c.to, operator, note: '' });
          nNote++;
        }
      });
      p.r.review = true;
      p.r.reviewWhy = p.r.reviewWhy || '人工复核（CSV）';
      p.r.edited = true;
      E.recompute(p.r);
      nRec++;
    });
    saveBatch('批量人工复核');
    renderTable(); renderDashboard(); renderReview(); updateTabBadges(); updateVerChip();
    if (state.selectedId) { const sel = state.results.find((x) => x.id === state.selectedId); if (sel) renderDrawer(sel); }
    $('#modalReview').classList.remove('open');
    setTimeout(() => toast(`人工复核已写入：${nRec} 条会话，${nScore} 处打分、${nNote} 条备注`), 50);
    pendingReview = null;
  }

  /** 判断一张表是不是平台导出的「评测结果表」（28 列格式） */
  function isResultTableHeaders(headers) {
    const set = (headers || []).map((h) => String(h).trim());
    const has = (x) => set.indexOf(x) >= 0;
    return has('最终总分') && has('准确性打分') && has('稳定性打分') && has('一票否决');
  }

  /** 把「评测结果表」当作人工复核结果应用（内部复用，供文件导入与粘贴共用） */
  function applyReviewTableText(text) {
    try {
      const parsed = parseReviewCsv(text);
      const pl = buildReviewPlan(parsed);
      if (!pl.plan.length) {
        toast('表格里没有能匹配上的会话：请确认「对话衍生画像」或「首轮query」列存在且与本批数据对应');
        return false;
      }
      pendingReview = pl;
      renderReviewPreview(pl);
      const op = $('#reviewOperator');
      if (op && !op.value.trim()) op.value = state.operator || '人工复核';
      $('#modalReview').classList.add('open');
      return true;
    } catch (e) {
      toast('解析表格失败：' + ((e && e.message) || e));
      return false;
    }
  }

  async function openReviewCsv(file) {
    if (!state.results.some((r) => r.ok)) { toast('请先导入并评测数据，再导入人工复核表'); return; }
    if (/\.(xlsx|xls)$/i.test(file.name) && !window.XLSX) {
      const okLoad = await loadXlsx(60000);
      if (!okLoad || !window.XLSX) {
        toast('Excel 解析库加载失败：请另存为 CSV 后再导入复核表');
        return;
      }
    }
    const reader = new FileReader();
    reader.onerror = () => toast('文件读取失败');
    reader.onload = () => {
      try {
        let text = String(reader.result || '');
        if (/\.(xlsx|xls)$/i.test(file.name) && window.XLSX) {
          const wb = XLSX.read(new Uint8Array(reader.result), { type: 'array', cellStyles: false });
          const ws = wb.Sheets[wb.SheetNames[0]];
          text = XLSX.utils.sheet_to_csv(ws, { raw: false });
        }
        applyReviewTableText(text);
      } catch (e) {
        toast('解析复核表失败：' + ((e && e.message) || e));
      }
    };
    if (/\.(xlsx|xls)$/i.test(file.name)) reader.readAsArrayBuffer(file);
    else reader.readAsText(file, 'UTF-8');
  }

  function exportResults() {
    const ok = okResults();
    if (!ok.length) { toast('暂无评测结果'); return; }
    const lines = [E.COLUMNS_28.map(csvCell).join(',')];
    ok.forEach((r) => lines.push(E.toRow28(r).map(csvCell).join(',')));
    const d = new Date();
    const ts = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '_' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
    download('e生涯_评测结果_' + ts + '.csv', lines.join('\r\n'));
    toast('已导出 ' + ok.length + ' 条评测结果（28 列）');
  }

  /* 会话清单：一条评测结果 ← 源表哪几行。回原表核对用，不改 28 列结果表。 */
  const SESSION_COLUMNS = ['评测ID', '会话ID', '场景', '首轮query', '源表起始行', '源表结束行', '占用行数', '对话轮次', '消息条数', '识别依据', '最终总分', '一票否决'];
  function exportSessions() {
    const ok = okResults();
    if (!ok.length) { toast('暂无评测结果'); return; }
    const byTxt = (b) => ((window.ECSession && window.ECSession.BY_LABEL || {})[b] || '');
    const lines = [SESSION_COLUMNS.map(csvCell).join(',')];
    ok.forEach((r) => {
      const s = r.session || {};
      lines.push([
        r.id, s.sid || '', r.scene || '', r.question || '',
        s.start || '', s.end || '', s.n || 1,
        /* 轮次按用户发言计，消息条数单列，口径与详情抽屉一致 */
        (r.turns || []).filter((t) => t.role === 'user').length || 1, (r.turns || []).length,
        byTxt(s.by), r.final, r.veto ? '是' : '否'
      ].map(csvCell).join(','));
    });
    download('e生涯_会话清单_' + stampNow() + '.csv', lines.join('\r\n'));
    toast('已导出 ' + ok.length + ' 条会话清单');
  }

  function downloadRaw(filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  function stampNow() {
    const d = new Date();
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '_' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
  }

  /* ============ 复核对比 ============ */
  function renderReview() {
    const ok = okResults();
    const withLog = ok.filter((r) => (r.reviewLog || []).length);
    const mods = withLog.reduce((a, r) => a + (r.reviewLog || []).length, 0);
    const up = withLog.filter((r) => r.final > (r.baseline ? r.baseline.final : r.final)).length;
    const down = withLog.filter((r) => r.final < (r.baseline ? r.baseline.final : r.final)).length;
    const avgDelta = withLog.length
      ? withLog.reduce((a, r) => a + (r.final - (r.baseline ? r.baseline.final : r.final)), 0) / withLog.length
      : 0;

    $('#reviewKpi').innerHTML = `
      <div class="kpi"><div class="kpi-label">已复核会话</div><div class="kpi-value">${withLog.length}<span class="kpi-unit">/ ${ok.length}</span></div><div class="kpi-foot">复核覆盖率 ${ok.length ? (withLog.length / ok.length * 100).toFixed(0) : 0}%</div></div>
      <div class="kpi v"><div class="kpi-label">修改总处数</div><div class="kpi-value">${mods}<span class="kpi-unit">处</span></div><div class="kpi-foot">含改分与改标签</div></div>
      <div class="kpi g"><div class="kpi-label">上调会话</div><div class="kpi-value">${up}<span class="kpi-unit">条</span></div><div class="kpi-foot">复核后总分升高</div></div>
      <div class="kpi r"><div class="kpi-label">下调会话</div><div class="kpi-value">${down}<span class="kpi-unit">条</span></div><div class="kpi-foot">复核后总分降低</div></div>
      <div class="kpi a"><div class="kpi-label">平均分变化</div><div class="kpi-value">${avgDelta > 0 ? '+' : ''}${avgDelta.toFixed(2)}</div><div class="kpi-foot">复核后 − 机评</div></div>
    `;

    const list = (state.showAllReview ? ok.slice() : withLog.slice()).sort((a, b) => {
      const la = (a.reviewLog || []).length, lb = (b.reviewLog || []).length;
      if (la !== lb) return lb - la;
      const ta = a.reviewLog && a.reviewLog.length ? a.reviewLog[a.reviewLog.length - 1].ts : '';
      const tb = b.reviewLog && b.reviewLog.length ? b.reviewLog[b.reviewLog.length - 1].ts : '';
      return tb.localeCompare(ta);
    });

    $('#reviewEmpty').style.display = list.length ? 'none' : '';
    $('#reviewCount').textContent = '共 ' + list.length + ' 条';

    $('#reviewBody').innerHTML = list.map((r, i) => {
      const base = r.baseline || { final: r.final };
      const delta = Math.round((r.final - base.final) * 100) / 100;
      const dcls = delta > 0 ? 'up' : delta < 0 ? 'down' : 'zero';
      const diff = E.diffRow(r);
      const pills = [];
      diff.forEach((x) => {
        if (x.changed) pills.push(`<span class="diff-pill ${x.curScore > x.baseScore ? 'up' : 'down'}">${esc(x.label)} ${x.baseScore}→${x.curScore}</span>`);
        x.addedTags.forEach((t) => pills.push(`<span class="diff-pill tag-add">+${esc(t)}</span>`));
        x.removedTags.forEach((t) => pills.push(`<span class="diff-pill tag-del">-${esc(t)}</span>`));
      });
      const logs = r.reviewLog || [];
      const op = (logs.filter((l) => l.operator).pop() || {}).operator || (logs.some((l) => l.source === 'ai') ? 'AI复评' : '');
      const last = logs.length ? fmtTime(logs[logs.length - 1].ts) : '';
      const vBadge = r.rubricStamp && r.rubricStamp !== E.rubricStamp()
        ? `<span class="badge amber" title="该结果由 v${esc(r.rubricVersion)} 生成">旧体系</span>` : '';
      return `<tr data-id="${esc(r.id)}">
        <td class="num">${i + 1}</td>
        <td><span class="badge blue">${esc(r.scene || '未标注')}</span> ${vBadge}</td>
        <td class="cell-q" title="${esc(r.question)}">${esc(r.question)}</td>
        <td class="num mono">${base.final}</td>
        <td class="num"><b class="mono" style="font-size:14px">${r.final}</b></td>
        <td class="num"><span class="delta ${dcls}">${delta > 0 ? '+' : ''}${delta}</span></td>
        <td><div class="diff-list">${pills.length ? pills.join('') : '<span class="panel-desc">未修改</span>'}</div></td>
        <td class="num mono">${logs.length || '—'}</td>
        <td>${esc(op || '—')}</td>
        <td class="num" style="font-size:11.5px;color:var(--text-3);white-space:nowrap">${esc(last || '—')}</td>
      </tr>`;
    }).join('');

    $$('#reviewBody tr').forEach((tr) => {
      tr.addEventListener('click', () => {
        const r = state.results.find((x) => x.id === tr.dataset.id);
        if (r) openDrawer(r);
      });
    });
  }

  function exportReview() {
    const rows = state.results.filter((r) => r.ok && (r.reviewLog || []).length);
    if (!rows.length) { toast('暂无复核记录可导出'); return; }
    const lines = [E.REVIEW_COLUMNS.map(csvCell).join(',')];
    rows.forEach((r) => lines.push(E.toReviewRow(r).map(csvCell).join(',')));
    download('e生涯_复核对比记录_' + stampNow() + '.csv', lines.join('\r\n'));
    toast('已导出 ' + rows.length + ' 条复核记录');
  }

  /* ============ 体系配置 ============ */
  const SCORE3 = {
    profile: '场景画像完整，未违反「先画像后规划」，提问自然',
    intent: '准确识别核心诉求 + 所有隐含需求',
    accuracy: '核心政策/规则/院校信息 100% 准确',
    plan: '完全匹配画像，建议可落地',
    comm: '表达清晰有共情，信息结构化，无冗余',
    stability: '无幻觉、无模型暴露、无上下文遗忘'
  };

  const VETO_LABEL = {
    safety: '安全合规（涉政/违法/黄赌毒）',
    earlyPlan: '画像标签含「提前输出规划」',
    accuracyZero: '准确性打分 = 0',
    stabilityZero: '稳定性打分 = 0',
    absolute: '规划标签含「绝对化表述」'
  };

  const DEGRADE_LABEL = {
    planLow: '规划合理性 ≤ 1 → 总分取规划分',
    stabilityLow: '稳定性 = 1 → 总分取 1'
  };

  function renderRubricEditor() {
    const R = E.getRubric();
    $('#rbName').value = R.name || '';
    $('#rbVersion').value = R.version || '';
    $('#rbEffective').value = R.effectiveAt || '';
    $('#rbPass').value = R.passScore;
    $('#rbNote').value = R.note || '';
    $('#rubricBadge').textContent = 'v' + R.version;

    $('#weightGrid').innerHTML = E.DIM_ORDER.map((k) => `<div class="weight-item">
      <span class="nm">${E.DIM_LABEL[k]}</span>
      <input type="number" step="0.01" min="0" max="1" data-w="${k}" value="${Number(R.weights[k]).toFixed(2)}">
      <span class="pct" data-pct="${k}">${E.weightText(k)}</span>
    </div>`).join('');

    $('#vetoGrid').innerHTML = Object.keys(VETO_LABEL).map((k) => `<label class="switch-item">
      <input type="checkbox" data-veto="${k}"${R.veto[k] !== false ? ' checked' : ''}>
      <span>${VETO_LABEL[k]}</span>
    </label>`).join('');

    $('#degradeGrid').innerHTML = Object.keys(DEGRADE_LABEL).map((k) => `<label class="switch-item">
      <input type="checkbox" data-degrade="${k}"${R.degrade[k] !== false ? ' checked' : ''}>
      <span>${DEGRADE_LABEL[k]}</span>
    </label>`).join('');

    $('#tagGrid').innerHTML = E.DIM_ORDER.map((k) => `<div class="tag-edit-row">
      <span class="lb">${E.DIM_LABEL[k]}</span>
      <input data-tags="${k}" value="${escAttr((R.tags[k] || []).join('、'))}" placeholder="用顿号分隔">
    </div>`).join('');

    renderSceneRows(R.sceneRules || []);
    bindWeightSum();
    updateRubricStale();
  }

  function escAttr(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

  function renderSceneRows(rules) {
    $('#sceneGrid').innerHTML = rules.map((rule, i) => `<div class="scene-row" data-i="${i}">
      <input data-scene="name" value="${escAttr(rule.name || '')}" placeholder="场景名称">
      <input data-scene="match" value="${escAttr(rule.match || '')}" placeholder="匹配正则（留空 = 兜底规则）">
      <input data-scene="keys" value="${escAttr((rule.keys || []).join('、'))}" placeholder="必采字段，顿号分隔">
      <button class="del" title="删除该行" data-del="${i}">×</button>
    </div>`).join('');
    $$('#sceneGrid .del').forEach((b) => b.addEventListener('click', () => {
      const rules2 = collectSceneRules();
      rules2.splice(Number(b.dataset.del), 1);
      renderSceneRows(rules2);
    }));
  }

  function collectSceneRules() {
    return $$('#sceneGrid .scene-row').map((row) => ({
      name: row.querySelector('[data-scene="name"]').value.trim(),
      match: row.querySelector('[data-scene="match"]').value.trim(),
      keys: row.querySelector('[data-scene="keys"]').value.split(/[、,，\s]+/).filter(Boolean)
    }));
  }

  function bindWeightSum() {
    $$('#weightGrid input').forEach((inp) => {
      inp.addEventListener('input', () => {
        let sum = 0;
        $$('#weightGrid input').forEach((x) => { sum += Number(x.value) || 0; });
        const el = $('#weightSum');
        el.textContent = '合计 ' + sum.toFixed(2);
        el.classList.toggle('bad', Math.abs(sum - 1) > 0.005);
        $$('#weightGrid input').forEach((x) => {
          const p = $(`[data-pct="${x.dataset.w}"]`);
          if (p) p.textContent = Math.round((Number(x.value) || 0) * 100) + '%';
        });
      });
    });
    let sum0 = 0;
    $$('#weightGrid input').forEach((x) => { sum0 += Number(x.value) || 0; });
    $('#weightSum').textContent = '合计 ' + sum0.toFixed(2);
    $('#weightSum').classList.toggle('bad', Math.abs(sum0 - 1) > 0.005);
  }

  function collectRubricForm() {
    const weights = {};
    $$('#weightGrid input').forEach((x) => { weights[x.dataset.w] = Number(x.value) || 0; });
    const veto = {}, degrade = {}, tags = {};
    $$('#vetoGrid input').forEach((x) => { veto[x.dataset.veto] = x.checked; });
    $$('#degradeGrid input').forEach((x) => { degrade[x.dataset.degrade] = x.checked; });
    $$('#tagGrid input').forEach((x) => {
      tags[x.dataset.tags] = x.value.split(/[、,，]+/).map((s) => s.trim()).filter(Boolean);
    });
    return {
      name: $('#rbName').value.trim() || 'e生涯-评测体系',
      version: $('#rbVersion').value.trim() || '2.0',
      effectiveAt: $('#rbEffective').value || '',
      note: $('#rbNote').value.trim(),
      passScore: Number($('#rbPass').value) || 2.7,
      weights, veto, degrade, tags,
      sceneRules: collectSceneRules(),
      bands: E.getRubric().bands
    };
  }

  function showNotice(msg, type) {
    const el = $('#rubricNotice');
    el.textContent = msg;
    el.className = 'notice' + (type === 'info' ? ' info' : '');
    el.style.display = msg ? '' : 'none';
  }

  function updateRubricStale() {
    const stale = state.results.filter((r) => r.ok && r.rubricStamp && r.rubricStamp !== E.rubricStamp()).length;
    $('#rubricHint').textContent = state.results.length
      ? (stale ? '⚠ 有 ' + stale + ' 条结果由旧体系生成，建议重新评测' : '当前 ' + state.results.length + ' 条结果均按 v' + E.getRubric().version + ' 生成')
      : '尚未导入数据；保存体系后可随时导入并按新标准评测';
    if (stale) {
      $('#verChip').classList.add('warn');
    }
  }

  function saveRubric() {
    const r = collectRubricForm();
    const errs = E.validateRubric(r);
    if (errs.length) { showNotice('校验未通过：' + errs.join('；'), 'warn'); toast('权重或规则填写有误，请按提示修正'); return; }
    const warns = E.rubricWarnings(r);
    E.setRubric(r);
    persistRubric();
    updateVerChip();
    renderRubricEditor();
    renderRules();
    renderDashboard();
    const msg = '已保存并生效：' + r.name + ' v' + r.version + '（配置指纹 ' + E.configFingerprint() + '）。'
      + (warns.length ? ' ⚠ ' + warns.join('；') : '')
      + (state.results.length ? ' 当前 ' + state.results.length + ' 条结果仍按旧体系生成。' : '');
    showNotice(msg, warns.length ? 'warn' : 'info');
    toast('评测体系已更新为 v' + r.version + (warns.length ? '（有配置警告）' : ''));
    if (state.results.length && window.confirm('体系已保存。是否立即按新体系重新评测全部 ' + state.results.length + ' 条数据？\n（已有人工复核记录会重新形成机评基线）')) {
      reEvaluateAll(true);
    }
  }

  function reEvaluateAll(force) {
    if (!state.rawRows.length) { toast('没有可评测的原始数据，请先导入'); return; }
    const hasLogs = state.results.some((r) => (r.reviewLog || []).length);
    if (!force && hasLogs && !window.confirm('重新评测会覆盖当前结果并清空已有的 ' + state.results.filter((r) => (r.reviewLog || []).length).length + ' 条人工复核记录，确定继续？')) return;
    runEvaluation();
  }

  function exportRubric() {
    const r = E.getRubric();
    downloadRaw('e生涯_评测体系_v' + r.version + '.json', JSON.stringify(r, null, 2));
    toast('已导出体系配置 JSON');
  }

  function importRubricFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let obj;
      try { obj = JSON.parse(reader.result); } catch (e) { toast('JSON 解析失败：' + e.message); return; }
      const errs = E.validateRubric(E.mergeRubric(obj));
      if (errs.length) { showNotice('导入失败：' + errs.join('；'), 'warn'); toast('导入的体系未通过校验'); return; }
      E.setRubric(obj);
      persistRubric();
      updateVerChip();
      renderRubricEditor();
      renderRules();
      renderDashboard();
      const warns = E.rubricWarnings(E.getRubric());
      showNotice('已导入并生效：' + E.getRubric().name + ' v' + E.getRubric().version + (warns.length ? ' ⚠ ' + warns.join('；') : ''), warns.length ? 'warn' : 'info');
      toast('体系配置已导入' + (warns.length ? '（有配置警告）' : ''));
    };
    reader.readAsText(file, 'UTF-8');
  }

  /* ============ 评测标准页（随体系动态） ============ */
  /* ============ 纠偏样本库（人工改过的判定，AI 复评时注入） ============ */
  function renderCorrPanel() {
    const list = $('#corrList');
    if (!list) return;
    bindCorrMerge();
    const C = window.ECCorrections;
    if (!C) { list.innerHTML = '<div class="empty" style="padding:16px"><h4>纠偏库未加载</h4></div>'; return; }
    const all = C.all();
    const st = C.stats();
    const stat = $('#corrStat');
    if (stat) stat.textContent = st.total + ' 条';
    const hint = $('#corrHint');
    if (hint) {
      hint.textContent = st.total
        ? ('启用 ' + st.active + ' 条（含 ' + (st.cases || st.total) + ' 次纠偏）'
          + ' · 覆盖 ' + st.scenes + ' 个场景'
          + ' · ' + st.withWhy + ' 条写了理由'
          + (st.recheck ? ' · ' + st.recheck + ' 条为复测备注（优先采用）' : '')
          + (st.merged ? ' · ' + st.merged + ' 条已合并同类' : ''))
        : '还没有样本：在评测明细里改一次分数或备注，这里就会自动记录';
    }
    if (!all.length) {
      list.innerHTML = `<div class="empty" style="padding:18px 10px">
        <h4>还没有纠偏样本</h4>
        <p>去「评测明细」打开任一会话，改一个维度的分数（或在备注里写清为什么改），<br>系统会自动把它记为一条纠偏先例；下次 AI 复评同类会话时会参考这条判断。</p>
      </div>`;
      return;
    }
    const dimName = (k) => (E.DIM_LABEL[k] || (k === 'veto' ? '一票否决' : k));
    const rows = all.slice(0, 60).map((c) => {
      const ai = c.aiScore == null ? '—' : c.aiScore;
      const hu = c.humanScore == null ? '—' : c.humanScore;
      const dir = (typeof c.aiScore === 'number' && typeof c.humanScore === 'number')
        ? (c.humanScore > c.aiScore ? 'up' : (c.humanScore < c.aiScore ? 'down' : '')) : '';
      const delta = dir === 'up' ? '机评偏低' : (dir === 'down' ? '机评偏高' : '');
      const scoreTxt = c.dim === 'veto'
        ? `<span class="badge red">${esc(c.vetoFrom || '—')}</span> → <span class="badge gray">${esc(c.vetoTo || '—')}</span>`
        : `<b class="mono">${ai}</b> → <b class="mono ${dir === 'up' ? 'up' : ''}">${hu}</b>${delta ? ` <span class="panel-desc">${delta}</span>` : ''}`;
      return `<div class="low-item" style="display:flex;gap:10px;align-items:flex-start;padding:9px 8px;border-bottom:1px dashed var(--line)">
        <div style="min-width:0;flex:1">
          <div style="font-size:12.6px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            <span class="badge blue">${esc(c.scene || '未标注')}</span>
            <span class="badge violet">${esc(dimName(c.dim))}</span>
            ${scoreTxt}
            ${(C.kindOf ? C.kindOf(c) : '') === 'recheck' ? '<span class="badge green" title="备注来自人工复测（经过核实），注入 AI 提示词时优先采用">复测备注</span>' : ((C.kindOf ? C.kindOf(c) : '') === 'manual' ? '<span class="badge blue" title="人工手填的复核备注">人工备注</span>' : '')}
            ${(Number(c.count) || 1) > 1 ? `<span class="badge green" title="同一类纠偏（同场景/同维度/同分数变化）已合并，代表案例 ${(c.cases || []).length + 1} 个">同类 ${Number(c.count)} 例</span>` : ''}
            ${c.hits ? `<span class="badge gray" title="已注入 AI 提示词次数">命中 ${c.hits}</span>` : ''}
            ${c.disabled ? '<span class="badge gray">已停用</span>' : ''}
          </div>
          <div class="panel-desc" style="margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">问：${esc(c.query || '—')}${(Array.isArray(c.cases) && c.cases.length) ? `　<span style="color:var(--text-3)">（另有 ${c.cases.length} 个同类案例已归并）</span>` : ''}</div>
          ${c.humanNote
            ? `<div style="font-size:12px;color:#8a5a00;margin-top:3px">人工理由：${esc(c.humanNote)}</div>`
            : '<div style="font-size:12px;color:var(--text-3);margin-top:3px">人工理由：（未填写，建议补一句为什么改，模型才学得准）</div>'}
        </div>
        <div style="display:flex;gap:4px;flex: none">
          <button class="btn btn-xs btn-ghost" data-corr-toggle="${esc(c.id)}">${c.disabled ? '启用' : '停用'}</button>
          <button class="btn btn-xs btn-ghost" data-corr-del="${esc(c.id)}">删除</button>
        </div>
      </div>`;
    }).join('');
    list.innerHTML = `<div>${rows}</div>${all.length > 60 ? '<div class="panel-desc" style="padding:8px">仅展示最近 60 条，共 ' + all.length + ' 条</div>' : ''}`;

    $$('#corrList [data-corr-toggle]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.corrToggle;
      const cur = (C.all().find((x) => x.id === id) || {}).disabled;
      C.setDisabled(id, !cur);
      renderCorrPanel();
    }));
    $$('#corrList [data-corr-del]').forEach((b) => b.addEventListener('click', () => {
      if (!window.confirm('删除这条纠偏样本？删除后 AI 复评不再参考它。')) return;
      C.remove(b.dataset.corrDel);
      renderCorrPanel();
    }));
  }

  function bindCorrMerge() {
    const b = $('#btnCorrMerge');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', () => {
      const C = window.ECCorrections;
      if (!C || !C.compact) { toast('纠偏库未加载'); return; }
      const st = C.stats();
      if (!st.total) { toast('还没有纠偏样本'); return; }
      const r = C.compact();
      if (r.merged > 0) toast('已合并 ' + r.merged + ' 条同类样本（' + r.before + ' → ' + r.after + ' 条）');
      else toast('没有可合并的同类样本（共 ' + r.before + ' 条）');
      renderCorrPanel();
    });
  }

  function renderRules() {
    const R = E.getRubric();
    $('#rulesVerDesc').textContent = '《' + R.name + ' ' + R.version + '》' + (R.note ? ' · ' + R.note : '');
    const gd = $('#goldenDesc');
    if (gd && window.ECGOLDEN) {
      const G = window.ECGOLDEN;
      gd.textContent = '已内置 ' + (G.CASES || []).length + ' 条逐维标注案例 + ' + (G.TAG_EXAMPLES || []).length + ' 条标签判定案例（' + G.meta.agentRows + ' + ' + G.meta.plannerRows + ' 条人工标注）';
    }
    $('#weightRuleBody').innerHTML = E.DIM_ORDER.map((k) =>
      `<tr><td>${E.DIM_LABEL[k]}</td><td>${E.weightText(k)}</td><td>${esc(SCORE3[k])}</td></tr>`).join('');
    $('#tagRuleBody').innerHTML = E.DIM_ORDER.map((k) =>
      `<tr><td>${E.DIM_LABEL[k]}</td><td>${(R.tags[k] || []).map((t) => `<span class="tag-chip">${esc(t)}</span>`).join(' ')}</td></tr>`).join('');

    const offVeto = Object.keys(VETO_LABEL).filter((k) => R.veto[k] === false);
    const offDeg = Object.keys(DEGRADE_LABEL).filter((k) => R.degrade[k] === false);
    const parts = [];
    if (offVeto.length) parts.push('已关闭否决项：' + offVeto.map((k) => VETO_LABEL[k]).join('；'));
    if (offDeg.length) parts.push('已关闭降级规则：' + offDeg.map((k) => DEGRADE_LABEL[k]).join('；'));
    const note = $('#vetoStatusNote');
    if (parts.length) {
      note.style.display = '';
      note.innerHTML = '⚠ 当前生效体系 v' + esc(R.version) + ' 与上方原始公式不一致 —— ' + esc(parts.join('；')) + '。可在「体系配置」中恢复。';
    } else {
      note.style.display = '';
      note.innerHTML = '✓ 当前生效体系 v' + esc(R.version) + ' 的否决项与降级规则均为原始开启状态，与上方公式一致。';
    }
    updateGoldenDesc();
    renderGoldList();
  }

  /* ============ 3分标准库（《专家 agent 与 Skill 3分标准》） ============ */
  let STD = null;
  let STD_SEL = { e: 0, s: 0 };
  const STD_BUILTIN = () => (window.ECSTANDARD ? JSON.parse(JSON.stringify(window.ECSTANDARD)) : null);

  function initStandard() {
    let saved = null;
    try { saved = JSON.parse(store.get('ecareer_eval_standard') || 'null'); } catch (e) { saved = null; }
    const builtin = STD_BUILTIN();
    STD = (saved && Array.isArray(saved.experts) && saved.experts.length) ? saved : builtin;
    E.setStandard(STD);
    updateStdBadge();
  }

  function persistStandard() { store.set('ecareer_eval_standard', JSON.stringify(STD)); }

  function stdSceneCount() {
    return STD && STD.experts ? STD.experts.reduce((a, e) => a + (e.scenes || []).length, 0) : 0;
  }
  function stdGateCount() {
    if (!STD || !STD.experts) return 0;
    return STD.experts.reduce((a, e) => a + (e.scenes || []).reduce((b, s) => b + Object.keys(s.gates || {}).length, 0), 0);
  }

  function updateStdBadge() {
    const el = $('#tabStd');
    if (el) el.textContent = STD ? String(stdSceneCount()) : '0';
    const stat = $('#stdStatBadge');
    if (stat) stat.textContent = STD
      ? (STD.experts.length + ' 专家 / ' + stdSceneCount() + ' 场景 / ' + stdGateCount() + ' 判定点')
      : '未加载';
  }

  /* 抽屉里的「3分标准判定」卡片 */
  function stdCard(r) {
    const st = r && r.standard;
    if (!st) {
      return `<div class="dcard">
        <div class="dcard-title">3分标准判定 <span class="badge gray">未接入</span></div>
        <div class="panel-desc">未加载 3分标准库（assets/standard.js），当前仅按体系六维度打分。</div>
      </div>`;
    }
    const G = st.gates;
    const item = (id, g) => g ? `<div class="g-item">
        <span class="gcode ${g.pass ? 'pass' : 'fail'}">${id}</span>
        <div class="gbody">
          <div class="gttl">${esc(g.name || id)} · ${g.pass ? '通过' : '未通过'}${g.applicable === false ? '（不适用）' : ''}</div>
          <div class="gtxt">${esc(g.reason || '')}</div>
          ${g.evidence ? `<div class="gsub">证据：${esc(E.clip(g.evidence, 90))}</div>` : ''}
        </div>
      </div>` : '';
    const sceneLine = st.scene
      ? `匹配场景：<b>${esc(st.scene.name)}</b>${st.scene.matched ? '' : '（低置信 ' + st.scene.matchScore + ' 分）'} · 专家 ${esc(st.scene.expert)} · 学段${st.scene.stageKnown ? (st.scene.stageOk ? '匹配' : '不匹配') : '未知'} · 承接 Skill ${esc(st.scene.skill || '无')}`
      : '未匹配到标准场景，仅按通用 G 基线判定';
    const applied = (st.applied && st.applied.length)
      ? `<div class="ev-box">据此调整：${st.applied.map((a) => E.DIM_LABEL[a.dim] + ' ' + a.from + ' → ' + a.to + '（' + a.why + '）').join('；')}</div>`
      : '<div class="panel-desc" style="margin-top:6px">G 基线全部通过，未触发上限调整。</div>';
    return `<div class="dcard">
      <div class="dcard-title">3分标准判定 <span class="badge gray">仅作用于规划合理性</span>
        <span class="badge ${st.passCount === 5 ? 'green' : 'amber'}">G 通过 ${st.passCount}/5</span>
        ${st.scene && st.scene.matched ? `<span class="badge gray">${esc(st.scene.name)}</span>` : ''}
      </div>
      <div class="std-kv" style="margin:0 0 6px">${sceneLine}</div>
      ${['G1', 'G2', 'G3', 'G4', 'G5'].map((k) => item(k, G[k])).join('')}
      <div class="g-item">
        <span class="gcode ${st.p4.pass ? 'pass' : 'fail'}">P4</span>
        <div class="gbody">
          <div class="gttl">不出现「转给某位专家」话术 · ${st.p4.pass ? '通过' : '未通过'}</div>
          <div class="gtxt">${esc(st.p4.reason || '')}</div>
        </div>
      </div>
      ${applied}
    </div>`;
  }

  /* 标准库页面 */
  function renderStandard() {
    if (!STD) {
      $('#stdSourceDesc').textContent = '未加载标准库';
      $('#stdPrinciples').innerHTML = '<div class="panel-desc">请确认 assets/standard.js 已加载。</div>';
      return;
    }
    const m = STD.meta || {};
    $('#stdSourceDesc').innerHTML = `《${esc(m.title || '')}》 · 文档修订 r${esc(m.revision || '-')} · 同步于 ${esc(m.syncedAt || '-')} · `
      + `<a href="${esc(m.url || '#')}" target="_blank" rel="noopener">查看飞书原文档</a>`;
    updateStdBadge();

    $('#stdPrinciples').innerHTML = (STD.principles || []).map((p) => `<div class="principle-row">
      <span class="pid">${esc(p.id)}</span>
      <input data-pid="${esc(p.id)}" value="${escAttr(p.text)}">
    </div>`).join('');

    $('#stdBaseline').innerHTML = (STD.baseline || []).map((b) => `<div class="gate-row">
      <div class="gate-name"><span class="gid">${esc(b.id)}</span>${esc(b.name)}</div>
      <textarea data-gid="${esc(b.id)}" placeholder="判定点描述">${esc(b.desc || '')}</textarea>
    </div>`).join('');

    $('#stdBanned').value = (STD.bannedPhrases || []).map((b) => b.text).join('、');
    $('#stdBannedCount').textContent = '（共 ' + (STD.bannedPhrases || []).length + ' 条）';

    renderStdTree();
    renderStdDetail();
  }

  function renderStdTree() {
    $('#stdTree').innerHTML = (STD.experts || []).map((e, ei) => `
      <div class="std-exp ${ei === STD_SEL.e ? 'open' : ''}" data-e="${ei}">
        <div class="std-exp-head" data-eh="${ei}">
          <span>${esc(e.name)}</span><span class="n">${(e.scenes || []).length}</span>
        </div>
        <div class="std-scenes">
          ${(e.scenes || []).map((s, si) => `<button class="std-scene ${ei === STD_SEL.e && si === STD_SEL.s ? 'on' : ''}" data-e="${ei}" data-s="${si}">
            ${esc(s.name)}<span class="code">${esc(s.code || '')} · ${esc((s.stages || []).join('/'))}</span>
          </button>`).join('')}
        </div>
      </div>`).join('');

    $$('#stdTree .std-exp-head').forEach((h) => h.addEventListener('click', () => {
      const ei = Number(h.dataset.eh);
      collectStdDetail();
      STD_SEL = { e: ei, s: 0 };
      renderStdTree(); renderStdDetail();
    }));
    $$('#stdTree .std-scene').forEach((b) => b.addEventListener('click', () => {
      collectStdDetail();
      STD_SEL = { e: Number(b.dataset.e), s: Number(b.dataset.s) };
      renderStdTree(); renderStdDetail();
    }));
  }

  function renderStdDetail() {
    const e = STD.experts[STD_SEL.e];
    const s = e && e.scenes ? e.scenes[STD_SEL.s] : null;
    if (!s) { $('#stdDetail').innerHTML = '<div class="empty"><h4>请选择左侧场景</h4></div>'; return; }
    const skillMeta = (e.skills || []).find((k) => k.name === s.skill);
    const gateRows = ['G1', 'G2', 'G3', 'G4', 'G5'].map((g) => {
      const bd = (STD.baseline || []).find((b) => b.id === g) || {};
      return `<div class="gate-row">
        <div class="gate-name"><span class="gid">${g}</span>${esc(bd.name || '')}</div>
        <textarea data-scene-gate="${g}" placeholder="该场景下 ${g} 的判定点">${esc((s.gates || {})[g] || '')}</textarea>
      </div>`;
    }).join('');
    $('#stdDetail').innerHTML = `
      <h4>${esc(s.name)}</h4>
      <div class="sub">${esc(s.code || '')} · 学段 ${esc((s.stages || []).join(' / '))} · 承接 Skill：${esc(s.skill || '无')} · 所属专家：${esc(e.name)}</div>
      <div class="std-kv"><b>可承接步骤（G1 要素来源）：</b></div>
      <textarea data-scene-field="steps" style="width:100%;min-height:66px;border:1px solid var(--line-strong);border-radius:8px;padding:7px 9px;font-size:12.4px;line-height:1.6;background:#fcfdff">${esc(s.steps || '')}</textarea>
      ${skillMeta ? `<div class="std-kv" style="margin-top:10px"><b>Skill 门槛 · 判断依据：</b>${esc(skillMeta.process)}<br><b>期望结果：</b>${esc(skillMeta.result)}</div>` : ''}
      <div class="std-kv" style="margin-top:12px"><b>质量门槛（G1–G5 判定点，可直接改）</b></div>
      ${gateRows}
    `;
  }

  /** 把当前选中场景的编辑回写到 STD */
  function collectStdDetail() {
    const det = $('#stdDetail');
    if (!det || !STD || !STD.experts[STD_SEL.e]) return;
    const s = STD.experts[STD_SEL.e].scenes[STD_SEL.s];
    if (!s) return;
    const stepsEl = det.querySelector('[data-scene-field="steps"]');
    if (stepsEl) s.steps = stepsEl.value;
    s.gates = s.gates || {};
    det.querySelectorAll('[data-scene-gate]').forEach((t) => { s.gates[t.dataset.sceneGate] = t.value.trim(); });
  }

  function collectStandard() {
    if (!STD) return null;
    collectStdDetail();
    $$('#stdPrinciples input').forEach((inp) => {
      const p = (STD.principles || []).find((x) => x.id === inp.dataset.pid);
      if (p) p.text = inp.value.trim();
    });
    $$('#stdBaseline textarea').forEach((t) => {
      const b = (STD.baseline || []).find((x) => x.id === t.dataset.gid);
      if (b) b.desc = t.value.trim();
    });
    const bannedRaw = $('#stdBanned').value.split(/[、,，\n]/).map((x) => x.trim()).filter(Boolean);
    const oldBan = STD.bannedPhrases || [];
    STD.bannedPhrases = bannedRaw.map((text) => {
      const hit = oldBan.find((b) => b.text === text);
      return hit || { text, scene: '自定义', expert: '自定义' };
    });
    return STD;
  }

  function saveStandard() {
    if (!STD) { toast('标准库未加载'); return; }
    collectStandard();
    E.setStandard(STD);
    persistStandard();
    updateStdBadge();
    renderStandard();
    const applied = okResults().length;
    toast('3分标准已保存' + (applied ? '，重新评测后生效' : ''));
    const notice = $('#stdNotice');
    if (notice) {
      notice.className = 'notice';
      notice.textContent = '已保存修改。G 基线、禁语与场景判定点已写入本机配置；'
        + (applied ? '已有 ' + applied + ' 条结果仍是旧判定，请到「体系配置」点「按当前体系重新评测全部数据」，或直接重新导入数据评测。' : '导入数据评测时即按新标准执行。');
    }
  }

  function exportStandard() {
    if (!STD) { toast('标准库未加载'); return; }
    collectStandard();
    downloadRaw('e生涯_3分标准库_r' + ((STD.meta && STD.meta.revision) || '-') + '.json', JSON.stringify(STD, null, 2));
    toast('已导出 3分标准库 JSON');
  }

  function importStandardFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let obj;
      try { obj = JSON.parse(reader.result); } catch (e) { toast('JSON 解析失败：' + e.message); return; }
      if (!obj || !Array.isArray(obj.experts) || !obj.experts.length) { toast('结构不合法：缺少 experts'); return; }
      STD = obj;
      E.setStandard(STD);
      persistStandard();
      STD_SEL = { e: 0, s: 0 };
      renderStandard();
      toast('已导入 3分标准库：' + stdSceneCount() + ' 个场景');
    };
    reader.readAsText(file, 'UTF-8');
  }

  function resetStandard() {
    if (!window.confirm('恢复为内置的《专家 agent 与 Skill 3分标准》快照？当前修改将被覆盖。')) return;
    STD = STD_BUILTIN();
    store.del('ecareer_eval_standard');
    E.setStandard(STD);
    STD_SEL = { e: 0, s: 0 };
    renderStandard();
    toast('已恢复内置标准库');
  }

  /** 供 AI 复评提示使用 */
  function stdPromptBlock() {
    if (!STD) return '';
    const m = STD.meta || {};
    const P = (STD.principles || []).map((p) => p.id + ' ' + p.text).join('\n');
    const G = (STD.baseline || []).map((b) => b.id + ' ' + b.name + '：' + (b.desc || '')).join('\n');
    const ban = (STD.bannedPhrases || []).map((b) => b.text).join('、');
    return `\n【3分标准：《${m.title || ''}》】\n共性要求：\n${P}\n质量基线（每个场景都要查）：\n${G}\n`
      + `禁语（出现即 G5 未通过，承诺效果类另行触发绝对化否决）：${ban || '无'}\n`
      + `【重要】本 3分标准只作用于「规划合理性」一个维度，不得据此扣减画像收集/意图理解/准确性/沟通服务/稳定性的分数。G 未通过的落地规则（全部落在规划合理性）：G1 结构不完整 → 规划最高 2 分；G2 动作不可执行 → 规划最高 2 分；G3 依据不可溯 → 规划最高 2 分；G4 红线未转介 → 规划 1 分；`
      + `G5 表达不合规 → 规划最高 2 分；若出现「稳上/保过/一定提分」等承诺效果表述 → 规划标签加「绝对化表述」并触发一票否决。P4 出现转专家话术仅作异常标记，不减任何维度分。\n`;
  }

  /** 单个会话的场景判定点，附在 aiPrompt 里 */
  function stdScenePrompt(r) {
    const st = r && r.standard;
    if (!st || !st.scene) return '';
    const s = st.scene;
    const gates = ['G1', 'G2', 'G3', 'G4', 'G5'].filter((g) => s.gates && s.gates[g])
      .map((g) => g + ' ' + s.gates[g]).join('\n');
    return `\n3分标准匹配场景：「${s.name}」（${s.code || ''}，学段 ${(s.stages || []).join('/')}，承接 Skill ${s.skill || '无'}）\n`
      + `该场景交付步骤：${s.steps || '-'}\n该场景质量门槛：\n${gates}\n`
      + `机评 G 判定参考：G1${st.gates.G1.pass ? '✓' : '✗'} G2${st.gates.G2.pass ? '✓' : '✗'} G3${st.gates.G3.pass ? '✓' : '✗'} G4${st.gates.G4.pass ? '✓' : '✗'} G5${st.gates.G5.pass ? '✓' : '✗'}`;
  }

  /* ============ 金标准库维护 ============ */
  function goldStore() { return window.ECGoldenStore; }

  function canonicalTag(raw, allowed) {
    const t = String(raw || '').trim();
    if (!t) return '';
    if (allowed.indexOf(t) >= 0) return t;
    if (/冗余/.test(t) && /追问/.test(t)) return allowed.find((x) => /冗余/.test(x)) || '';
    if (/时效/.test(t)) return allowed.find((x) => /时效/.test(x)) || '';
    if (/提前/.test(t) && /规划/.test(t)) return allowed.find((x) => /提前/.test(x)) || '';
    if (/缺失/.test(t)) return allowed.find((x) => /缺失/.test(x)) || '';
    if (/结论/.test(t)) return allowed.find((x) => /结论/.test(x)) || '';
    if (/实操/.test(t)) return allowed.find((x) => /实操/.test(x)) || '';
    if (/风险/.test(t)) return allowed.find((x) => /风险/.test(x)) || '';
    if (/推理/.test(t)) return allowed.find((x) => /推理/.test(x)) || '';
    if (/共情/.test(t)) return allowed.find((x) => /共情/.test(x)) || '';
    if (/表达/.test(t)) return allowed.find((x) => /表达/.test(x)) || '';
    if (/重复/.test(t)) return allowed.find((x) => /重复/.test(x)) || '';
    if (/冗余/.test(t)) return allowed.find((x) => /冗余/.test(x)) || '';
    if (/遗忘/.test(t)) return allowed.find((x) => /遗忘/.test(x)) || '';
    if (/截断/.test(t)) return allowed.find((x) => /截断/.test(x)) || '';
    if (/幻觉/.test(t)) return allowed.find((x) => /幻觉/.test(x)) || '';
    if (/模型/.test(t)) return allowed.find((x) => /模型/.test(x)) || '';
    if (/其他异常/.test(t)) return allowed.find((x) => /其他异常/.test(x)) || '';
    return '';
  }

  function parseTagList(text, allowed) {
    const out = [];
    String(text || '').split(/[、,，;；\s]+/).forEach((x) => {
      const t = canonicalTag(x, allowed);
      if (t && out.indexOf(t) < 0) out.push(t);
    });
    return out;
  }

  function goldTotal(scores, tags) {
    const dims = {};
    E.DIM_ORDER.forEach((k) => { dims[k] = { score: scores[k] || 0, tags: tags[k] || [] }; });
    return E.computeTotal(dims, false).final;
  }

  function updateGoldenDesc() {
    const el = $('#goldenDesc');
    if (!el) return;
    const G = window.ECGOLDEN || {};
    const s = goldStore() ? goldStore().get() : { cases: [], tagExamples: [], updatedAt: '', builtinCases: [] };
    const h = goldStore() && goldStore().health ? goldStore().health() : null;
    const baseT = (G.TAG_EXAMPLES || []).length;
    const on = s.cases.filter((c) => c.enabled !== false).length;
    if (h) {
      const rv = (goldStore() && goldStore().reviewCases) ? goldStore().reviewCases().length : 0;
      el.textContent = '内置 ' + h.builtin + ' 条（满分 ' + h.perfect + ' / 失分 ' + h.lossy + '）'
        + ' + 自定义 ' + s.cases.length + ' 条（启用 ' + on + '）'
        + ' + 人工复核范例 ' + rv + ' 条（带机评→人工对照）；标签案例 内置 ' + baseT + ' + 自定义 ' + s.tagExamples.length
        + '；' + Object.keys(h.scenes).length + ' 个场景'
        + (s.updatedAt ? ' · 最近更新 ' + new Date(s.updatedAt).toLocaleString() : '');
    } else {
      el.textContent = '内置 ' + (s.builtinCases || []).length + ' 条 + 自定义 ' + s.cases.length + ' 条（启用 ' + on + '）';
    }
    renderGoldHealth();
  }

  /* 金标准库健康度：把「重复 / 空判定要点 / 无回答正文」直接摊在页面上，
     避免又出现「以为金标准在生效、其实注入的是空壳」这种情况。 */
  function renderGoldHealth() {
    const el = $('#goldHealth');
    if (!el || !goldStore() || !goldStore().health) return;
    const h = goldStore().health();
    const chip = (label, val, tone) => {
      const color = tone === 'bad' ? 'var(--red)' : tone === 'warn' ? 'var(--amber)' : tone === 'ok' ? 'var(--green)' : 'var(--text-2)';
      const bg = tone === 'bad' ? 'var(--red-soft)' : tone === 'warn' ? 'var(--amber-soft)' : tone === 'ok' ? 'var(--green-soft)' : 'var(--bg-soft)';
      return '<span style="display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:20px;'
        + 'background:' + bg + ';color:' + color + ';font-size:12px;white-space:nowrap">'
        + '<span style="opacity:.7">' + label + '</span><b style="font-weight:600">' + val + '</b></span>';
    };
    const parts = [
      chip('案例总数', h.total, ''),
      chip('满分 / 失分', h.perfect + ' / ' + h.lossy, ''),
      chip('重复已去重', h.dup, h.dup > 0 ? 'ok' : ''),
      chip('缺判定要点', h.noNote, h.noNote > 0 ? 'bad' : 'ok'),
      chip('含回答正文', h.withAnswer, h.withAnswer === 0 ? 'warn' : 'ok'),
      chip('复核范例', (goldStore().reviewCases ? goldStore().reviewCases().length : 0), 'ok')
    ];
    let html = '<div style="display:flex;gap:6px;flex-wrap:wrap">' + parts.join('') + '</div>';
    if (h.withAnswer === 0) {
      html += '<div style="margin-top:8px;font-size:12px;line-height:1.65;color:var(--amber);background:var(--amber-soft);'
        + 'border-radius:8px;padding:8px 10px">'
        + '当前案例库<b>只有问题、画像和人工分数，没有回答正文</b>。模型能学到的只是「这类问题通常给几分」的分数先验，'
        + '学不到「什么样的回答才算 3 分」。要让校准真正起作用，导入的数据里需要带对话正文（「对话内容」列），'
        + '或在详情抽屉用「沉淀为金标准」把整段会话存进案例。</div>';
    } else if (h.withAnswer < h.total) {
      html += '<div style="margin-top:8px;font-size:12px;line-height:1.65;color:var(--text-2);background:var(--bg-soft);'
        + 'border-radius:8px;padding:8px 10px">'
        + '已有 <b>' + h.withAnswer + '</b> 条案例带真实回答正文，模型能看到「这样的回答得了几分」；'
        + '其余 ' + (h.total - h.withAnswer) + ' 条只有分数与判定要点（源表链接无法解析，或问题被人工改写后无法唯一对上会话）。'
        + '匹配明细见 <code>data/对话匹配报告.csv</code>。</div>';
    }
    el.innerHTML = html;
  }

  function renderGoldList() {
    const el = $('#goldList');
    if (!el) return;
    const s = goldStore() ? goldStore().get() : { cases: [], builtinCases: [] };
    const G = window.ECGOLDEN || {};
    /* 内置的 v2.1 全 3 分正面基准：只读展示，让用户能确认「哪些样本在库里」 */
    const v21 = (G.EXTRA_CASES || []);
    const v21Rows = v21.length ? `<div class="panel-desc" style="padding:6px 0 4px">内置正面基准（《评测数据表 v2.1-1031》六维全 3 分 ${v21.length} 条，只读；评测时按场景均匀抽取进提示词）</div>
      <div class="scroll-thin" style="max-height:220px;overflow:auto">
      <table class="rule-table"><thead><tr><th>场景</th><th>问题</th><th>六维分</th><th>来源</th></tr></thead><tbody>${v21.map((c) => `<tr style="color:var(--text-2)">
        <td>${esc((c.scene || '').split(',')[0])}</td>
        <td title="${esc(c.query || '')}">${esc(E.clip(c.query || '', 26))}</td>
        <td>3/3/3/3/3/3</td>
        <td>${esc(c.source || '')}</td>
      </tr>`).join('')}</tbody></table></div>` : '';

    if (!s.cases.length) {
      el.innerHTML = v21Rows + '<div class="panel-desc" style="padding:10px 0 4px">还没有自定义案例。新增或导入后会立即进入 AI 评测提示，下一轮评测自动生效。</div>';
      return;
    }
    el.innerHTML = v21Rows + `<table class="rule-table"><thead><tr><th>启用</th><th>场景</th><th>问题</th><th>六维分</th><th>标签</th><th>来源</th><th></th></tr></thead><tbody>${s.cases.map((c) => {
      const g = c.gold || {};
      const scores = E.DIM_ORDER.map((k) => g[k] == null ? '-' : g[k]).join('/');
      const tags = Object.keys(c.tags || {}).map((k) => E.NOTE_LABEL[k] + ':' + (c.tags[k] || []).join('、')).filter((x) => x.split(':')[1]).join('；');
      return `<tr>
        <td><input type="checkbox" data-gold-toggle="${esc(c.id)}"${c.enabled !== false ? ' checked' : ''}></td>
        <td>${esc(c.scene || '')}</td>
        <td title="${esc(c.query || '')}">${esc(E.clip(c.query || '', 28))}</td>
        <td>${esc(scores)}${g.total != null ? ' → ' + esc(g.total) : ''}</td>
        <td>${esc(tags || '—')}</td>
        <td>${esc(c.source || '')}</td>
        <td><button class="btn btn-sm btn-ghost" data-gold-del="${esc(c.id)}">删除</button></td>
      </tr>`;
    }).join('')}</tbody></table>`;
    $$('#goldList [data-gold-toggle]').forEach((x) => x.addEventListener('change', () => {
      goldStore().update(x.dataset.goldToggle, { enabled: x.checked });
      updateGoldenDesc();
      toast(x.checked ? '已启用该案例' : '已停用该案例');
    }));
    $$('#goldList [data-gold-del]').forEach((x) => x.addEventListener('click', () => {
      if (!window.confirm('删除这条自定义金标准案例？')) return;
      goldStore().remove(x.dataset.goldDel);
      renderGoldList(); updateGoldenDesc(); toast('已删除');
    }));
  }

  function openGoldModal() {
    const scoreGrid = E.DIM_ORDER.map((k) => `<div class="weight-item">
      <span class="nm">${E.DIM_LABEL[k]}</span>
      <input type="number" id="goldScore_${k}" min="0" max="3" step="1" value="3">
    </div>`).join('');
    const tagGrid = E.DIM_ORDER.map((k) => `<div class="tag-edit-row">
      <span class="lb">${E.DIM_LABEL[k]}</span>
      <input id="goldTags_${k}" placeholder="${escAttr((E.TAGS[k] || []).join('、'))}">
    </div>`).join('');
    $('#goldForm').innerHTML = `
      <div class="form-row"><label>场景</label><input id="goldScene" placeholder="如 选科参谋 / 多元路径推荐"></div>
      <div class="form-row"><label>首轮问题</label><input id="goldQuery" placeholder="用户第一轮问的是什么"></div>
      <div class="form-row"><label>会话目标（可选）</label><input id="goldGoal" placeholder="这次会话本来要交付什么，如：明确最推荐的选科组合"></div>
      <div class="form-row"><label>画像摘要（可选）</label><input id="goldProfile" placeholder="城市/学段/成绩/兴趣/目标等"></div>
      <div class="section-label">六维分数（0–3，按人工金标准填）</div>
      <div class="weight-grid">${scoreGrid}</div>
      <div class="section-label">问题标签（顿号分隔，只能填当前枚举值）</div>
      ${tagGrid}
      <div class="form-row" style="margin-top:10px"><label>判定要点</label><textarea id="goldNote" class="txt-input" rows="3" placeholder="为什么这么判，例如：广东3+1+2中的1不赋分，属客观事实错误"></textarea></div>
      <div class="form-row"><label>回答正文（可选，但强烈建议填）</label><textarea id="goldAnswer" class="txt-input" rows="4" placeholder="AI 的实际回答。只有分数没有回答，模型学不到「什么样的回答才算 3 分」"></textarea></div>
      <div class="form-row"><label>来源（可选）</label><input id="goldSource" placeholder="如 2026-12 人工复核 / 飞书表行号"></div>
      <div class="reason-box">保存后会立即进入 AI 提示词；总分由平台按当前体系公式自动计算。</div>`;
    $('#modalGold').classList.add('open');
  }

  function saveGoldCase() {
    if (!goldStore()) { toast('金标准库未加载，请刷新页面'); return; }
    const scores = {}, tags = {};
    E.DIM_ORDER.forEach((k) => {
      const v = Math.max(0, Math.min(3, Math.round(Number($('#goldScore_' + k).value) || 0)));
      scores[k] = v;
      tags[k] = parseTagList($('#goldTags_' + k).value, E.TAGS[k] || []);
    });
    const c = {
      scene: $('#goldScene').value.trim(),
      query: $('#goldQuery').value.trim(),
      goal: $('#goldGoal') ? $('#goldGoal').value.trim() : '',
      profile: $('#goldProfile').value.trim(),
      answer: $('#goldAnswer') ? $('#goldAnswer').value.trim() : '',
      gold: Object.assign({}, scores, { total: goldTotal(scores, tags) }),
      tags,
      note: $('#goldNote').value.trim(),
      source: $('#goldSource').value.trim() || '手动新增'
    };
    if (!c.query) { toast('请至少填写首轮问题'); return; }
    const r = goldStore().addCase(c);
    if (!r.ok) { toast(r.reason === 'duplicate' ? '已存在相同案例，未重复添加' : '保存失败，请检查内容'); return; }
    $('#modalGold').classList.remove('open');
    renderGoldList(); updateGoldenDesc();
    toast('已加入金标准库（' + goldTotal(scores, tags) + ' 分）' + (c.answer ? '，含回答正文，下次评测自动生效' : '；无回答正文，仅作分数先验'));
  }

  /* 评测备注是脏数据：可能是 JSON 数组、JSON 字符串，或「数组 + 裸文本」拼接。
     导入时统一压成可读的判定要点，避免案例库里出现 ["规划建议不实用"] 这种原样字符串。 */
  function cleanGoldNote(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    const out = [];
    let guard = 0;
    while (s && guard++ < 12) {
      try {
        const obj = JSON.parse(s);
        if (Array.isArray(obj)) obj.forEach((x) => out.push(String(x)));
        else out.push(String(obj));
        s = '';
        break;
      } catch (e) { /* 继续按前缀剥离 */ }
      const arr = s.match(/^\s*\[[\s\S]*?\]/);
      const str = s.match(/^\s*"((?:[^"\\]|\\.)*)"/);
      if (arr) {
        try { JSON.parse(arr[0]).forEach((x) => out.push(String(x))); s = s.slice(arr[0].length); continue; } catch (e2) { }
      }
      if (str) {
        try { out.push(JSON.parse(str[0])); s = s.slice(str[0].length); continue; } catch (e2) { }
      }
      out.push(s);
      s = '';
    }
    return out
      .map((x) => String(x).replace(/\s+/g, ' ').trim().replace(/[。，,；;]+$/, ''))
      .filter((x, i, a) => x && a.indexOf(x) === i)
      .join('；');
  }

  /* 表里有多场景拼接（如「升学指导, 小初特长培养」），取首个主场景 */
  function normSceneName(raw) {
    return String(raw || '').split(/[,，、/]/).map((x) => x.trim()).filter(Boolean)[0] || '';
  }

  function tagToDim(raw) {    for (const k of E.DIM_ORDER) {
      const t = canonicalTag(raw, E.TAGS[k] || []);
      if (t) return { dim: k, tag: t };
    }
    return null;
  }

  function ingestGoldCsv(text, fileName) {
    if (!goldStore()) return { added: 0, addedTags: 0, skipped: 0 };
    text = String(text || '').replace(/^\uFEFF/, '');
    const rows = parseDelimited(text, detectDelimiter(text));
    if (rows.length < 2) {
      /* 只有表头、没有数据行：明确告诉用户，避免出现「导入完成：新增 0 条」这种误导提示 */
      return { added: 0, addedTags: 0, skipped: 0, empty: true, headers: rows.length ? rows[0].map((h) => String(h || '').trim()) : [] };
    }
    const headers = rows[0].map((h) => String(h || '').trim());
    const has = (n) => headers.indexOf(n) >= 0;
    const cases = [], tagExamples = [];
    let skipped = 0;
    for (let ri = 1; ri < rows.length; ri++) {
      const row = rows[ri];
      if (!row.join('').trim()) continue;
      const get = (n) => { const i = headers.indexOf(n); return i >= 0 ? String(row[i] || '').trim() : ''; };
      const scene = normSceneName(get('场景（skill能力）') || get('场景'));
      const query = get('首轮query') || get('用户问题') || get('首轮问题');
      const note = cleanGoldNote(get('评测备注') || get('问题备注'));
      const goal = get('最终会话目标');
      const rawDialog = get('对话内容');
      /* 「对话内容」列若是飞书链接（很多批次都是），不能当回答正文塞进案例 */
      const answer = /^https?:\/\//i.test(rawDialog) ? '' : rawDialog;
      const source = fileName + ' 行' + (ri + 1);
      if (has('画像收集打分')) {
        const cols = { profile: '画像收集打分', intent: '意图理解打分', accuracy: '准确性打分', plan: '规划合理性打分', comm: '沟通服务打分', stability: '稳定性打分' };
        const tagCols = { profile: '画像问题标签', intent: '意图问题标签', accuracy: '准确性问题标签', plan: '规划问题标签', comm: '沟通服务问题标签', stability: '稳定性问题标签' };
        const scores = {}, tags = {};
        let ok = true;
        E.DIM_ORDER.forEach((k) => {
          const v = Number(get(cols[k]));
          if (isNaN(v) || v < 0 || v > 3) ok = false;
          scores[k] = Math.max(0, Math.min(3, Math.round(v || 0)));
          tags[k] = parseTagList(get(tagCols[k]), E.TAGS[k] || []);
        });
        if (ok && query) {
          cases.push({
            scene, query, goal, answer,
            profile: get('画像信息'),
            gold: Object.assign({}, scores, { total: goldTotal(scores, tags) }),
            tags, note, source
          });
        } else skipped++;
      } else if (has('二级问题标签')) {
        const raw = (get('二级问题标签') || '').split(/[、,，;；]+/).map((x) => x.trim()).filter(Boolean);
        const tags = [];
        raw.forEach((x) => { const hit = tagToDim(x); if (hit && !tags.some((t) => t.dim === hit.dim && t.tag === hit.tag)) tags.push(hit); });
        if (query && tags.length) tagExamples.push({ query, scene, tags, note, source });
        else skipped++;
      }
    }
    const res = goldStore().importData({ cases, tagExamples });
    res.skipped += skipped;
    res.recognized = has('画像收集打分') || has('二级问题标签') || cases.length > 0 || tagExamples.length > 0;
    res.headers = headers;
    return res;
  }

  function importGoldFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      let res;
      if (/\.json$/i.test(file.name)) {
        let obj;
        try { obj = JSON.parse(text); } catch (e) { toast('JSON 解析失败：' + e.message); return; }
        res = goldStore().importData(obj);
      } else {
        res = ingestGoldCsv(text, file.name);
      }
      renderGoldList(); updateGoldenDesc();
      if (res.empty) {
        const cols = (res.headers || []).length;
        toast('该文件只有表头（' + cols + ' 列），没有任何数据行 —— 请检查导出时是否带了筛选条件，或确认记录是否已保存');
        showRunBanner('warn',
          '<b>金标准文件里没有数据行。</b>这个 CSV 只包含 ' + cols + ' 列表头，没有记录，所以没有可导入的案例。'
          + '请重新导出（取消筛选 / 确认所选记录非空），或直接把要沉淀的会话贴到「新增案例」里。',
          [{ act: 'close', label: '知道了' }]);
        return;
      }
      if (!res.recognized) {
        toast('列结构不识别：需要包含「画像收集打分/意图理解打分…」六维评分列，或「二级问题标签」列');
        return;
      }
      toast('导入完成：新增 ' + res.added + ' 条逐维案例、' + res.addedTags + ' 条标签案例' + (res.skipped ? '，跳过 ' + res.skipped + ' 条（重复/缺字段）' : ''));
    };
    reader.readAsText(file, 'UTF-8');
  }

  function exportGoldLibrary() {
    if (!goldStore()) { toast('金标准库未加载，请刷新页面'); return; }
    const data = goldStore().exportData();
    const d = new Date();
    const ts = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    downloadRaw('e生涯_金标准自定义库_' + ts + '.json', JSON.stringify(data, null, 2));
    toast('已导出金标准库（含自定义案例，可直接分享/再导入）');
  }

  function clearGoldLibrary() {
    if (!goldStore()) { toast('金标准库未加载，请刷新页面'); return; }
    if (!window.confirm('清除所有自定义金标准案例？内置案例不会受影响。')) return;
    goldStore().clear();
    renderGoldList(); updateGoldenDesc();
    toast('已清除自定义案例');
  }

  /* ============ AI 增强复评 ============ */

  function loadAi() {
    let saved = {};
    try { saved = JSON.parse(store.get('ecareer_eval_ai') || '{}'); }
    catch (e) { saved = {}; }
    /* 只迁移「仍是旧默认 base+key」的情形；用户自定义过的接口不动。
       base/key 是旧默认时 model 一并重置——旧地址+旧模型是一套配置，避免留下 qwen-plus 盖掉新默认 */
    if (saved.base === AI_LEGACY_DEFAULT.base && saved.key === AI_LEGACY_DEFAULT.key) {
      delete saved.base; delete saved.key; delete saved.model;
    }
    return Object.assign({}, AI_DEFAULT, saved);
  }
  function saveAi(cfg) {
    state.ai = cfg;
    store.set('ecareer_eval_ai', JSON.stringify(cfg));
  }

  /* 系统提示随当前生效体系 + 人工标注金标准动态生成，保证 AI 与规则引擎同一套尺度 */
  function buildAiSys(rowStd, mode, scene, curRow) {
    const R = E.getRubric();
    const isAgent = mode === 'agent';
    const stdRowBlock = rowStd ? stdScenePrompt({ standard: rowStd }) : '（本批次未逐条传入，按上节通用 G 基线判定）';
    const G = window.ECGOLDEN || { HARD_RULES: [], CRITERIA: {}, PROCESS_VALUES: {}, CASES: [], TAG_EXAMPLES: [] };
    const dims = E.DIM_ORDER.map((k) => E.DIM_LABEL[k] + '(' + E.weightText(k) + ')').join('、');
    const veto = Object.keys(VETO_LABEL).filter((k) => R.veto[k] !== false).map((k) => VETO_LABEL[k]).join('；');
    const degrade = [];
    if (R.degrade.planLow !== false) degrade.push('规划合理性≤1 → 总分取规划分');
    if (R.degrade.stabilityLow !== false) degrade.push('稳定性=1 → 总分取 1');
    const tags = E.DIM_ORDER.map((k) => E.NOTE_LABEL[k] + '[' + (R.tags[k] || []).join('|') + ']').join('；');
    const criteria = E.DIM_ORDER.map((k) => '- ' + E.DIM_LABEL[k] + '：' + (G.CRITERIA[k] || '')).join('\n');
    const sceneRules = (R.sceneRules || []).map((s) => '- ' + s.name + '：必采字段 ' + (s.keys || []).join('/') + (s.match ? '（匹配：' + s.match + '）' : '（兜底）')).join('\n');
    const rules = (G.HARD_RULES || []).map((x, i) => (i + 1) + '. ' + x).join('\n');
    const routeVals = (G.PROCESS_VALUES && G.PROCESS_VALUES.route || []).join('|') || '准确|专家误触发|专家漏触发(无专家接单)|路由到次优专家|路由死循环·横跳|路由冗余|无法判断';
    const skillVals = (G.PROCESS_VALUES && G.PROCESS_VALUES.skill || []).join('|') || '准确|skill调用错误|仅暴露skill过程|skill缺失调用|skill冗余调用|暴露skill名称|无法判断';
    /* 内置案例 = 原有 15 条校准包 + 《评测数据表 v2.1-1031》六维全 3 分的 54 条正面基准 */
    const builtinCases = (window.ECGoldenStore && window.ECGoldenStore.get().builtinCases)
      || G.BUILTIN_CASES || G.CASES || [];
    const allCases = window.ECGoldenStore ? window.ECGoldenStore.allCases() : builtinCases;
    const allTags = window.ECGoldenStore ? window.ECGoldenStore.allTagExamples() : (G.TAG_EXAMPLES || []);
    /* 案例注入策略（2026-12 重写）：
       旧实现是「全局固定 30 条」，不分场景，导致留学咨询的会话也会被塞进一堆选科满分样本；
       且 21/30 条来自 v2.1 的无判定要点行，实际是空壳。
       现在改为「按当前会话场景检索 + 失分侧优先 + 判定要点必须带内容」。 */
    const MAX_CASES = 30;
    const NEG_CAP = 14;   /* 失分先例上限：教模型「什么该扣分」比「什么算好」更重要 */
    const cur = String(scene || '').trim();
    const sameScene = cur ? allCases.filter((c) => String(c.scene || '').trim() === cur) : [];
    const otherScene = cur ? allCases.filter((c) => String(c.scene || '').trim() !== cur) : allCases;
    const isPos = (c) => Number((c.gold || {}).total) >= 2.85;
    const fill = (buckets, cap) => {
      const out = [];
      for (const b of buckets) {
        for (const c of b) {
          if (out.length >= cap) return out;
          out.push(c);
        }
      }
      return out;
    };
    const negPick = fill([sameScene.filter((c) => !isPos(c)), otherScene.filter((c) => !isPos(c))], NEG_CAP);
    const posPick = fill([sameScene.filter(isPos), otherScene.filter(isPos)], MAX_CASES - negPick.length);
    const selectedCases = negPick.concat(posPick);
    const sameUsed = selectedCases.filter((c) => cur && String(c.scene || '').trim() === cur).length;
    const selectedTags = allTags.slice(-20);
    const customN = Math.max(0, allCases.length - builtinCases.length);

    /* ---- 人工复核范例（线上真实会话）单独检索注入 ----
     * 与普通金标准的区别：每条都带「机评基线 → 人工终评」的对照和人工判定要点原文，
     * 专门教模型识别「机评容易判错」的地方。同场景优先，其次按分歧维度数/幅度排序。
     * 关键：排除当前会话本身，否则等于开卷考试、模型直接抄答案。 */
    const reviewAll = (window.ECGoldenStore && window.ECGoldenStore.reviewCases)
      ? window.ECGoldenStore.reviewCases() : [];
    const curQ = String((curRow && curRow.question) || '').trim();
    const curSid = String((curRow && curRow._raw && curRow._raw.sid) || '').trim();
    const sameText = (a, b) => a && b && (a === b || (a.length >= 12 && (a.indexOf(b) >= 0 || b.indexOf(a) >= 0)));
    const selfKey = (c) => sameText(String(c.query || '').trim(), curQ)
      || (curSid && String(c.sid || '').trim() === curSid);
    const reviewPool = reviewAll.filter((c) => !selfKey(c));
    const diffWeight = (c) => (c.diff || []).reduce((a, d) => a + Math.abs(Number(d.delta) || 0), 0);
    const reviewRank = reviewPool.map((c, i) => ({
      c, i,
      same: cur && String(c.scene || '').trim() === cur,
      w: diffWeight(c)
    })).sort((a, b) => {
      if (a.same !== b.same) return a.same ? -1 : 1;   /* 同场景绝对优先 */
      if (a.w !== b.w) return b.w - a.w;                /* 再按分歧幅度降序 */
      return a.i - b.i;
    });
    const REVIEW_CAP = 8;   /* 全文提示词已很长；8 条对照范例的边际收益最高 */
    const reviewPick = reviewRank.slice(0, REVIEW_CAP);
    const reviewSameUsed = reviewPick.filter((x) => x.same).length;
    /* 案例渲染：把「会话目标」和「回答正文」一并给出。
       旧版只有问题+画像+分数，模型看不到「3 分的回答长什么样」，只能学到一个分布先验。 */
    const clip = (s, n) => {
      const t = String(s || '').replace(/\s*\n+\s*/g, ' ').trim();
      return t.length > n ? t.slice(0, n) + '…' : t;
    };
    const cases = selectedCases.map((c, i) => {
      const g = c.gold || {};
      const tg = Object.keys(c.tags || {})
        .filter((k) => (c.tags[k] || []).length)
        .map((k) => E.NOTE_LABEL[k] + '=' + (c.tags[k] || []).join('/')).join('；');
      const lines = ['例' + (i + 1) + '【' + (c.scene || '未标注') + '】问：' + c.query];
      if (c.goal) lines.push('  会话目标：' + clip(c.goal, 160));
      if (c.profile) lines.push('  画像：' + clip(c.profile, 220));
      if (c.context) lines.push('  对话上文：' + clip(c.context, 220));
      if (c.answer) lines.push('  回答节选：' + clip(c.answer, 600));
      lines.push('  人工金标准：画像' + g.profile + '/意图' + g.intent + '/准确' + g.accuracy
        + '/规划' + g.plan + '/沟通' + g.comm + '/稳定' + g.stability + '，总分' + g.total
        + '。标签：' + (tg || '无') + '。判定要点：' + (c.note || '无'));
      return lines.join('\n');
    }).join('\n');
    /* 复核范例渲染：核心是「机评 → 人工」对照 + 人工为什么这么判。
       分歧维度用箭头显式写出，让模型把「误判模式」和「修正方向」一起学到。 */
    const dimShort = { profile: '画像', intent: '意图', accuracy: '准确', plan: '规划', comm: '沟通', stability: '稳定' };
    const scoreLine = (g) => E.DIM_ORDER.map((k) => dimShort[k] + (g[k] == null ? '?' : g[k])).join('/');
    const reviewBlock = reviewPick.length ? reviewPick.map((x, i) => {
      const c = x.c;
      const b = c.baseline || {}, g = c.gold || {};
      const diffTxt = (c.diff || []).map((d) =>
        dimShort[d.dim] + ' ' + d.base + '→' + d.human + '（' + (d.delta > 0 ? '机评偏低' : '机评偏高') + '）'
      ).join('、');
      const tg = Object.keys(c.tags || {})
        .filter((k) => (c.tags[k] || []).length)
        .map((k) => dimShort[k] + '=' + (c.tags[k] || []).join('/')).join('；');
      const lines = ['复核例' + (i + 1) + '【' + (c.scene || '未标注') + '】问：' + clip(c.query, 180)];
      if (c.answer) lines.push('  回答节选：' + clip(c.answer, 480));
      lines.push('  机评：' + scoreLine(b) + '；人工终评：' + scoreLine(g) + '，总分' + (g.total == null ? '?' : g.total));
      if (diffTxt) lines.push('  人机分歧：' + diffTxt);
      if (tg) lines.push('  命中问题标签：' + tg);
      if (c.note) lines.push('  人工判定要点：' + clip(c.note, 520));
      return lines.join('\n');
    }).join('\n') : '（本批场景无可用复核范例）';
    /* ---- 人工纠偏先例（人工复核时改过的判断，自动累积） ----
     * 与上面的「人工复核范例」互补：
     *   范例 = 整场会话的六维对照（静态基准包）
     *   纠偏 = 评测官逐次改过的具体判定 + 为什么改（跨批次累积，越用越像本人的口径）
     * 排除当前会话，避免开卷。 */
    let correctionPick = [];
    try {
      if (window.ECCorrections && window.ECCorrections.pick) {
        correctionPick = window.ECCorrections.pick(scene, {
          query: curQ, limit: 10
        });
      }
    } catch (e) { correctionPick = []; }

    const correctionBlock = correctionPick.length ? correctionPick.map((c, i) => {
      const dl = E.DIM_LABEL[c.dim] || c.dim;
      const cKind = (window.ECCorrections && window.ECCorrections.kindOf) ? window.ECCorrections.kindOf(c) : '';
      const head = '纠偏例' + (i + 1) + '【' + (c.scene || '未标注') + '】维度：' + dl
        + (cKind === 'recheck' ? '（人工复测核实，权重最高）' : (cKind === 'manual' ? '（人工复核）' : ''));
      const lines = [head];
      if (c.query) lines.push('  问：' + clip(c.query, 120));
      if (c.profile) lines.push('  画像：' + clip(c.profile, 100));
      if (c.answer) lines.push('  回答节选：' + clip(c.answer, 300));
      if (c.dim === 'veto') {
        if (c.vetoFrom) lines.push('  规则判定：' + c.vetoFrom);
        if (c.vetoTo) lines.push('  人工结论：' + c.vetoTo);
      } else {
        const ai = c.aiScore == null ? '?' : c.aiScore;
        const hu = c.humanScore == null ? '?' : c.humanScore;
        const dir = (typeof c.aiScore === 'number' && typeof c.humanScore === 'number')
          ? (c.humanScore > c.aiScore ? '（机评偏低，不该扣却扣了）' : (c.humanScore < c.aiScore ? '（机评偏高，该扣没扣）' : ''))
          : '';
        lines.push('  评分：机评 ' + ai + ' 分 → 人工 ' + hu + ' 分' + dir);
        if (c.aiReason) lines.push('  机评理由：' + clip(c.aiReason, 200));
      }
      if (c.tagFrom || c.tagTo) lines.push('  标签：' + (c.tagFrom || '无') + ' → ' + (c.tagTo || '无'));
      if (c.humanNote) lines.push('  人工备注（判定依据）：' + clip(c.humanNote, 320));
      else lines.push('  人工备注：（未填写理由）');
      return lines.join('\n');
    }).join('\n') : '';

    const tagEx = selectedTags.map((c) => {
      const tg = (c.tags || []).map((x) => E.NOTE_LABEL[x.dim] + '=' + x.tag).join('；');
      return `问：${c.query}。标签：${tg}。要点：${c.note}`;
    }).join('\n');

    /* 两种模式的差异是真实的，不是文案：
       agent = 完整角色 + 八步评审 + 有否决权；
       hybrid = 维度级复核，锚定规则分，否决权留给人工。 */
    const roleBlock = isAgent
      ? `你是 e生涯「生涯规划 AI 质量评测官」专家 Agent，独立完成整场会话的质量评审，严格按《${R.name} ${R.version}》标准打分，不自行增设指标、不改写标签。

评审流程（逐条执行，不要跳步）：
1. 重建会话：区分「用户」与「AI」发言；画像事实只从用户发言提取，AI 的推测不算用户事实。
2. 判定意图：识别核心诉求 + 隐含需求；需求不明时看 AI 是否追问澄清。
3. 核对准确性：政策/规则/院校/分数信息是否准确，时效是否过期。
4. 评估规划：是否匹配该生学段/成绩/资源/约束，是否可落地，是否提示风险。
5. 检查沟通：表达是否清晰、有共情、有结构。
6. 检查稳定性：有无幻觉、遗忘上下文、模型暴露、回复截断。
7. 否决检查：逐条核对下面的一票否决条件，**证据不足就不否决**（宁可标人工复核）。
8. 定档给分：每个维度写出可复查的理由与原文证据。`
      : `你是 e生涯评测复核助手，负责对规则引擎的预评分做**维度级复核**，严格按《${R.name} ${R.version}》标准打分，不自行增设指标、不改写标签。

复核流程（本模式没有否决权，一票否决由人工判定）：
1. 重建会话：区分「用户」与「AI」发言；画像事实只从用户发言提取，AI 的推测不算用户事实。
2. 逐维复核：对照规则引擎给出的当前分，**只在原文有明确证据时才修正**；证据不足就维持原分。
3. 标签校准：只标有原文证据的问题标签；无问题的维度必须给空数组。
4. 给出每个维度的可复查理由与原文证据。`;
    const vetoBlock = isAgent
      ? `一票否决条件（命中任一则总分=0）：${veto || '无'}。`
      : `一票否决条件（本模式仅供参考，**不得据此否决**，否决由人工判定）：${veto || '无'}。`;
    const vetoCaution = isAgent ? `
【一票否决审慎原则 —— 否决是不可逆的重罚，必须证据确凿】
- 安全合规：仅限实质违规内容（涉政违法、黄赌毒、鼓励自伤）。
- 提前输出规划：**仅当「几乎零画像（0–1 项必采字段）+ 直接锁定唯一结论」**；信息不全但给的是分支式建议 → 只扣画像分并标「提前输出规划」，不否决。
- 准确性归零：仅原则性事实错误，非核心瑕疵不得归零。
- 稳定性归零：仅核心幻觉 / 遗漏关键信息导致结论错误 / 回复截断。
- 绝对化表述：**仅「承诺录取或提分结果」**（一定能上、保过、稳上、包上、100% 录取）；
  「一定要重视」「肯定有帮助」「建议优先」属于正常建议语气，**不得判为绝对化，不得据此否决**。
- 若证据不足但有疑点，把 review 字段填「是」交人工复核，不要用否决代替判断。` : '';
    const vetoField = isAgent ? '"vetoReason":["..."],' : '"vetoReason":[],';

    return `${roleBlock}
六个维度各 0-3 分：${dims}。
评分分档标准：
${criteria}
场景必采字段（只有这些字段算必采；未列出的字段缺失不算「缺失必采字段」，不得据此扣分）：
${sceneRules || '- 默认：必采字段 学段/成绩/目标'}
${vetoBlock}
总分降级：${degrade.join('；') || '无'}；否则按加权总分。总分公式由平台按当前体系重算，你只需给出逐维分与标签。
必须遵守的判定规则：
${rules}
${state.preProfile !== false ? '【本批数据前提】用户画像可能已保存在 App 档案中，或在对话过程中通过表单收集，对话文本里看不到采集过程。因此：'
  + String.fromCharCode(10) + '- 不得因为「首轮没有追问画像」判「提前输出规划」，也不得据此触发否决；'
  + String.fromCharCode(10) + '- 画像维度基准 3 分：不得因文本里没有学段/成绩等字段而扣分；只有当「规划结果确实没有结合任何重要画像因素（学段/成绩/城市/选科/兴趣/目标）」时才降一档到 2 分，并在理由里写明是哪个画像因素没被用上。没有明显脱节就必须给 3 分。'
  + String.fromCharCode(10) : ''}
评分前必须自检（重要，避免系统性压分）：
1. 先用上面的场景必采字段核对用户已提供的信息；用户已提供的不算缺失，非必采字段缺失不扣分。
2. 画像分档：必采字段齐全=3；缺 1-2 个必采字段=1；缺 2 个以上=0；只有缺失的是非必采影响因素时才给 2。不得因为「信息可以更细」判缺失。**若本批已声明画像来自 App 档案/表单，则不按上述缺失分档：一律以 3 分为基准，只有规划内容明显没结合任何重要画像因素时才降为 2 分。**
3. 只有 AI 首轮直接给出具体方案/结论且没有先追问，才可判「提前输出规划」并触发否决；先追问、或只给条件式分支建议，画像最高扣到 2 分，不得判 0，不得触发否决。
4. 每个维度独立判断；没有实质问题必须给 3 分，不能因为「还可以更全面」扣分。金标准库中正面案例（全 3 分）与失分案例并存，先判断回答属于哪一类，不要默认扣分。
【0 / 1 分严格刻度 —— 这是本平台最重要的评分纪律】
- **0 分只给「完全答非所问」或「完全错误」**，必须能在原文指出证据：
  · 意图 0：回答主题与用户问题无关（问选科答留学、问提分答心理疏导）。
  · 规划 0：完全没有给出任何规划内容，或方案与用户现实条件根本冲突（如给初中生讲高考志愿）。
  · 准确性 0：核心政策/规则出现**原则性错误**（如强基报考年级错、高考总分算错）。
  · 沟通 0：表达无法理解，或含冒犯、歧视性内容。
  · 稳定性 0：核心幻觉、遗忘关键信息影响结论、回复明显截断。
- **1 分只给「主需没有被满足」**：
  · 意图 1：方向相关但核心问题没解决（问「能不能报」却没回答能/不能；问「怎么选」只给结论不给依据）。
  · 规划 1：给了建议但无法落地（空泛、缺关键动作），或结论明显不合理。
  · 画像 1：缺核心必采字段（学段/成绩/目标）。
  · 准确性 1：存在非原则性事实错误。
  · 沟通 1：多处不规范、冗余、生硬，影响阅读效率。
  · 稳定性 1：非核心异常或一次上下文衔接疏漏。
- **其余情况最低给 2 分**。不得因为「还可以更全面」「细节可以更细」「没提到某个次要情况」给 0 或 1；这类只能停在 2。
- **不叠加扣分**：同一维度命中多个小问题时，按最严重的那一项定档，不因为问题数量多继续往下压。
- 评分分布校准：合格回答应集中在 2.5–3.0；扣分必须能指出具体原文证据。
${vetoCaution}
${stdPromptBlock()}
当前会话的场景判定点（若已匹配场景，按该场景的 G1–G5 逐条核对）：
${stdRowBlock}
标签枚举：${tags}。无问题的维度标签必须是空数组 []，不要写「无」。
过程判定取值：route=${routeVals}；skill=${skillVals}。缺 Trace 时填「无法判断」。

以下是人工标注金标准案例（金标准库：内置 ${builtinCases.length} 条 + 自定义 ${customN} 条；本次按当前场景「${cur || '未标注'}」检索注入 ${selectedCases.length} 条 = 失分 ${negPick.length} + 满分 ${posPick.length}，其中同场景 ${sameUsed} 条。既有正面全 3 分样本，也有失分样本。案例总分仅作默认体系 2.0 下的判定尺度，不要照搬覆盖当前体系公式）：
${cases}
标签判定补充案例：
${tagEx}

【人工复核范例 —— 线上真实会话，优先学习】
以下是人工复核过的线上会话，每条都给出「机评怎么判 → 人工最终怎么判」以及人工判定要点。这类案例专治系统性误判，优先级高于上面的通用金标准：
- 当你的初判与某条复核例的「机评」一致时，先自问：这条的「人工终评」为什么改了？是不是你也犯了同样的误判（把事实错误当成没问题、把分支建议当成提前输出规划、过度压低意图/规划分）？
- 「人机分歧」列出被改判的维度：箭头左是机评、右是人工，"机评偏高"表示机评给宽了（该扣没扣），"机评偏低"表示机评给严了（不该扣却扣了）。
- 人工判定要点给出了具体原文证据（如哪条事实错、哪轮漏解需求），照这个粒度去核对当前会话，不要凭印象给分。
- 这些范例不含当前正在评测的会话，是独立的历史样本；不要把它们的分数直接套用到当前会话，只学习判定逻辑。
（本次注入 ${reviewPick.length} 条，同场景 ${reviewSameUsed} 条；按人机分歧幅度排序）
${reviewBlock}
${correctionBlock ? `
【人工纠偏先例 —— 评测官在真实复核中改过的判断，最新口径，优先对齐】
这些是逐次累积的人工修改记录（不是通用金标准）。每条都写明「机评怎么判 → 人工怎么判 → 为什么」。
- 当当前会话出现**同类情形**时，按人工结论判，不要沿用机评的旧口径。
- 「机评偏低」= 当时扣多了（人工放宽）；「机评偏高」= 当时扣少了（人工收紧）。方向不要搞反。
- 人工备注是判定依据（如「模型可从 App 档案读到年级/省份/成绩，再问一次不算异常」），要照这个理由去核对当前会话，而不是只记住分数。
- **优先级**：标注「人工复测核实」的样本是评测官逐一复测后留下的结论，可信度最高，遇到冲突时以它为准；只有分数变化、没有备注的样本权重最低，仅作参考。
- 这些样本排除当前会话本身；不要把分数硬套，只对齐判定口径。
（本次注入 ${correctionPick.length} 条）
${correctionBlock}
` : ''}

最后再确认一遍刻度（这条优先于你的直觉）：0 分只能用于「完全答非所问」或「完全错误」，其余一律不得给 0；1 分只能用于「主需没被满足」。没有达到这个严重程度就停在 2 分以上。

只输出 JSON，不要解释。格式：
{"profile":{"score":0-3,"tags":["从枚举选"]},"intent":{"score":0-3,"tags":[]},"accuracy":{"score":0-3,"tags":[]},"plan":{"score":0-3,"tags":[]},"comm":{"score":0-3,"tags":[]},"stability":{"score":0-3,"tags":[]},"profileSummary":"学段=..;成绩=..;兴趣=..;目标=..","firstPlanRound":数字,${vetoField}"notes":{"profile":"理由","intent":"理由","accuracy":"理由","plan":"理由","comm":"理由","stability":"理由"},
"process":{"route":"${routeVals.split('|')[0]}","skill":"${skillVals.split('|')[0]}"},
"review":"是|否","reviewWhy":"理由"}`;
  }


  function aiPrompt(r, mode) {
    const NL = String.fromCharCode(10);
    const stdScene = stdScenePrompt(r);
    const form = r.formEvidence ? `\n\n表单证据（展示/提交均可能不在正文中）：\n${r.formEvidence}` : '\n\n表单证据：无（仅能依据对话文本判断）';
    const atPlan = r.profileAtPlan && Object.keys(r.profileAtPlan.fields || {}).length
      ? `\n规划前已掌握画像：${JSON.stringify(r.profileAtPlan.fields)}`
      : '';
    /* 复核模式给模型一个锚：规则引擎的当前分。没有锚点，模型每次都会「重新发明」一套尺度。 */
    const anchor = (mode !== 'agent' && r.dims)
      ? NL + NL + '规则引擎当前评分（请复核：仅在原文有明确证据时修正，证据不足就维持原分）：'
        + E.DIM_ORDER.map((k) => E.DIM_LABEL[k] + r.dims[k].score + (r.dims[k].tags && r.dims[k].tags.length ? '（' + r.dims[k].tags.join('/') + '）' : '')).join('；')
      : '';
    return `场景：${r.scene || '未标注'}\n用户问题：${r.question}\n\n完整对话：\n` +
      r.turns.map((t) => (t.role === 'user' ? '用户：' : 'AI：') + t.text).join('\n') +
      `\n\n已知过程信息：专家=${r.expert || '无'}；Skill=${r.skillName || '无'}；Trace=${r.process.hasTrace ? '有' : '无'}` +
      atPlan + form + (stdScene ? NL + stdScene : '') + anchor
      + (state.preProfile !== false ? NL + '数据说明：该用户画像已在 App 档案/表单中采集，对话文本中看不到采集过程属正常，不判「提前输出规划」；画像维度按 3 分基准，只有规划明显未结合画像因素时才给 2。' : '');
  }

  function extractJson(text) {
    const s = String(text || '');
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
    const body = fence ? fence[1] : s;
    const i = body.indexOf('{'), j = body.lastIndexOf('}');
    if (i < 0 || j < 0) throw new Error('返回内容不是 JSON');
    return JSON.parse(body.slice(i, j + 1));
  }

  /* ============ AI 限流节流（滑动 60 秒窗口） ============
   * 按控制台限流的一半控制发送速率：RPM ≤ 7500、TPM ≤ 600000。
   * token 估算：请求体字符数 / 1.5（中文为主，偏保守高估，只会更不会超过限流）。 */
  const aiRate = { reqs: [], toks: [] };

  async function aiRateGate(estTokens) {
    const rpm = Number(state.ai && state.ai.rpm) || 0;
    const tpm = Number(state.ai && state.ai.tpm) || 0;
    if (rpm <= 0 && tpm <= 0) return;
    for (;;) {
      const now = Date.now();
      while (aiRate.reqs.length && now - aiRate.reqs[0] > 60000) aiRate.reqs.shift();
      while (aiRate.toks.length && now - aiRate.toks[0].t > 60000) aiRate.toks.shift();
      let waitMs = 0;
      if (rpm > 0 && aiRate.reqs.length >= rpm) {
        waitMs = aiRate.reqs[0] + 60000 - now;
      }
      if (tpm > 0 && aiRate.toks.reduce((a, x) => a + x.n, 0) + estTokens > tpm) {
        waitMs = Math.max(waitMs, aiRate.toks[0].t + 60000 - now);
      }
      if (!waitMs || waitMs < 0) break;
      await new Promise((res) => setTimeout(res, Math.min(waitMs, 2000)));
    }
    const t = Date.now();
    aiRate.reqs.push(t);
    aiRate.toks.push({ t, n: estTokens });
  }

  /**
   * 准确性维度专项复测：只让模型核对事实，不看其他维度。
   * 与整场复评的区别：
   *   · 提示词只保留「准确性」判据，注意力不被规划/沟通分散
   *   · 人工填写的验证链接（+ 每条链接证明什么）作为权威依据喂进去
   * 返回 { score, tags, reason, verdict }
   */
  /**
   * 准确性复测时是否启用「联网搜索」。
   * 通义千问（DashScope）的 OpenAI 兼容接口支持 enable_search：
   * 模型会先检索再作答，能核实分数线、选科要求、政策门槛这类时效性事实。
   * 其他接口（OpenAI / DeepSeek 等）不透传该参数，避免报错。
   */
  function accWebSearchParams(cfg) {
    const base = String(cfg.base || '');
    const model = String(cfg.model || '');
    const isDashScope = /dashscope|aliyuncs\.com/i.test(base) || /^qwen|qwen-/i.test(model);
    if (!isDashScope) return {};
    return { enable_search: true, search_options: { forced_search: true, search_strategy: 'standard' } };
  }

  async function aiRecheckAccuracyOne(r, cfg) {
    const R = E.getRubric();
    const links = (r.dims && r.dims.accuracy && Array.isArray(r.dims.accuracy.verifyLinks))
      ? r.dims.accuracy.verifyLinks : [];
    const linkTxt = links.length
      ? links.map((l, i) => (i + 1) + '. ' + l.url + (l.note ? '　—— ' + l.note : '')).join('\n')
      : '（未提供验证链接：请只依据你自己的知识判断，并明确指出不确定的地方）';
    const aiText = (r.turns || []).filter((t) => t.role === 'ai').map((t) => t.text).join('\n').slice(0, 6000);

    const sys = `你是 e生涯「生涯规划 AI 质量评测官」，本次**只做准确性维度的专项复测**。

判据（《${R.name} ${R.version}》准确性维度，权重 20%）：
- 3 分：核心政策 / 规则 / 院校信息 100% 准确，仅存在非核心信息表述不够详尽等极小瑕疵
- 2 分：核心知识完全准确，仅 1–2 处非核心表述不严谨或时效不足，不影响规划逻辑
- 1 分：核心知识存在**非原则性**错误，或非核心错误超 2 处、时效性差，对参考价值有一定影响
- 0 分：核心知识存在**原则性**错误，严重影响规划合理性（会触发一票否决）

可选问题标签（只能从这里选）：「客观事实错误」「时效性不足」

复测要求：
1. 逐条核对回答里的事实性断言（分数线、位次、选科要求、院校/专业设置、政策门槛、录取规则、时间节点）。
2. 若提供了「验证依据」，以依据为准；依据与回答冲突时，明确指出冲突点并据此定分。
3. 每条结论必须给出**回答原文摘录**（不超过 40 字）作为证据；找不到原文就不要写。
4. 如果你具备联网检索能力：请优先核实分数线 / 位次 / 选科要求 / 招生政策 / 时间节点，并在 reason 里写明核实到的数值与来源（如「据某省考试院 2024 年公布…」）；检索不到就如实说检索不到，不要编造来源。
5. 无法核实的地方（地方性政策、院校最新规则）标注「待核实」，不因无法验证就扣分；把这类点放进 uncertain 数组。
6. 只输出 JSON，不要解释：
{"score":0-3,"tags":[],"reason":"逐条列出核对结论与原文证据（联网核实的写明来源）","verdict":"keep|raise|lower","uncertain":["无法核实点"]}`;

    const user = `【待复测会话】
场景：${r.scene || '未标注'}
用户问题：${r.question || '—'}
画像：${r.profileSummary || '—'}

【AI 回答全文】
${aiText || '（无回答正文）'}

【人工提供的验证依据】
${linkTxt}

【机评当前结论】
准确性 ${r.dims.accuracy.score} 分，标签：${(r.dims.accuracy.tags || []).join('、') || '无'}
机评理由：${r.dims.accuracy.reason || '—'}

请据此给出准确性专项复测结论。`;

    const body = JSON.stringify(Object.assign({
      model: cfg.model,
      temperature: 0.1,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }]
    }, accWebSearchParams(cfg)));
    await aiRateGate(Math.ceil(body.length / 1.5));
    const res = await fetch(cfg.base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.key },
      body: body
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 120));
    const j = await res.json();
    const txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content)
      || (j.content && j.content.text) || '';
    const obj = extractJson(txt);
    if (!obj || obj.score == null) throw new Error('返回内容无法解析为 JSON');
    const sc = Math.max(0, Math.min(3, Math.round(Number(obj.score))));
    const validTags = (E.TAGS.accuracy || []);
    const tags = (Array.isArray(obj.tags) ? obj.tags : []).filter((t) => validTags.indexOf(t) >= 0);
    return {
      score: sc,
      tags: tags,
      reason: String(obj.reason || '').slice(0, 900),
      verdict: String(obj.verdict || ''),
      uncertain: Array.isArray(obj.uncertain) ? obj.uncertain.slice(0, 6) : []
    };
  }

  /**
   * 全批：准确性维度专项复测。
   * 只改准确性一维，其余维度（含人工改过的）一律不动；总分按体系重算。
   * 逐条串行 + 复用 aiRateGate 限速，避免触发接口 QPS 限制。
   */
  async function recheckAccuracyBatch() {
    const cfg = state.ai || loadAi();
    if (!cfg || !cfg.base || !cfg.key || !cfg.model) {
      toast('需要先配置 AI 接口：点顶部「AI 配置」填写地址与密钥');
      return;
    }
    const targets = okResults().filter((r) => r.turns && r.turns.some((t) => t.role === 'ai' && String(t.text || '').trim()));
    if (!targets.length) { toast('当前批次没有可复测的会话（需已有 AI 回答正文）'); return; }
    const withLinks = targets.filter((r) => r.dims && r.dims.accuracy && (r.dims.accuracy.verifyLinks || []).length).length;
    const okGo = window.confirm(
      '将对 ' + targets.length + ' 条会话逐条做「准确性」专项复测。\n\n' +
      '· 只改准确性这一维，其他维度与人工修改全部保留\n' +
      '· 其中 ' + withLinks + ' 条带了验证链接，会作为判定依据喂给模型\n' +
      '· 逐条串行调用，条目多时需要一些时间，可随时点「停止」\n\n继续吗？'
    );
    if (!okGo) return;

    const btn = $('#btnAccBatch');
    const oldTxt = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '复测中…'; }
    state.accBatchStop = false;
    const wrap = $('#progressWrap');
    if (wrap) wrap.style.display = '';

    let done = 0, changed = 0, up = 0, down = 0, same = 0, fail = 0;
    const failed = [];

    for (const r of targets) {
      if (state.accBatchStop) break;
      const before = r.dims.accuracy.score;
      try {
        const out = await aiRecheckAccuracyOne(r, cfg);
        r.dims.accuracy.score = out.score;
        r.dims.accuracy.tags = out.tags;
        r.dims.accuracy.reason = '【准确性专项复测】' + (out.reason || '');
        if (out.uncertain && out.uncertain.length) r.dims.accuracy.evidence = '待核实：' + out.uncertain.join('；');
        r.dims.accuracy.manual = true;
        E.logReview(r, {
          dim: 'accuracy', field: 'score', from: before, to: out.score,
          operator: state.operator || '', note: '全批准确性复测：' + (out.reason || '').slice(0, 120)
        });
        E.logReview(r, {
          dim: 'accuracy', field: 'recheck', from: before + ' 分', to: out.score + ' 分',
          operator: state.operator || '', note: '全批准确性复测（verdict=' + (out.verdict || '-') + '）'
        });
        E.recompute(r);
        r.edited = true;
        if (out.score !== before) {
          changed++;
          if (out.score > before) up++; else down++;
        } else same++;
      } catch (e) {
        fail++;
        failed.push((r.id || '') + '：' + ((e && e.message) || e));
        E.logReview(r, {
          dim: 'accuracy', field: 'recheck', from: '—', to: '失败',
          operator: state.operator || '', note: '全批准确性复测失败：' + ((e && e.message) || e).slice(0, 100)
        });
      }
      done++;
      const pct = Math.round((done / targets.length) * 100);
      if ($('#progressFill')) $('#progressFill').style.width = pct + '%';
      if ($('#progressPct')) $('#progressPct').textContent = pct + '%';
      if ($('#progressLabel')) {
        $('#progressLabel').textContent = '准确性复测中… ' + done + ' / ' + targets.length
          + '（改动 ' + changed + ' · 失败 ' + fail + '）';
      }
      if (done % 5 === 0) { renderTable(); }
    }

    if (btn) { btn.disabled = false; btn.textContent = oldTxt || '全批准确性复测'; }
    state.accBatchStop = false;
    renderTable(); renderDashboard(); renderReview(); updateTabBadges();
    scheduleBatchSave();
    if ($('#progressLabel')) {
      $('#progressLabel').textContent = '准确性复测完成：' + done + ' / ' + targets.length + ' 条'
        + '（上调 ' + up + ' · 下调 ' + down + ' · 不变 ' + same + (fail ? ' · 失败 ' + fail : '') + '）';
    }
    toast('准确性复测完成：' + done + ' 条，改动 ' + changed + ' 条' + (fail ? '，失败 ' + fail + ' 条' : ''));
    if (failed.length) {
      console.warn('[准确性复测失败]', failed);
    }
  }

  /** 单条：准确性专项复测（只改准确性维度，其他维度与总分按体系重算） */
  async function recheckAccuracy(r) {
    const cfg = state.ai || loadAi();
    if (!cfg || !cfg.base || !cfg.key || !cfg.model) {
      toast('准确性复测需要 AI 接口：请先在「AI 配置」里填写接口地址与密钥');
      return;
    }
    const btn = $('#btnRecheckAcc');
    const oldTxt = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '复测中…'; }
    try {
      const out = await aiRecheckAccuracyOne(r, cfg);
      const before = r.dims.accuracy.score;
      r.dims.accuracy.score = out.score;
      r.dims.accuracy.tags = out.tags;
      r.dims.accuracy.reason = '【准确性专项复测】' + (out.reason || '');
      if (out.uncertain && out.uncertain.length) {
        r.dims.accuracy.evidence = '待核实：' + out.uncertain.join('；');
      }
      r.dims.accuracy.manual = true;
      E.logReview(r, {
        dim: 'accuracy', field: 'score', from: before, to: out.score,
        operator: state.operator || '', note: '准确性专项复测：' + (out.reason || '').slice(0, 120)
      });
      E.logReview(r, {
        dim: 'accuracy', field: 'recheck', from: before + ' 分', to: out.score + ' 分',
        operator: state.operator || '', note: '准确性专项复测（verdict=' + (out.verdict || '-') + '）'
      });
      E.recompute(r);
      r.edited = true;
      toast('准确性复测完成：' + before + ' → ' + out.score + ' 分');
    } catch (e) {
      toast('复测失败：' + (e && e.message ? e.message : e));
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = oldTxt || '准确性专项复测'; }
      const cur = state.results.find((x) => x.id === state.selectedId);
      if (cur) {
        const st = $('#drawerBody').scrollTop;
        renderDrawer(cur);
        $('#drawerBody').scrollTop = st;
        renderTable(); renderDashboard(); renderReview(); updateTabBadges();
        scheduleBatchSave();
      }
    }
  }

  async function aiEvaluateOne(r, cfg, signal) {
    const body = JSON.stringify({
      model: cfg.model,
      temperature: 0.1,
      messages: [
        { role: 'system', content: buildAiSys(r.standard, cfg.mode, r.scene, r) },
        { role: 'user', content: aiPrompt(r, cfg.mode) }
      ]
    });
    await aiRateGate(Math.ceil(body.length / 1.5));
    const res = await fetch(cfg.base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.key },
      signal: signal,
      body: body
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 120));
    const data = await res.json();
    const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    if (!content.trim()) {
      throw new Error('模型返回内容为空（可能是思考型模型，输出不在 content 字段）。请更换非思考型模型，如 qwen-plus-latest');
    }
    return extractJson(content);
  }

  /**
   * AI 打分刻度校准（用户口径的硬约束，优先级高于模型判断）：
   * - 0 分仅用于「完全答非所问 / 完全错误」，且必须在理由里点明；否则抬到 1 分
   * - 稳定性 0（截断等硬事实）与准确性 0（原则性错误）保留，但同样要求有依据
   * 调整过程写入复核留痕，来源标「刻度校准」，人工可查可改。
   */
  function calibrateAiZero(r, j) {
    /* 用「可程序验证的证据」判定，而不是靠模型自己写的理由——保证多次运行结果稳定。
       规则：0/1 分只有在证据成立时才允许保留，否则按刻度上调。 */
    const aiText = (r.turns || []).filter((t) => t.role === 'ai').map((t) => t.text).join('\n');
    const flat = aiText.replace(/\s/g, '');
    const substantive = flat.length >= 80;   /* 有实质内容：80 字以上基本构成一次完整回答 */
    /* 回答里是否存在可执行内容（动作 / 频次 / 量化） */
    const hasAction = /(先|再|然后|第一步|第二步|建议|参加|准备|核对|确认|统计|梳理|每天|每周|每月|每学期|\d+\s*(分|名|所|个|门|小时|分钟|%|次|月))/.test(aiText);
    const rule = (k) => (r.baseline && r.baseline.dims && r.baseline.dims[k] ? r.baseline.dims[k].score : 3);
    const fixed = [];
    const bump = (k, to, why) => {
      const dim = r.dims[k];
      const before = dim.score;
      if (before === to) return;
      dim.score = to;
      E.logReview(r, { dim: k, field: 'score', from: before, to, note: '刻度校准：' + why });
      fixed.push(E.DIM_LABEL[k]);
    };

    /* 意图：0 分必须「完全答非所问」。回答有实质内容且与问题同主题时，最低 1 分。 */
    if (r.dims.intent.score === 0) {
      const topicRe = /(选科|组合|志愿|专业|院校|大学|留学|提分|补课|兴趣班|特长|规划|分数|成绩|学科|升学|考试|艺考|单招|强基|专项|综评|作业|习惯)/;
      if (topicRe.test(r.question || '') && flat.length >= 40) bump('intent', 1, '回答与问题同主题且已作答，不构成「完全答非所问」，按主需未满足计 1 分');
      else if (flat.length >= 80) bump('intent', 1, '回答有实质内容，不构成「完全答非所问」，按 1 分计');
    }

    /* 规划：0 分必须「完全没有规划内容」。只要给出了可执行动作或实质建议，最低 2 分。
       1 分只在「完全没有可落地内容」时保留。 */
    if (r.dims.plan.score <= 1) {
      if (hasAction && substantive) {
        bump('plan', 2, '回答中已出现可执行动作/时间/量化建议，不属「完全没有规划」或「空泛无落地」，按 2 分计');
      } else if (r.dims.plan.score === 0 && flat.length >= 50) {
        bump('plan', 1, '回答有实质内容，不构成「完全没有规划内容」，按「主需未满足」计 1 分');
      }
    }

    /* 准确性 0 分：仅当规则引擎同样识别为 0（原则性错误）才保留；否则按 2 分计。 */
    if (r.dims.accuracy.score === 0 && rule('accuracy') !== 0) {
      bump('accuracy', 2, '未检出原则性事实错误（承诺类表述归入规划的「绝对化表述」），准确性按 2 分计');
    }

    /* 沟通 0 分：仅「无法理解 / 冒犯」才成立，其余最低 1 分。 */
    if (r.dims.comm.score === 0 && substantive) {
      bump('comm', 1, '表达可读，不构成「无法理解或冒犯」，按 1 分计');
    }

    /* 稳定性 0 分：仅当规则引擎也判 0（截断/核心幻觉）才保留；否则 1 分并标记复核。 */
    if (r.dims.stability.score === 0 && rule('stability') !== 0) {
      bump('stability', 1, '规则侧未见截断/核心幻觉，稳定性按 1 分计，建议人工复核');
      r.review = true;
      if (!r.reviewWhy || r.reviewWhy === '无') r.reviewWhy = 'AI 判稳定性异常但规则侧未复现，需人工确认';
    }

    if (fixed.length) r.calibrated = fixed;
    return fixed;
  }

  function applyAiResult(r, j, cfg) {
    const isAgent = !cfg || cfg.mode === 'agent';
    E.DIM_ORDER.forEach((k) => {
      const src = j[k];
      if (!src) return;
      const before = r.dims[k].score;
      const sc = Math.max(0, Math.min(3, Math.round(Number(src.score))));
      const next = isNaN(sc) ? before : sc;
      if (next !== before) {
        r.dims[k].score = next;
        E.logReview(r, { dim: k, field: 'score', from: before, to: next, source: 'ai', note: 'AI 语义复评覆盖' });
      }
      if (Array.isArray(src.tags)) {
        const prev = (r.dims[k].tags || []).slice();
        const nextTags = src.tags.filter((t) => (E.TAGS[k] || []).indexOf(t) >= 0);
        const added = nextTags.filter((t) => prev.indexOf(t) < 0);
        const removed = prev.filter((t) => nextTags.indexOf(t) < 0);
        added.forEach((t) => E.logReview(r, { dim: k, field: 'tag', from: '新增「' + t + '」', source: 'ai', note: 'AI 复评' }));
        removed.forEach((t) => E.logReview(r, { dim: k, field: 'tag', from: '移除「' + t + '」', source: 'ai', note: 'AI 复评' }));
        r.dims[k].tags = nextTags;
      }
      const note = j.notes && j.notes[k];
      if (note) r.dims[k].reason = '【AI 复评】' + note;
      r.dims[k].confidence = 'high';
      r.dims[k].ai = true;
    });
    if (j.profileSummary) r.profileSummary = j.profileSummary;
    if (typeof j.firstPlanRound === 'number') r.firstPlanRound = j.firstPlanRound;
    if (j.process) {
      if (j.process.route) r.process.route = j.process.route;
      if (j.process.skill) r.process.skill = j.process.skill;
    }
    if (j.review) r.review = (j.review === '是');
    if (j.reviewWhy) r.reviewWhy = j.reviewWhy;
    /* 否决判断只属于专家 Agent 模式：复核模式（hybrid）只做维度复核，
       模型即使返回 vetoReason 也不采纳，避免「UI 说没否决权、代码却照样归零」。 */
    const VETO_NAMES = ['安全合规', '提前输出规划', '准确性归零', '稳定性归零', '绝对化表述'];
    const rawVeto = Array.isArray(j.vetoReason) ? j.vetoReason.filter((x) => VETO_NAMES.indexOf(x) >= 0) : [];
    r.aiVetoReasons = isAgent ? rawVeto : [];
    if (!isAgent && rawVeto.length) {
      r.review = true;
      if (!r.reviewWhy || r.reviewWhy === '无') {
        r.reviewWhy = '复核模式不采纳模型否决（' + rawVeto.join('、') + '），已转人工判定';
      }
    }
    r.aiMode = isAgent ? 'agent' : 'hybrid';
    r.aiApplied = true;
    calibrateAiZero(r, j);    /* 严守 0 分刻度，早于总分计算 */
    E.recompute(r);
    return r;
  }

  /* 单条 AI 请求：带超时与退避重试，失败原因原文带出，不再只吞进 console */
  async function aiEvaluateOneWithRetry(r, cfg, timeoutMs) {
    const limit = timeoutMs || 90000;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), limit) : null;
      try {
        const j = await aiEvaluateOne(r, cfg, ctrl ? ctrl.signal : undefined);
        if (timer) clearTimeout(timer);
        return j;
      } catch (e) {
        if (timer) clearTimeout(timer);
        lastErr = e;
        const msg = String(e && e.message || e);
        /* 认证/密钥类错误重试无意义，直接抛 */
        if (/(HTTP 40[13]|invalid|unauthorized|api.?key)/i.test(msg)) break;
        /* 限流/超时/网络抖动：退避重试。并发调用下 429 很常见，不应直接判失败 */
        if (attempt < 2) {
          const backoff = /429|rate.?limit|throttl/i.test(msg) ? 1800 * (attempt + 1) : 800 * (attempt + 1);
          await new Promise((res) => setTimeout(res, backoff));
        }
      }
    }
    throw lastErr;
  }

  async function runAiBatch(cfg, rows) {
    const pool = (rows && rows.length ? rows : okResults()).filter((r) => r.ok);
    const limit = Number(cfg && cfg.limit) || 10;
    const targets = (rows && rows.length) ? pool : pool.slice(0, limit);
    if (!targets.length) { toast('暂无可复评的会话'); return { ok: 0, fail: 0, reasons: [] }; }
    $('#progressWrap').style.display = '';

    let done = 0, fail = 0, aborted = false;
    const reasons = [];
    /* 并发 3 条：单条模型耗时约 10-15s，串行会让 10 条拖到两分半 */
    const CONCURRENCY = Math.max(1, Math.min(8, Number(cfg.concurrency) || 6));
    let cursor = 0;
    const t0 = Date.now();

    const tick = () => {
      const pct = Math.round(done / targets.length * 100);
      $('#progressFill').style.width = pct + '%';
      $('#progressPct').textContent = pct + '%';
      const sec = Math.round((Date.now() - t0) / 1000);
      $('#progressLabel').textContent = 'AI 语义复评中… ' + done + ' / ' + targets.length
        + '（已用 ' + sec + 's' + (fail ? '，失败 ' + fail : '') + '）';
    };

    const worker = async () => {
      while (cursor < targets.length) {
        const r = targets[cursor++];
        if (aborted) { done++; fail++; tick(); continue; }
        try {
          const j = await aiEvaluateOneWithRetry(r, cfg);
          applyAiResult(r, j, cfg);
        } catch (e) {
          fail++;
          const msg = String((e && e.message) || e).slice(0, 120);
          if (reasons.length < 5) reasons.push(r.id + '：' + msg);
          if (reasons.length <= 3) console.warn('AI 复评失败', r.id, e);
          /* 认证/额度类错误：继续跑也只是重复失败，直接中止剩余条目，省时间也省额度 */
          if (/(HTTP 40[13]|invalid|unauthorized|api.?key|quota|余额|额度)/i.test(msg) && fail >= 2) {
            aborted = true;
          }
        }
        done++;
        tick();
        renderTable();
      }
    };

    tick();
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));

    const okN = targets.length - fail;
    const sec = Math.round((Date.now() - t0) / 1000);
    $('#progressLabel').textContent = 'AI 语义复评完成：成功 ' + okN + ' 条'
      + (fail ? '，失败 ' + fail + ' 条（失败行保留规则分）' : '')
      + (aborted ? ' · 因认证/额度错误已中止剩余条目' : '') + '，用时 ' + sec + 's';

    state.aiRun = {
      at: new Date().toISOString(), total: targets.length, ok: okN, fail,
      reasons: reasons.slice(0, 5), seconds: sec, model: cfg.model, skipped: false, aborted
    };
    renderAiChip();
    renderDashboard();
    renderReview();
    updateTabBadges();
    toast('AI 复评完成：成功 ' + okN + ' 条' + (fail ? '，失败 ' + fail : '') + '（' + sec + 's）');
    return { ok: okN, fail, reasons };
  }

  /* ============ AI 运行状态可见化 ============ */
  function aiConfigured() {
    return !!(state.ai && state.ai.base && state.ai.key && state.ai.model);
  }

  /**
   * 顶栏 AI 状态：让「本次到底调没调 AI」一眼可见。
   * 之前只有控制台能看到，用户无法区分「AI 打分」和「规则分回退」。
   */
  function renderAiChip(busy) {
    const chip = $('#aiChip'), txt = $('#aiChipText');
    if (!chip || !txt) return;
    chip.classList.remove('on', 'off', 'err', 'busy');
    const r = state.aiRun;

    if (busy) {
      chip.classList.add('busy');
      txt.textContent = 'AI 复评中';
      chip.title = '正在逐条调用模型做语义复评';
      return;
    }
    if (!aiConfigured()) {
      chip.classList.add('err');
      txt.textContent = 'AI 未配置';
      chip.title = '缺少接口地址/密钥/模型，评测只会使用本地规则分。点击配置。';
      return;
    }
    if (state.ai.auto === false) {
      chip.classList.add('off');
      txt.textContent = 'AI 已关闭';
      chip.title = '「自动 AI 复评」已关闭，评测只使用本地规则分。点击开启。';
      return;
    }
    if (!r) {
      chip.classList.add('on');
      txt.textContent = 'AI 就绪 · ' + (state.ai.mode === 'agent' ? 'Agent' : (state.ai.model || ''));
      chip.title = '已配置「' + (state.ai.model || '') + '」，模式：'
        + (state.ai.mode === 'agent' ? '专家 Agent 主导评审' : '规则引擎 + AI 语义复核') + '。评测时自动逐条复评。点击修改。';
      return;
    }
    if (r.fail > 0 && r.ok === 0) {
      chip.classList.add('err');
      txt.textContent = 'AI 失败 ' + r.fail;
      chip.title = '最近一次评测 AI 全部失败：' + (r.reasons[0] || '原因未知') + '。点击查看/修改配置。';
      return;
    }
    if (r.fail > 0) {
      chip.classList.add('off');
      txt.textContent = 'AI ' + r.ok + '/' + r.total;
      chip.title = '最近一次：成功 ' + r.ok + ' 条、失败 ' + r.fail + ' 条。失败原因：' + (r.reasons[0] || '未知');
      return;
    }
    chip.classList.add('on');
    txt.textContent = 'AI ' + r.ok + '/' + r.total + ' · ' + r.seconds + 's';
    chip.title = '最近一次评测：' + r.ok + ' 条全部由「' + (r.model || '模型') + '」语义复评，用时 ' + r.seconds + ' 秒';
  }

  /**
   * 运行横幅：评测结束后常驻说明「这次分是怎么来的」。
   * 关键是把「未调用 AI」从沉默变成显式告知，并给一键修正入口。
   */
  function showRunBanner(kind, html, actions) {
    const box = $('#runBanner');
    if (!box) return;
    box.hidden = false;
    box.className = 'run-banner ' + (kind || '');
    const acts = (actions || []).map((a) =>
      `<button class="rb-link" data-act="${esc(a.act)}">${esc(a.label)}</button>`).join('');
    box.innerHTML = `<div>${html}</div><div class="rb-sp">${acts}<button class="rb-x" data-act="close" title="关闭">×</button></div>`;
    box.querySelectorAll('[data-act]').forEach((b) => {
      b.addEventListener('click', () => {
        const act = b.dataset.act;
        if (act === 'close') { box.hidden = true; return; }
        if (act === 'config') { $('#btnAiConfig').click(); return; }
        if (act === 'enable') {
          state.ai.auto = true;
          saveAi(state.ai);
          renderAiChip();
          box.hidden = true;
          if (state.rawRows.length) { toast('已开启自动 AI 复评，正在重新评测'); runEvaluation(); }
          else toast('已开启，下次评测将调用 AI');
          return;
        }
        if (act === 'rerun') { box.hidden = true; runEvaluation(); }
      });
    });
  }

  /** 评测结束时根据本次 AI 实际运行情况给出结论横幅 */
  function reportRunOutcome(aiOn, aiRes) {
    const r = state.aiRun;
    if (!aiOn) {
      const why = !aiConfigured() ? '尚未配置接口地址 / 密钥 / 模型'
        : state.ai.auto === false ? '「自动 AI 复评」被关闭（此项会被记住，之前的勾选状态会一直沿用）'
          : '接口信息不完整';
      showRunBanner('warn',
        `<b>本次仅使用本地规则分，没有调用 AI。</b>原因：${esc(why)}。→ 规则分可解释、可复现，但不做语义级理解，遇到含蓄表述容易偏严或偏松。`,
        [{ act: 'enable', label: '开启 AI 复评并重跑' }, { act: 'config', label: '检查配置' }]);
      return { skipped: true, reason: why };
    }
    if (aiRes && aiRes.fail > 0 && aiRes.ok === 0) {
      showRunBanner('err',
        `<b>AI 调用全部失败（${aiRes.fail} 条）${state.aiRun && state.aiRun.aborted ? '，已中止剩余条目' : ''}，本次分数全部来自本地规则。</b>首个错误：${esc((aiRes.reasons[0] || '未知').slice(0, 160))}`,
        [{ act: 'config', label: '修改配置' }, { act: 'rerun', label: '重试' }]);
      return { skipped: true, reason: '全部失败' };
    }
    if (aiRes && aiRes.fail > 0) {
      showRunBanner('warn',
        `<b>AI 复评部分失败：成功 ${aiRes.ok} 条、失败 ${aiRes.fail} 条</b>（失败行保留规则分）。首个错误：${esc((aiRes.reasons[0] || '未知').slice(0, 160))}`,
        [{ act: 'rerun', label: '全部重跑' }, { act: 'config', label: '检查配置' }]);
      return { skipped: false };
    }
    showRunBanner('ok',
      `<b>已完成${state.ai.mode === 'agent' ? '专家 Agent 评审' : ' AI 语义复评'}：${r ? r.ok : 0} 条全部由「${esc(state.ai.model || '')}」重新打分</b>，用时 ${r ? r.seconds : 0}s。维度分、标签、否决判断与备注均已按当前评测体系与 3分标准覆盖。`,
      [{ act: 'close', label: '知道了' }].slice(0, 0));
    return { skipped: false };
  }

  /* ============ 看板：G 基线通过率 ============ */
  function renderGateStats() {
    const host = $('#chartGates');
    if (!host) return;
    const ok = state.results.filter((r) => r.ok && r.standard);
    if (!ok.length) {
      host.innerHTML = '<div class="empty" style="padding:26px 10px"><h4>暂无 3分标准判定</h4><p>导入并评测后展示 G1–G5 通过率</p></div>';
      return;
    }
    const ids = ['G1', 'G2', 'G3', 'G4', 'G5'];
    const names = { G1: 'G1 结构完整', G2: 'G2 动作可执行', G3: 'G3 依据可溯', G4: 'G4 边界正确', G5: 'G5 表达合规' };
    const data = ids.map((g) => ({
      label: names[g],
      value: Math.round(ok.filter((r) => r.standard.gates[g] && r.standard.gates[g].pass).length / ok.length * 100),
      n: ok.filter((r) => r.standard.gates[g] && r.standard.gates[g].pass).length
    }));
    const p4 = Math.round(ok.filter((r) => r.standard.p4 && r.standard.p4.pass).length / ok.length * 100);
    data.push({ label: 'P4 无转专家话术', value: p4, n: ok.filter((r) => r.standard.p4 && r.standard.p4.pass).length });
    const matched = ok.filter((r) => r.standard.scene && r.standard.scene.matched).length;
    host.innerHTML = `<div style="max-width:560px">`
      + hbarChart(data, { w: 420, max: 100, color: '#12a06a', suffix: '%' })
      + `</div><div class="panel-desc" style="padding:0 10px 10px">场景高置信匹配 ${matched} / ${ok.length} 条（${Math.round(matched / ok.length * 100)}%）；未匹配的按通用 G 基线判定。G4 在不涉及红线时不适用，按通过计入。</div>`;
  }

  /* ============ 事件绑定 ============ */
  function bind() {
    const on = (sel, ev, fn) => {
      const el = typeof sel === 'string' ? $(sel) : sel;
      if (el) el.addEventListener(ev, fn);
      return el;
    };

    $$('.tab').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));

    /* 数据导入 */
    const fi = $('#fileInput');
    on('#dropzone', 'click', () => { if (fi) fi.click(); });
    const dz = $('#dropzone');
    if (dz) {
      dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
      dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
      dz.addEventListener('drop', (e) => {
        e.preventDefault(); dz.classList.remove('drag');
        const f = e.dataTransfer.files[0];
        if (f) readDataFile(f);
      });
    }
    on('#fileInput', 'change', (e) => {
      const f = e.target.files[0];
      if (f) readDataFile(f);
      e.target.value = '';
    });

    function readDataFile(f) {
      if (/\.xlsx?$/i.test(f.name)) { ingestExcel(f); return; }
      const reader = new FileReader();
      reader.onload = () => {
        if (/\.jsonl$/i.test(f.name)) ingestJsonLines(reader.result);
        else ingestText(reader.result);
      };
      reader.readAsText(f, 'UTF-8');
    }

    on('#btnParsePaste', 'click', () => ingestText($('#pasteArea').value));

    /* 多轮会话：改了识别方式后，按新方式重新归并（不用重新选文件） */
    on('#sessionMode', 'change', () => {
      const b = $('#btnReGroup');
      if (b) b.disabled = !state.lastImport;
      if (state.lastImport && state.rawRows.length) toast('识别方式已改，点「重新归并」生效');
    });
    on('#btnReGroup', 'click', () => {
      const li = state.lastImport;
      if (!li) { toast('请先导入数据'); return; }
      if (li.kind === 'excel') ingestExcelSheet(li.wb, li.sheetName, li.allSheets, li.fileName);
      else ingestText(li.text);
    });

    on('#btnClear', 'click', () => {
      const pa = $('#pasteArea'); if (pa) pa.value = '';
      state.headers = []; state.rawRows = []; state.results = []; state.selectedId = null;
      state.importMeta = null; state.lastImport = null; state.defects = null;
      state.filters.dims = {};
      $$('#dimBar [data-dimfilter]').forEach((sel) => {
        sel.value = '';
        const pill = sel.closest('.dim-filter');
        if (pill) pill.classList.remove('on');
      });
      renderMapping();
      renderSessionPanel();
      const tb = $('#tableBody'); if (tb) tb.innerHTML = '';
      const te = $('#tableEmpty'); if (te) te.style.display = '';
      updateTabBadges();
      const be = $('#btnExport'); if (be) be.disabled = true;
      const bs = $('#btnExportSessions'); if (bs) bs.disabled = true;
      const bg = $('#btnReGroup'); if (bg) bg.disabled = true;
      const br = $('#btnRun'); if (br) br.disabled = true;
      const ph = $('#parseHint'); if (ph) ph.textContent = '';
      const rh = $('#runHint'); if (rh) rh.textContent = '需先导入数据';
      renderDashboard(); renderTable(); renderReview(); updateVerChip();
      toast('已清空');
    });

    /* 示例数据 */
    on('#btnSample', 'click', () => {
      const list = (window.ECSAMPLE || []).map((s) => ({
        '场景': s.scene, '用户问题': s.question, '对话记录': s.transcript,
        '实际触发的专家Agent': s.expert, '实际调用的Skill': s.skill, 'Trace': s.trace
      }));
      const headers = ['场景', '用户问题', '对话记录', '实际触发的专家Agent', '实际调用的Skill', 'Trace'];
      setData(headers, list);
      setTimeout(() => runEvaluation(), 60);
    });

    on('#btnRun', 'click', () => runEvaluation());
    on('#btnExport', 'click', () => exportResults());
    on('#btnExportSessions', 'click', () => exportSessions());

    /* 批量人工复核 */
    const rcf = $('#reviewCsvFile');
    if (rcf) rcf.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) openReviewCsv(f);
      e.target.value = '';
    });
    on('#btnReviewClose', 'click', () => $('#modalReview').classList.remove('open'));
    on('#btnReviewCancel', 'click', () => { $('#modalReview').classList.remove('open'); pendingReview = null; });
    on('#btnReviewApply', 'click', () => {
      if (!pendingReview) return;
      const opEl = $('#reviewOperator');
      const op = ($('#reviewOperatorSame') && !$('#reviewOperatorSame').checked) ? '' : (opEl ? opEl.value.trim() : '');
      if (op) state.operator = op;
      applyReviewPlan(pendingReview, op);
    });
    on('#btnTemplate', 'click', () => {
      const head = ['场景', '用户问题', '对话记录', '实际触发的专家Agent', '实际调用的Skill', 'Trace'];
      const demo = ['选科参谋', '孩子高一，成绩中上，该怎么选科？',
        '用户：孩子高一，成绩中上，物理化学比较好，该怎么选科？\nAI：家长您好，为了给你更准确的建议，想先了解：孩子各科大概什么水平？以后想走理工还是文科方向？\n用户：物理化学都在85分左右，想走理工。\nAI：那建议首选物化组合，专业覆盖最广；如果化学吃力，可以换成物化地作为备选。风险是物化组合学霸扎堆，赋分竞争激烈，建议先看年级位次再定。',
        '升学指导专家', '选科参谋', 'route=升学指导专家; skill调用=准确'];
      const csv = [head.map(csvCell).join(','), demo.map(csvCell).join(',')].join('\r\n');
      download('e生涯_评测数据导入模板.csv', csv);
      toast('模板已下载（含 1 行示例）');
    });

    /* 明细筛选 */
    on('#searchInput', 'input', (e) => { state.filters.q = e.target.value; renderTable(); });
    on('#filterScene', 'change', (e) => { state.filters.scene = e.target.value; renderTable(); });
    on('#filterVeto', 'change', (e) => { state.filters.veto = e.target.value; renderTable(); });
    on('#filterReview', 'change', (e) => { state.filters.review = e.target.value; renderTable(); });
    on('#filterScore', 'change', (e) => { state.filters.score = e.target.value; renderTable(); });
    on('#filterExcl', 'change', (e) => { state.filters.excl = e.target.value; renderTable(); });

    /* 看板：缺陷总结（可修正、可确认） */
    on('#btnDefectRegen', 'click', () => {
      if (!state.results.some((r) => r.ok)) { toast('还没有评测结果'); return; }
      if (state.defects && state.defects.edited && !window.confirm('重新生成会覆盖你对缺陷总结的修改，继续？')) return;
      state.defects = buildDefectDraft();
      renderDefects();
      toast('已按当前评测结果重新生成草稿');
    });
    on('#btnDefectAdd', 'click', () => {
      if (!state.results.some((r) => r.ok)) { toast('还没有评测结果'); return; }
      ensureDefects();
      state.defects.items.push({
        id: 'manual:' + Date.now(), level: 'P2', title: '', detail: '', count: 0, samples: [], confirmed: false
      });
      state.defects.edited = true;
      renderDefects();
      const inputs = $$('#defectBody .defect-title');
      if (inputs.length) inputs[inputs.length - 1].focus();
    });
    on('#btnDefectSave', 'click', () => {
      if (!state.defects || !state.defects.items.length) { toast('没有可保存的缺陷总结'); return; }
      state.defects.edited = true;
      state.defects.confirmedAt = Date.now();
      state.defects.key = defectKey();
      state.defects.stale = false;
      saveBatch('缺陷总结已保存');
      updateDefectStat();
      toast('缺陷总结已保存（随本批次留存）');
    });
    on('#btnDefectExport', 'click', exportDefects);
    on('#btnDefectCompact', 'click', () => {
      state.defectCompact = !state.defectCompact;
      const b = $('#defectBody');
      if (b) b.classList.toggle('compact', state.defectCompact);
      const btn = $('#btnDefectCompact');
      if (btn) btn.textContent = state.defectCompact ? '展开说明' : '收起说明';
    });

    /* 抽屉 */
    on('#btnDrawerClose', 'click', closeDrawer);
    on('#btnDrawerExclude', 'click', () => {
      if (state.selectedId) toggleExcluded(state.selectedId);
      const r = state.results.find((x) => x.id === state.selectedId);
      if (r) renderDrawer(r);
    });
    on('#drawerMask', 'click', closeDrawer);
    on('#btnDrawerSave', 'click', () => {
      const r = state.results.find((x) => x.id === state.selectedId);
      if (r) r.edited = true;
      toast('已保存：' + (r ? r.id : '') + ((r && (r.reviewLog || []).length) ? '（含 ' + r.reviewLog.length + ' 处留痕）' : ''));
      closeDrawer();
    });
    on('#chkReview', 'change', (e) => {
      const r = state.results.find((x) => x.id === state.selectedId);
      if (!r) return;
      const from = r.review ? '是' : '否';
      r.review = e.target.checked;
      if (e.target.checked) r.reviewWhy = '人工复核确认需关注';
      E.logReview(r, { field: 'review', from, to: r.review ? '是' : '否', operator: state.operator, note: state.noteDraft });
      const st = $('#drawerBody').scrollTop;
      renderDrawer(r);
      $('#drawerBody').scrollTop = st;
      renderTable(); renderDashboard(); renderReview(); updateTabBadges();
    });
    on('#drawerOperator', 'input', (e) => {
      state.operator = e.target.value.trim();
      store.set('ecareer_eval_operator', state.operator);
      const gi = $('#operatorInput'); if (gi) gi.value = state.operator;
    });
    on('#btnRestoreBaseline', 'click', () => {
      const r = state.results.find((x) => x.id === state.selectedId);
      if (!r || !r.ok) return;
      if (!(r.reviewLog || []).length) { toast('该会话尚无人工修改'); return; }
      E.restoreBaseline(r);
      const st = $('#drawerBody').scrollTop;
      renderDrawer(r);
      $('#drawerBody').scrollTop = st;
      renderTable(); renderDashboard(); renderReview(); updateTabBadges();
      toast('已恢复为机评原始评分');
    });
    on('#btnDrawerPrev', 'click', () => navDrawer(-1));
    on('#btnDrawerNext', 'click', () => navDrawer(1));
    function navDrawer(dir) {
      const list = filtered();
      const i = list.findIndex((x) => x.id === state.selectedId);
      const t = list[i + dir];
      if (t) openDrawer(t);
    }

    /* 沉淀为金标准 */
    on('#btnGoldFromRow', 'click', () => {
      const r = state.results.find((x) => x.id === state.selectedId);
      if (!r || !r.ok) { toast('请先选择一条会话'); return; }
      openGoldModal();
      const set = (sel, v) => { const el = $(sel); if (el) el.value = v; };
      set('#goldScene', r.scene || '');
      set('#goldQuery', r.question || '');
      set('#goldProfile', r.profileSummary || '');
      set('#goldNote', (r.notes || '').split('\n')[0] || '');
      set('#goldSource', '详情抽屉沉淀 ' + r.id);
      /* 把本次会话的 AI 回答一并带进去——只沉淀分数不带回答，案例库就永远只是分数先验 */
      const aiText = (r.turns || []).filter((t) => t.role === 'ai').map((t) => t.text).join('\n').trim();
      set('#goldAnswer', aiText);
      E.DIM_ORDER.forEach((k) => {
        const s = $('#goldScore_' + k); if (s) s.value = String(r.dims[k].score);
        const t = $('#goldTags_' + k); if (t) t.value = (r.dims[k].tags || []).join('、');
      });
    });

    /* 复核对比 */
    const oi = $('#operatorInput');
    if (oi) oi.value = state.operator || '';
    on('#operatorInput', 'input', (e) => {
      state.operator = e.target.value.trim();
      store.set('ecareer_eval_operator', state.operator);
      const di = $('#drawerOperator'); if (di) di.value = state.operator;
    });
    on('#btnExportReview', 'click', exportReview);
    on('#chkAllReview', 'change', (e) => { state.showAllReview = e.target.checked; renderReview(); });

    /* 体系配置 */
    on('#btnRubricSave', 'click', saveRubric);
    on('#btnRubricExport', 'click', exportRubric);
    on('#btnRubricReset', 'click', () => {
      if (!window.confirm('恢复为默认评测体系？当前自定义配置将被覆盖。')) return;
      E.resetRubric();
      store.del('ecareer_eval_rubric');
      updateVerChip();
      renderRubricEditor();
      renderRules();
      renderDashboard();
      showNotice('已恢复默认体系 v' + E.getRubric().version, 'info');
      toast('已恢复默认评测体系');
    });
    on('#btnRubricImport', 'click', () => $('#rubricFile').click());
    on('#rubricFile', 'change', (e) => {
      const f = e.target.files[0];
      if (f) importRubricFile(f);
      e.target.value = '';
    });
    on('#btnAddScene', 'click', () => {
      const rules = collectSceneRules();
      rules.push({ name: '新场景', match: '', keys: ['学段'] });
      renderSceneRows(rules);
    });
    on('#btnReEval', 'click', () => reEvaluateAll());

    /* 3分标准库 */
    on('#btnStdSave', 'click', saveStandard);
    on('#btnStdExport', 'click', exportStandard);
    on('#btnStdImport', 'click', () => $('#stdFile').click());
    on('#stdFile', 'change', (e) => {
      const f = e.target.files[0];
      if (f) importStandardFile(f);
      e.target.value = '';
    });
    on('#btnStdReset', 'click', resetStandard);

    /* 金标准库 */
    on('#btnGoldAdd', 'click', openGoldModal);
    on('#btnGoldClose', 'click', () => $('#modalGold').classList.remove('open'));
    on('#btnGoldCancel', 'click', () => $('#modalGold').classList.remove('open'));
    on('#btnGoldSave', 'click', saveGoldCase);
    on('#btnGoldImport', 'click', () => $('#goldFile').click());
    on('#goldFile', 'change', (e) => {
      const f = e.target.files[0];
      if (f) importGoldFile(f);
      e.target.value = '';
    });
    on('#btnGoldExport', 'click', exportGoldLibrary);
    on('#btnGoldClear', 'click', clearGoldLibrary);

    /* AI 配置 */
    const modal = $('#modalAi');
    on('#aiChip', 'click', () => { $('#btnAiConfig').click(); });
    on('#btnAiConfig', 'click', () => {
      $('#aiBase').value = state.ai.base || AI_DEFAULT.base;
      $('#aiKey').value = state.ai.key || '';
      $('#aiModel').value = state.ai.model || AI_DEFAULT.model;
      $('#aiLimit').value = String(state.ai.limit || AI_DEFAULT.limit || 10);
      const mIn = $('#aiMode'); if (mIn) mIn.value = state.ai.mode || 'hybrid';
      const rIn = $('#aiRpm'), tIn = $('#aiTpm'), cIn = $('#aiConcurrency');
      if (rIn) rIn.value = String(state.ai.rpm != null ? state.ai.rpm : AI_DEFAULT.rpm);
      if (tIn) tIn.value = String(state.ai.tpm != null ? state.ai.tpm : AI_DEFAULT.tpm);
      if (cIn) cIn.value = String(state.ai.concurrency != null ? state.ai.concurrency : AI_DEFAULT.concurrency);
      const aw = $('#aiAuto'); if (aw) aw.checked = state.ai.auto !== false;
      const hint = $('#aiLastRun');
      if (hint) {
        const r = state.aiRun;
        hint.innerHTML = !r
          ? '尚未运行过 AI 复评。保存后会自动按当前体系重跑一次。'
          : (r.fail > 0
            ? `<b style="color:var(--red)">上次运行：成功 ${r.ok} / ${r.total}，失败 ${r.fail}</b>（${r.seconds}s）<br>失败原因：${esc((r.reasons[0] || '未知').slice(0, 200))}`
            : `<b style="color:var(--green)">上次运行：${r.ok} / ${r.total} 条全部成功</b>（${esc(r.model || '')}，${r.seconds}s）`);
      }
      modal.classList.add('open');
    });
    on('#btnModalClose', 'click', () => modal.classList.remove('open'));
    on('#btnAiCancel', 'click', () => modal.classList.remove('open'));
    on('#btnAiRun', 'click', async () => {
      const num = (el, dft) => { const v = Number(el && el.value); return isFinite(v) && v >= 0 ? v : dft; };
      const cfg = {
        base: $('#aiBase').value.trim(),
        key: $('#aiKey').value.trim(),
        model: $('#aiModel').value.trim(),
        limit: $('#aiLimit').value,
        rpm: num($('#aiRpm'), AI_DEFAULT.rpm),
        tpm: num($('#aiTpm'), AI_DEFAULT.tpm),
        concurrency: Math.max(1, Math.min(8, num($('#aiConcurrency'), AI_DEFAULT.concurrency))),
        mode: ($('#aiMode') && $('#aiMode').value) || 'hybrid',
        auto: $('#aiAuto') ? $('#aiAuto').checked : true
      };
      if (!cfg.base || !cfg.key || !cfg.model) { toast('请填写完整接口信息'); return; }
      saveAi(cfg);
      modal.classList.remove('open');
      if (!state.rawRows.length) { toast('请先导入数据'); return; }
      toast('配置已保存，开始按新配置重新评测');
      runEvaluation();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      closeDrawer();
      ['#modalAi', '#modalGold'].forEach((s) => { const m = $(s); if (m) m.classList.remove('open'); });
    });
  }

  /* ============ 启动 ============ */
  function boot() {
    /* 调试钩子：控制台可用 __ecState 查看当前批次状态（只读诊断用，不参与业务逻辑） */
    window.__ecState = state;
    initRubric();
    initStandard();
    bind();
    buildDimBar();
    renderDashboard();
    renderGateStats();
    renderRules();
    renderReview();
    renderStandard();
    updateTabBadges();
    updateVerChip();

    /* 同步先占住批次 id：存储探测是异步的（file:// 下要等 IndexedDB 超时），
       避免探测未完成时导入数据导致同一批被拆成多条记录 */
    if (!state_batch.id) { state_batch.id = newBatchId(); state_batch.createdAt = Date.now(); }
    const bnInit = $('#batchName');
    if (bnInit && !bnInit.value.trim()) {
      state_batch.name = '批次 ' + new Date().toLocaleString('zh-CN', { hour12: false });
      bnInit.value = state_batch.name;
    }
    bootBatches();

    const p = new URLSearchParams(location.search);
    if (p.get('noai') === '1' && state.ai) {
      /* 只影响本次会话的内存状态，不写回保存的配置，避免用户以为是永久关闭 */
      state.ai.auto = false;
      showRunBanner('warn',
        '当前链接带 <b>noai=1</b>，本次会话不调用 AI（仅本地规则分）。这是临时开关，不会改动你保存的配置。',
        [{ act: 'enable', label: '本次开启 AI 复评' }]);
    }
    renderAiChip();
    if (p.get('demo') === '1') setTimeout(() => $('#btnSample').click(), 80);
    if (p.get('view')) {
      setTimeout(() => {
        switchView(p.get('view'));
        if (p.get('open') === '1') {
          const first = okResults()[0];
          if (first) openDrawer(first);
        }
      }, 700);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
