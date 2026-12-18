import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { splitMultiQuestions } from '../src/ai/multiQuestion.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { FileBackedSessionStore, InMemorySessionStore } from '../src/store/memoryStore.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { loadKnowledgeDirectory } from '../src/kb/loader.js';
import { loadConfig } from '../src/config/env.js';
import { parseVision, type PreviousVisualContext, type VisionAnalysis } from '../src/ai/vision.js';
import { RpaRuntimeController } from '../src/rpa/runtimeState.js';
import { startConsoleServer } from '../src/rpa/consoleServer.js';
import { runLongDialogEvaluation } from '../src/evaluation/longDialogMetrics.js';
import type { LongDialogScenario } from '../src/evaluation/longDialogSet.js';

const DUMMY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

const sharedConfig = loadConfig();
const sharedKbPromise = loadKnowledgeDirectory(sharedConfig.kb.dir).then((items) => {
  if (items.length > 0) return new KnowledgeBaseRetriever(items);
  // CI 环境未挂载 knowledge/ 时使用最小自包含标准章节夹具，确保全部用例独立通过
  return new KnowledgeBaseRetriever([
    {
      id: 'ci-stock',
      source: '光谱云诊标准常见回复库(图文版).docx > 手动入库如何操作？可以录入哪些信息？',
      isFaq: false,
      question: '手动入库如何操作？可以录入哪些信息？',
      content: '手动入库如何操作？可以录入哪些信息？进入【采购入库】选择药品档案，录入本次新到货数量和批次，核对无误后点击完成入库，以记录库存。',
    },
    {
      id: 'ci-trace',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？',
      isFaq: false,
      question: '如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？',
      keywords: ['零售收费', '缺少药品追溯码', '追溯码', '扫码', '收费'],
      content: '如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？先在入库或库存维护追溯码标识码，在零售收费页面扫码入口扫描追溯码出库，若无数据需确认入库时是否已录入追溯码数据。',
    },
    {
      id: 'ci-filler-1',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何新建诊所排班？',
      isFaq: false,
      question: '如何新建诊所排班？',
      content: '在挂号预约管理页面中设置医生排班时间段与号源数量。',
    },
    {
      id: 'ci-filler-2',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何导出营业额统计报表？',
      isFaq: false,
      question: '如何导出营业额统计报表？',
      content: '进入统计模块选择日期范围后点击导出明细表即可下载 Excel。',
    },
  ]);
});

test('splitMultiQuestions 精准拆分跨模块复合提问，且不误拆同模块因果描述与纠偏句', () => {
  assert.deepEqual(
    splitMultiQuestions('1、新到货的药品怎么入库？\n2、另外问下收费单小票怎么打印不出来了？'),
    ['新到货的药品怎么入库？', '收费单小票怎么打印不出来了？'],
  );
  assert.deepEqual(
    splitMultiQuestions('老师你好，新到货怎么入库？顺便帮我查一下我们当地医保能不能对接开通？'),
    ['老师你好，新到货怎么入库', '我们当地医保能不能对接开通？'],
  );
  // 同业务因果描述不应拆分
  const sameTopic = '采购入库单里的数量之前填错了，而且我现在打开原单右侧看不到修改按钮，怎么办？';
  assert.deepEqual(splitMultiQuestions(sameTopic), [sameTopic]);
  // 客户纠偏句不应拆分
  const correction = '不是新货，是原来的采购入库单数量填错了';
  assert.deepEqual(splitMultiQuestions(correction), [correction]);
});

test('复合多问题分治编排：同时解答+挂起追问，次轮精准衔接第二个问题，且高危问题整轮拦截', async () => {
  const config = loadConfig();
  config.ai.mode = 'mock';
  config.kb.enabled = true;
  config.kb.strictMode = true;
  const store = new InMemorySessionStore();
  const kbRetriever = await sharedKbPromise;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever,
    replyGenerator: {
      async generateReply(input) {
        return input.knowledgeContext?.includes('零售收费')
          ? '请在零售收费页面点击扫码按钮录入追溯码后再点击收费。'
          : '[NEED_HANDOFF]';
      },
    },
  });

  // 1. answer + clarify
  const d1 = await bot.decide({
    sessionId: 'multi-1',
    uid: 'u1',
    userText: '1、新到货怎么增加库存？\n2、另外打印机小票打印不了怎么办？',
  });
  assert.equal(d1.action, 'reply');
  assert.match(d1.replyText, /采购入库/);
  assert.match(d1.replyText, /打印/);
  assert.ok(d1.pendingTopics?.some((t) => t.status === 'clarifying'));

  bot.recordExchange('multi-1', '1、新到货怎么增加库存？\n2、另外打印机小票打印不了怎么办？', d1.replyText, undefined, false, undefined, {
    workflowIds: d1.workflowIds,
    clarification: d1.source === 'clarify',
    pendingTopics: d1.pendingTopics,
  });

  // 2. 次轮补充第二个问题，精准衔接打印排查且不复读入库
  const d2 = await bot.decide({
    sessionId: 'multi-1',
    uid: 'u1',
    userText: '打印的问题，其他文档能打，就是光谱云诊里小票打不了',
  });
  assert.equal(d2.action, 'reply');
  assert.match(d2.replyText, /打印预览/);
  assert.doesNotMatch(d2.replyText, /新到货|建档/);

  // 3. 含高危用药剂量问题的复合提问，整轮直接转人工
  const dRisk = await bot.decide({
    sessionId: 'multi-risk',
    uid: 'u2',
    userText: '1、新到货怎么入库？2、顺便问下阿莫西林小孩一次吃几粒？',
  });
  assert.equal(dRisk.action, 'handoff');
});

