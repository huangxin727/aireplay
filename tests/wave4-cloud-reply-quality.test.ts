import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import {
  AiReplyGenerator,
  HANDOFF_MARKER,
  VERIFY_JSON_DELIMITER,
  buildRagSystemPrompt,
  parseVerifiedReplyOutput,
  sanitizeReplyForQiyu,
} from '../src/ai/llm.js';
import { checkAnswer, reviewResponse } from '../src/ai/answerCheck.js';
import { evaluateMessageGuard, isRemoteSchedulingChatter } from '../src/ai/guard.js';
import {
  ReplyOrchestrator,
  isBriefAckOrThanks,
  pickCompanionMedia,
} from '../src/ai/orchestrator.js';
import { InMemorySessionStore, type ChatMessage } from '../src/store/memoryStore.js';
import { KnowledgeBaseRetriever, type KnowledgeHit } from '../src/kb/retriever.js';

function makeIsolatedConfig(mode: 'echo' | 'llm' = 'llm'): AppConfig {
  const saved = {
    LLM_TIMEOUT_MS: process.env.LLM_TIMEOUT_MS,
    RUNTIME_CONFIG_PATH: process.env.RUNTIME_CONFIG_PATH,
    KB_VECTOR_ENABLED: process.env.KB_VECTOR_ENABLED,
  };
  delete process.env.LLM_TIMEOUT_MS;
  delete process.env.RUNTIME_CONFIG_PATH;
  process.env.KB_VECTOR_ENABLED = 'false';
  try {
    const cfg = loadConfig();
    cfg.ai.mode = mode;
    cfg.ai.inlineVerify = true;
    cfg.kb.enabled = true;
    cfg.kb.dir = '';
    cfg.kb.vectorEnabled = false;
    cfg.kb.catalogRoutingEnabled = false;
    cfg.kb.strictMode = true;
    cfg.kb.maxReplyImages = 3;
    return cfg;
  } finally {
    if (saved.LLM_TIMEOUT_MS === undefined) delete process.env.LLM_TIMEOUT_MS;
    else process.env.LLM_TIMEOUT_MS = saved.LLM_TIMEOUT_MS;
    if (saved.RUNTIME_CONFIG_PATH === undefined) delete process.env.RUNTIME_CONFIG_PATH;
    else process.env.RUNTIME_CONFIG_PATH = saved.RUNTIME_CONFIG_PATH;
    if (saved.KB_VECTOR_ENABLED === undefined) delete process.env.KB_VECTOR_ENABLED;
    else process.env.KB_VECTOR_ENABLED = saved.KB_VECTOR_ENABLED;
  }
}

test('env.ts 默认 LLM_TIMEOUT_MS 升级为 25000ms，且 buildRagSystemPrompt 区分首轮与续问称呼', () => {
  const cfg = makeIsolatedConfig('llm');
  assert.equal(cfg.ai.timeoutMs, 25000);

  const firstTurnPrompt = buildRagSystemPrompt(cfg.ai.systemPrompt, '打印处方怎么设置', '[资料1] 打印设置', {
    isFollowUp: false,
    inlineVerify: true,
  });
  assert.match(firstTurnPrompt, /首轮对话/);
  assert.match(firstTurnPrompt, new RegExp(VERIFY_JSON_DELIMITER));

  const followUpPrompt = buildRagSystemPrompt(cfg.ai.systemPrompt, '那怎么改纸张', '[资料1] 打印设置', {
    isFollowUp: true,
  });
  assert.match(followUpPrompt, /严禁再以“老师您好”开头/);
});

