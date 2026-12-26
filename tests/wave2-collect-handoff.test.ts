import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/env.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { FileBackedSessionStore, InMemorySessionStore } from '../src/store/memoryStore.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { loadCollectHandoffFlows, type CollectHandoffFlow } from '../src/kb/collectHandoff.js';

/** CI 环境无本地 knowledge/.collect-handoff-flows.json 时提供自包含等价夹具，本地优先使用真实文件 */
const CI_FALLBACK_FLOWS: CollectHandoffFlow[] = [
  {
    id: 'mashang_onboarding_assist',
    title: '码上放心协助入驻',
    module: '医保追溯码',
    triggerKeywords: ['协助入驻', '申请入驻码上放心', '入驻码上放心', '帮忙入驻码上放心', '代办入驻'],
    excludeKeywords: ['已经入驻', '已入驻', '发货单导入', '怎么绑定', '如何绑定', '一键入库'],
    requiredMaterials: ['入驻所需证件图片/文件', '联系人手机号'],
    collectPrompt: '老师您好，请把码上放心入驻所需证件照片/文件和联系人手机号发给我，收到后我马上转负责同事帮您提交申请~',
    handoffConfirmReply: '收到您发来的码上放心入驻资料啦，这边马上转给负责同事帮您提交处理，请稍等~',
    materialSignals: ['营业执照', '证件', '联系人'],
  },
  {
    id: 'invoice_request',
    title: '申请开具发票',
    module: '商务开票',
    triggerKeywords: ['开发票', '开具发票', '申请发票', '开一下发票', '开票'],
    excludeKeywords: ['医疗收费票据', '患者票据'],
    requiredMaterials: ['公司/诊所抬头', '税号', '开户行及账号', '收票邮箱/手机号'],
    collectPrompt: '老师您好，请发一下开票信息（抬头、税号、地址电话、开户行及账号、收票邮箱/手机号），收到后我马上转同事为您安排开票~',
    handoffConfirmReply: '收到您发来的开票信息啦，这边马上转给负责同事安排开具发票，请稍等~',
    materialSignals: ['抬头', '税号', '开户行', '收票邮箱'],
  },
  {
    id: 'health_commission_docs',
    title: '卫健对接资料提交',
    module: '卫健对接',
    triggerKeywords: ['卫健对接', '卫健资料', '提交卫健'],
    excludeKeywords: ['收费标准', '多少钱'],
    requiredMaterials: ['备案证/许可证照片', '医师/护士姓名及身份证号'],
    collectPrompt: '老师您好，请把备案证/许可证照片和系统内医师/护士姓名及身份证号发给我，收到后马上转同事帮您提交~',
    handoffConfirmReply: '收到您发来的卫健对接资料啦，这边马上转给负责同事帮您提交处理，请稍等~',
    materialSignals: ['备案证', '许可证', '医生姓名', '护士姓名'],
  },
  {
    id: 'data_migration_import',
    title: '库存药品数据迁移导入',
    module: '数据迁移',
    triggerKeywords: ['数据迁移', '表格导入', '导一下药品库存', '帮我导数据'],
    excludeKeywords: ['什么是数据迁移'],
    requiredMaterials: ['旧系统导出的完整 Excel 药品库存表', '诊所名称'],
    collectPrompt: '老师您好，请把旧系统导出的完整 Excel 药品库存表格和诊所名称发给我，收到后我马上转同事安排导入~',
    handoffConfirmReply: '收到您发来的数据迁移表格啦，这边马上转给负责同事为您安排导入，请稍等~',
    materialSignals: ['表格发过去了', '库存表'],
  },
];

function getTestCollectFlows(kbDir: string): CollectHandoffFlow[] {
  const loaded = loadCollectHandoffFlows(path.resolve(process.cwd(), kbDir));
  return loaded.length > 0 ? loaded : CI_FALLBACK_FLOWS;
}

function createTestConfig() {
  const cfg = loadConfig();
  cfg.ai.mode = 'llm';
  cfg.ai.inlineVerify = false;
  cfg.kb.enabled = true;
  cfg.kb.strictMode = true;
  cfg.kb.catalogRoutingEnabled = false;
  cfg.kb.minScore = 0.28;
  cfg.vision.enabled = false;
  return cfg;
}

const DUMMY_IMG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

