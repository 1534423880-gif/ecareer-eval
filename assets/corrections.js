/* =============================================================
 * e生涯评测平台 · 纠偏样本库（Human Correction Memory）
 * -------------------------------------------------------------
 * 目的：把「人工复核时改过的判断」自动沉淀成先例，下次 AI 复评时按场景注入，
 *       让模型逐步对齐评测官的口径 —— 不用每次手动"沉淀为金标准"。
 *
 * 与金标准库的区别：
 *   · 金标准（ECGoldenStore）  = 评测官给的正确答案（整条会话六维）
 *   · 纠偏样本（本模块）        = 人工在机评基础上改的具体判定 + 为什么改
 *                                 粒度更细（按维度/按否决），天然带"错在哪"的对照
 *
 * 存储：localStorage，跨批次累积（换批次不清空），上限 MAX 条。
 * ============================================================= */
(function (global) {
  'use strict';

  var KEY = 'ecareer_corrections_v1';
  var MAX = 300;          /* 总量上限，超出按「最近最少命中」淘汰 */
  var MAX_PER_SCENE = 40; /* 单场景上限，防止某个场景刷满整个库 */

  function nowISO() { return new Date().toISOString(); }

  function readAll() {
    try {
      var raw = global.localStorage.getItem(KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function writeAll(arr) {
    try {
      global.localStorage.setItem(KEY, JSON.stringify(arr));
      return true;
    } catch (e) { return false; }
  }

  function clip(s, n) {
    var t = String(s == null ? '' : s).replace(/\s*\n+\s*/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  }

  /** 一条样本的唯一键：同场景 + 同问题 + 同维度 = 同一个判断点 */
  function keyOf(scene, query, dim) {
    return [String(scene || '').trim(), String(query || '').trim().slice(0, 40), String(dim || '')].join('||');
  }

  /**
   * 纠偏签名：判定「同类纠偏」的依据。
   * 同类 = 同场景 + 同维度 + 同判定类型 + 同「机评 → 人工」变化（或同标签/同否决结论）。
   * 目的：同一个判断被反复纠正时合并成一条，而不是堆成几十条重复样本。
   */
  function sigOf(s) {
    if (!s) return '';
    var scene = String(s.scene || '').trim();
    var dim = String(s.dim || '').trim();
    if (dim === 'veto') return [scene, 'veto', s.vetoFrom || '', s.vetoTo || ''].join('|');
    var kind = s.field || (typeof s.humanScore === 'number' ? 'score' : (s.tagTo ? 'tag' : 'note'));
    if (kind === 'tag') return [scene, dim, 'tag', s.tagFrom || '', s.tagTo || ''].join('|');
    if (kind === 'note') return [scene, dim, 'note'].join('|');
    return [scene, dim, 'score', String(s.aiScore), String(s.humanScore)].join('|');
  }

  /**
   * 备注来源：recheck（人工复测留下的备注，通常经过核实、带验证依据）
   *          manual（人工手填/改分时写的备注）
   *          ''    （只有分数变化，没写理由）
   * 复测备注质量最高 —— 注入提示词时优先采用。
   */
  function detectNoteKind(r, entry, dim) {
    var note = String((entry && entry.note) || '');
    if (/复测/.test(note)) return 'recheck';
    try {
      var log = (r && r.reviewLog) || [];
      for (var i = log.length - 1; i >= Math.max(0, log.length - 4); i--) {
        var it = log[i];
        if (it && it.field === 'recheck' && (!it.dim || it.dim === dim)) return 'recheck';
      }
      var reason = String((r && r.dims && r.dims[dim] && r.dims[dim].reason) || '');
      if (reason.indexOf('专项复测') >= 0) return 'recheck';
    } catch (e) { /* 忽略 */ }
    var mn = String((r && r.dims && r.dims[dim] && r.dims[dim].noteManual) || '');
    if (note || mn) return 'manual';
    return '';
  }

  /** 兜底读取来源（兼容历史样本：没有 noteKind 字段时按备注文本推断） */
  function kindOf(s) {
    if (!s) return '';
    if (s.noteKind === 'recheck' || s.noteKind === 'manual') return s.noteKind;
    var note = String(s.humanNote || '');
    if (/复测/.test(note)) return 'recheck';
    if (note.trim()) return 'manual';
    return '';
  }

  /** 备注优先级：复测备注 3 > 人工备注 2 > 无备注 0 */
  function noteRank(s) {
    var k = kindOf(s);
    if (k === 'recheck') return 3;
    return k === 'manual' ? 2 : 0;
  }

  /** 从评测结果里抽上下文（回答正文很关键：模型要看到「被判的是什么」） */
  function contextOf(r) {
    var aiText = '';
    try {
      var turns = r && r.turns ? r.turns : [];
      var ai = turns.filter(function (t) { return t.role === 'ai'; });
      aiText = ai.map(function (t) { return t.text; }).join('\n');
      if (!aiText && turns.length) aiText = turns.map(function (t) { return t.text; }).join('\n');
    } catch (e) { aiText = ''; }
    var base = (r && r.baseline && r.baseline.dims) || {};
    return {
      scene: String((r && r.scene) || '').trim(),
      query: clip(r && (r.question || r.__question) || '', 80),
      profile: clip(r && r.profileSummary || '', 120),
      answer: clip(aiText, 320),
      baseDims: base
    };
  }

  /**
   * 学习一次人工修改。由 engine.logReview 自动调用。
   * entry: { dim, field, from, to, note, operator }
   */
  function learn(r, entry) {
    if (!r || !entry) return null;
    var field = entry.field;
    if (field !== 'score' && field !== 'note' && field !== 'veto' && field !== 'tag') return null;

    var dim = String(entry.dim || '').trim();
    /* 只学「对某个维度的判定」以及「否决结论」——整条会话的总体备注不进样本（太泛） */
    if (!dim && field !== 'veto') return null;

    var ctx = contextOf(r);
    if (!ctx.scene && !ctx.query) return null;

    var arr = readAll();
    var key = keyOf(ctx.scene, ctx.query, dim || 'veto');
    var i = -1;
    for (var k = 0; k < arr.length; k++) {
      if (keyOf(arr[k].scene, arr[k].query, arr[k].dim) === key) { i = k; break; }
    }

    var existing = i >= 0 ? arr[i] : null;
    var sample = existing || {
      id: 'C' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      scene: ctx.scene, query: ctx.query, dim: dim || 'veto',
      field: field,
      noteKind: detectNoteKind(r, entry, dim || 'veto'),
      createdAt: nowISO(), hits: 0, disabled: false, count: 1, cases: []
    };

    sample.field = field;
    sample.profile = ctx.profile;
    sample.answer = ctx.answer;

    if (field === 'score') {
      var baseScore = (ctx.baseDims[dim] && typeof ctx.baseDims[dim].score === 'number')
        ? ctx.baseDims[dim].score
        : (typeof entry.from === 'number' ? entry.from : null);
      sample.aiScore = baseScore;
      sample.humanScore = entry.to;
      sample.aiReason = clip((ctx.baseDims[dim] && ctx.baseDims[dim].reason) || (r.dims && r.dims[dim] && r.dims[dim].reason) || '', 200);
      if (entry.note) sample.humanNote = clip(entry.note, 300);
    } else if (field === 'note') {
      sample.humanNote = clip(entry.to || '', 300);
      if (typeof entry.from === 'string' && entry.from) sample.prevNote = clip(entry.from, 200);
    } else if (field === 'veto') {
      sample.vetoFrom = clip(entry.from || '', 120);
      sample.vetoTo = clip(entry.to || '', 120);
      if (entry.note) sample.humanNote = clip(entry.note, 300);
    } else if (field === 'tag') {
      sample.tagFrom = clip(entry.from || '', 120);
      sample.tagTo = clip(entry.to || '', 120);
    }

    /* 人工维度备注也带进来：它是"为什么这么判"的第一手依据 */
    var mn = (r.dims && r.dims[dim] && r.dims[dim].noteManual) || '';
    if (mn && !sample.humanNote) sample.humanNote = clip(mn, 300);

    /* 来源只升不降：已经是「复测」的不被普通改分覆盖 */
    var nk = detectNoteKind(r, entry, dim || 'veto');
    if (noteRank({ noteKind: nk }) > noteRank(sample) || !sample.noteKind) sample.noteKind = nk;
    /* 复测样本若没写备注，用复测结论当理由（复测把原来的机评理由改写成了 «【准确性专项复测】…»） */
    if (nk === 'recheck' && !String(sample.humanNote || '').trim()) {
      var raw = String((r && r.dims && r.dims[dim] && r.dims[dim].reason) || '');
      if (/复测/.test(raw)) {           /* 只接受复测改写过的理由，避免把机评理由当成人工理由 */
        var rr = raw.replace(/^【[^】]*复测】/, '').trim();
        if (rr) sample.humanNote = clip(rr, 300);
      }
    }

    sample.updatedAt = nowISO();
    sample.operator = entry.operator || sample.operator || '';

    /* ---- 同类合并 ----
       同一个「场景 + 维度 + 判定类型 + 变化」被重复纠正时，不新增条目，
       而是并入已有一条：count 累加、追加代表案例、理由取更具体的一版。 */
    if (i < 0) {
      var sig = sigOf(sample);
      var j = -1;
      for (var m = 0; m < arr.length; m++) {
        if (sigOf(arr[m]) === sig) { j = m; break; }
      }
      if (j >= 0) {
        var base = arr[j];
        base.count = (Number(base.count) || 1) + 1;
        base.cases = Array.isArray(base.cases) ? base.cases : [];
        var addCase = { query: clip(ctx.query, 80), answer: clip(ctx.answer, 200) };
        var dup = base.cases.some(function (c) { return String(c.query || '').trim() === addCase.query; });
        if (!dup && addCase.query) base.cases.push(addCase);
        if (base.cases.length > 4) base.cases = base.cases.slice(-4);
        if (sample.humanNote && (!base.humanNote || String(sample.humanNote).length > String(base.humanNote).length)) {
          base.humanNote = sample.humanNote;
        }
        if (noteRank(sample) > noteRank(base)) base.noteKind = sample.noteKind;
        base.updatedAt = nowISO();
        base.operator = sample.operator || base.operator || '';
        writeAll(arr);
        return base;
      }
    }

    if (i >= 0) arr[i] = sample; else arr.unshift(sample);

    /* 淘汰：单场景超额 → 总量超额，都优先删「没写理由」和「最久没命中」的 */
    var byScene = {};
    arr.forEach(function (s) { var sc = s.scene || '(未标注)'; (byScene[sc] = byScene[sc] || []).push(s); });
    var drop = {};
    Object.keys(byScene).forEach(function (sc) {
      var list = byScene[sc];
      if (list.length <= MAX_PER_SCENE) return;
      list.sort(function (a, b) {
        var an = a.humanNote ? 0 : 1, bn = b.humanNote ? 0 : 1;
        if (an !== bn) return bn - an;                    /* 有理由的优先保留 */
        return String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));  /* 旧的先删 */
      });
      list.slice(MAX_PER_SCENE).forEach(function (s) { drop[s.id] = 1; });
    });
    arr = arr.filter(function (s) { return !drop[s.id]; });
    if (arr.length > MAX) {
      arr.sort(function (a, b) {
        var an = a.humanNote ? 0 : 1, bn = b.humanNote ? 0 : 1;
        if (an !== bn) return bn - an;
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
      arr = arr.slice(0, MAX);
    }

    writeAll(arr);
    return sample;
  }

  /**
   * 取用于注入的样本：同场景优先、带理由优先、最近更新优先。
   * excludeQuerySid: 当前会话标识，防"开卷考试"。
   */
  function pick(scene, opt) {
    opt = opt || {};
    var curQ = String(opt.query || '').trim();
    var arr = readAll().filter(function (s) {
      if (s.disabled) return false;
      if (curQ && String(s.query || '').trim() === curQ.slice(0, 80)) return false;
      return true;
    });
    /* 判断是不是「当前会话本身」（防开卷）。
       不能只用单向包含：样本问「孩子高一该怎么选科（历史会话）」会包含当前问
       「孩子高一该怎么选科」，被误杀就一条都注入不进去。
       改为：完全相同，或包含且长度接近（差 <25%）才算同一会话。 */
    var sameText = function (a, b) {
      a = String(a || '').trim(); b = String(b || '').trim();
      if (!a || !b) return false;
      if (a === b) return true;
      if (a.length < 12 || b.length < 12) return false;
      var sh = a.length <= b.length ? a : b;
      var lg = a.length <= b.length ? b : a;
      if (lg.indexOf(sh) < 0) return false;
      return (lg.length - sh.length) / lg.length < 0.25;
    };
    var pool = arr.filter(function (s) { return !(curQ && sameText(s.query, curQ)); });

    var cur = String(scene || '').trim();
    var rank = pool.map(function (s, i) {
      return {
        s: s, i: i,
        same: cur && String(s.scene || '').trim() === cur,
        rank: noteRank(s),
        delta: Math.abs((Number(s.humanScore) || 0) - (Number(s.aiScore) || 0))
      };
    }).sort(function (a, b) {
      if (a.same !== b.same) return a.same ? -1 : 1;      /* 同场景绝对优先 */
      if (a.rank !== b.rank) return b.rank - a.rank;       /* 优先采用「有复测备注」的样本，其次有普通人工备注 */
      if (a.delta !== b.delta) return b.delta - a.delta;   /* 分歧大的更有信息量 */
      return String(b.s.updatedAt || '').localeCompare(String(a.s.updatedAt || ''));
    });

    var n = typeof opt.limit === 'number' ? opt.limit : 10;
    var out = rank.slice(0, n).map(function (x) { return x.s; });
    /* 记录命中次数（用于淘汰策略，也让界面能看出哪些样本真在用） */
    if (out.length) {
      var ids = {};
      out.forEach(function (s) { ids[s.id] = 1; });
      var all = readAll();
      all.forEach(function (s) { if (ids[s.id]) s.hits = (Number(s.hits) || 0) + 1; });
      writeAll(all);
    }
    return out;
  }

  function stats() {
    var arr = readAll();
    var scenes = {};
    var withWhy = 0;
    arr.forEach(function (s) {
      scenes[s.scene || '(未标注)'] = 1;
      if (String(s.humanNote || '').trim()) withWhy++;
    });
    var cases = 0, recheck = 0;
    arr.forEach(function (s) {
      cases += (Number(s.count) || 1);
      if (kindOf(s) === 'recheck') recheck++;
    });
    return {
      total: arr.length,
      active: arr.filter(function (s) { return !s.disabled; }).length,
      scenes: Object.keys(scenes).length,
      withWhy: withWhy,
      merged: arr.filter(function (s) { return (Number(s.count) || 1) > 1; }).length,
      recheck: recheck,
      cases: cases
    };
  }

  /** 把库里已有的同类样本一次性归并（用于历史数据清理） */
  function compact() {
    var arr = readAll();
    var before = arr.length;
    var out = [];
    var idx = {};
    arr.forEach(function (s) {
      var sig = sigOf(s);
      if (idx[sig] == null) {
        idx[sig] = out.length;
        var keep = s;
        keep.count = Number(keep.count) || 1;
        out.push(keep);
        return;
      }
      var base = out[idx[sig]];
      base.count = (Number(base.count) || 1) + (Number(s.count) || 1);
      base.cases = Array.isArray(base.cases) ? base.cases : [];
      var merged = (Array.isArray(s.cases) ? s.cases : []).concat([{ query: s.query, answer: s.answer }]);
      merged.forEach(function (c) {
        if (!c || !c.query) return;
        var dup = base.cases.some(function (x) { return String(x.query || '').trim() === String(c.query).trim(); });
        if (!dup) base.cases.push({ query: c.query, answer: c.answer || '' });
      });
      if (base.cases.length > 4) base.cases = base.cases.slice(-4);
      if (s.humanNote && (!base.humanNote || String(s.humanNote).length > String(base.humanNote).length)) {
        base.humanNote = s.humanNote;
      }
      if (noteRank(s) > noteRank(base)) base.noteKind = s.noteKind;
      if (String(s.updatedAt || '') > String(base.updatedAt || '')) base.updatedAt = s.updatedAt;
      base.hits = (Number(base.hits) || 0) + (Number(s.hits) || 0);
      if (s.disabled && !base.disabled) base.disabled = false;
    });
    writeAll(out);
    return { before: before, after: out.length, merged: before - out.length };
  }

  global.ECCorrections = {
    KEY: KEY,
    learn: learn,
    sigOf: sigOf,
    kindOf: kindOf,
    noteRank: noteRank,
    compact: compact,
    pick: pick,
    stats: stats,
    all: readAll,
    setDisabled: function (id, disabled) {
      var arr = readAll();
      arr.forEach(function (s) { if (s.id === id) s.disabled = !!disabled; });
      return writeAll(arr);
    },
    remove: function (id) {
      return writeAll(readAll().filter(function (s) { return s.id !== id; }));
    },
    clear: function () { return writeAll([]); },
    exportJSON: function () { return JSON.stringify(readAll(), null, 1); },
    importJSON: function (txt) {
      try {
        var arr = JSON.parse(txt);
        if (!Array.isArray(arr)) return false;
        writeAll(arr.slice(0, MAX));
        return true;
      } catch (e) { return false; }
    }
  };
})(typeof window !== 'undefined' ? window : this);
