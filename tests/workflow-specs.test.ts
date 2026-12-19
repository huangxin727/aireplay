import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/env.js';
import { getAllWorkflows, editTitle } from '../src/domain/workflows.js';
import {
  workflowSpecs,
  findWorkflowSpecs,
  formatWorkflowSpecContext,
  matchWorkflowException,
} from '../src/domain/workflowSpecs.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { HANDOFF_MARKER } from '../src/ai/llm.js';

function createTestConfig() {
  const config = loadConfig();
  config.ai.mode = 'llm';
  config.ai.apiKey = 'test-only';
  config.ai.baseUrl = 'http://127.0.0.1:1/v1';
  config.ai.inlineVerify = false;
  config.kb.enabled = true;
  config.kb.strictMode = true;
  config.kb.vectorEnabled = false;
  config.kb.dir = './nonexistent-ci-kb';
  config.vision.enabled = false;
  return config;
}

test('workflowSpecs 与官方 workflows 严格对齐且覆盖全部 7 类核心诊所业务流程', () => {
  const officialIds = new Set(getAllWorkflows().map((w) => w.id));
  assert.ok(workflowSpecs.length >= 15);

  const requiredWorkflowIds = [
    // 1. 采购入库
    '新到货入库',
    '药师帮订单入库',
    // 2. 采购入库纠错
    '采购入库纠错',
    // 3. 库存盘点与报损
    '临时盘点',
    '全量盘点',
    '报损出库',
    // 4. 零售收费与退费退药
    '部分退费',
    '收费与药房',
    '重新收费',
    // 5. 追溯码与码上放心
    '入库追溯码',
    '零售扫码',
    '码上放心发货单',
    // 6. 打印与单据设置
    '处方医嘱打印',
    '收费打印纸张',
    '打印机硬件故障',
    // 7. 医保对码与问诊记录
    '医保对码入口',
    '处方模板设置',
    '已接诊记录删除',
  ];

  const specIds = new Set(workflowSpecs.map((s) => s.workflowId));
  for (const id of requiredWorkflowIds) {
    assert.ok(specIds.has(id), `缺少核心流程规格：${id}`);
  }

  for (const spec of workflowSpecs) {
    assert.ok(officialIds.has(spec.workflowId), `workflowId 未在官方 workflows 中定义：${spec.workflowId}`);
    for (const rel of spec.relatedWorkflowIds ?? []) {
      assert.ok(officialIds.has(rel), `relatedWorkflowId 未在官方 workflows 中定义：${rel}`);
    }
    assert.ok(spec.module.trim().length > 0);
    assert.ok(spec.preconditions.length > 0, `${spec.workflowId} 缺少前置条件`);
    assert.ok(spec.steps.length > 0, `${spec.workflowId} 缺少操作步骤`);
    assert.ok(spec.exceptions.length > 0, `${spec.workflowId} 缺少异常处理`);

    const allText = [
      ...spec.preconditions,
      ...spec.steps,
      ...spec.exceptions.map((e) => `${e.label} ${e.guidance}`),
    ].join('\n');
    // 严禁承诺代操作、保证通过、索要敏感信息或武断声称权限不足
    assert.doesNotMatch(allText, /已为您(?:修改|退费|删除|处理)|保证(?:审核)?通过|权限不足|请提供密码/);
  }
});

test('findWorkflowSpecs 支持 workflowId 精确/关联匹配、文本兜底识别及跨流程排除', () => {
  // 1. 精确 workflowId
  assert.deepEqual(
    findWorkflowSpecs(['采购入库纠错']).map((s) => s.workflowId),
    ['采购入库纠错'],
  );

  // 2. 关联子流程 ID 映射到主骨架
  assert.deepEqual(
    findWorkflowSpecs(['账实不符盘点']).map((s) => s.workflowId),
    ['临时盘点'],
  );
  assert.deepEqual(
    findWorkflowSpecs(['手机出库追溯码']).map((s) => s.workflowId),
    ['手机出库追溯码'],
  );
  assert.deepEqual(
    findWorkflowSpecs(['码上放心一键入库']).map((s) => s.workflowId),
    ['码上放心发货单'],
  );
  assert.deepEqual(
    findWorkflowSpecs(['诊疗项目打印']).map((s) => s.workflowId),
    ['诊疗项目打印'],
  );
  assert.deepEqual(
    findWorkflowSpecs(['补录历史处方']).map((s) => s.workflowId),
    ['补录历史处方'],
  );

  // 3. 无 workflowId 时按文本兜底识别
  assert.deepEqual(
    findWorkflowSpecs([], '药师帮订单里的商品未匹配库存资料怎么入库').map((s) => s.workflowId),
    ['药师帮订单入库'],
  );
  assert.deepEqual(
    findWorkflowSpecs([], '报损出库录错了能不能撤销').map((s) => s.workflowId),
    ['报损出库'],
  );
  assert.deepEqual(
    findWorkflowSpecs([], '医保对码时提示不合规提醒怎么办').map((s) => s.workflowId),
    ['医保对码提醒'],
  );

  // 4. 否定与跨平台排除
  const editOnly = findWorkflowSpecs([], '不是新到货，是原单数量填错了').map((s) => s.workflowId);
  assert.ok(editOnly.includes('采购入库纠错'));
  assert.ok(!editOnly.includes('新到货入库'));

  const msfxOnly = findWorkflowSpecs([], '药师帮采购的药在码上放心发货单导入找不到').map((s) => s.workflowId);
  assert.ok(msfxOnly.includes('码上放心发货单'));
  assert.ok(!msfxOnly.includes('药师帮订单入库'));

  // 5. 无关问题不误匹配
  assert.deepEqual(findWorkflowSpecs([], '如何导出诊所营业额统计报表'), []);
});