test('跨轮截图理解：注入上轮视觉记录、识别详情页无修改入口、卡死升级及纯文字追问复用', async () => {
  const config = loadConfig();
  config.ai.mode = 'mock';
  config.kb.enabled = true;
  config.kb.strictMode = true;
  config.vision.enabled = true;

  // parseVision 过滤按钮白名单与步骤变化
  const parsed = parseVision(
    JSON.stringify({
      page: '采购入库',
      terminal: '电脑',
      module: '库存管理',
      state: '单据详情页，已审核',
      visibleActions: ['打印', '返回', '非法隐私按钮13800138000'],
      stepTransition: 'next_step',
      errorText: '',
      issueType: 'user_operation',
      summary: '详情页无修改按钮',
      reason: '已审核单据',
    }),
  );
  assert.deepEqual(parsed.visibleActions, ['打印', '返回']);
  assert.equal(parsed.stepTransition, 'next_step');

  const receivedPrevious: Array<PreviousVisualContext | undefined> = [];
  let nextVision: VisionAnalysis = {
    page: '采购入库',
    terminal: '电脑',
    module: '库存管理',
    state: '列表页，已审核',
    visibleActions: ['查看', '打印'],
    stepTransition: 'same_page',
    errorText: '',
    issueType: 'user_operation',
    summary: '电脑端采购入库列表页显示已审核',
    reason: '需核实修改权限',
  };

  const store = new InMemorySessionStore();
  const realKb = await sharedKbPromise;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: realKb,
    visionAnalyzer: {
      async analyze(input) {
        receivedPrevious.push(input.previousVisual);
        return nextVision;
      },
    },
    replyGenerator: {
      async generateReply(input) {
        if (input.knowledgeContext?.includes('零售收费') || input.knowledgeContext?.includes('追溯码')) {
          return '老师您好，请先核对零售收费页面的追溯码扫码入口，再确认该药品入库时是否已录入追溯码数据。';
        }
        return '[NEED_HANDOFF]';
      },
    },
  });

  // 场景 A：列表页截图 -> 详情页截图（无修改按钮）自动带截图演进摘要转人工
  bot.recordExchange('vis-prog', '采购入库单怎么改不了', '请点进详情页看看', undefined, true, nextVision);
  nextVision = {
    page: '采购入库',
    terminal: '电脑',
    module: '库存管理',
    state: '单据详情页，已审核',
    visibleActions: ['打印', '返回'],
    stepTransition: 'next_step',
    errorText: '',
    issueType: 'user_operation',
    summary: '已进入采购入库单详情页，无修改按钮',
    reason: '已审核无修改入口',
  };
  const prog = await bot.decide({
    sessionId: 'vis-prog',
    uid: 'u3',
    userText: '点进详情页了，你看这张图',
    images: [DUMMY_PNG],
    expectedImages: 1,
  });
  assert.equal(prog.action, 'handoff');
  assert.equal(receivedPrevious[0]?.page, '采购入库');
  assert.match(prog.handoffSummary ?? '', /截图演进:采购入库.*→.*采购入库/);

  // 场景 B：连续两轮停留在同一页面相同报错 -> 自动升级人工排查
  const stuckVision: VisionAnalysis = {
    page: '打印设置',
    terminal: '电脑',
    module: '管理菜单',
    state: '打印配置页',
    visibleActions: ['测试打印', '保存'],
    stepTransition: 'same_page',
    errorText: '连接打印服务失败',
    issueType: 'user_operation',
    summary: '打印设置页提示连接打印服务失败',
    reason: '打印服务未连接',
  };
  bot.recordExchange('vis-stuck', '打不出来', '请核对打印设置', undefined, true, stuckVision);
  nextVision = stuckVision;
  const stuck = await bot.decide({
    sessionId: 'vis-stuck',
    uid: 'u4',
    userText: '试了还是这样，一点没变',
    images: [DUMMY_PNG],
    expectedImages: 1,
  });
  assert.equal(stuck.action, 'handoff');
  assert.match(stuck.reason, /未变化/);

  // 场景 C：上轮带有效截图诊断后，次轮纯文字问“那我点哪里继续操作”能复用视觉记忆而非反问在哪个页面
  const traceVision: VisionAnalysis = {
    page: '零售收费',
    terminal: '电脑',
    module: '收费与药房',
    state: '待收费结算',
    visibleActions: ['扫码', '收费', '取消'],
    errorText: '缺少药品追溯码',
    issueType: 'user_operation',
    summary: '零售收费弹窗提示缺少药品追溯码',
    reason: '缺少追溯码',
  };
  bot.recordExchange('vis-follow', '这个报错怎么办', '请先确认扫码入口', undefined, true, traceVision);
  const follow = await bot.decide({
    sessionId: 'vis-follow',
    uid: 'u5',
    userText: '那我点哪里继续操作呢？',
  });
  assert.equal(follow.action, 'reply');
  assert.match(follow.replyText, /扫码|追溯码|收费/);
  assert.doesNotMatch(follow.replyText, /方便告诉我您现在在哪个页面/);
});

