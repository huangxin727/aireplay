import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import {
  AiReplyGenerator,
  formatRecentHistoryForRouting,
  type ReplyGeneratorInput,
} from '../src/ai/llm.js';
import {
  FOLLOW_UP_WINDOW_MS as ORCH_FOLLOW_UP_WINDOW_MS,
  ReplyOrchestrator,
} from '../src/ai/orchestrator.js';
import {
  FOLLOW_UP_WINDOW_MS,
  FileBackedSessionStore,
  InMemorySessionStore,
  taskTtlMs,
  type ChatMessage,
} from '../src/store/memoryStore.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import type { VisionAnalysis } from '../src/ai/vision.js';

function makeTestConfig(mode: 'echo' | 'llm' = 'echo'): AppConfig {
  const saved = {
    MAX_HISTORY_MESSAGES: process.env.MAX_HISTORY_MESSAGES,
    RUNTIME_CONFIG_PATH: process.env.RUNTIME_CONFIG_PATH,
    KB_VECTOR_ENABLED: process.env.KB_VECTOR_ENABLED,
  };
  delete process.env.MAX_HISTORY_MESSAGES;
  delete process.env.RUNTIME_CONFIG_PATH;
  process.env.KB_VECTOR_ENABLED = 'false';
  try {
    const cfg = loadConfig();
    cfg.ai.mode = mode;
    cfg.ai.inlineVerify = false;
    cfg.kb.enabled = true;
    cfg.kb.dir = '';
    cfg.kb.vectorEnabled = false;
    cfg.kb.catalogRoutingEnabled = false;
    cfg.kb.strictMode = true;
    cfg.vision.enabled = true;
    return cfg;
  } finally {
    if (saved.MAX_HISTORY_MESSAGES === undefined) delete process.env.MAX_HISTORY_MESSAGES;
    else process.env.MAX_HISTORY_MESSAGES = saved.MAX_HISTORY_MESSAGES;
    if (saved.RUNTIME_CONFIG_PATH === undefined) delete process.env.RUNTIME_CONFIG_PATH;
    else process.env.RUNTIME_CONFIG_PATH = saved.RUNTIME_CONFIG_PATH;
    if (saved.KB_VECTOR_ENABLED === undefined) delete process.env.KB_VECTOR_ENABLED;
    else process.env.KB_VECTOR_ENABLED = saved.KB_VECTOR_ENABLED;
  }
}

test('env.ts 默认 MAX_HISTORY_MESSAGES 为 16，且 FOLLOW_UP_WINDOW_MS / taskTtlMs 统一为 60 分钟', () => {
  const cfg = makeTestConfig('echo');
  assert.equal(cfg.session.maxHistoryMessages, 16);
  assert.equal(FOLLOW_UP_WINDOW_MS, 60 * 60_000);
  assert.equal(ORCH_FOLLOW_UP_WINDOW_MS, 60 * 60_000);
  assert.equal(taskTtlMs, 60 * 60_000);
});

test('formatRecentHistoryForRouting：<=8 条时不重复加锚点且单条保留 240 字，>8 条零碎消息保留首轮客户提问锚点 + 最近 8 条', () => {
  const longText = '阿莫西林胶囊医保对码失败排查说明：' + '步骤细节'.repeat(60); // > 250 字
  const shortHistory: ChatMessage[] = [
    { role: 'user', content: longText, timestamp: 1000 },
    { role: 'assistant', content: '收到，我帮您查一下。', timestamp: 2000 },
  ];
  const shortFormatted = formatRecentHistoryForRouting(shortHistory);
  assert.doesNotMatch(shortFormatted, /\[首轮客户提问\]/);
  const firstLine = shortFormatted.split('\n')[0];
  assert.ok(firstLine.startsWith('客户: '));
  assert.equal(firstLine.slice('客户: '.length).length, 240, '单条消息应保留至多 240 字，不再被旧 120/160 字截断');

  const fragmentedHistory: ChatMessage[] = [
    {
      role: 'user',
      content: '电脑端医保对码页面搜不到阿莫西林胶囊的医保编码怎么处理？',
      timestamp: 1000,
    },
    { role: 'assistant', content: '老师您好，请问药品规格和厂家都核对过了吗？', timestamp: 2000 },
    { role: 'user', content: '在吗', timestamp: 3000 },
    { role: 'assistant', content: '在的老师，您说~', timestamp: 4000 },
    { role: 'user', content: '看下', timestamp: 5000 },
    { role: 'assistant', content: '好的，我这边正在帮您看', timestamp: 6000 },
    { role: 'user', content: '还是不行', timestamp: 7000 },
    { role: 'assistant', content: '请问有弹出什么红字提示吗？', timestamp: 8000 },
    { role: 'user', content: '患者在排队急着收费', timestamp: 9000 },
    { role: 'assistant', content: '老师别急，我们马上排查', timestamp: 10000 },
    { role: 'user', content: '点搜索一直没反应', timestamp: 11000 },
    { role: 'assistant', content: '麻烦看下右上角筛选条件', timestamp: 12000 },
  ];
  const formatted = formatRecentHistoryForRouting(fragmentedHistory);
  const lines = formatted.split('\n');
  assert.equal(lines.length, 9, '应输出 1 条首轮客户锚点 + 最近 8 条历史');
  assert.equal(lines[0], '[首轮客户提问] 电脑端医保对码页面搜不到阿莫西林胶囊的医保编码怎么处理？');
  assert.equal(lines[1], '客户: 看下');
  assert.equal(lines[8], '客服: 麻烦看下右上角筛选条件');
});

