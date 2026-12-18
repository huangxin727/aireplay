import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/env.js';
import { FileBackedSessionStore, InMemorySessionStore } from '../src/store/memoryStore.js';
import { customerFacts, taskSummary } from '../src/ai/conversation.js';
import { extractDiagnosisPatch, parseSearchPlan } from '../src/ai/clinicIntent.js';
import {
  hasSlot,
  isSearchPlanMissingSuppressed,
  planNextQuestion,
} from '../src/ai/questionPlanner.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { HANDOFF_MARKER } from '../src/ai/llm.js';

function createConfig() {
  const config = loadConfig();
  config.ai.mode = 'llm';
  config.ai.apiKey = 'test-only';
  config.ai.baseUrl = 'http://127.0.0.1:1/v1';
  config.ai.inlineVerify = false;
  config.kb.enabled = true;
  config.kb.strictMode = true;
  config.kb.vectorEnabled = false;
  config.kb.dir = './nonexistent-ci-kb';
  config.vision.enabled = true;
  return config;
}

test('诊断槽位扩充、无后缀角色/型号/页面抽取与 FileBackedSessionStore 安全持久化', async (t) => {
  // 1. 无后缀角色、单据类型、业务状态、连接方式、打印机型号抽取
  assert.equal(customerFacts('我是店员，已经打开原单了').account, '店员');
  assert.equal(customerFacts('当前是管理员').account, '管理员');
  assert.equal(customerFacts('我要打印小票，机型是DL-720C，用的是蓝牙连接').docType, '小票');
  assert.equal(customerFacts('我要打印小票，机型是DL-720C，用的是蓝牙连接').printerModel, 'DL-720C');
  assert.equal(customerFacts('我要打印小票，机型是DL-720C，用的是蓝牙连接').connectionType, '蓝牙');
  assert.equal(customerFacts('打印机需要用蓝牙吗？').connectionType, undefined);
  assert.equal(customerFacts('显示已退费，药房已经退药').billStatus, '已退费');
  assert.equal(customerFacts('还没收费呢').billStatus, '未收费');

  // 2. 受控白名单 page 与脱敏 errorText 抽取
  const p1 = extractDiagnosisPatch('我在零售收费页面，报错：“缺少药品追溯码”');
  assert.equal(p1.page, '零售收费');
  assert.equal(p1.errorText, '缺少药品追溯码');
  const pPii = extractDiagnosisPatch('报错：“手机号13800138000校验失败”');
  assert.equal(pPii.errorText, undefined);

  // 3. parseSearchPlan 保留 missing 字段
  const sp = parseSearchPlan('{"action":"ask","missing":"terminal"}');
  assert.equal(sp?.missing, 'terminal');
  assert.match(sp?.question ?? '', /电脑客户端|手机/);

  // 4. taskSummary 含新槽位
  const summary = taskSummary({
    terminal: '电脑',
    account: '店员',
    docType: '小票',
    billStatus: '已退费',
    connectionType: '蓝牙',
    printerModel: 'DL-720C',
    updatedAt: Date.now(),
  });
  assert.match(summary, /单据类型：小票/);
  assert.match(summary, /业务状态：已退费/);
  assert.match(summary, /连接方式：蓝牙/);
  assert.match(summary, /打印机型号：DL-720C/);

  // 5. FileBackedSessionStore v2 持久化仅保存受控枚举/白名单槽位名，绝不落盘隐私原话
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gp-slot-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const now = Date.now();
  const s1 = new FileBackedSessionStore(file);
  s1.mergeDiagnosisState(
    'sess-1',
    {
      terminal: '电脑',
      docType: '小票',
      actionGoal: '打印',
      billStatus: '已收费',
      connectionType: '蓝牙',
      printerModel: 'DL-720C',
      askedSlots: ['printerModel', 'invalid_raw_text_13800138000' as unknown as string],
      errorText: '敏感错误不落盘',
    },
    now,
  );
  s1.appendHistory('sess-1', { role: 'user', content: '小票打不出来', timestamp: now - 1000 }, 24);
  s1.appendHistory('sess-1', { role: 'assistant', content: '请核对型号', timestamp: now }, 24);
  s1.flushNow();

  const persistedRaw = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(persistedRaw, /invalid_raw_text_13800138000/);
  assert.doesNotMatch(persistedRaw, /敏感错误不落盘/);

  const s2 = new FileBackedSessionStore(file);
  const restored = s2.getDiagnosisState('sess-1', now + 1000);
  assert.equal(restored?.docType, '小票');
  assert.equal(restored?.actionGoal, '打印');
  assert.equal(restored?.billStatus, '已收费');
  assert.equal(restored?.connectionType, '蓝牙');
  assert.equal(restored?.printerModel, 'DL-720C');
  assert.deepEqual(restored?.askedSlots, ['printerModel']);
});

