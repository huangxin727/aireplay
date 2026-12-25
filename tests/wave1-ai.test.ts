import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/env.js';
import { detectUserRejectsAi, evaluateMessageGuard } from '../src/ai/guard.js';
import { checkAnswer } from '../src/ai/answerCheck.js';
import { formatImageSummary, parseVision, sanitizeVisionText, type VisionAnalysis } from '../src/ai/vision.js';
import {
  buildRagSystemPrompt,
  parseCatalogRouteOutput,
  supportsMultimodalModel,
  type ReplyGenerator,
} from '../src/ai/llm.js';
import { CLINIC_SYSTEM_MENU_MAP } from '../src/ai/clinicMenuMap.js';
import { GOLDEN_STYLE_EXAMPLES } from '../src/ai/fewShotExamples.js';
import {
  MAX_CLARIFICATION_ROUNDS,
  ReplyOrchestrator,
  USER_REJECT_AI_MUTE_MS,
} from '../src/ai/orchestrator.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { KnowledgeBaseRetriever, type KnowledgeHit } from '../src/kb/retriever.js';
import type { ReadOnlyLookupTool } from '../src/ai/readOnlyTools.js';

function createBaseConfig() {
  const cfg = loadConfig();
  cfg.ai.mode = 'llm';
  cfg.ai.inlineVerify = false;
  cfg.kb.enabled = true;
  cfg.kb.strictMode = true;
  cfg.kb.minScore = 0.28;
  cfg.kb.topK = 6;
  cfg.kb.catalogRoutingEnabled = false;
  cfg.vision.enabled = true;
  return cfg;
}

test('env.ts 加载全云端分层模型与检索/ASR 类型化配置', () => {
  const keys = [
    'LLM_MODEL',
    'LLM_VERIFY_MODEL',
    'LLM_ROUTER_MODEL',
    'LLM_INLINE_VERIFY',
    'VISION_MODEL',
    'ASR_MODEL',
    'KB_VECTOR_ENABLED',
    'KB_CATALOG_ROUTING_ENABLED',
    'KB_MIN_SCORE',
    'KB_TOP_K',
    'RPA_SEND_HANDOFF_MESSAGE',
    'LLM_SYSTEM_PROMPT',
    'RUNTIME_CONFIG_PATH',
  ] as const;
  const snapshot: Record<string, string | undefined> = {};
  for (const k of keys) snapshot[k] = process.env[k];

  try {
    process.env.RUNTIME_CONFIG_PATH = '';
    process.env.LLM_MODEL = 'qwen3.8-max';
    process.env.LLM_VERIFY_MODEL = 'qwen3.8-flash';
    process.env.LLM_ROUTER_MODEL = 'qwen3.8-flash';
    process.env.LLM_INLINE_VERIFY = 'true';
    process.env.VISION_MODEL = 'qwen3.8-max';
    process.env.ASR_MODEL = 'qwen-audio-3.0-asr-flash';
    process.env.KB_VECTOR_ENABLED = 'false';
    process.env.KB_CATALOG_ROUTING_ENABLED = 'true';
    process.env.KB_MIN_SCORE = '0.30';
    process.env.KB_TOP_K = '6';
    process.env.RPA_SEND_HANDOFF_MESSAGE = 'false';
    process.env.LLM_SYSTEM_PROMPT = '';

    const cfg = loadConfig();
    assert.equal(cfg.ai.model, 'qwen3.8-max');
    assert.equal(cfg.ai.verifyModel, 'qwen3.8-flash');
    assert.equal(cfg.ai.routerModel, 'qwen3.8-flash');
    assert.equal(cfg.ai.inlineVerify, true);
    assert.equal(cfg.vision.model, 'qwen3.8-max');
    assert.equal(cfg.asr.model, 'qwen-audio-3.0-asr-flash');
    assert.equal(cfg.kb.vectorEnabled, false);
    assert.equal(cfg.kb.catalogRoutingEnabled, true);
    assert.equal(cfg.kb.minScore, 0.3);
    assert.equal(cfg.kb.topK, 6);
    assert.equal(cfg.rpa.sendHandoffMessage, false);
    // 确认不再被旧版“1-2-3 纯文本步骤”系统提示词覆盖
    assert.doesNotMatch(cfg.ai.systemPrompt, /1-2-3 纯文本步骤/);
  } finally {
    for (const k of keys) {
      if (snapshot[k] === undefined) delete process.env[k];
      else process.env[k] = snapshot[k];
    }
  }
});