test('sanitizeReplyForQiyu：剥离 Markdown、首轮保留称呼、多轮去重复“老师您好”、同会话去重视频链接', () => {
  const videoUrl = 'https://weixin.qq.com/sph/abc123XYZ';
  const newDocUrl = 'https://gpyzh.yuque.com/org/doc/fresh';
  const raw = [
    '### 操作说明',
    '老师您好，**可以部分退费的**，进入 __收费单__ 查看 [操作教程](https://gpyzh.yuque.com/org/doc/fresh) 即可。',
    `操作视频参考：${videoUrl}`,
    `操作文档参考：${newDocUrl}`,
  ].join('\n');

  // 首轮：保留“老师您好”，剥离 Markdown，未发过的链接保留
  const firstTurn = sanitizeReplyForQiyu(raw, { isFollowUp: false, recentSentUrls: [] });
  assert.doesNotMatch(firstTurn, /\*\*|__|###|\[操作教程\]/);
  assert.match(firstTurn, /老师您好，可以部分退费的/);
  assert.match(firstTurn, /操作视频参考：https:\/\/weixin\.qq\.com\/sph\/abc123XYZ/);
  assert.match(firstTurn, /操作教程：https:\/\/gpyzh\.yuque\.com\/org\/doc\/fresh/);

  // 续问轮：剥离句首“老师您好”，且同会话已发过的 videoUrl 被自动去重剔除，新链接保留
  const followTurn = sanitizeReplyForQiyu(
    `老师您好，**不用重新建档**，直接在采购入库选择该药品即可。\n操作视频参考：${videoUrl}\n操作文档参考：${newDocUrl}`,
    { isFollowUp: true, recentSentUrls: [videoUrl] },
  );
  assert.doesNotMatch(followTurn, /^老师您好/);
  assert.match(followTurn, /^不用重新建档/);
  assert.ok(!followTurn.includes(videoUrl), '同会话已发过的视频链接应被自动去重');
  assert.ok(followTurn.includes(newDocUrl), '未发过的新文档链接应保留');
});

test('parseVerifiedReplyOutput：支持自然文本 + ---VERIFY_JSON--- 与旧版纯 JSON 双格式，且标点归一化匹配引证', () => {
  const sources = ['进入【管理】-【打印设置】，选择处方笺纸张规格后保存即可。'];

  // 1. 新版“自然分段正文 + ---VERIFY_JSON--- + 精简引证 JSON”（含半角逗号差异）
  const delimited = [
    '老师您好，可以按这 2 步调整处方笺纸张：',
    '1. 打开【管理】里的「打印设置」；',
    '2. 选中对应处方笺纸张规格后保存即可。',
    VERIFY_JSON_DELIMITER,
    '{"handoff":false,"source":1,"quote":"进入管理-打印设置,选择处方笺纸张规格后保存"}',
  ].join('\n');
  const parsedNew = parseVerifiedReplyOutput(delimited, sources);
  assert.equal(parsedNew.verifiedSource, 0);
  assert.match(parsedNew.replyText, /1\. 打开【管理】里的「打印设置」/);
  assert.ok(!parsedNew.replyText.includes(VERIFY_JSON_DELIMITER));

  // 2. 新版 handoff=true
  const parsedHandoff = parseVerifiedReplyOutput(
    `暂无法核实\n${VERIFY_JSON_DELIMITER}\n{"handoff":true}`,
    sources,
  );
  assert.equal(parsedHandoff.replyText, HANDOFF_MARKER);

  // 3. 兼容旧版纯 JSON
  const legacyJson = JSON.stringify({
    handoff: false,
    reply: '在管理-打印设置选择纸张规格并保存即可。',
    source: 1,
    quote: '选择处方笺纸张规格后保存',
  });
  const parsedLegacy = parseVerifiedReplyOutput(legacyJson, sources);
  assert.equal(parsedLegacy.verifiedSource, 0);
  assert.match(parsedLegacy.replyText, /选择纸张规格并保存/);

  // 4. 元数据损坏时保留正文并安全降级 verifiedSource=undefined
  const brokenMeta = `在打印设置里选纸张保存即可。\n${VERIFY_JSON_DELIMITER}\n{broken`;
  const parsedBroken = parseVerifiedReplyOutput(brokenMeta, sources);
  assert.equal(parsedBroken.verifiedSource, undefined);
  assert.equal(parsedBroken.replyText, '在打印设置里选纸张保存即可。');
});

test('answerCheck.ts：剥离菜单/按钮尾部泛词避免误杀，并归一化 quote 标点，但依然拦截虚构菜单', () => {
  const sources = ['进入库存下的采购入库，打开对应单据点击修改并保存。'];
  assert.equal(
    checkAnswer('请打开【库存管理 → 采购入库页面】，点击「修改按钮」后保存。', sources, []),
    undefined,
    '剥离尾部泛词后「修改按钮」「采购入库页面」「库存管理」均应放行',
  );
  assert.equal(
    checkAnswer('请打开【系统高级诊断工具】操作。', sources, []),
    '菜单或按钮缺少资料依据',
    '资料中完全不存在的虚构菜单仍必须拦截',
  );
  assert.equal(
    reviewResponse(
      JSON.stringify({ ok: true, source: 1, quote: '进入库存下的采购入库,打开对应单据点击修改' }),
      sources,
    ).ok,
    true,
    '中英文逗号差异不应导致 quote 核验假拒',
  );
  assert.equal(
    reviewResponse(
      JSON.stringify({ ok: true, source: '1', quote: '…进入库存下的采购入库，打开对应单据点击修改…' }),
      sources,
    ).ok,
    true,
    '字符串序号与首尾截断省略号不应导致内联引证假阴性抖动',
  );
  assert.equal(
    reviewResponse(
      JSON.stringify({ ok: true, source: 1, quote: '进入库存下的采购入库…直接删除重录' }),
      sources,
    ).ok,
    false,
    '中间带省略号的跨段拼接引文仍必须严格拒绝',
  );

  // 否定风险提醒（不可撤销 / 没法撤销 / 没办法撤销 / 不能删除）应放行，正向无依据建议（点击撤销按钮）仍严格拦截
  const lossSources = ['进入库存管理选择报损出库，填好报损数量提交后仅扣减本次报损数量，不影响剩余库存正常销售。'];
  assert.equal(
    checkAnswer('不会影响剩余库存正常销售，不过报损后不可撤销、提交后没法撤销，也不要误点其他批次。', lossSources, []),
    undefined,
    '合规风险提醒“报损后不可撤销 / 没法撤销”不应被误杀',
  );
  assert.equal(
    checkAnswer('如果填错了可以点击撤销按钮重新提交。', lossSources, []),
    '操作缺少正式资料依据：撤销',
    '资料无依据的正向建议“点击撤销按钮”仍必须严格拦截',
  );
});

test('AiReplyGenerator 云端参数升级 + generateNaturalClarification 与 polishMultiQuestionReply 正常与降级路径', async (t) => {
  const capturedPayloads: Array<{
    model: string;
    temperature: number;
    max_tokens?: number;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  let responsePlan: Array<{ status?: number; content: string }> = [];
  let idx = 0;

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    capturedPayloads.push(JSON.parse(body));
    const next = responsePlan[idx++] ?? { status: 200, content: '' };
    res.writeHead(next.status ?? 200, { 'content-type': 'application/json' });
    if ((next.status ?? 200) >= 400) {
      res.end(JSON.stringify({ error: { message: 'mock upstream fail' } }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: next.content } }] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const cfg = makeIsolatedConfig('llm');
  const gen = new AiReplyGenerator({
    ...cfg.ai,
    mode: 'llm',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'local-ci-key',
    model: 'qwen3.8-max',
    verifyModel: 'qwen3.8-flash',
    routerModel: 'qwen3.8-flash',
    timeoutMs: 3000,
  });

  const followHistory: ChatMessage[] = [
    { role: 'user', content: '处方打印不出来', timestamp: 1000 },
    { role: 'assistant', content: '老师您好，请问其他文档能正常打印吗？', timestamp: 2000 },
  ];

  responsePlan = [
    // 1. generateVerifiedReply 正常返回 ---VERIFY_JSON--- 格式
    {
      content:
        '老师您好，**可以这样处理**：先去打印设置里勾选默认打印机并保存。\n' +
        VERIFY_JSON_DELIMITER +
        '\n{"handoff":false,"source":1,"quote":"进入打印设置勾选默认打印机并保存"}',
    },
    // 2. generateNaturalClarification 正常返回自然口语追问
    { content: '老师您好，那您点打印的时候，电脑上有弹出打印预览画面吗？' },
    // 3. generateNaturalClarification 遇 500 错误平滑降级
    { status: 500, content: '' },
    // 4. polishMultiQuestionReply 正常保留链接并自然整合
    {
      content:
        '两个问题我一起跟您说下：打印纸张在打印设置里切换保存即可；新到货请走采购入库录入数量，视频可参考 https://weixin.qq.com/sph/demo123 。',
    },
    // 5. polishMultiQuestionReply 丢失原始 URL 时自动降级回 fallbackText
    { content: '两个问题分别去打印设置和采购入库操作就行啦。' },
  ];

  // 1. 验证主生成默认 temperature=0（确定性输出防抖动）、max_tokens=550，且续问自动剥离“老师您好”和 Markdown **
  const verified = await gen.generateVerifiedReply({
    sessionId: 's1',
    uid: 'u1',
    userText: '其他文档都能打',
    history: followHistory,
    knowledgeContext: '[资料1] 进入打印设置勾选默认打印机并保存。',
    sources: ['进入打印设置勾选默认打印机并保存。'],
  });
  assert.equal(verified.verifiedSource, 0);
  assert.doesNotMatch(verified.replyText, /^老师您好|\*\*/);
  assert.equal(capturedPayloads[0].model, 'qwen3.8-max');
  assert.equal(capturedPayloads[0].temperature, 0);
  assert.equal(capturedPayloads[0].max_tokens, 550);

  // 2. generateNaturalClarification 走 routerModelName (qwen3.8-flash) 并去重续问称呼
  const naturalAsk = await gen.generateNaturalClarification({
    userText: '其他文档可以打印',
    history: followHistory,
    clarifyGoal: '确认点击打印后能否看到打印预览',
    fallbackText: '老师您好，请问能看到打印预览吗？',
  });
  assert.equal(capturedPayloads[1].model, 'qwen3.8-flash');
  assert.doesNotMatch(naturalAsk, /^老师您好/);
  assert.match(naturalAsk, /打印预览/);

  // 3. generateNaturalClarification 上游 500 降级回 fallbackText（并去掉续问“老师您好”）
  const fallbackAsk = await gen.generateNaturalClarification({
    userText: '其他文档可以打印',
    history: followHistory,
    clarifyGoal: '确认预览',
    fallbackText: '老师您好，请问能看到打印预览吗？',
  });
  assert.equal(fallbackAsk, '请问能看到打印预览吗？');

  // 4. polishMultiQuestionReply 正常合并保留链接
  const polishedMulti = await gen.polishMultiQuestionReply({
    userText: '打印纸张怎么设，另外新到货怎么入库',
    sections: [
      { label: '打印设置', replyText: '在打印设置切换纸张并保存。' },
      { label: '采购入库', replyText: '新到货走采购入库录入，参考 https://weixin.qq.com/sph/demo123' },
    ],
    history: [],
    fallbackText: '1、【打印设置】在打印设置切换纸张并保存。\n2、【采购入库】新到货走采购入库录入，参考 https://weixin.qq.com/sph/demo123',
  });
  assert.equal(capturedPayloads[3].model, 'qwen3.8-flash');
  assert.match(polishedMulti, /https:\/\/weixin\.qq\.com\/sph\/demo123/);
  assert.doesNotMatch(polishedMulti, /1、【打印设置】/);

  // 5. polishMultiQuestionReply 丢链接时硬降级回 fallbackText
  const fallbackMulti = await gen.polishMultiQuestionReply({
    userText: '打印纸张怎么设，另外新到货怎么入库',
    sections: [
      { label: '打印设置', replyText: '在打印设置切换纸张并保存。' },
      { label: '采购入库', replyText: '新到货走采购入库录入，参考 https://weixin.qq.com/sph/demo123' },
    ],
    history: [],
    fallbackText: '原始保底多题回复 https://weixin.qq.com/sph/demo123',
  });
  assert.equal(fallbackMulti, '原始保底多题回复 https://weixin.qq.com/sph/demo123');
});

test('ReplyOrchestrator：简短确认/道谢不附视频，且同会话已发过的视频链接不重复轰炸', async () => {
  const videoUrl = 'https://weixin.qq.com/sph/repeat999';
  const hits: KnowledgeHit[] = [
    {
      item: {
        id: 'print-guide',
        source: 'Playbook(打印设置)',
        isFaq: false,
        question: '处方笺打印纸张规格怎么设置',
        content: `进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。教学视频：${videoUrl}`,
      },
      score: 0.92,
    },
  ];

  // 1. 简短确认/道谢句（如“好，我知道了”“谢谢”）严禁附带伴随视频/图片
  assert.equal(isBriefAckOrThanks('好，我知道了'), true);
  assert.equal(isBriefAckOrThanks('谢谢老师~'), true);
  assert.equal(isBriefAckOrThanks('那打印纸张怎么改？'), false);
  const ackMedia = pickCompanionMedia({
    userText: '好，我知道了',
    replyText: '好的，有需要随时跟我说。',
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 3,
    hasExistingImages: false,
  });
  assert.deepEqual(ackMedia, {});

  // 2. 编排器端到端：第 1 轮附带视频链接；第 2 轮同会话续问不再重复附带同一链接，且自动去除重复“老师您好”和 Markdown **
  const cfg = makeIsolatedConfig('llm');
  cfg.ai.inlineVerify = false;
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([hits[0].item]);
  const bot = new ReplyOrchestrator({
    config: cfg,
    store,
    kbRetriever: kb,
    replyGenerator: {
      async generateReply() {
        return '老师您好，进入 **打印设置** 选择处方笺纸张规格后保存即可。';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  const turn1 = await bot.decide({
    sessionId: 'sess-dedup-url',
    uid: 'u-1',
    userText: '处方笺打印纸张规格怎么设置',
  });
  assert.equal(turn1.action, 'reply');
  assert.match(turn1.replyText, /^老师您好/);
  assert.doesNotMatch(turn1.replyText, /\*\*/);
  assert.ok(turn1.replyText.includes(videoUrl), '首轮应附带教学视频链接');
  bot.recordExchange('sess-dedup-url', '处方笺打印纸张规格怎么设置', turn1.replyText);

  const turn2 = await bot.decide({
    sessionId: 'sess-dedup-url',
    uid: 'u-1',
    userText: '那处方笺打印纸张规格保存后立刻生效吗',
  });
  assert.equal(turn2.action, 'reply');
  assert.doesNotMatch(turn2.replyText, /^老师您好/, '第 2 轮续问应自动剥离重复的“老师您好”');
  assert.doesNotMatch(turn2.replyText, /\*\*/);
  assert.ok(!turn2.replyText.includes(videoUrl), '同会话已发过的视频链接第 2 轮绝不能重复附带');
});

test('Wave 4.2：Q42 T2 已收费改金额护栏 + 内部资料腔拦截 + Q08/Q16 解释复述语境放行', () => {
  const sources = ['进入收费页面对原单点退费，再点重新收费退回待收状态后进行整单议价。'];
  // Q42 T2：已收完费直接让点收费做整单议价（未交代先退费重收）必须拦截
  assert.equal(
    checkAnswer(
      '在收费页面点击蓝色收费按钮做整单议价即可修改金额。',
      sources,
      [],
      '我已经收完费了，怎么修改金额呢？',
    ),
    '已收完费的单据不能直接点收费议价，需先退费再重新收费',
  );
  // 正确交代先退费再重新收费后整单议价 -> 放行
  assert.equal(
    checkAnswer(
      '已收完费无法直接改价，请先在收费页面操作退费，再点重新收费退回待收状态后使用整单议价。',
      sources,
      [],
      '我已经收完费了，怎么修改金额呢？',
    ),
    undefined,
  );
  // 内部资料腔拦截与清洗
  assert.equal(
    checkAnswer('目前资料里支持的是在收费页面操作退费。', sources, []),
    '回复为空或包含内部标记',
  );
  const cleanedInternal = sanitizeReplyForQiyu('目前资料里支持的是先退费再重新收费。');
  assert.equal(cleanedInternal, '先退费再重新收费。');

  // Q08/Q16 非动作解释/复述语境放行，正向无依据写操作仍严拦
  const stockSources = ['可在库存信息里查看该药品当前库存明细与批次记录。'];
  assert.equal(
    checkAnswer('这里只是库存显示为0，并不是清空档案；您之前盘点一盒后库存同步更新了，之前操作过退货也会扣减数量。', stockSources, []),
    undefined,
    '解释现象与复述客户已做动作不应误杀',
  );
  assert.equal(
    checkAnswer('请去清空档案或者直接做临时盘点把数量改回来。', stockSources, []),
    '操作缺少正式资料依据：盘点',
  );
});

test('Wave 4.2：guard.ts 放行外置处方搜不到药(Q07)与系统退药退款(Q33)，且 blind-083 远程代办直转', () => {
  // Q07 & Q33 软件操作放行
  assert.equal(evaluateMessageGuard('外置处方搜不到阿莫西林这个药怎么处理').shouldHandoff, false);
  assert.equal(evaluateMessageGuard('药品退货退款怎么操作').shouldHandoff, false);
  // 临床用药与商务退款投诉依然严格拦截
  assert.equal(evaluateMessageGuard('小孩发烧开什么药怎么吃').shouldHandoff, true);
  assert.equal(evaluateMessageGuard('买软件不想用了要求退给我软件费退款').shouldHandoff, true);
  // blind-083 明确要求远程代办直接命中远程排期直转
  assert.equal(isRemoteSchedulingChatter('你远程帮我处理一下'), true);
  assert.equal(isRemoteSchedulingChatter('帮我远程弄下'), true);
});

test('Wave 4.2：正文内嵌重复 URL 去重(Q26 T2)、意图追问去称呼+首轮主旨(Q17 T1)、无图防幻觉(Q04 T2)与高置信短路 planSearch', async (t) => {
  // 1. 正文内嵌重复 URL 去重（Q26 T2）
  const repeatedUrl = 'https://gpyzh.yuque.com/org/doc/dup-guide';
  const dedupInline = sanitizeReplyForQiyu(
    `先核对码上放心绑定步骤（具体流程请参考：${repeatedUrl}），核对完再导入发货单。`,
    { isFollowUp: true, recentSentUrls: [repeatedUrl] },
  );
  assert.ok(!dedupInline.includes(repeatedUrl), '正文内嵌重复 URL 必须被去重');
  assert.doesNotMatch(dedupInline, /具体流程请参考|（）/);

  // 2. 云端 generateClarification（Q17 T1）与 generateNaturalClarification 无图防幻觉（Q04 T2）
  const captured: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  let idx = 0;
  const mockOutputs = [
    JSON.stringify({ action: 'clarify', question: '老师您好，请问您是要核对这批入库单的效期吗？' }),
    '不好意思，您发的截图我这边暂时没加载出来，麻烦重新发一下可以吗？',
  ];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: mockOutputs[idx++] ?? '{}' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const cfg = makeIsolatedConfig('llm');
  const gen = new AiReplyGenerator({
    ...cfg.ai,
    mode: 'llm',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'local-ci-key',
    model: 'qwen3.8-max',
    verifyModel: 'qwen3.8-flash',
    routerModel: 'qwen3.8-flash',
    timeoutMs: 3000,
  });

  const history: ChatMessage[] = [
    { role: 'user', content: '采购入库单有效期填错了怎么改', timestamp: 1000 },
    { role: 'assistant', content: '方便发一张入库单页面截图我帮您看下吗？', timestamp: 2000 },
  ];

  // Q17 T1：多轮纯图追问必须携带首轮客户主旨，且返回结果自动剥离重复“老师您好”
  const clar = await gen.generateClarification({
    userText: '',
    history,
    vision: { page: '采购入库', module: '库存管理', summary: '采购入库单页面' },
  });
  assert.equal(clar?.action, 'clarify');
  if (clar?.action === 'clarify') {
    assert.doesNotMatch(clar.question, /^老师您好/, '意图追问续问也必须去除重复“老师您好”');
  }
  assert.match(captured[0].messages[1].content, /首轮客户主旨：采购入库单有效期填错了怎么改/);

  // Q04 T2：本轮无图时模型若幻觉“截图没加载出来”，自动拦截并降级回 safeFallback
  const noImgClar = await gen.generateNaturalClarification({
    userText: '正面是这个状态',
    history,
    clarifyGoal: '确认单据当前显示的状态',
    hasImagesThisTurn: false,
    fallbackText: '方便告诉我单据当前具体显示什么状态吗？',
  });
  assert.equal(noImgClar, '方便告诉我单据当前具体显示什么状态吗？');
  assert.match(captured[1].messages[0].content, /客户本轮只发了文字、没有发送图片/);

  // 3. 高置信主检索命中（>=0.72）时跳过冗余 planSearch 往返，压降延迟
  let plannerCalls = 0;
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'high-conf-doc',
      source: 'Playbook(打印设置)',
      isFaq: false,
      question: '处方笺打印纸张规格怎么设置',
      content: '进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。',
    },
  ]);
  const fastCfg = makeIsolatedConfig('llm');
  fastCfg.ai.inlineVerify = false;
  const fastBot = new ReplyOrchestrator({
    config: fastCfg,
    store: new InMemorySessionStore(),
    kbRetriever: kb,
    replyGenerator: {
      async planSearch() {
        plannerCalls += 1;
        return { queries: ['处方笺打印纸张规格'] };
      },
      async generateReply() {
        return '老师您好，进入【管理】-【打印设置】选择处方笺纸张规格后保存即可。';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });
  const fastDecision = await fastBot.decide({
    sessionId: 'sess-fast-shortcircuit',
    uid: 'u-fast',
    userText: '处方笺打印纸张规格怎么设置',
  });
  assert.equal(fastDecision.action, 'reply');
  assert.equal(plannerCalls, 0, '主检索高置信命中时应短路跳过冗余 planSearch');
});