test('防重复追问场景①：首轮已确认电脑端，次轮问出库扫追溯码不再重复追问终端', async () => {
  const config = createConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-retail-scan',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？',
      isFaq: false,
      question: '如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？',
      content: '如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？\n维护好标识码后，在零售收费页面扫描追溯码即可出库。',
    },
  ]);

  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    replyGenerator: {
      async generateReply() {
        return '老师您好，维护好标识码后，直接在零售收费页面扫描追溯码出库就可以啦~';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  // 首轮已明确电脑端
  bot.recordExchange('s-term', '我用的是电脑端，入库时已经采好追溯码了', '好的，收到。');
  const d2 = await bot.decide({
    sessionId: 's-term',
    uid: 'u1',
    userText: '那出库扫追溯码怎么操作',
  });
  assert.equal(d2.action, 'reply');
  assert.notEqual(d2.source, 'clarify', '不应重复追问手机端还是电脑端');
  assert.match(d2.replyText, /零售收费/);
});

test('防重复追问场景②：截图识别 page/terminal/errorText 后，续问不再追问已知槽位也不重复索图', async () => {
  const config = createConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-dummy',
      source: '光谱云诊标准常见回复库(图文版).docx > 其他说明',
      isFaq: false,
      question: '其他说明',
      content: '其他说明内容。',
    },
  ]);

  // 写入上一轮视觉证据（page/terminal/errorText 均已识别）
  store.mergeDiagnosisState('s-vis', {
    module: '医保与追溯码',
    visualTrail: [
      {
        turn: 1,
        page: '零售收费',
        module: '医保与追溯码',
        terminal: '电脑',
        errorText: '缺少药品追溯码',
        visibleActions: ['扫码', '收费'],
        issueType: 'user_operation',
        at: Date.now(),
      },
    ],
  });
  store.appendHistory('s-vis', { role: 'user', content: '看图', hadImage: true, timestamp: Date.now() - 2000 }, 24);
  store.appendHistory('s-vis', { role: 'assistant', content: '请问是否已扫码？', timestamp: Date.now() - 1000 }, 24);

  const diag = store.getDiagnosisState('s-vis')!;
  assert.equal(hasSlot(diag, 'page'), true);
  assert.equal(hasSlot(diag, 'terminal'), true);
  assert.equal(hasSlot(diag, 'errorText'), true);
  assert.equal(hasSlot(diag, 'screenshot'), true);

  // 规划器拦截对 page/terminal/errorText 的重复追问
  assert.equal(
    planNextQuestion('那下一步怎么办', diag, '请问您是在哪个页面操作的呀？').action,
    'skip',
  );
  assert.equal(
    planNextQuestion('那下一步怎么办', diag, '您是在手机端还是电脑端操作出库扫码？').action,
    'skip',
  );

  // 严格模式下未强命中时，因为已有可复用视觉记录，askScreenshotOrHandoff 不得重复索图，直接转人工
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    visionAnalyzer: {
      async analyze() {
        throw new Error('纯文字不应调视觉');
      },
    },
    replyGenerator: {
      async generateReply() {
        return HANDOFF_MARKER;
      },
    },
  });
  const d = await bot.decide({
    sessionId: 's-vis',
    uid: 'u2',
    userText: '还是报错提示点不了',
  });
  assert.equal(d.action, 'handoff');

  // 无视觉记录但 askedSlots 已记录过 screenshot 时，也不得重复索图
  const s2 = new InMemorySessionStore();
  s2.mergeDiagnosisState('s-shot', { askedSlots: ['screenshot'] });
  const bot2 = new ReplyOrchestrator({
    config,
    store: s2,
    kbRetriever: kb,
    visionAnalyzer: {
      async analyze() {
        throw new Error('不应调视觉');
      },
    },
    replyGenerator: {
      async generateReply() {
        return HANDOFF_MARKER;
      },
    },
  });
  const dShot = await bot2.decide({
    sessionId: 's-shot',
    uid: 'u2b',
    userText: '页面报错提示找不到按钮怎么办',
  });
  assert.equal(dShot.action, 'handoff');
});