test('guard.ts 放行软件处方/打印/用法用量配置，严拦真实医疗用药，精准识别客户排斥 AI', () => {
  const allowed = [
    '处方打印怎么调字体',
    '处方模板在哪修改',
    '处方电子签名怎么设置',
    '打印处方不显示用法用量怎么办',
    '用法用量在处方模板里怎么设置',
    '修改处方模板的用法用量字段',
  ];
  for (const text of allowed) {
    assert.equal(evaluateMessageGuard(text).shouldHandoff, false, `应放行软件操作提问: ${text}`);
  }

  const blocked = [
    '处方怎么开',
    '打印处方，这个药一天吃几片',
    '阿莫西林小孩一次用多少剂量',
    '发烧推荐什么药效果好',
    '头孢和布洛芬有没有禁忌或副作用',
    '投诉你们软件不好用',
  ];
  for (const text of blocked) {
    assert.equal(evaluateMessageGuard(text).shouldHandoff, true, `应拦截高风险提问: ${text}`);
  }

  const rejectCases = [
    '不要AI',
    '删掉AI',
    '删除AI吧',
    '宇宇AI太烦了',
    '这个AI能不能不要 啰嗦',
    '闭嘴',
    '别让机器人回复了',
    '转真人来跟我说',
  ];
  for (const text of rejectCases) {
    assert.equal(detectUserRejectsAi(text), true, `应识别排斥 AI: ${text}`);
  }

  const nonRejectCases = [
    '问诊里的AI助手怎么用？',
    '处方打印怎么设置页边距',
    '采购入库单怎么修改有效期',
  ];
  for (const text of nonRejectCases) {
    assert.equal(detectUserRejectsAi(text), false, `不应误判为排斥 AI: ${text}`);
  }
});

test('answerCheck.ts 分层校验：放行只读/基础排查词，严拦无依据的破坏性写操作', () => {
  const sources = ['进入打印设置选择纸张规格后点击保存即可打印。'];

  // 释放安全只读/基础排查建议词
  assert.equal(checkAnswer('老师您好，建议先看下打印预览，若无反应可重启软件或右键刷新试试~', sources, []), undefined);
  assert.equal(checkAnswer('老师您好，可以双击打开打印设置核对纸张规格后保存。', sources, []), undefined);

  // 严格拦截无正式资料依据的破坏性/资金写操作
  for (const dangerous of [
    '老师您好，请直接删除这条记录。',
    '老师您好，请先做一次临时盘点调整库存。',
    '老师您好，请先作废原单再退费。',
    '老师您好，请点击解绑后重新收费。',
    '老师您好，请清空数据并重置系统。',
    '老师您好，请先卸载客户端再重装。',
  ]) {
    assert.ok(checkAnswer(dangerous, sources, []), `应拦截无依据写操作: ${dangerous}`);
  }

  // 否定/劝阻语境下的写操作词不误杀
  assert.equal(checkAnswer('老师您好，新到货请不要用临时盘点，按采购入库录入即可。', ['按采购入库录入'], []), undefined);
});