test('场景1：码上放心协助入驻两轮收料 → 收到证件图/手机号即带交接单秒转人工（sendHandoffReply=true）', async () => {
  const config = createTestConfig();
  const flows = getTestCollectFlows(config.kb.dir);
  assert.ok(flows.some((f) => f.id === 'mashang_onboarding_assist'), '应加载码上放心协助入驻流程');

  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    { id: 'dummy', source: 'doc', isFaq: false, question: '测试', content: '测试内容' },
  ]);
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    collectHandoffFlows: flows,
    replyGenerator: {
      async generateReply() {
        throw new Error('收料转人工流程不应调用主生成模型');
      },
    },
  });

  // 第 1 轮：仅提出协助入驻，未附带资料 -> 引导发齐证件与手机号
  const r1 = await bot.decide({
    sessionId: 'collect-ms-1',
    uid: 'u1',
    userText: '老师你好，可以帮忙申请入驻码上放心吗？',
  });
  assert.equal(r1.action, 'reply');
  if (r1.action !== 'reply') return;
  assert.equal(r1.source, 'clarify');
  assert.equal(r1.collectHandoffId, 'mashang_onboarding_assist');
  assert.equal(store.getDiagnosisState('collect-ms-1')?.collectHandoffId, 'mashang_onboarding_assist');
  bot.recordExchange('collect-ms-1', '老师你好，可以帮忙申请入驻码上放心吗？', r1.replyText, undefined, false, undefined, {
    clarification: true,
    collectHandoffId: r1.collectHandoffId,
  });

  // 第 2 轮：客户发证件图片 + 手机号 -> 立即秒转人工并显式发送确认话术 + 附交接单
  const r2 = await bot.decide({
    sessionId: 'collect-ms-1',
    uid: 'u1',
    userText: '联系人手机号 13800138000，营业执照发过去了',
    images: [DUMMY_IMG],
    expectedImages: 1,
  });
  assert.equal(r2.action, 'handoff');
  if (r2.action !== 'handoff') return;
  assert.equal(r2.sendHandoffReply, true);
  assert.ok(r2.replyText.length > 6, '收齐资料转人工应返回明确确认话术');
  assert.ok(r2.handoffTicket?.category?.includes('码上放心'));
  assert.match(r2.handoffTicket?.reason ?? '', /待核验/);
  assert.doesNotMatch(JSON.stringify(r2), /13800138000/);
  assert.ok(r2.handoffTicket?.imageSummary?.includes('1 张资料图片'));
  assert.equal(store.isHumanTakeover('collect-ms-1'), true);
  assert.equal(store.getDiagnosisState('collect-ms-1')?.collectHandoffId, undefined);
});

test('场景2：码上放心“已入驻如何绑定系统/发货单导入”不误触发协助入驻，正常走自助排障', async () => {
  const config = createTestConfig();
  const flows = getTestCollectFlows(config.kb.dir);
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'ms-bind',
      source: '光谱云诊标准常见回复库(图文版).docx > 客户需要对接码上放心，请详细说明完整的对接流程和后续使用方式。',
      isFaq: false,
      question: '客户需要对接码上放心，请详细说明完整的对接流程和后续使用方式。',
      content: '客户需要对接码上放心，请详细说明完整的对接流程和后续使用方式。\n先入驻码上放心平台，审核通过后绑定光谱云诊系统 API，再回到光谱云诊系统【管理】-【诊所设置】完成绑定，之后即可在【库存】-【采购入库】-【码上放心入库】点击【发货单导入】。',
    },
  ]);

  let llmCalled = false;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    collectHandoffFlows: flows,
    replyGenerator: {
      async generateReply() {
        llmCalled = true;
        return '老师您好，您已在码上放心入驻，审核通过后按教程绑定光谱云诊 API，再在【管理】-【诊所设置】完成绑定，之后即可在【采购入库】点击【码上放心入库】-【发货单导入】哦~';
      },
    },
  });

  const res = await bot.decide({
    sessionId: 'ms-bind-self',
    uid: 'u2',
    userText: '码上放心已经入驻了，怎么绑定光谱云诊并导入发货单？',
  });
  assert.equal(res.action, 'reply');
  if (res.action !== 'reply') return;
  assert.equal(res.collectHandoffId, undefined);
  assert.equal(llmCalled, true, '已入驻绑定问题应正常进入自助 RAG 流程');
  assert.equal(store.getDiagnosisState('ms-bind-self')?.collectHandoffId, undefined);
});