test('防重复追问场景③与④：采购入库已开原单+店员只问状态；蓝牙打印机已说安卓手机仅问型号', () => {
  // 场景③：已打开采购入库单 + 我是店员 + 无修改按钮 -> 承接已确认事实，只问单据状态
  const editState = {
    workflowId: '采购入库纠错',
    orderOpened: true,
    account: '店员' as const,
    editButton: '未显示' as const,
    updatedAt: Date.now(),
  };
  const plannedEdit = planNextQuestion(
    '我已经打开了采购入库单，我是店员，右侧没有修改按钮',
    editState,
    '老师您好，麻烦看下您现在打开的是对应的采购入库单吗？请告诉我单据显示的状态。',
  );
  assert.equal(plannedEdit.action, 'ask');
  if (plannedEdit.action === 'ask') {
    assert.equal(plannedEdit.slot, 'orderStatus');
    assert.match(plannedEdit.question, /已打开原单/);
    assert.match(plannedEdit.question, /店员账号/);
    assert.match(plannedEdit.question, /状态/);
    assert.doesNotMatch(plannedEdit.question, /打开的是对应的采购入库单/);
  }

  // 场景④：蓝牙打印机已说安卓手机 -> 跳过终端，仅追问型号
  const btState = {
    terminal: '手机' as const,
    updatedAt: Date.now(),
  };
  const plannedBt = planNextQuestion(
    '我用安卓手机，蓝牙打印机怎么连接',
    btState,
    '老师您好，您是用手机还是电脑打印？方便告诉我打印机的品牌和型号吗？',
  );
  assert.equal(plannedBt.action, 'ask');
  if (plannedBt.action === 'ask') {
    assert.equal(plannedBt.slot, 'printerModel');
    assert.match(plannedBt.question, /手机端/);
    assert.match(plannedBt.question, /型号/);
    assert.doesNotMatch(plannedBt.question, /手机还是电脑/);
  }

  // 终端与型号都齐备 -> 直接升级人工并附完整槽位摘要
  const btFull = planNextQuestion('蓝牙打印机怎么连', {
    terminal: '手机',
    printerModel: 'DL-720C',
    updatedAt: Date.now(),
  });
  assert.equal(btFull.action, 'handoff');
  if (btFull.action === 'handoff') {
    assert.match(btFull.summary, /终端：手机/);
    assert.match(btFull.summary, /打印机型号：DL-720C/);
  }
});

test('防重复追问场景⑤：planSearch 误返回已知槽位 missing:terminal 时由服务端硬拦截', async () => {
  const config = createConfig();
  config.vision.enabled = false;
  const store = new InMemorySessionStore();
  store.mergeDiagnosisState('s-plan', { terminal: '电脑' });
  store.appendHistory('s-plan', { role: 'user', content: '我电脑端用的光谱云诊', timestamp: Date.now() - 2000 }, 24);
  store.appendHistory('s-plan', { role: 'assistant', content: '收到，请问有什么可以帮您？', timestamp: Date.now() - 1000 }, 24);

  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-export',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何导出营业额统计报表？',
      isFaq: false,
      question: '如何导出营业额统计报表？',
      keywords: ['营业额', '统计报表', '导出明细', '统计页面'],
      content: '如何导出营业额统计报表？\n进入统计页面选择日期范围后点击导出明细即可下载。',
    },
    {
      id: 'kb-filler-1',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何新建诊所排班？',
      isFaq: false,
      question: '如何新建诊所排班？',
      content: '如何新建诊所排班？\n在挂号预约管理页面设置医生排班时间段并保存。',
    },
    {
      id: 'kb-filler-2',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何合并患者档案？',
      isFaq: false,
      question: '如何合并患者档案？',
      content: '如何合并患者档案？\n在患者管理页面勾选重复患者点击合并即可。',
    },
  ]);

  let plannerCalled = false;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    replyGenerator: {
      async planSearch() {
        plannerCalled = true;
        return parseSearchPlan('{"action":"ask","missing":"terminal"}');
      },
      async generateReply() {
        return '老师您好，请进入统计页面选择日期范围后点击导出明细即可下载哦~';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  assert.equal(isSearchPlanMissingSuppressed(store.getDiagnosisState('s-plan'), 'terminal'), true);
  const d = await bot.decide({
    sessionId: 's-plan',
    uid: 'u5',
    userText: '那我还是想确认一下，营业额统计报表要怎么导出明细表啊，一直找不到对应入口',
  });
  assert.equal(plannerCalled, true);
  assert.equal(d.action, 'reply');
  assert.notEqual(d.source, 'clarify', '已知 terminal 时服务端必须拦截 planSearch 的 terminal 追问');
  assert.match(d.replyText, /导出明细/);
});