test('vision.ts 开放式结构化字段提取与精准脱敏（保留 20 位追溯码，遮盖隐私）', () => {
  const rawJson = JSON.stringify({
    page: '药品拆零设置',
    pageTitle: '库存管理 > 药品拆零与包装换算',
    terminal: '电脑',
    module: '库存管理',
    state: '编辑中',
    visibleActions: ['保存', '取消'],
    popupErrorText: '追溯码 81234567890123456789 不存在，错误码 ERR_500123，请联系 13800138000',
    disabledOrMissingControls: ['修改按钮(灰色)', '批量审核'],
    formAnomaly: '拆零换算比例标红未填写',
    errorText: '追溯码 81234567890123456789 异常，患者：张三，身份证 11010119900101123X',
    issueType: 'user_operation',
    summary: '药品拆零页保存时提示追溯码 81234567890123456789 异常',
    reason: '缺少拆零换算比例且追溯码未入库',
  });

  const parsed = parseVision(rawJson, 1);
  // 原有受控白名单字段向下兼容
  assert.equal(parsed.page, '未知');
  assert.equal(parsed.terminal, '电脑');
  // 开放式字段完整保留
  assert.equal(parsed.pageTitle, '库存管理 > 药品拆零与包装换算');
  assert.deepEqual(parsed.disabledOrMissingControls, ['修改按钮(灰色)', '批量审核']);
  assert.equal(parsed.formAnomaly, '拆零换算比例标红未填写');

  // 20 位追溯码与错误码完整保留
  assert.ok(parsed.popupErrorText?.includes('81234567890123456789'));
  assert.ok(parsed.popupErrorText?.includes('ERR_500123'));
  assert.ok(parsed.errorText.includes('81234567890123456789'));

  // 手机号、身份证号、患者姓名被精准遮盖
  assert.ok(!parsed.popupErrorText?.includes('13800138000'));
  assert.ok(!parsed.errorText.includes('11010119900101123X'));
  assert.ok(!parsed.errorText.includes('张三'));

  const summary = formatImageSummary(parsed);
  assert.ok(summary.includes('库存管理 > 药品拆零与包装换算'));
  assert.ok(summary.includes('修改按钮(灰色)'));
  assert.ok(summary.includes('拆零换算比例标红未填写'));
  assert.ok(summary.includes('81234567890123456789'));

  // 独立验证 sanitizeVisionText 对 20 位追溯码与 15/18 位身份证的边界
  const sanitized = sanitizeVisionText('单号 82026122400012345678 手机 13912345678 邮箱 a@b.com');
  assert.ok(sanitized.includes('82026122400012345678'));
  assert.ok(!sanitized.includes('13912345678'));
  assert.ok(!sanitized.includes('a@b.com'));
});

test('llm.ts RAG 系统提示词注入菜单地图与范例，目录路由解析健壮，多模态模型判断准确', () => {
  const ragPrompt = buildRagSystemPrompt('基础人设', '打印处方怎么设置', '[资料1] 在管理-打印设置中配置');
  assert.ok(ragPrompt.includes(CLINIC_SYSTEM_MENU_MAP), '普通 RAG 路径必须注入 CLINIC_SYSTEM_MENU_MAP');
  assert.ok(ragPrompt.includes(GOLDEN_STYLE_EXAMPLES), '普通 RAG 路径必须注入 GOLDEN_STYLE_EXAMPLES');

  // 目录直选 JSON 解析与降级
  assert.deepEqual(parseCatalogRouteOutput('{"ids":["doc-1","doc-2","doc-1","doc-3"]}', 2), ['doc-1', 'doc-2']);
  assert.deepEqual(parseCatalogRouteOutput('```json\n{"ids": ["a", "b"]}\n```', 6), ['a', 'b']);
  assert.deepEqual(parseCatalogRouteOutput('不是JSON', 6), []);
  assert.deepEqual(parseCatalogRouteOutput('{"ids": "invalid"}', 6), []);

  // 多模态主力模型识别
  assert.equal(supportsMultimodalModel('qwen3.8-max'), true);
  assert.equal(supportsMultimodalModel('qwen4-max'), true);
  assert.equal(supportsMultimodalModel('qwen3.7-plus'), true);
  assert.equal(supportsMultimodalModel('glm-5.4'), true);
  assert.equal(supportsMultimodalModel('deepseek-chat'), false);
});

