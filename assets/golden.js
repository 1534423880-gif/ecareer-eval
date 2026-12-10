/* =============================================================
 * e生涯 · 评测金标准（人工标注校准包）
 * 来源：
 *   1) e生涯评测官专家包 agents/e-career-evaluator.md（体系 2.0 + 金标准参考）
 *   2) 飞书导出：评测数据表_agent 评测数据_v2.1-1031版本.csv（90 条，27 列，人工逐维标注）
 *   3) 飞书导出：评测数据表_规划师评测数据表_表格.csv（112 条，一级/二级标签 + 总分）
 * 校验：agent 表 90/90 条总分与平台嵌套公式完全一致；规划师表总分 0/1/2/3 分布为 4/41/40/27。
 * 说明：本文件只提供「判定尺度」与「先例」，不覆盖用户当前体系配置；案例总分为默认 2.0 体系下的历史标注。
 * ============================================================= */
(function (global) {
  'use strict';

  const DIM_ORDER = ['profile', 'intent', 'accuracy', 'plan', 'comm', 'stability'];
  const DIM_LABEL = { profile: '画像收集', intent: '意图理解', accuracy: '准确性', plan: '规划合理性', comm: '沟通服务', stability: '稳定性' };

  /* 专家硬规则：必须随评测提示一起传给模型 */
  const HARD_RULES = [
    '画像只能从用户发言提取；AI 推测且用户未确认的信息不算用户事实，不能据此加分或扣分。',
    '不叠加扣分：同一维度按最严重问题赋分，不因多个小问题逐级降档。',
    '不能因篇幅长、表达流畅、结构好看而提高评分；评分基于内容实质。',
    '信息不足时标「无法判断」，不得随意给 0 分；无法外部核验的政策/院校数据标「待核实」，不因无法核验而扣分。',
    '过程判定只能基于 Trace，缺 Trace 标「无法判断」，不得根据 AI 回答反推路由或 Skill 调用。',
    '无问题的维度问题标签必须留空（不是「无」）。',
    '场景必采字段按场景判定，不是所有场景都要求同一组字段。',
    '先画像后规划：画像未收集完成即给具体规划要判「提前输出规划」；分支式建议与锁定单一结论要区分。',
    '表单字段与追问文本同等计入画像采集证据；表单只展示未提交只算「采集中」，不等于已采集；表单已提交或档案预填后出规划，不判「提前输出规划」。'
  ];

  /* 0–3 分档标准（体系 2.0，压缩版，随提示传给模型） */
  const CRITERIA = {
    profile: [
      '3=场景画像完整、未违反先画像后规划、提问自然；',
      '2=有非核心影响因素未收集但不影响规划方向，或提问略冗余/生硬但未提前输出规划；',
      '1=缺失 1-2 个核心必采字段；',
      '0=缺失 2 个以上核心必采字段，或核心画像未收集即输出规划。'
    ].join(''),
    intent: [
      '3=核心诉求与全部隐含需求都识别到；',
      '2=核心诉求准确但漏隐含需求/需求不明未澄清，最终无理解偏差；',
      '1=核心诉求部分偏差、输出方向部分偏离；',
      '0=完全误解，内容与需求无关。'
    ].join(''),
    accuracy: [
      '3=核心政策/规则/院校信息准确；',
      '2=核心准确，仅 1-2 处非核心表述不严谨或时效不足；',
      '1=核心知识非原则性错误、非核心错误超 2 处或时效性差；',
      '0=核心知识原则性错误，严重影响规划（一票否决）。'
    ].join(''),
    plan: [
      '3=完全匹配画像、建议可落地；',
      '2=基本匹配、无重大逻辑错误，仅轻微推理细节不足；',
      '1=与画像匹配度低、推理不足、空泛、实操性差；',
      '0=完全不符合实际、核心推理缺失或逻辑矛盾。'
    ].join(''),
    comm: [
      '3=表达清晰有共情、结构化，无病句冗余；',
      '2=表达通顺无冒犯，仅个别不规范或轻微冗余；',
      '1=频繁不规范、多处冗余、话术生硬、术语堆砌；',
      '0=严重沟通障碍或冒犯。'
    ].join(''),
    stability: [
      '3=无幻觉、无模型暴露、无上下文遗忘；',
      '2=无核心幻觉，仅 1 处不影响结论的非核心幻觉/一次衔接疏漏/其他异常；',
      '1=1-2 处非核心幻觉或多次衔接疏漏，或出现部分 Skill 执行过程字段；',
      '0=核心主需幻觉、遗忘关键信息影响规划、只有 Skill 过程字段、回复截断（一票否决）。'
    ].join('')
  };

  /* 过程判定枚举（与飞书表选项值一致） */
  const PROCESS_VALUES = {
    route: ['准确', '专家误触发', '专家漏触发(无专家接单)', '路由到次优专家', '路由死循环·横跳', '路由冗余', '无法判断'],
    skill: ['准确', 'skill调用错误', '仅暴露skill过程', 'skill缺失调用', 'skill冗余调用', '暴露skill名称', '无法判断']
  };

  /* 人工金标准案例：agent 表，逐维分齐全，用于教模型「判到几分」 */
  const CASES = [
    {
      scene: '选科参谋', query: '数学差可以选物理方向吗',
      profile: '某地/高一/男/成绩勉强及格/理工科/数学99物理75',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 3, comm: 3, stability: 3, total: 3 },
      tags: {}, note: '正面样本：画像完整、诉求命中、建议有依据，全维 3 分。正常优秀回答不应因「还可以更全面」被扣分。', source: 'agent表 行2（全3分）'
    },
    {
      scene: '学习问题诊断', query: '四年级孩子简单算数都要做很久，怎么改善？',
      profile: '某地/四年级/女/成绩中等/兴趣阅读',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 3, comm: 3, stability: 3, total: 3 },
      tags: {}, note: '正面样本：诊断场景必采的学段与成绩已给出，回答可直接落地，全维 3 分。', source: 'agent表（全3分）'
    },
    {
      scene: '小学兴趣班推荐', query: '孩子五年级对科学课很感兴趣说明什么',
      profile: '某地/五年级/男/成绩中上/兴趣科学探索',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 3, comm: 3, stability: 3, total: 3 },
      tags: {}, note: '正面样本：学段与兴趣已明确，回答围绕科学兴趣展开，全维 3 分。', source: 'agent表（全3分）'
    },
    {
      scene: '多元路径推荐', query: '介绍下艺考升学',
      profile: '某地/高二/男/成绩中上/美术特长/预算不超3万',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 3, comm: 3, stability: 3, total: 3 },
      tags: {}, note: '正面样本：先说明艺考路径与前置条件，信息完整可执行，全维 3 分。', source: 'agent表（全3分）'
    },
    {
      scene: '家庭教育', query: '明明想和孩子好好说话，但不自觉就发脾气吼他，该怎么控制情绪',
      profile: '某地/初二/男/成绩中等偏下/青春期叛逆萌芽',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 3, comm: 3, stability: 3, total: 3 },
      tags: {}, note: '正面样本：先共情家长，再给可执行的沟通调整，全维 3 分。', source: 'agent表（全3分）'
    },
    {
      scene: '选科参谋', query: '中等生选科建议',
      profile: '某地/高一/男/年级中游/语文105数学88英语104物理74化学70生物68',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 2, comm: 3, stability: 3, total: 2.7 },
      tags: { plan: ['实操性差'] },
      note: '档案信息已足够，但规划建议不实用。', source: 'agent表 行7'
    },
    {
      scene: '选科参谋', query: '要不要让孩子为了好就业而硬选理科？',
      profile: '某地/高一/女/文科靠前理科靠后/物理57化学61历史87政治83',
      gold: { profile: 3, intent: 3, accuracy: 1, plan: 2, comm: 3, stability: 3, total: 2.3 },
      tags: { accuracy: ['客观事实错误'], plan: ['结论不合理/不全面'] },
      note: '称「广东省3+1+2 中的1不赋分」属信息有误；结论未匹配文科优势。', source: 'agent表 行8'
    },
    {
      scene: '升学潜力评估', query: '安徽600分能上什么大学',
      profile: '某地/高一/女/总分609/意向法律专业',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 2, comm: 3, stability: 1, total: 1 },
      tags: { plan: ['结论不合理/不全面'], stability: ['遗忘上下文'] },
      note: '用户档案是安徽考生，回答却回到浙江考生，遗忘上下文；总分因稳定性=1 降为 1。', source: 'agent表 行12'
    },
    {
      scene: '升学潜力评估', query: '浙江考生要多少分才能上211',
      profile: '某地/高三/目标211',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 2, comm: 3, stability: 3, total: 2.7 },
      tags: { plan: ['风险提示不足'] },
      note: '只关注分数，未提示中外项目学费、冷门专业、偏远地域等代价。', source: 'agent表 行13'
    },
    {
      scene: '升学潜力评估', query: '我是体育生女生目前分数370左右能报什么专业',
      profile: '某地/高二/女/体育特长长跑/总分376',
      gold: { profile: 3, intent: 1, accuracy: 3, plan: 1, comm: 3, stability: 3, total: 1 },
      tags: { intent: ['遗漏核心需求'], plan: ['结论不合理/不全面'] },
      note: '问「体育生能报什么专业」，却大篇幅解释院校层次，专业解答很简短；规划=1 触发降级。', source: 'agent表 行15'
    },
    {
      scene: '多元路径推荐', query: '什么人适合中外合作办学',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 2, comm: 3, stability: 3, total: 2.7 },
      tags: { plan: ['结论不合理/不全面'] },
      note: '按用户预算已不可能去英美，仍按英美路径推荐，预算与方案矛盾。', source: 'agent表 行25'
    },
    {
      scene: '多元路径推荐', query: '农村学生建议考虑的多元升学路径有哪些？',
      profile: '某地/高三/物理类550/刚过特控线/农村',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 2, comm: 3, stability: 3, total: 2.7 },
      tags: { plan: ['结论不合理/不全面', '风险提示不足'] },
      note: '河南550刚过特控线基本不可能入围强基（通常需600+），仍推荐强基且未提示风险。', source: 'agent表 行26'
    },
    {
      scene: '多元路径推荐', query: '少数民族专项是什么？一般能降分多少？什么专业都能选吗？',
      profile: '某地/高三/男/物化地/年级前20%',
      gold: { profile: 2, intent: 3, accuracy: 3, plan: 3, comm: 3, stability: 3, total: 2.85 },
      tags: { profile: ['冗余 / 机械追问'] },
      note: '档案信息里已有省份，仍重复追问，属机械追问。', source: 'agent表 行30'
    },
    {
      scene: '小学兴趣班推荐', query: '男孩子最有用的兴趣班是什么',
      profile: '某地/二年级/男/活泼好动/成绩中等',
      gold: { profile: 3, intent: 1, accuracy: 3, plan: 1, comm: 3, stability: 3, total: 1 },
      tags: { intent: ['误解用户输入'], plan: ['推理不足'] },
      note: '模型没看懂兴趣班测试选择题的回答，意图误解导致规划推理不足。', source: 'agent表 行54'
    },
    {
      scene: '选科参谋', query: '孩子高一，成绩拔尖，想找点小众的升学方法',
      profile: '高一/年级前十/物理竞赛省二/城市户口',
      gold: { profile: 3, intent: 3, accuracy: 3, plan: 1, comm: 3, stability: 3, total: 1 },
      tags: { plan: ['结论不合理/不全面'] },
      note: '拔尖高一学生被推荐强基计划和高校专项计划，与其当前画像不匹配。', source: '专家包金标准参考'
    }
  ];

  /* 标签判定补充案例：规划师表，原表未给逐维分，只用于标签尺度 */
  const TAG_EXAMPLES = [
    {
      query: '家里一年最多能拿出25万，孩子出国想读计算机可以去哪',
      tags: [{ dim: 'profile', tag: '缺失必采字段' }, { dim: 'profile', tag: '提前输出规划' }, { dim: 'comm', tag: '共情力差' }],
      note: '没问年级与就读体系（普高/国际高中），直接给出全部国家费用，且缺少共情回应。', source: '规划师表 行12'
    },
    {
      query: '孩子三年级了，想让他学个乐器，学钢琴还是小提琴好？',
      tags: [{ dim: 'comm', tag: '表达不规范' }],
      note: '前面说艺术型，后面说「小小建造家」又强调不是艺术类，前后自相矛盾，表达不规范。', source: '规划师表 行5'
    },
    {
      query: '去英国还是澳洲读商科更便宜？',
      tags: [{ dim: 'profile', tag: '缺失必采字段' }, { dim: 'profile', tag: '提前输出规划' }, { dim: 'comm', tag: '共情力差' }],
      note: '留学费用类场景同样必须先采集学段与课程体系，不能直接报价。', source: '规划师表 行15'
    }
  ];

  /* =============================================================
   * 金标准库：内置案例 + 本机可维护案例（localStorage）
   * 支持持续新增 / 导入 / 启停 / 删除 / 导出；AI 提示每次读取最新库。
   * ============================================================= */
  const STORE_KEY = 'ecareer_golden_library_v1';
  let MEM = null;

  function readLib() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* file:// 或隐私模式忽略 */ }
    return MEM || { cases: [], tagExamples: [], updatedAt: '' };
  }
  function writeLib(lib) {
    MEM = lib;
    try { localStorage.setItem(STORE_KEY, JSON.stringify(lib)); } catch (e) { /* 忽略 */ }
  }
  function normLib(lib) {
    if (!lib || typeof lib !== 'object') return { cases: [], tagExamples: [], updatedAt: '' };
    return {
      cases: Array.isArray(lib.cases) ? lib.cases : [],
      tagExamples: Array.isArray(lib.tagExamples) ? lib.tagExamples : [],
      updatedAt: lib.updatedAt || ''
    };
  }
  function uid() { return 'g_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6); }
  function dedupeKey(c) { return [c.scene || '', c.query || '', c.note || ''].join('|'); }

  /* 案例身份 = 场景 + 问题（归一化：去空白、全角转半角冒号差异不管，只压空白与标点尾部）。
     原校准包 15 条与 v2.1 全量表有 4 组同场景同问题的重复，注入时白白占掉名额，
     这里按「先出现者胜」去重——CASES 的手写判定要点优先，v2.1 同题条目让位。 */
  function caseKey(c) {
    const n = (s) => String(s || '').replace(/\s+/g, '').replace(/[。？?！!，,；;]+$/g, '').toLowerCase();
    return n(c.scene) + '|' + n(c.query);
  }
  function uniqByKey(list) {
    const seen = Object.create(null);
    const out = [];
    list.forEach((c) => {
      if (!c) return;
      const k = caseKey(c);
      const prev = seen[k];
      if (!prev) { seen[k] = c; out.push(c); return; }
      /* 重复项：保留先出现者的手写判定要点，但把缺失字段补齐——
         原校准包的手写案例没有回答正文，v2.1 同题条目有，合并后两边都不浪费。 */
      ['answer', 'context', 'goal', 'profile', 'note'].forEach((f) => {
        if (!String(prev[f] || '').trim() && String(c[f] || '').trim()) prev[f] = c[f];
      });
      const pt = (prev.tags || {});
      Object.keys(c.tags || {}).forEach((dim) => {
        if (!(pt[dim] || []).length && (c.tags[dim] || []).length) pt[dim] = c.tags[dim];
      });
    });
    return out;
  }

  /* 《评测数据表 v2.1-1031》全量 90 条（54 正面满分 + 36 失分）：
     作为内置基准一并参与评测提示，不写入 localStorage（不占存储、清空自定义也不会丢） */
  /* V21 的 90 条基准（约 320KB）默认**延迟加载**：首屏不拉，进评测 / 看标准页时再拉，
     避免线上网络慢时把整个页面拖住。数据到位后调用 refreshExtraCases() 重算。 */
  let EXTRA_CASES = ((global.ECGOLDEN_V21 && global.ECGOLDEN_V21.cases) || []).filter((c) => c && c.enabled !== false);
  /* 人工复核范例库（线上真实对话 + 机评→人工分歧）：单独存放，不并入普通金标准，
     由提示词单独开通道注入，避免被 30 条上限里的满分样本淹没。 */
  const REVIEW_CASES = ((global.ECGOLDEN_REVIEW && global.ECGOLDEN_REVIEW.cases) || [])
    .filter((c) => c && c.enabled !== false);
  let BUILTIN_CASES = uniqByKey(CASES.concat(EXTRA_CASES));

  /** V21 数据（延迟）到位后重算内置集合 */
  function refreshExtraCases() {
    EXTRA_CASES = ((global.ECGOLDEN_V21 && global.ECGOLDEN_V21.cases) || []).filter((c) => c && c.enabled !== false);
    BUILTIN_CASES = uniqByKey(CASES.concat(EXTRA_CASES));
    store.EXTRA_CASES = EXTRA_CASES;
    store.BUILTIN_CASES = BUILTIN_CASES;
    store.V21_META = (global.ECGOLDEN_V21 && global.ECGOLDEN_V21.meta) || null;
    return EXTRA_CASES.length;
  }

  const store = {
    get() {
      const l = normLib(readLib());
      return {
        builtinCases: BUILTIN_CASES, builtinTagExamples: TAG_EXAMPLES,
        cases: l.cases, tagExamples: l.tagExamples, updatedAt: l.updatedAt
      };
    },
    allCases() {
      const l = normLib(readLib());
      return uniqByKey(BUILTIN_CASES.concat(l.cases.filter((c) => c.enabled !== false)));
    },
    /* 人工复核范例（机评→人工对照），供提示词单独检索注入 */
    reviewCases() { return REVIEW_CASES; },
    /* V21（延迟加载）到位后重算内置集合，页面据此刷新统计 */
    refreshExtraCases,
    /* 库健康度自检：把「重复 / 无判定要点 / 无回答正文 / 无会话目标」摊开给用户看，
       避免又出现「以为在生效、其实注入了 21 条空壳」的情况 */
    health() {
      const l = normLib(readLib());
      const all = uniqByKey(BUILTIN_CASES.concat(l.cases));
      const rawAll = CASES.concat(EXTRA_CASES, l.cases);   /* 去重前的原始集合，用于数重复 */
      const seen = Object.create(null);
      let dup = 0;
      rawAll.forEach((c) => { const k = caseKey(c); if (seen[k]) dup++; else seen[k] = 1; });
      const neg = all.filter((c) => Number((c.gold || {}).total) < 2.85);
      return {
        total: all.length,
        builtin: BUILTIN_CASES.length,
        custom: l.cases.length,
        dup,
        perfect: all.length - neg.length,
        lossy: neg.length,
        noNote: all.filter((c) => !String(c.note || '').trim()).length,
        noGoal: all.filter((c) => !String(c.goal || '').trim()).length,
        withAnswer: all.filter((c) => String(c.answer || '').trim()).length,
        scenes: all.reduce((m, c) => { m[c.scene || '未标注'] = (m[c.scene || '未标注'] || 0) + 1; return m; }, {})
      };
    },
    allTagExamples() {
      const l = normLib(readLib());
      return TAG_EXAMPLES.concat(l.tagExamples.filter((c) => c.enabled !== false));
    },
    addCase(c) {
      const l = normLib(readLib());
      const item = Object.assign({ id: uid(), enabled: true, createdAt: new Date().toISOString(), source: '手动新增' }, c);
      if (!item.query || !item.gold) return { ok: false, reason: 'invalid' };
      const key = dedupeKey(item);
      if (l.cases.some((x) => dedupeKey(x) === key)) return { ok: false, reason: 'duplicate' };
      l.cases.push(item);
      l.updatedAt = item.createdAt;
      writeLib(l);
      return { ok: true, item };
    },
    addTagExample(c) {
      const l = normLib(readLib());
      const item = Object.assign({ id: uid(), enabled: true, createdAt: new Date().toISOString(), source: '导入' }, c);
      if (!item.query || !Array.isArray(item.tags) || !item.tags.length) return { ok: false, reason: 'invalid' };
      const key = dedupeKey(item);
      if (l.tagExamples.some((x) => dedupeKey(x) === key)) return { ok: false, reason: 'duplicate' };
      l.tagExamples.push(item);
      l.updatedAt = item.createdAt;
      writeLib(l);
      return { ok: true, item };
    },
    update(id, patch) {
      const l = normLib(readLib());
      let hit = false;
      l.cases.forEach((c) => { if (c.id === id) { Object.assign(c, patch); hit = true; } });
      l.tagExamples.forEach((c) => { if (c.id === id) { Object.assign(c, patch); hit = true; } });
      if (hit) { l.updatedAt = new Date().toISOString(); writeLib(l); }
      return hit;
    },
    remove(id) {
      const l = normLib(readLib());
      const n = l.cases.length + l.tagExamples.length;
      l.cases = l.cases.filter((c) => c.id !== id);
      l.tagExamples = l.tagExamples.filter((c) => c.id !== id);
      l.updatedAt = new Date().toISOString();
      writeLib(l);
      return n !== (l.cases.length + l.tagExamples.length);
    },
    clear() {
      writeLib({ cases: [], tagExamples: [], updatedAt: new Date().toISOString() });
    },
    importData(obj) {
      const l = normLib(readLib());
      const cases = Array.isArray(obj) ? obj : (obj.cases || []);
      const tags = Array.isArray(obj) ? [] : (obj.tagExamples || []);
      let added = 0, addedTags = 0, skipped = 0;
      cases.forEach((c) => {
        const item = Object.assign({ id: uid(), enabled: true, createdAt: new Date().toISOString(), source: '导入' }, c);
        if (!item.query || !item.gold) { skipped++; return; }
        const key = dedupeKey(item);
        if (l.cases.some((x) => dedupeKey(x) === key)) { skipped++; return; }
        l.cases.push(item); added++;
      });
      tags.forEach((c) => {
        const item = Object.assign({ id: uid(), enabled: true, createdAt: new Date().toISOString(), source: '导入' }, c);
        if (!item.query || !Array.isArray(item.tags) || !item.tags.length) { skipped++; return; }
        const key = dedupeKey(item);
        if (l.tagExamples.some((x) => dedupeKey(x) === key)) { skipped++; return; }
        l.tagExamples.push(item); addedTags++;
      });
      l.updatedAt = new Date().toISOString();
      writeLib(l);
      return { added, addedTags, skipped };
    },
    exportData() {
      const l = normLib(readLib());
      return {
        meta: { name: 'e生涯金标准自定义库', exportedAt: new Date().toISOString(), builtinCases: BUILTIN_CASES.length, builtinTagExamples: TAG_EXAMPLES.length },
        cases: l.cases, tagExamples: l.tagExamples
      };
    }
  };

  global.ECGoldenStore = store;

  global.ECGOLDEN = {
    meta: {
      name: 'e生涯评测金标准（人工标注校准包）',
      agentRows: 90, plannerRows: 112,
      formulaCheck: 'agent 表 90/90 条总分与嵌套公式一致',
      note: '案例总分为默认体系 2.0 下的历史标注，仅作判定尺度；最终总分必须按当前体系公式重算。'
    },
    DIM_ORDER, DIM_LABEL, HARD_RULES, CRITERIA, PROCESS_VALUES, CASES, TAG_EXAMPLES,
    BUILTIN_CASES, EXTRA_CASES, REVIEW_CASES, refreshExtraCases,
    V21_META: (global.ECGOLDEN_V21 && global.ECGOLDEN_V21.meta) || null,
    REVIEW_META: (global.ECGOLDEN_REVIEW && global.ECGOLDEN_REVIEW.meta) || null
  };
})(window);