test('防重复追问场景⑥：同一槽位最多追问 1 次，已问过仍卡死直接转人工并附完整槽位摘要', () => {
  const state = {
    workflowId: '采购入库纠错',
    terminal: '电脑' as const,
    account: '店员' as const,
    orderOpened: true,
    editButton: '未显示' as const,
    askedSlots: ['orderStatus'],
    updatedAt: Date.now(),
  };
  const planned = planNextQuestion('还是看不到修改按钮，不知道什么状态', state);
  assert.equal(planned.action, 'handoff');
  if (planned.action === 'handoff') {
    assert.equal(planned.sceneId, '采购入库修改异常');
    assert.match(planned.summary, /终端：电脑/);
    assert.match(planned.summary, /自述账号：店员/);
    assert.match(planned.summary, /客户已打开原单/);
    assert.match(planned.summary, /修改入口：未显示/);
  }
});

test('Item 2 契约：扩大解决确认语料、纯感谢静默防误转、换题附带确认输出 prevResolved', async () => {
  const config = createConfig();
  config.vision.enabled = false;
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-stock',
      source: '光谱云诊标准常见回复库(图文版).docx > 手动入库如何操作？可以录入哪些信息？',
      isFaq: false,
      question: '手动入库如何操作？可以录入哪些信息？',
      content: '手动入库如何操作？可以录入哪些信息？\n进入采购入库选择药品录入数量后点击完成入库。',
    },
  ]);

  const makeBot = () => {
    const store = new InMemorySessionStore();
    const bot = new ReplyOrchestrator({
      config,
      store,
      kbRetriever: kb,
      replyGenerator: {
        async generateReply() {
          return '老师您好，新到货请在采购入库选择药品录入数量后点击完成入库哦~';
        },
        async verifyReply() {
          return { ok: true, source: 0 };
        },
      },
    });
    return { bot, store };
  };

  // 1. 扩展的显式确认语料（含“找到了”“搞定了”“弄完了”“改好了”“打出来了”“成功了”）
  for (const phrase of ['搞定了', '弄完了谢谢', '改好了', '打出来了', '成功了', '找到了']) {
    const { bot } = makeBot();
    bot.recordExchange('s-ok', '处方不显示医嘱怎么弄', '请在打印设置勾选医嘱并保存。');
    const d = await bot.decide({ sessionId: 's-ok', uid: 'u', userText: phrase });
    assert.equal(d.action, 'silent', phrase);
    if (d.action === 'silent') {
      assert.equal(d.resolved, true, phrase);
      assert.equal(d.feedbackKind, 'explicit_confirmed', phrase);
    }
  }

  // 2. 答复后纯感谢短句返回 silent + resolved:true + feedbackKind:'thanks'（不误转人工）
  for (const thanks of ['谢谢', '好的谢谢', '明白了谢谢', '收到谢谢老师']) {
    const { bot } = makeBot();
    bot.recordExchange('s-thx', '新到货怎么入库', '请到采购入库录入新到货数量。');
    const d = await bot.decide({ sessionId: 's-thx', uid: 'u', userText: thanks });
    assert.equal(d.action, 'silent', thanks);
    if (d.action === 'silent') {
      assert.equal(d.resolved, true, thanks);
      assert.equal(d.feedbackKind, 'thanks', thanks);
    }
  }

  // 3. 追问态下发“好的谢谢”不应误判为已解决
  {
    const { bot } = makeBot();
    bot.recordExchange('s-clarify', '打印机打不了', '请问打印的是处方还是收费单？', undefined, false, undefined, {
      clarification: true,
    });
    const d = await bot.decide({ sessionId: 's-clarify', uid: 'u', userText: '好的谢谢' });
    assert.notEqual(d.action, 'silent');
  }

  // 4. 换题附带确认（“好了，另外问…” / “解决了，再问…”）携带 prevResolved: true 并继续处理新问题
  {
    const { bot } = makeBot();
    bot.recordExchange('s-switch-1', '处方不显示医嘱怎么弄', '请在打印设置勾选医嘱并保存。');
    const dReply = await bot.decide({
      sessionId: 's-switch-1',
      uid: 'u',
      userText: '好了，另外问下新到货怎么入库',
    });
    assert.equal(dReply.action, 'reply');
    if (dReply.action === 'reply') {
      assert.equal(dReply.prevResolved, true);
      assert.match(dReply.replyText, /采购入库/);
    }

    bot.recordExchange('s-switch-2', '处方不显示医嘱怎么弄', '请在打印设置勾选医嘱并保存。');
    const dHandoff = await bot.decide({
      sessionId: 's-switch-2',
      uid: 'u',
      userText: '解决了，再问下报损出库录错了怎么撤销',
    });
    assert.equal(dHandoff.action, 'handoff');
    if (dHandoff.action === 'handoff') {
      assert.equal(dHandoff.prevResolved, true);
    }
  }
});