test('FileBackedSessionStore 持久化视觉轨迹时自动剥离 errorText 且支持重启恢复', () => {
  const file = path.join(os.tmpdir(), `visual-trail-${Date.now()}.json`);
  const s1 = new FileBackedSessionStore(file);
  const now = Date.now();
  s1.mergeDiagnosisState(
    'sess-v',
    {
      goal: '采购入库修改',
      visualTrail: [
        {
          turn: 1,
          page: '采购入库',
          module: '库存管理',
          state: '已审核',
          errorText: '敏感报错文本不应落盘',
          visibleActions: ['打印'],
          at: now,
        },
      ],
    },
    now,
  );
  s1.appendHistory('sess-v', { role: 'user', content: '怎么修改', timestamp: now - 10 }, 20);
  s1.appendHistory('sess-v', { role: 'assistant', content: '请核对单据状态', timestamp: now }, 20);
  s1.flushNow();

  const s2 = new FileBackedSessionStore(file);
  const restored = s2.getDiagnosisState('sess-v');
  assert.equal(restored?.visualTrail?.length, 1);
  assert.equal(restored?.visualTrail?.[0].page, '采购入库');
  assert.equal(restored?.visualTrail?.[0].errorText, undefined);
});

test('模拟客服接口 /quality/test 支持跨轮 mockVision 并返回视觉轨迹，长对话评测正确计算维度与 Diff', async (t) => {
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;
  cfg.ai.mode = 'mock';

  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `sim-vision-${Date.now()}.json`)),
  );
  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  const res = await app.inject({
    method: 'POST',
    url: '/quality/test',
    headers: { 'x-quality': 'local' },
    payload: {
      text: '点进详情页了',
      turns: [
        {
          question: '采购入库单改不了',
          answer: '请点进详情页看看',
          clarification: false,
          hadImage: true,
          vision: {
            page: '采购入库',
            terminal: '电脑',
            module: '库存管理',
            state: '列表页，已审核',
            visibleActions: ['查看', '打印'],
            errorText: '',
            issueType: 'user_operation',
            summary: '列表页已审核',
            reason: '需核实权限',
          },
        },
      ],
      mockVision: {
        page: '采购入库',
        terminal: '电脑',
        module: '库存管理',
        state: '单据详情页，已审核',
        visibleActions: ['打印', '返回'],
        stepTransition: 'next_step',
        errorText: '',
        issueType: 'user_operation',
        summary: '详情页无修改按钮',
        reason: '已审核无修改入口',
      },
    },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.action, '转人工');
  assert.match(body.handoffSummary || '', /截图演进:采购入库/);

  // 验证长对话评测引擎计算维度与 A/B diff
  const miniScenarios: LongDialogScenario[] = [
    {
      id: 'mini-1',
      title: '测试场景',
      category: 'multi_question',
      turns: [
        {
          userText: '新到货怎么增加库存？',
          expect: {
            action: 'answer',
            required: /采购入库/,
            dimensions: ['action_accuracy', 'multi_question'],
            note: '基础入库问答',
          },
        },
      ],
    },
  ];
  const report = await runLongDialogEvaluation({
    config: cfg,
    kbRetriever: await sharedKbPromise,
    replyGenerator: { async generateReply() { return '[NEED_HANDOFF]'; } },
    scenarios: miniScenarios,
    offline: true,
    prevReport: {
      runId: 1,
      createdAt: new Date(0).toISOString(),
      model: 'prev',
      offline: true,
      totalScenarios: 1,
      passedScenarios: 0,
      scenarioPassRate: 0,
      totalCheckpoints: 1,
      passedCheckpoints: 0,
      checkpointPassRate: 0,
      medianMs: 1,
      p95Ms: 1,
      dimensions: [],
      scenarios: [{ id: 'mini-1', title: '测试场景', category: 'multi_question', passed: false, checkedTurns: 1, passedTurns: 0, totalMs: 1, turns: [] }],
    },
  });
  assert.equal(report.passedScenarios, 1);
  assert.equal(report.diff?.deltaCheckpoints, 1);
  assert.deepEqual(report.diff?.improved, ['测试场景']);
});