test('orchestrator.ts：排斥 AI 0延迟静默转人工 + 3轮追问 + 目录直选路由 + 提前触发只读查表 + 截图透传', async () => {
  assert.equal(MAX_CLARIFICATION_ROUNDS, 3);

  // 1. 客户排斥 AI -> 0 延迟静默转人工 + 24h 静音冷却 + 结构化 handoffTicket
  {
    const config = createBaseConfig();
    const store = new InMemorySessionStore();
    const bot = new ReplyOrchestrator({
      config,
      store,
      replyGenerator: {
        async generateReply() {
          throw new Error('命中排斥 AI 不应调用大模型');
        },
      },
    });
    const d = await bot.decide({ sessionId: 'rej-1', uid: 'u1', userText: '这个AI能不能不要，太烦了' });
    assert.equal(d.action, 'handoff');
    if (d.action === 'handoff') {
      assert.equal(d.silentHandoff, true);
      assert.equal(d.replyText, '');
      assert.equal(d.muteDurationMs, USER_REJECT_AI_MUTE_MS);
      assert.ok(d.handoffTicket?.reason.includes('排斥AI'));
    }
  }

  // 2. 放宽追问上限至 3 轮（允许第 2 轮继续追问不同槽位，超过 3 轮才熔断）
  {
    const config = createBaseConfig();
    const store = new InMemorySessionStore();
    const kb = new KnowledgeBaseRetriever([
      { id: 'k1', source: 'doc', isFaq: false, question: '测试文档', content: '测试内容' },
    ]);
    let planRound = 0;
    const missingOrder = ['terminal', 'page', 'error', 'document'] as const;
    const bot = new ReplyOrchestrator({
      config,
      store,
      kbRetriever: kb,
      replyGenerator: {
        async generateReply() {
          return '[NEED_HANDOFF]';
        },
        async planSearch() {
          const missing = missingOrder[Math.min(planRound++, missingOrder.length - 1)];
          return { queries: [], missing, question: `请补充条件(${missing})` };
        },
      },
    });

    // 第 1 轮追问
    const r1 = await bot.decide({ sessionId: 'c3', uid: 'u1', userText: '我这边开单按钮点不了是怎么回事呀' });
    assert.equal(r1.action, 'reply');
    if (r1.action !== 'reply') return;
    assert.equal(r1.source, 'clarify');
    bot.recordExchange('c3', '我这边开单按钮点不了是怎么回事呀', r1.replyText, undefined, false, undefined, {
      clarification: true,
      askedSlot: r1.askedSlot,
    });
    assert.equal(store.getClarificationCount('c3'), 1);

    // 第 2 轮追问不同槽位（旧版 asked=1 会在这里直接熔断 handoff，新版应继续追问）
    const r2 = await bot.decide({ sessionId: 'c3', uid: 'u1', userText: '我在电脑客户端操作的' });
    assert.equal(r2.action, 'reply');
    if (r2.action !== 'reply') return;
    assert.equal(r2.source, 'clarify');
    bot.recordExchange('c3', '我在电脑客户端操作的', r2.replyText, undefined, false, undefined, {
      clarification: true,
      askedSlot: r2.askedSlot,
    });
    assert.equal(store.getClarificationCount('c3'), 2);

    // 第 3 轮追问不同槽位
    const r3 = await bot.decide({ sessionId: 'c3', uid: 'u1', userText: '在工作台页面操作的' });
    assert.equal(r3.action, 'reply');
    if (r3.action !== 'reply') return;
    assert.equal(r3.source, 'clarify');
    bot.recordExchange('c3', '在工作台页面操作的', r3.replyText, undefined, false, undefined, {
      clarification: true,
      askedSlot: r3.askedSlot,
    });
    assert.equal(store.getClarificationCount('c3'), 3);

    // 第 4 轮已达到 MAX_CLARIFICATION_ROUNDS=3，熔断转人工并附带 handoffTicket
    const r4 = await bot.decide({ sessionId: 'c3', uid: 'u1', userText: '弹窗提示参数无效' });
    assert.equal(r4.action, 'handoff');
    if (r4.action === 'handoff') {
      assert.ok(dHasTicket(r4.handoffTicket));
    }
  }

  // 3. 云端目录直选路由 + 提前并行触发只读查表 + 截图透传给主模型
  {
    const config = createBaseConfig();
    config.kb.catalogRoutingEnabled = true;
    const store = new InMemorySessionStore();
    const baseKb = new KnowledgeBaseRetriever([
      {
        id: 'manual-99',
        source: '光谱云诊操作手册 > 收费挂单',
        isFaq: false,
        question: '收费挂单怎么操作',
        content: '收费挂单操作说明：在收费页面点击挂单按钮即可暂存未结算单据。',
      },
      {
        id: 'noise-1',
        source: '光谱云诊操作手册 > 通用说明',
        isFaq: false,
        question: '苹果手机端打印边界说明',
        content: '苹果手机端打印说明：通用打印设置介绍。',
      },
    ]);

    // 模拟 kb-architect 约定的无耦合目录接口
    const catalogKb = Object.assign(baseKb, {
      buildCatalogSummary() {
        return '[manual-99] 收费 | 收费挂单怎么操作 | 挂单 暂存';
      },
      mergeRoutedHits(baseHits: KnowledgeHit[], routedIds: string[], topK: number): KnowledgeHit[] {
        const routed: KnowledgeHit[] = [];
        for (const id of routedIds) {
          if (id === 'manual-99') {
            routed.push({
              item: {
                id: 'manual-99',
                source: '光谱云诊操作手册 > 收费挂单',
                isFaq: false,
                question: '收费挂单怎么操作',
                content: '收费挂单操作说明：在收费页面点击挂单按钮即可暂存未结算单据。',
              },
              score: 0.82,
            });
          }
        }
        return [...routed, ...baseHits].slice(0, topK);
      },
    });

    const lookupTool: ReadOnlyLookupTool = {
      id: 'boundary-table',
      description: '产品能力是非边界表',
      matches: (text) => /挂单|苹果.*打印/.test(text),
      async lookup() {
        return {
          source: '产品能力是非边界表',
          title: '收费挂单与暂存说明',
          content: '系统支持在收费页面点击挂单暂存单据，后续可在收费看板恢复结算。',
        };
      },
    };

    let receivedImages: string[] | undefined;
    let receivedContext = '';
    let routedCalled = false;
    const generator: ReplyGenerator = {
      async routeKnowledgeCatalog() {
        routedCalled = true;
        return ['manual-99'];
      },
      async generateReply(input) {
        receivedImages = input.imageDataUrls;
        receivedContext = input.knowledgeContext ?? '';
        return '老师您好，您可以在收费页面点击挂单暂存单据，之后在收费看板恢复结算哦~';
      },
    };

    const dummyVision: VisionAnalysis = {
      page: '收费单',
      pageTitle: '门诊收费',
      terminal: '电脑',
      module: '收费与药房',
      errorText: '',
      issueType: 'user_operation',
      summary: '门诊收费页面',
      reason: '操作咨询',
    };

    const bot = new ReplyOrchestrator({
      config,
      store,
      kbRetriever: catalogKb,
      lookupTools: [lookupTool],
      visionAnalyzer: { async analyze() { return dummyVision; } },
      replyGenerator: generator,
    });

    const res = await bot.decide({
      sessionId: 'route-1',
      uid: 'u1',
      userText: '患者先去拿钱还没付，这笔单子怎么先存着一会再收？',
      images: ['data:image/jpeg;base64,/9j/4AAQ'],
      expectedImages: 1,
    });
    assert.equal(res.action, 'reply');
    assert.equal(routedCalled, true, '应触发云端目录直选路由');
    assert.deepEqual(receivedImages, ['data:image/jpeg;base64,/9j/4AAQ'], '应向多模态主模型透传客户截图');
    assert.ok(receivedContext.includes('挂单'), '目录直选结果应进入知识上下文');

    // 验证即使主检索已有命中，lookupTools 也提前并行触发注入
    const res2 = await bot.decide({
      sessionId: 'lookup-parallel',
      uid: 'u2',
      userText: '苹果手机端打印边界说明',
    });
    assert.equal(res2.action, 'reply');
    assert.ok(receivedContext.includes('只读查询:产品能力是非边界表'), '主检索有命中时只读查表也应并行注入');
  }
});

function dHasTicket(t?: { customerQuery: string; reason: string }) {
  return Boolean(t && t.customerQuery && t.reason);
}