test('formatWorkflowSpecContext 注入结构化流程骨架并跳过 diagnosisState 已确认事实', () => {
  assert.equal(formatWorkflowSpecContext([]), undefined);

  const specs = findWorkflowSpecs(['采购入库纠错']);
  const partialState = {
    terminal: '电脑' as const,
    orderOpened: true,
    updatedAt: Date.now(),
  };
  const ctxPartial = formatWorkflowSpecContext(specs, partialState);
  assert.ok(ctxPartial);
  assert.match(ctxPartial, /【业务流程骨架（前置条件\/操作步骤\/异常处理）】/);
  assert.match(ctxPartial, /严格以正式资料和业务核对要求为依据/);
  assert.match(ctxPartial, /前置条件：/);
  assert.match(ctxPartial, /操作步骤：/);
  assert.match(ctxPartial, /异常处理：/);
  assert.match(ctxPartial, /已确认前提（跳过勿重复询问）：终端=电脑、已打开原单/);
  assert.match(ctxPartial, /待核对前提：单据当前状态、当前登录账号类型\/权限/);
  assert.doesNotMatch(ctxPartial, /待核对前提：.*操作终端/);
  assert.doesNotMatch(ctxPartial, /待核对前提：.*是否已打开/);

  const fullState = {
    terminal: '电脑' as const,
    orderOpened: true,
    orderStatus: '已审核' as const,
    account: '店员' as const,
    updatedAt: Date.now(),
  };
  const ctxFull = formatWorkflowSpecContext(specs, fullState);
  assert.ok(ctxFull);
  assert.match(ctxFull, /终端=电脑、已打开原单、单据状态=已审核、账号类型=店员/);
  assert.match(ctxFull, /关键前提均已确认，勿再重复追问/);
});

test('matchWorkflowException 准确识别客户文本与诊断槽位触发的异常分支', () => {
  const editSpecs = findWorkflowSpecs(['采购入库纠错']);
  // 正常问法不误触发异常
  assert.equal(matchWorkflowException(editSpecs, '采购入库单有效期填错了怎么改'), undefined);

  // 客户明说无修改按钮
  const directEx = matchWorkflowException(editSpecs, '打开采购入库单右侧只有查看和打印，没有修改按钮');
  assert.ok(directEx);
  assert.equal(directEx.label, '原单未显示修改按钮或按钮变灰');
  assert.equal(directEx.escalate, true);

  // 短句结合 diagnosisState.editButton 也能识别异常
  const stateEx = matchWorkflowException(editSpecs, '那现在怎么办', {
    editButton: '灰色',
    updatedAt: Date.now(),
  });
  assert.ok(stateEx);
  assert.equal(stateEx.label, '原单未显示修改按钮或按钮变灰');
  assert.equal(stateEx.escalate, true);

  // 非升级异常：药师帮未匹配、码上放心发货单缺单、非硬件打印异常
  const ysbEx = matchWorkflowException(findWorkflowSpecs(['药师帮订单入库']), '订单里的商品未匹配怎么办');
  assert.ok(ysbEx);
  assert.equal(ysbEx.escalate, false);
  assert.match(ysbEx.guidance, /库存资料/);

  const msfxEx = matchWorkflowException(findWorkflowSpecs(['码上放心发货单']), '码上放心发货单导入找不到药品');
  assert.ok(msfxEx);
  assert.equal(msfxEx.escalate, false);
  assert.match(msfxEx.guidance, /供应商/);

  const printNonHwEx = matchWorkflowException(
    findWorkflowSpecs(['打印机硬件故障']),
    '其他文档能正常打印，只有云诊打不了',
  );
  assert.ok(printNonHwEx);
  assert.equal(printNonHwEx.escalate, false);
  assert.match(printNonHwEx.label, /非硬件故障/);

  // 打印预览缺失通过 diagnosisState 识别
  const previewEx = matchWorkflowException(findWorkflowSpecs(['处方医嘱打印']), '还是打不出来', {
    preview: '未显示',
    updatedAt: Date.now(),
  });
  assert.ok(previewEx);
  assert.equal(previewEx.escalate, true);
});