test('场景3：开票信息首轮直接发齐 → 1 轮直接带交接单秒转人工（sendHandoffReply=true）', async () => {
  const config = createTestConfig();
  const flows = getTestCollectFlows(config.kb.dir);
  const store = new InMemorySessionStore();
  const bot = new ReplyOrchestrator({
    config,
    store,
    collectHandoffFlows: flows,
    replyGenerator: {
      async generateReply() {
        throw new Error('首轮已带齐开票信息应直接转人工');
      },
    },
  });

  const res = await bot.decide({
    sessionId: 'inv-1',
    uid: 'u3',
    userText: '老师帮我开一下发票，抬头XX门诊部，税号91440100123456789X，地址测试路12号，电话01012345678，开户行测试银行，账号123456789012，收票邮箱 clinic@example.com，手机号 13900139000',
  });
  assert.equal(res.action, 'handoff');
  if (res.action !== 'handoff') return;
  assert.equal(res.sendHandoffReply, true);
  assert.ok(res.replyText.length > 6);
  assert.ok(res.handoffTicket?.category?.includes('发票'));
  assert.equal(res.handoffTicket?.reason, '前置资料已收齐，转人工代办处理');
});

test('场景4：卫健资料与数据迁移文件 [客户发送了文件] 触发秒转人工', async () => {
  const config = createTestConfig();
  const flows = getTestCollectFlows(config.kb.dir);

  // 4a. 卫健对接资料（2轮：先问 -> 发证件图/身份证）
  {
    const store = new InMemorySessionStore();
    const bot = new ReplyOrchestrator({
      config,
      store,
      collectHandoffFlows: flows,
      replyGenerator: {
        async generateReply() {
          throw new Error('不应调用主生成模型');
        },
      },
    });
    const d1 = await bot.decide({
      sessionId: 'wj-1',
      uid: 'u4',
      userText: '老师，卫健对接要提交哪些资料呀？帮我们提交一下',
    });
    assert.equal(d1.action, 'reply');
    if (d1.action !== 'reply') return;
    assert.equal(d1.collectHandoffId, 'health_commission_docs');
    bot.recordExchange('wj-1', '老师，卫健对接要提交哪些资料呀？帮我们提交一下', d1.replyText, undefined, false, undefined, {
      clarification: true,
      collectHandoffId: d1.collectHandoffId,
    });

    const d2 = await bot.decide({
      sessionId: 'wj-1',
      uid: 'u4',
      userText: '备案证发过去了，医生姓名王医生，身份证 11010119900101123X [客户发送了文件]',
    });
    assert.equal(d2.action, 'handoff');
    if (d2.action !== 'handoff') return;
    assert.equal(d2.sendHandoffReply, true);
    assert.ok(d2.handoffTicket?.category?.includes('卫健'));
  }

  // 4b. 数据迁移导入（带 [客户发送了文件] 直接触发）
  {
    const store = new InMemorySessionStore();
    const bot = new ReplyOrchestrator({
      config,
      store,
      collectHandoffFlows: flows,
      replyGenerator: {
        async generateReply() {
          throw new Error('不应调用主生成模型');
        },
      },
    });
    const d1 = await bot.decide({
      sessionId: 'mig-1',
      uid: 'u5',
      userText: '老师麻烦帮我导一下药品库存表格数据迁移 [客户发送了文件]',
    });
    assert.equal(d1.action, 'handoff');
    if (d1.action !== 'handoff') return;
    assert.equal(d1.sendHandoffReply, true);
    assert.ok(d1.handoffTicket?.category?.includes('数据迁移') || d1.handoffTicket?.category?.includes('导入'));
  }
});

