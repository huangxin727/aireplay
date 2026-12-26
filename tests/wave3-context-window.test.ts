import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import {
  AiReplyGenerator,
  MULTI_SPEAKER_SYSTEM_HINT,
  formatRecentHistoryForRouting,
  hasMultipleSpeakers,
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
  MAX_RECENT_IMAGES_PER_SESSION,
  MAX_RECENT_IMAGE_SESSIONS,
  RECENT_IMAGE_TTL_MS,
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

test('微信专属群多人发言人区分：张医生问医保、王护士插问打印时不串线、不带错截图，且提示词显式标注发言人并保留双方历史', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave3-multi-speaker-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'session-state.json');

  // 1. 验证 formatRecentHistoryForRouting 与 AiReplyGenerator 多发言人前缀及系统提示注入
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '老师您好，进入【管理】-【打印设置】选择处方笺纸张规格后保存即可哦~',
            },
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const cfg = makeTestConfig('llm');
  const gen = new AiReplyGenerator({
    ...cfg.ai,
    mode: 'llm',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'local-ci-mock-key',
    model: 'qwen3.8-max',
    verifyModel: 'qwen3.8-flash',
    routerModel: 'qwen3.8-flash',
    timeoutMs: 3000,
  });

  const kb = new KnowledgeBaseRetriever([
    {
      id: 'yb-doc',
      isFaq: false,
      question: '医保对码搜不到药品医保编码怎么处理',
      source: '测试Playbook > 医保对码',
      content: '医保对码搜不到药品编码时，请先核对药品规格和生产厂家是否与医保目录一致。',
    },
    {
      id: 'print-doc',
      isFaq: false,
      question: '处方笺打印纸张规格怎么设置',
      source: '测试Playbook > 打印设置',
      content: '进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。',
    },
  ]);

  const store1 = new FileBackedSessionStore(stateFile);
  const doctorImg = 'data:image/png;base64,DOCTOR_MEDCARE_SCREENSHOT';
  const doctorVision: VisionAnalysis = {
    page: '医保对码',
    pageTitle: '医保对码-搜索弹窗',
    module: '医保与追溯码',
    terminal: '电脑',
    state: '搜索无结果',
    errorText: '',
    popupErrorText: '未匹配到医保编码',
    disabledOrMissingControls: ['保存对码'],
    issueType: 'user_operation',
    summary: '医保对码页面搜索无结果',
    reason: '规格未对齐',
  };

  const bot1 = new ReplyOrchestrator({
    config: cfg,
    store: store1,
    kbRetriever: kb,
    replyGenerator: gen,
  });
  // 第 1 轮：张医生发医保问题 + 截图，AI 追问规格
  bot1.recordExchange(
    'wx-group-1',
    '医保对码页面搜不到药品编码怎么处理',
    '老师您好，请问药品规格和生产厂家都核对过了吗？',
    [doctorImg],
    true,
    doctorVision,
    { clarification: true, speaker: '张医生', recentImages: [doctorImg] },
  );
  store1.flushNow();

  // 校验重启后 speaker 在 history 中完整持久化
  const store2 = new FileBackedSessionStore(stateFile);
  assert.equal(store2.getHistory('wx-group-1')[0]?.speaker, '张医生');
  // 重新在内存中放入张医生刚发的原图，验证王护士插话不会串拿到张医生的图
  store2.setRecentImages('wx-group-1', [doctorImg]);

  let capturedRouteHistory: ChatMessage[] | undefined;
  let capturedCurrentSpeaker: string | undefined;
  let capturedReplyImages: string[] | undefined;
  let capturedReplyContext = '';
  const bot2 = new ReplyOrchestrator({
    config: cfg,
    store: store2,
    kbRetriever: kb,
    replyGenerator: {
      async generateReply(inp) {
        capturedRouteHistory = inp.history;
        capturedCurrentSpeaker = inp.currentSpeaker;
        capturedReplyImages = inp.imageDataUrls;
        capturedReplyContext = inp.knowledgeContext ?? '';
        return gen.generateReply(inp);
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  // 第 2 轮：王护士插问打印设置
  const nurseDecision = await bot2.decide({
    sessionId: 'wx-group-1',
    uid: 'wx-group-1',
    userText: '处方笺打印纸张规格怎么设置',
    speaker: '王护士',
  });

  assert.equal(nurseDecision.action, 'reply');
  assert.match(nurseDecision.replyText, /打印设置/);
  assert.equal(capturedCurrentSpeaker, '王护士');
  assert.equal(capturedReplyImages, undefined, '王护士插问打印时绝不能把张医生的医保截图重传过去');
  assert.doesNotMatch(capturedReplyContext, /上一轮截图受控记录|未匹配到医保编码/);
  assert.ok(capturedRouteHistory?.some((m) => m.speaker === '张医生'), '历史上下文必须保留张医生的发言记录');

  // 校验实际发往大模型的 HTTP payload：含发言人前缀与多人系统指令
  assert.equal(requests.length, 1);
  const sysMsg = String(requests[0].messages[0]?.content ?? '');
  assert.ok(sysMsg.includes(MULTI_SPEAKER_SYSTEM_HINT), '出现 >=2 位发言人时系统提示必须注入多人对话约束');
  const histUserMsg = String(requests[0].messages[1]?.content ?? '');
  assert.match(histUserMsg, /^\[张医生\] /);
  const curUserMsg = String(requests[0].messages.at(-1)?.content ?? '');
  assert.match(curUserMsg, /^\[王护士\] /);

  // 记录王护士本轮对话后，历史里应同时保留张医生与王护士，供后续张医生回来继续聊
  bot2.recordExchange(
    'wx-group-1',
    '处方笺打印纸张规格怎么设置',
    nurseDecision.replyText,
    undefined,
    false,
    undefined,
    { speaker: '王护士' },
  );
  const finalHistory = store2.getHistory('wx-group-1');
  assert.ok(hasMultipleSpeakers(finalHistory));
  assert.ok(finalHistory.some((m) => m.role === 'user' && m.speaker === '张医生'));
  assert.ok(finalHistory.some((m) => m.role === 'user' && m.speaker === '王护士'));
  const routedText = formatRecentHistoryForRouting(finalHistory);
  assert.match(routedText, /客户: \[张医生\] /);
  assert.match(routedText, /客户: \[王护士\] /);
});

test('隔轮历史截图原图重传给 qwen3.8-max：同主题 30 分钟内直接重传原图且不重调 vision.ts；换新题或超过 30 分钟不重传', async (t) => {
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                '老师您好，在医保结算-明细核对弹窗里，需要先补齐统筹金额必填项并扫码绑定药品20位追溯码，确认提交按钮就会亮起可点击了哦~',
            },
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const cfg = makeTestConfig('llm');
  const gen = new AiReplyGenerator({
    ...cfg.ai,
    mode: 'llm',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'local-ci-mock-key',
    model: 'qwen3.8-max',
    verifyModel: 'qwen3.8-flash',
    routerModel: 'qwen3.8-flash',
    timeoutMs: 3000,
  });

  const kb = new KnowledgeBaseRetriever([
    {
      id: 'yb-gray-btn',
      isFaq: false,
      question: '医保结算明细核对弹窗确认提交按钮灰色不可点怎么处理',
      source: '测试Playbook > 医保结算核对',
      content:
        '在医保结算-明细核对弹窗中，若确认提交按钮呈灰色不可点且提示未绑定追溯码或统筹金额未填写，请先补齐统筹金额必填项并扫码绑定药品20位追溯码后再点击确认提交。',
    },
    {
      id: 'print-paper',
      isFaq: false,
      question: '处方笺打印纸张规格怎么设置',
      source: '测试Playbook > 打印设置',
      content: '进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。',
    },
  ]);

  let visionCalls = 0;
  const fakeImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
  const mockVision: VisionAnalysis = {
    page: '未知',
    pageTitle: '医保结算-明细核对弹窗',
    module: '医保与追溯码',
    terminal: '电脑',
    state: '待提交结算',
    errorText: '错误码E4021：统筹金额未填写暂不可提交',
    popupErrorText: '错误码E4021：统筹金额未填写暂不可提交',
    disabledOrMissingControls: ['确认提交按钮'],
    formAnomaly: '统筹金额字段标红未填写',
    visibleActions: ['返回'],
    issueType: 'user_operation',
    summary: '医保结算明细核对弹窗确认提交按钮灰色',
    reason: '缺少必填项',
  };

  const store = new InMemorySessionStore();
  let lastReplyInput: ReplyGeneratorInput | undefined;
  const bot = new ReplyOrchestrator({
    config: cfg,
    store,
    kbRetriever: kb,
    visionAnalyzer: {
      async analyze() {
        visionCalls += 1;
        return mockVision;
      },
    },
    replyGenerator: {
      async generateReply(inp) {
        lastReplyInput = inp;
        if (inp.knowledgeContext?.includes('打印设置')) {
          return '进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。';
        }
        return gen.generateReply(inp);
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  // 第 1 轮：发截图（同时覆盖 deferState: true 场景）
  const turn1 = await bot.decide({
    sessionId: 'sess-reattach',
    uid: 'u1',
    userText: '这个界面看下什么情况',
    images: [fakeImg],
    expectedImages: 1,
    deferState: true,
  });
  assert.equal(visionCalls, 1);
  assert.deepEqual(store.getRecentImages('sess-reattach'), [], '未提交的草稿不得污染旧图');
  bot.recordExchange(
    'sess-reattach',
    '这个界面看下什么情况',
    turn1.replyText,
    ['https://qiyu.test/raw-shot.png'],
    true,
    turn1.vision,
  );
  assert.deepEqual(store.getRecentImages('sess-reattach'), [fakeImg]);

  // 第 2 轮（10 分钟后，纯文字追问“下面那个灰色按钮怎么点”）：应直接重传第 1 轮原图给 qwen3.8-max，不重复调 vision.ts
  store.shiftSessionTimestampsForTest('sess-reattach', -10 * 60_000);
  const turn2 = await bot.decide({
    sessionId: 'sess-reattach',
    uid: 'u1',
    userText: '下面那个灰色按钮怎么点',
    deferState: true,
  });
  assert.equal(turn2.action, 'reply');
  assert.equal(visionCalls, 1, '次轮纯文字追问不应重复调用 visionAnalyzer.analyze');
  assert.deepEqual(lastReplyInput?.imageDataUrls, [fakeImg]);
  assert.match(
    lastReplyInput?.userText ?? '',
    /已附带客户上一轮发送的界面截图供结合本轮追问直接核对界面细节/,
  );
  // 校验发往 qwen3.8-max 的 OpenAI 请求体中真实附带了 image_url
  const lastHttpPayload = requests.at(-1);
  assert.ok(lastHttpPayload);
  const finalUserContent = lastHttpPayload!.messages.at(-1)?.content;
  assert.ok(Array.isArray(finalUserContent), 'qwen3.8-max 应收到多模态数组消息');
  assert.ok(
    (finalUserContent as Array<{ type: string; image_url?: { url: string } }>).some(
      (part) => part.type === 'image_url' && part.image_url?.url === fakeImg,
    ),
    '请求体中必须携带第 1 轮缓存的原图 dataUrl',
  );

  // 第 3 轮（再过 25 分钟，累计 35 分钟 > 30 分钟 TTL）：不再重传旧原图
  store.shiftSessionTimestampsForTest('sess-reattach', -25 * 60_000);
  lastReplyInput = undefined;
  const turn3 = await bot.decide({
    sessionId: 'sess-reattach',
    uid: 'u1',
    userText: '下面那个灰色按钮怎么点',
    deferState: true,
  });
  assert.equal(turn3.action, 'reply');
  assert.equal(lastReplyInput?.imageDataUrls, undefined, '超过 30 分钟后不应再重传旧原图');
  assert.doesNotMatch(lastReplyInput?.userText ?? '', /已附带客户上一轮发送的界面截图/);

  // 第 4 轮：验证显式换新题立刻清理旧原图且绝不带入新问题
  store.setRecentImages('sess-switch-img', [fakeImg]);
  bot.recordExchange('sess-switch-img', '这个界面看下', '看到您在医保结算弹窗', undefined, true, mockVision);
  assert.deepEqual(store.getRecentImages('sess-switch-img'), [fakeImg]);
  lastReplyInput = undefined;
  const switched = await bot.decide({
    sessionId: 'sess-switch-img',
    uid: 'u2',
    userText: '换个问题，处方笺打印纸张规格怎么设置',
  });
  assert.equal(switched.action, 'reply');
  assert.equal(lastReplyInput?.imageDataUrls, undefined, '显式换新题绝不能把旧截图带入新问题');
  assert.deepEqual(store.getRecentImages('sess-switch-img'), [], '显式换新题后应立即清空该会话的旧原图缓存');
});

test('内存原图缓存 LRU 上限保护（20 会话×2 张×30 分钟）与零磁盘落盘隐私保护', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave3-lru-img-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'session-state.json');

  assert.equal(RECENT_IMAGE_TTL_MS, 30 * 60_000);
  assert.equal(MAX_RECENT_IMAGE_SESSIONS, 20);
  assert.equal(MAX_RECENT_IMAGES_PER_SESSION, 2);

  const store = new FileBackedSessionStore(stateFile);
  const baseNow = 2_000_000;

  // 写入 25 个会话，每个传 3 张原图；中途访问 sess-0 验证真正 LRU 续命
  for (let i = 0; i < 25; i++) {
    store.setRecentImages(
      `sess-${i}`,
      [
        `data:image/png;base64,IMG_${i}_A`,
        `data:image/png;base64,IMG_${i}_B`,
        `data:image/png;base64,IMG_${i}_C`,
      ],
      baseNow + i * 1000,
    );
    if (i === 10) {
      // 刷新 sess-0 的 LRU 顺序
      assert.equal(store.getRecentImages('sess-0', baseNow + i * 1000 + 500).length, 2);
    }
  }

  // 每会话最多保留 2 张
  assert.deepEqual(store.getRecentImages('sess-24', baseNow + 30_000), [
    'data:image/png;base64,IMG_24_A',
    'data:image/png;base64,IMG_24_B',
  ]);
  // sess-0 因被访问过应保留；sess-1..sess-5（最久未用的 5 个）应被淘汰
  assert.equal(store.getRecentImages('sess-0', baseNow + 30_000).length, 2);
  let aliveCount = 0;
  for (let i = 0; i < 25; i++) {
    if (store.getRecentImages(`sess-${i}`, baseNow + 30_000).length > 0) aliveCount++;
  }
  assert.equal(aliveCount, 20, '活跃原图缓存会话数必须严格封顶在 20');
  assert.deepEqual(store.getRecentImages('sess-1', baseNow + 30_000), []);
  assert.deepEqual(store.getRecentImages('sess-5', baseNow + 30_000), []);

  // 超过 30 分钟自动过期
  assert.deepEqual(store.getRecentImages('sess-24', baseNow + 24_000 + RECENT_IMAGE_TTL_MS), []);

  // 写入历史与落盘后，验证磁盘 JSON 绝对不包含任何 data:image base64 数据
  store.appendHistory(
    'sess-24',
    {
      role: 'user',
      content: '看图',
      timestamp: Date.now(),
      screenshotUrls: ['data:image/png;base64,SHOULD_NEVER_PERSIST'],
      hadImage: true,
    },
    16,
  );
  store.flushNow();
  const diskContent = await fs.readFile(stateFile, 'utf8');
  assert.doesNotMatch(diskContent, /data:image/i, 'session-state.json 严禁落盘任何 base64 图片数据');
  assert.doesNotMatch(diskContent, /IMG_24_A|SHOULD_NEVER_PERSIST/);

  // clearTask / clearSession 立即清理内存原图
  store.clearTask('sess-24');
  assert.deepEqual(store.getRecentImages('sess-24', baseNow + 30_000), []);
});