test('ReplyOrchestrator 集成：RAG 上下文注入流程骨架且跳过已确认事实，同时保持 checkAnswer 严控', async () => {
  const config = createTestConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-edit',
      source: `光谱云诊标准常见回复库(图文版).docx > ${editTitle}`,
      isFaq: false,
      question: editTitle,
      content: `${editTitle}\n进入采购入库，打开对应采购入库单，点击右侧修改按钮更正进价或有效期后保存。`,
    },
    {
      id: 'kb-rx-order',
      source: '光谱云诊标准常见回复库(图文版).docx > 处方里写了医嘱，打印出来的处方不显示医嘱怎么办？',
      isFaq: false,
      question: '处方里写了医嘱，打印出来的处方不显示医嘱怎么办？',
      content: '处方里写了医嘱，打印出来的处方不显示医嘱怎么办？\n请进入打印设置勾选显示医嘱并保存，重新打印即可显示。',
    },
    {
      id: 'kb-schedule',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何新建诊所排班？',
      isFaq: false,
      question: '如何新建诊所排班？',
      content: '如何新建诊所排班？\n在挂号预约管理页面设置医生排班时间段并保存。',
    },
  ]);

  let capturedContext = '';
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    replyGenerator: {
      async generateReply(input) {
        capturedContext = input.knowledgeContext ?? '';
        if (input.userText.includes('医嘱')) {
          return '老师您好，请进入打印设置勾选显示医嘱并保存后再打印哦~';
        }
        if (input.userText.includes('排班')) {
          return '老师您好，请在挂号预约管理页面设置医生排班时间段并保存。';
        }
        return '老师您好，请进入采购入库打开对应采购入库单，点击修改后保存。';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  // 1. 匹配处方医嘱打印：注入流程骨架，且跳过已确认的 terminal 和 preview
  store.mergeDiagnosisState('s-print', { terminal: '电脑', preview: '可见' });
  const d1 = await bot.decide({
    sessionId: 's-print',
    uid: 'u1',
    userText: '处方里写了医嘱，打印出来不显示医嘱怎么办',
  });
  assert.equal(d1.action, 'reply');
  assert.match(capturedContext, /【业务流程骨架（前置条件\/操作步骤\/异常处理）】/);
  assert.match(capturedContext, /流程：处方医嘱打印（模块：管理菜单）/);
  assert.match(capturedContext, /已确认前提（跳过勿重复询问）：终端=电脑、打印预览=可见/);
  assert.match(capturedContext, /关键前提均已确认，勿再重复追问/);

  // 2. 无关知识库条目不误注入流程骨架
  capturedContext = '';
  const d2 = await bot.decide({
    sessionId: 's-sched',
    uid: 'u2',
    userText: '如何新建诊所排班',
  });
  assert.equal(d2.action, 'reply');
  assert.doesNotMatch(capturedContext, /【业务流程骨架/);

  // 3. 保持严格 checkAnswer 约束：模型编造资料外动作（如“重装”/“反结账”）依然被拦截转人工
  const hallucinatingBot = new ReplyOrchestrator({
    config,
    store: new InMemorySessionStore(),
    kbRetriever: kb,
    replyGenerator: {
      async generateReply() {
        return '老师您好，请先重装软件再点击打印设置勾选显示医嘱。';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });
  const dHallucinate = await hallucinatingBot.decide({
    sessionId: 's-guard',
    uid: 'u3',
    userText: '处方里写了医嘱，打印出来不显示医嘱怎么办',
  });
  assert.equal(dHallucinate.action, 'handoff');
  assert.match(dHallucinate.reason, /重装/);
});

test('ReplyOrchestrator 转人工时 handoffSummary 自动附带命中的业务流程与异常分支', async () => {
  const config = createTestConfig();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-loss',
      source: '光谱云诊标准常见回复库(图文版).docx > 近效期商品应如何处理？请描述报损出库的操作步骤。',
      isFaq: false,
      question: '近效期商品应如何处理？请描述报损出库的操作步骤。',
      content: '近效期商品应如何处理？\n进入库存报损页面点击新增报损提交。',
    },
  ]);

  const bot = new ReplyOrchestrator({
    config,
    store: new InMemorySessionStore(),
    kbRetriever: kb,
    replyGenerator: {
      async generateReply() {
        return HANDOFF_MARKER;
      },
    },
  });

  // 1. 报损撤销直接转人工 -> handoffSummary 携带【命中流程】和【异常分支】
  const dLoss = await bot.decide({
    sessionId: 's-loss',
    uid: 'u-loss',
    userText: '刚才报损出库录错了，怎么撤销恢复库存呀',
  });
  assert.equal(dLoss.action, 'handoff');
  assert.match(dLoss.handoffSummary ?? '', /【命中流程】报损出库\(库存管理\)/);
  assert.match(dLoss.handoffSummary ?? '', /【异常分支】报损纠错与撤销边界/);

  // 2. 采购入库纠错无修改按钮且状态已确认 -> handoffSummary 携带流程与异常分支，且不含禁词
  const editStore = new InMemorySessionStore();
  editStore.mergeDiagnosisState('s-edit', {
    workflowId: '采购入库纠错',
    progress: '已建议修改入库单',
    terminal: '电脑',
    orderOpened: true,
    editButton: '未显示',
    orderStatus: '已审核',
    account: '店员',
  });
  const dEdit = await new ReplyOrchestrator({
    config,
    store: editStore,
    kbRetriever: kb,
    replyGenerator: {
      async generateReply() {
        return HANDOFF_MARKER;
      },
    },
  }).decide({
    sessionId: 's-edit',
    uid: 'u-edit',
    userText: '还是看不到修改按钮',
  });
  assert.equal(dEdit.action, 'handoff');
  assert.match(dEdit.handoffSummary ?? '', /【命中流程】采购入库纠错\(库存管理\)/);
  assert.match(dEdit.handoffSummary ?? '', /【异常分支】原单未显示修改按钮或按钮变灰/);
  assert.doesNotMatch(dEdit.handoffSummary ?? '', /新到货|权限不足/);
});