test('场景5：收料中途客户换题（问打印故障）自动退出收料态并平滑落入正常排障，不卡死', async () => {
  const config = createTestConfig();
  const flows = getTestCollectFlows(config.kb.dir);
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    { id: 'p1', source: 'doc', isFaq: false, question: '打印机打印不出来', content: '打印机排查说明' },
  ]);
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    collectHandoffFlows: flows,
    replyGenerator: {
      async generateReply() {
        return '[NEED_HANDOFF]';
      },
    },
  });

  const d1 = await bot.decide({
    sessionId: 'switch-1',
    uid: 'u6',
    userText: '帮我申请开一下发票',
  });
  assert.equal(d1.action, 'reply');
  if (d1.action !== 'reply') return;
  assert.equal(d1.collectHandoffId, 'invoice_request');
  bot.recordExchange('switch-1', '帮我申请开一下发票', d1.replyText, undefined, false, undefined, {
    clarification: true,
    collectHandoffId: d1.collectHandoffId,
  });
  assert.equal(store.getDiagnosisState('switch-1')?.collectHandoffId, 'invoice_request');

  // 客户突然换题问打印故障 -> 应自动清除 collectHandoffId 并进入打印排障追问，而不是继续索要发票抬头
  const d2 = await bot.decide({
    sessionId: 'switch-1',
    uid: 'u6',
    userText: '先不管发票了，打印机一直打印不出来怎么办？',
  });
  assert.equal(d2.action, 'reply');
  if (d2.action !== 'reply') return;
  assert.equal(d2.collectHandoffId, undefined);
  assert.match(d2.replyText, /打印/);
  assert.doesNotMatch(d2.replyText, /税号|发票/);
  assert.equal(store.getDiagnosisState('switch-1')?.collectHandoffId, undefined);

  // 5b. 收料中途客户明确说“发不了/还是转人工吧” -> 立即清除 collectHandoffId 并带缺少项交接单转人工
  const d3 = await bot.decide({
    sessionId: 'refuse-1',
    uid: 'u7',
    userText: '帮我申请开一下发票',
  });
  assert.equal(d3.action, 'reply');
  if (d3.action !== 'reply') return;
  bot.recordExchange('refuse-1', '帮我申请开一下发票', d3.replyText, undefined, false, undefined, {
    clarification: true,
    collectHandoffId: d3.collectHandoffId,
  });
  const d4 = await bot.decide({
    sessionId: 'refuse-1',
    uid: 'u7',
    userText: '手头没有税号发不了，帮我弄一下吧',
  });
  assert.equal(d4.action, 'handoff');
  if (d4.action !== 'handoff') return;
  assert.ok(d4.handoffTicket?.collectedFacts?.some((f) => f.includes('缺少项')));
  assert.equal(store.getDiagnosisState('refuse-1')?.collectHandoffId, undefined);

  // 5c. RPA deferState:true 联调路径：进入收料 → 中途换题（含显式 collectHandoffId: undefined）必须彻底清除旧收料态
  const deferStore = new InMemorySessionStore();
  const deferBot = new ReplyOrchestrator({
    config,
    store: deferStore,
    kbRetriever: kb,
    collectHandoffFlows: flows,
    replyGenerator: {
      async generateReply() {
        return '[NEED_HANDOFF]';
      },
    },
  });
  const e1 = await deferBot.decide({
    sessionId: 'defer-switch',
    uid: 'u8',
    userText: '帮我申请开一下发票',
    deferState: true,
  });
  assert.equal(e1.action, 'reply');
  if (e1.action !== 'reply') return;
  assert.equal(e1.collectHandoffId, 'invoice_request');
  // deferState:true 下 decide 不提前写 store
  assert.equal(deferStore.getDiagnosisState('defer-switch')?.collectHandoffId, undefined);
  // 模拟 RPA 发送成功后调用 recordExchange 落盘
  deferBot.recordExchange('defer-switch', '帮我申请开一下发票', e1.replyText, undefined, false, undefined, {
    clarification: e1.source === 'clarify',
    collectHandoffId: e1.collectHandoffId,
  });
  assert.equal(deferStore.getDiagnosisState('defer-switch')?.collectHandoffId, 'invoice_request');

  // 第 2 轮在 deferState:true 下换题问打印故障
  const e2 = await deferBot.decide({
    sessionId: 'defer-switch',
    uid: 'u8',
    userText: '打印机一直打印不出来',
    deferState: true,
  });
  assert.equal(e2.action, 'reply');
  if (e2.action !== 'reply') return;
  assert.equal(e2.collectHandoffId, undefined);
  assert.match(e2.replyText, /打印/);
  // 模拟 RPA 发送成功后传入 collectHandoffId: e2.collectHandoffId (即 undefined) -> 彻底清空旧收料态
  deferBot.recordExchange('defer-switch', '打印机一直打印不出来', e2.replyText, undefined, false, undefined, {
    clarification: e2.source === 'clarify',
    collectHandoffId: e2.collectHandoffId,
  });
  assert.equal(deferStore.getDiagnosisState('defer-switch')?.collectHandoffId, undefined);
});

test('场景6：FileBackedSessionStore 完整持久化并恢复 collectHandoffId，clearTask 时清理', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'collect-handoff-store-'));
  const stateFile = path.join(tmpDir, 'session-state.json');
  try {
    const store1 = new FileBackedSessionStore(stateFile);
    store1.mergeDiagnosisState('s-persist', { collectHandoffId: 'invoice_request', module: '商务开票' });
    store1.appendHistory('s-persist', { role: 'user', content: '我要开发票', timestamp: Date.now() }, 12);
    store1.appendHistory(
      's-persist',
      { role: 'assistant', content: '请发一下开票抬头和税号', timestamp: Date.now(), clarification: true },
      12,
    );
    store1.flushNow();

    const store2 = new FileBackedSessionStore(stateFile);
    assert.equal(store2.getDiagnosisState('s-persist')?.collectHandoffId, 'invoice_request');

    store2.clearTask('s-persist');
    store2.flushNow();
    const store3 = new FileBackedSessionStore(stateFile);
    assert.equal(store3.getDiagnosisState('s-persist')?.collectHandoffId, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