test('AiReplyGenerator 四大前置接口全部接入 8 条×240 字 + 首轮锚点窗口', async () => {
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  let callIndex = 0;
  const responses = [
    JSON.stringify({ ids: ['kb-1'] }),
    JSON.stringify({ action: 'search', queries: ['电脑端医保对码搜不到医保编码'] }),
    '电脑端医保对码搜不到阿莫西林医保编码',
    JSON.stringify({ action: 'clarify', question: '老师您好，请问医保对码页面点搜索时有弹出红字提示吗？' }),
  ];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const content = responses[callIndex++] ?? '{}';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const cfg = makeTestConfig('llm');
    const gen = new AiReplyGenerator({
      ...cfg.ai,
      mode: 'llm',
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: 'local-ci-mock-key',
      model: 'mock-main',
      verifyModel: 'mock-verify',
      routerModel: 'mock-router',
      timeoutMs: 3000,
    });

    const history: ChatMessage[] = [
      { role: 'user', content: '电脑端医保对码搜不到阿莫西林编码', timestamp: 1000 },
      { role: 'assistant', content: '请问规格核对过吗？', timestamp: 2000 },
      { role: 'user', content: '在吗', timestamp: 3000 },
      { role: 'assistant', content: '在的', timestamp: 4000 },
      { role: 'user', content: '看下', timestamp: 5000 },
      { role: 'assistant', content: '好的', timestamp: 6000 },
      { role: 'user', content: '还是不行', timestamp: 7000 },
      { role: 'assistant', content: '有报错吗', timestamp: 8000 },
      { role: 'user', content: '急着用', timestamp: 9000 },
      { role: 'assistant', content: '马上看', timestamp: 10000 },
    ];

    await gen.routeKnowledgeCatalog({
      question: '还是搜不到',
      history,
      catalogText: '[kb-1] 医保对码搜不到编码怎么处理',
    });
    await gen.planSearch({ userText: '还是搜不到', history });
    await gen.rewriteQuery({ userText: '还是搜不到', history });
    await gen.generateClarification({ userText: '还是搜不到', history });

    assert.equal(requests.length, 4);
    for (let i = 0; i < 4; i++) {
      const userPayload = requests[i].messages.at(-1)?.content ?? '';
      assert.match(
        userPayload,
        /\[首轮客户提问\] 电脑端医保对码搜不到阿莫西林编码/,
        `第 ${i + 1} 个前置调用必须携带首轮客户提问锚点`,
      );
      assert.match(userPayload, /在吗/, `第 ${i + 1} 个前置调用应保留第 3 条消息（8 条窗口内）`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('60 分钟续聊窗口：隔 35 分钟续问短句仍承接上下文，超过 65 分钟或显式换新题则正常重置', async () => {
  const cfg = makeTestConfig('echo');
  const title = '扫码枪连接后无法扫码或扫码不出数据，应如何排查？';
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'scanner-doc',
      isFaq: false,
      question: title,
      source: '光谱云诊标准常见回复库(图文版).docx > ' + title,
      content: `${title}\n打开 Word 文档（或记事本），扫描药品条形码或追溯码，查看能否录入字符。如不能录入，请联系扫码枪商家排查。`,
    },
    {
      id: 'print-doc',
      isFaq: true,
      question: '如何设置处方笺打印纸张规格？',
      answer: '进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。',
      source: '测试手册 > 打印设置',
      content: '如何设置处方笺打印纸张规格？\n进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。',
    },
  ]);

  const askAfterGap = async (sessionId: string, shiftMinutes: number, followText: string) => {
    const store = new InMemorySessionStore();
    let seenHistoryLen = -1;
    const bot = new ReplyOrchestrator({
      config: cfg,
      store,
      kbRetriever: kb,
      replyGenerator: {
        async generateReply(inp) {
          seenHistoryLen = inp.history.length;
          if (inp.knowledgeContext?.includes('打印设置')) {
            return '进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。';
          }
          return '需要补充资料';
        },
      },
    });
    bot.recordExchange(
      sessionId,
      '扫码枪怎么连接电脑',
      '老师您好，请问您的扫码枪是有线还是无线的呢？',
      undefined,
      false,
      undefined,
      { clarification: true },
    );
    store.shiftSessionTimestampsForTest(sessionId, -shiftMinutes * 60_000);
    const decision = await bot.decide({ sessionId, uid: 'u-gap', userText: followText });
    return { decision, store, seenHistoryLen };
  };

  // 1. 隔 35 分钟（>15min 且 <60min）：依然承接上下文命中扫码枪排查
  const within60m = await askAfterGap('s-35m', 35, '有线');
  assert.equal(within60m.decision.action, 'reply');
  assert.match(within60m.decision.replyText, /记事本/);

  // 2. 隔 65 分钟（>60min）：正常超时过期，不误套扫码枪排查
  const over65m = await askAfterGap('s-65m', 65, '有线');
  assert.doesNotMatch(over65m.decision.replyText, /记事本/);

  // 3. 10 分钟内显式换新题：立刻清空旧上下文，不粘滞扫码枪话题
  const switched = await askAfterGap('s-switch', 10, '换个问题，如何设置处方笺打印纸张规格？');
  assert.equal(switched.decision.action, 'reply');
  assert.equal(switched.seenHistoryLen, 0, '显式换题后传给模型的旧话题历史应为空');
  assert.equal(switched.store.getHistory('s-switch').length, 0, '显式换题应清空旧会话任务历史');
  assert.match(switched.decision.replyText, /打印设置/);
  assert.doesNotMatch(switched.decision.replyText, /扫码枪|记事本/);
});

test('隔轮截图完整语义记忆：开放视觉字段写入 VisualEvidence、落盘重启恢复，并在 30 分钟后纯文字追问中完整带入检索与生成', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave3-visual-mem-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'session-state.json');

  const cfg = makeTestConfig('llm');
  cfg.kb.catalogRoutingEnabled = true;

  const kb = new KnowledgeBaseRetriever([
    {
      id: 'yb-submit-gray',
      isFaq: false,
      question: '医保结算明细核对弹窗确认提交按钮灰色不可点怎么处理',
      source: '测试Playbook > 医保结算核对',
      content:
        '在医保结算-明细核对弹窗中，若确认提交按钮呈灰色不可点且提示未绑定追溯码或统筹金额未填写，请先补齐统筹金额必填项并扫码绑定药品20位追溯码后再点击确认提交。',
    },
  ]);

  const firstVision: VisionAnalysis = {
    page: '未知',
    pageTitle: '医保结算-明细核对弹窗',
    module: '医保与追溯码',
    terminal: '电脑',
    state: '待提交结算',
    errorText: '敏感原始报错不应直接落盘',
    popupErrorText: '错误码E4021：药品追溯码81234567890123456789未绑定（患者：张三 13812345678）',
    disabledOrMissingControls: ['确认提交按钮', '重打发票'],
    formAnomaly: '统筹金额字段标红未填写',
    visibleActions: ['扫码', '返回'],
    issueType: 'user_operation',
    summary: '医保结算明细核对弹窗提示未绑定追溯码，确认提交按钮灰色',
    reason: '缺少必填项与追溯码绑定',
  };

  // 第 1 轮：记录带开放视觉字段的截图对话，并模拟 30 分钟后重启恢复
  const store1 = new FileBackedSessionStore(stateFile);
  const bot1 = new ReplyOrchestrator({
    config: cfg,
    store: store1,
    kbRetriever: kb,
    replyGenerator: { async generateReply() { return 'ok'; } },
  });
  bot1.recordExchange(
    'sess-doc-visual',
    '这个界面看下什么情况',
    '老师您好，看到您在【医保结算-明细核对弹窗】页面，提示追溯码未绑定且统筹金额未填写。',
    ['https://example.test/shot.png'],
    true,
    firstVision,
  );
  store1.shiftSessionTimestampsForTest('sess-doc-visual', -30 * 60_000);
  store1.flushNow();

  // 校验磁盘内容：原始敏感 errorText 与患者手机号/姓名已剥离/脱敏，但 20 位追溯码与开放字段完整落盘
  const rawDisk = await fs.readFile(stateFile, 'utf8');
  assert.doesNotMatch(rawDisk, /敏感原始报错不应直接落盘/);
  assert.doesNotMatch(rawDisk, /13812345678/);
  assert.doesNotMatch(rawDisk, /张三/);
  assert.match(rawDisk, /81234567890123456789/);
  assert.match(rawDisk, /医保结算-明细核对弹窗/);
  assert.match(rawDisk, /确认提交按钮/);
  assert.match(rawDisk, /统筹金额字段标红未填写/);

  // 重启加载后校验 VisualEvidence 完整恢复
  const store2 = new FileBackedSessionStore(stateFile);
  const restored = store2.getDiagnosisState('sess-doc-visual');
  assert.ok(restored?.visualTrail?.length === 1);
  const restoredVisual = restored!.visualTrail![0];
  assert.equal(restoredVisual.errorText, undefined, '兼容既有隐私策略：原始 errorText 不落盘');
  assert.equal(restoredVisual.pageTitle, '医保结算-明细核对弹窗');
  assert.match(restoredVisual.popupErrorText ?? '', /错误码E4021.*81234567890123456789/);
  assert.deepEqual(restoredVisual.disabledOrMissingControls, ['确认提交按钮', '重打发票']);
  assert.equal(restoredVisual.formAnomaly, '统筹金额字段标红未填写');

  // 第 2 轮（30 分钟后仅打字追问“下面那个灰色按钮怎么点”）：验证路由、规划与生成上下文均带入完整视觉记忆
  let capturedCatalogQuestion = '';
  let capturedPlanVisionSummary = '';
  let capturedReplyInput: ReplyGeneratorInput | undefined;

  const bot2 = new ReplyOrchestrator({
    config: cfg,
    store: store2,
    kbRetriever: kb,
    replyGenerator: {
      async routeKnowledgeCatalog(inp) {
        capturedCatalogQuestion = inp.question;
        return ['yb-submit-gray'];
      },
      async planSearch(inp) {
        capturedPlanVisionSummary = inp.visionSummary ?? '';
        return { queries: ['医保结算明细核对弹窗 确认提交按钮 灰色 追溯码'] };
      },
      async generateReply(inp) {
        capturedReplyInput = inp;
        return '老师您好，在医保结算-明细核对弹窗里，需要先补齐统筹金额必填项并扫码绑定药品20位追溯码，确认提交按钮就会亮起可以点击了哦~';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  const decision = await bot2.decide({
    sessionId: 'sess-doc-visual',
    uid: 'u-doc',
    userText: '下面那个灰色按钮怎么点',
    deferState: true,
  });

  assert.equal(decision.action, 'reply');
  assert.match(capturedCatalogQuestion, /医保结算-明细核对弹窗/);
  assert.match(capturedCatalogQuestion, /确认提交按钮/);
  assert.match(capturedCatalogQuestion, /统筹金额字段标红未填写/);
  assert.match(capturedPlanVisionSummary, /医保结算-明细核对弹窗/);
  assert.match(capturedPlanVisionSummary, /错误码E4021/);
  assert.match(capturedPlanVisionSummary, /确认提交按钮/);
  assert.match(capturedPlanVisionSummary, /统筹金额字段标红未填写/);
  assert.ok(capturedReplyInput?.knowledgeContext);
  assert.match(capturedReplyInput!.knowledgeContext!, /【上一轮截图受控记录】/);
  assert.match(capturedReplyInput!.knowledgeContext!, /医保结算-明细核对弹窗/);
  assert.match(capturedReplyInput!.knowledgeContext!, /错误码E4021/);
  assert.match(capturedReplyInput!.knowledgeContext!, /确认提交按钮/);
  assert.match(capturedReplyInput!.knowledgeContext!, /统筹金额字段标红未填写/);
});