test('业务理解中的每个操作都能显示前提、步骤和异常，收费状态与入库单状态隔离',async()=>{
 const {businessCatalog}=await import('../src/domain/business.js');
 for(const node of businessCatalog){
  const [spec]=findWorkflowSpecs([node.id]);
  assert.equal(spec?.workflowId,node.id==='账实不符盘点'?'临时盘点':node.id);
  assert.ok(spec.preconditions.length&&spec.steps.length&&spec.exceptions.length);
 }
 for(const id of ['部分退费','收费与药房','重新收费']){
  const ctx=formatWorkflowSpecContext(findWorkflowSpecs([id]),{billStatus:'已退费',orderStatus:'已入库',turn:2,startedAt:1,updatedAt:1});
  assert.match(ctx!,/业务状态=已退费/);
  assert.doesNotMatch(ctx!,/已入库/);
 }
 const ctx=formatWorkflowSpecContext(findWorkflowSpecs(['有库存提示库存不足']));
 assert.match(ctx!,/规格和生产厂家/);
 assert.doesNotMatch(ctx!.split('前置条件：')[1],/退费|退药/);
});

test('进度仅在原任务中生效，医保对码提醒不提供具体编码',async()=>{
 const {workflowProgress}=await import('../src/ai/workflowProgress.js');
 const state={workflowId:'医保对码入口',lastReply:'请进入医保对码。',turn:1,startedAt:1,updatedAt:1};
 const next=workflowProgress(state,'现在提示不合规怎么办？');
 assert.ok(next&&'id' in next&&next.id==='医保对码提醒');
 assert.match(next.draft!,/规格.*生产厂家/);
 assert.equal(workflowProgress(state,'现在提示不合规，替我选哪个码'),undefined);
 assert.equal(workflowProgress({...state,workflowId:'收费与药房',billStatus:'未退费',goal:'退药',lastReply:'收费页面退费'},'原单显示已退费'),undefined);
});

test('挂单、迁移、解绑和医疗票据都不带入邻近业务操作',()=>{
 for(const [id,expected,wrong] of [
  ['收费挂单操作',/点击挂单/,/重新收费|已退费/],
  ['数据迁移导入',/Excel/,/录入本次新到货数量/],
  ['解绑药师帮',/解除光谱云诊绑定/,/订单入库/],
  ['医疗收费票据打印',/针式打印机/,/小票/],
 ] as const){
  const ctx=formatWorkflowSpecContext(findWorkflowSpecs([id]))!;
  assert.match(ctx,expected);assert.doesNotMatch(ctx,wrong);
 }
});
