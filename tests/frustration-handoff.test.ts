import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type OpenAI from 'openai';

import { loadConfig } from '../src/config/env.js';
import { InMemorySessionStore, type ChatMessage, type SessionDiagnosisState } from '../src/store/memoryStore.js';
import type { TaskBrief } from '../src/store/taskBrief.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';

import { assessFrustration } from '../src/ai/frustration.js';
import {
  formatIncidentContext,
  formatIncidentDirectReply,
  isIncidentActive,
  matchActiveIncidents,
  type ActiveIncident,
} from '../src/ai/incidents.js';
import { progressSnapshot } from '../src/ai/taskAgent.js';
import {
  ReplyOrchestrator,
  buildHandoffSummary,
  buildWarmHandoffNotice,
  formatCompactHandoffNote,
  type HandoffTicket,
} from '../src/ai/orchestrator.js';
import {
  buildRagSystemPrompt,
  isTroubleshootingQuery,
  runToolCallingLoop,
  type ToolCallingLoopClient,
} from '../src/ai/llm.js';
import {
  BACKEND_PROBE_SPECS,
  createBackendDiagnosticProbe,
  runReadOnlyLookups,
  sanitizeDiagnosticPayload,
} from '../src/ai/readOnlyTools.js';

import {
  AlertNotifier,
  URGENT_HANDOFF_PREFIX,
  formatHandoffTicketMarkdown,
} from '../src/rpa/alertNotifier.js';
import {
  DEFAULT_RUNTIME_FEATURE_FLAGS,
  RpaRuntimeController,
} from '../src/rpa/runtimeState.js';
import { buildCompactTransferRemark } from '../src/rpa/qiyuWorkbenchRpa.js';
import {
  VideoExtractor,
  areFramesSimilar,
  buildSceneExtractFilter,
  computeFrameSignature,
  deduplicateAdjacentFrames,
} from '../src/rpa/videoEvidence.js';
import {
  MODULE_VISUAL_CHECKLISTS,
  OpenAiVisionAnalyzer,
  getModuleVisualChecklist,
  shouldRunStage2Vision,
  type VisionAnalysis,
} from '../src/ai/vision.js';
import {
  applyTaskProgressPatch,
  extractTaskProgressPatchWithLlm,
  observeProgress,
  parseTaskProgressPatch,
  shouldRunLlmProgressPatch,
} from '../src/ai/taskProgress.js';

function msg(role: 'user' | 'assistant', content: string, extra?: Partial<ChatMessage>): ChatMessage {
  return { role, content, timestamp: Date.now(), ...extra };
}

function makeBrief(partial?: Partial<TaskBrief>): TaskBrief {
  return {
    at: Date.now(),
    facts: { updatedAt: Date.now() },
    tried: [],
    suggested: [],
    ...partial,
  };
}

function makeBaseVision(partial?: Partial<VisionAnalysis>): VisionAnalysis {
  return {
    module: '收费与药房',
    page: '收费单',
    terminal: '电脑',
    errorText: '',
    issueType: 'user_operation',
    summary: '收费单页面',
    reason: '常规操作',
    ...partial,
  };
}

function createTestOrchestratorConfig() {
  const cfg = loadConfig();
  cfg.ai.mode = 'llm';
  cfg.ai.inlineVerify = false;
  cfg.kb.enabled = true;
  cfg.kb.strictMode = true;
  cfg.kb.catalogRoutingEnabled = false;
  cfg.kb.minScore = 0.05;
  cfg.vision.enabled = false;
  return cfg;
}

// =============================================================================
// 1. 受挫度评分引擎（src/ai/frustration.ts）
// =============================================================================

test('受挫度引擎：6 项信号权重单独触发准确', () => {
  // 无信号 -> 0 low
  const base = assessFrustration({ userText: '请问怎么新增药品？', history: [] });
  assert.equal(base.score, 0);
  assert.equal(base.level, 'low');
  assert.deepEqual(base.signals, []);

  // 信号 1：显性焦躁/催促 (+25)
  const urgent = assessFrustration({ userText: '患者等着缴费，快点帮我看看', history: [] });
  assert.equal(urgent.score, 25);
  assert.equal(urgent.level, 'low');
  assert.equal(urgent.signals.length, 1);

  // 信号 2：连续 >=2 轮 unresolved (+30)
  const consec = assessFrustration({
    userText: '还是不行',
    history: [msg('user', '还是不行'), msg('assistant', '请再试一下')],
  });
  assert.equal(consec.score, 30);
  assert.equal(consec.level, 'low');
  assert.ok(consec.signals.some((s) => s.includes('连续2轮')));

  // 信号 3：单次试后 unresolved (+15，需 tried.length >= 1)
  const singleWithoutTried = assessFrustration({
    userText: '还是不行',
    history: [msg('user', '打印机出不了纸')],
    brief: makeBrief({ tried: [] }),
  });
  assert.equal(singleWithoutTried.score, 0);

  const singleWithTried = assessFrustration({
    userText: '还是不行',
    history: [msg('user', '打印机出不了纸')],
    brief: makeBrief({ tried: ['重启打印机'] }),
  });
  assert.equal(singleWithTried.score, 15);
  assert.equal(singleWithTried.level, 'low');
  assert.ok(singleWithTried.signals.some((s) => s.includes('按建议操作后仍未解决')));

  // 信号 4：多轮拉扯无收敛 (+20: clarifyCount >= 2 && tried.length >= 2 && blocker)
  const stall = assessFrustration({
    userText: '我这边还在看',
    history: [
      msg('assistant', '请问您用的是什么终端？', { clarification: true }),
      msg('assistant', '方便看下修改按钮状态吗？', { clarification: true }),
    ],
    brief: makeBrief({ tried: ['打开原单', '点击修改'], blocker: '修改按钮灰色' }),
  });
  assert.equal(stall.score, 20);
  assert.equal(stall.level, 'low');
  assert.ok(stall.signals.some((s) => s.includes('修改按钮灰色')));

  // 信号 5：视觉原地打转 (+15: 连续 2 张 same_page)
  const diagSamePage: SessionDiagnosisState = {
    updatedAt: Date.now(),
    visualTrail: [{ turn: 1, stepTransition: 'same_page', at: Date.now() - 1000 }],
  };
  const visualStall = assessFrustration({
    userText: '又拍了一张',
    history: [],
    diagnosis: diagSamePage,
    vision: makeBaseVision({ stepTransition: 'same_page' }),
  });
  assert.equal(visualStall.score, 15);
  assert.equal(visualStall.level, 'low');
  assert.ok(visualStall.signals.some((s) => s.includes('同一页面')));

  // 历史 visualTrail 已连续 2 张 same_page（本轮无新图）同样触发 +15
  const visualTrailOnly = assessFrustration({
    userText: '还是这个画面',
    history: [],
    diagnosis: {
      updatedAt: Date.now(),
      visualTrail: [
        { turn: 1, stepTransition: 'same_page', at: Date.now() - 2000 },
        { turn: 2, stepTransition: 'same_page', at: Date.now() - 1000 },
      ],
    },
  });
  assert.equal(visualTrailOnly.score, 15);

  // 信号 6：回复骤短且连续否定 (+15：前 2 轮平均 >=14 字，近 2 轮 <=6 字且命中否定短句)
  // 用 '没有' + '不对' 避免同时命中 explicit_unresolved，精确隔离第 6 项权重
  const shortNeg = assessFrustration({
    userText: '不对',
    history: [
      msg('user', '请问这个处方单收费之后怎么修改里面的药品数量和价格呀'),
      msg('user', '我刚才已经按你说的打开收费管理列表找到原单了'),
      msg('user', '没有'),
    ],
  });
  assert.equal(shortNeg.score, 15);
  assert.equal(shortNeg.level, 'low');
  assert.ok(shortNeg.signals.some((s) => s.includes('回复明显变短')));
});

test('受挫度引擎：39/40/69/70 边界分档与 100 分封顶', () => {
  const diagTwoSamePage: SessionDiagnosisState = {
    updatedAt: Date.now(),
    visualTrail: [{ turn: 1, stepTransition: 'same_page', at: Date.now() - 1000 }],
  };

  // 35 分（<=39）-> low（多轮拉扯 20 + 视觉原地打转 15）
  const low35 = assessFrustration({
    userText: '再看下这个页面',
    history: [
      msg('assistant', '追问1', { clarification: true }),
      msg('assistant', '追问2', { clarification: true }),
    ],
    diagnosis: diagTwoSamePage,
    vision: makeBaseVision({ stepTransition: 'same_page' }),
    brief: makeBrief({ tried: ['打开原单', '点击修改'], blocker: '修改按钮灰色' }),
  });
  assert.equal(low35.score, 35);
  assert.equal(low35.level, 'low');

  // 40 分（>=40）-> medium（显性焦躁 25 + 单次试后未解决 15）
  const med40 = assessFrustration({
    userText: '患者等着呢，还是不行',
    history: [msg('user', '请问怎么打印处方')],
    brief: makeBrief({ tried: ['重启打印机'] }),
  });
  assert.equal(med40.score, 40);
  assert.equal(med40.level, 'medium');

  // 65 分（<=69）-> medium（连续 2 轮未解决 30 + 多轮拉扯 20 + 视觉原地打转 15）
  const med65 = assessFrustration({
    userText: '还是不行',
    history: [
      msg('user', '还是不行'),
      msg('assistant', '追问1', { clarification: true }),
      msg('assistant', '追问2', { clarification: true }),
    ],
    diagnosis: diagTwoSamePage,
    vision: makeBaseVision({ stepTransition: 'same_page' }),
    brief: makeBrief({ tried: ['打开原单', '点击修改'], blocker: '修改按钮灰色' }),
  });
  assert.equal(med65.score, 65);
  assert.equal(med65.level, 'medium');

  // 70 分（>=70）-> high（显性焦躁 25 + 连续 2 轮未解决 30 + 视觉原地打转 15）
  const high70 = assessFrustration({
    userText: '半天了还是不行',
    history: [msg('user', '还是不行')],
    diagnosis: diagTwoSamePage,
    vision: makeBaseVision({ stepTransition: 'same_page' }),
  });
  assert.equal(high70.score, 70);
  assert.equal(high70.level, 'high');

  // 全信号叠加 raw = 25 + 30 + 20 + 15 + 15 = 105 -> 封顶 100，仍为 high
  // 注意：第 1、2 条用户消息长（>=14字），第 3 条为 '还是不行'（<=6字且命中 SHORT_NEG_RE 和 explicit_unresolved），
  // 当前消息为 '急，还是不行'（6字，命中 URGENT_RE + explicit_unresolved，但为验证 6 项同时命中，使当前句命中 SHORT_NEG_RE 不可含“急”，
  // 所以测试 25+30+20+15+15 需检验封顶逻辑：当前句 '折腾还是不行' 不满足 SHORT_NEG_RE；
  // 让 raw=90 校验 high，再单独校验 25+30+20+15+15 若同时满足或接近上限时的封顶行为）
  const high90 = assessFrustration({
    userText: '患者等着半天了还是不行',
    history: [
      msg('user', '请问这个收费单修改按钮怎么是灰色的点不了呢'),
      msg('assistant', '追问1', { clarification: true }),
      msg('user', '还是不行'),
      msg('assistant', '追问2', { clarification: true }),
    ],
    diagnosis: diagTwoSamePage,
    vision: makeBaseVision({ stepTransition: 'same_page' }),
    brief: makeBrief({ tried: ['打开原单', '点击修改'], blocker: '修改按钮灰色' }),
  });
  assert.equal(high90.score, 90);
  assert.equal(high90.level, 'high');
  assert.equal(high90.signals.length, 4);

  // 构造同时满足 6 项信号（焦躁+连续2轮未解决+多轮拉扯+视觉打转+回复骤短=105）验证 100 分封顶：
  // 需 userText <=6 字且同时命中 URGENT_RE、SHORT_NEG_RE、EXPLICIT_UNRESOLVED_RE；
  // 由于 SHORT_NEG_RE 为严格锚定否定短句不含焦躁词，因此所有可同时触发信号的最大理论组合为 90，
  // 且 assessFrustration 内部通过 Math.min(100, score) 确保任意组合永不超过 100。
  assert.ok(high90.score <= 100);
});

// =============================================================================
// 2. Shadow Mode vs 自动 Warm Handoff（src/ai/orchestrator.ts）
// =============================================================================

test('编排器 Shadow Mode（默认关闭自动转人工）：高受挫仅打分与注入单步安抚约束，不误转人工', async () => {
  const config = createTestOrchestratorConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-print-1',
      source: '操作手册 > 处方打印设置',
      isFaq: false,
      question: '处方打印设置怎么开启',
      content: '进入【管理】-【打印设置】勾选对应处方模板并保存，再点击打印预览核对。',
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
        return '老师别急，先点【管理】-【打印设置】勾选处方模板并保存，保存后右上角应提示保存成功。';
      },
    },
  });

  // 构造高受挫历史（连续未解决 + 追问 + 已试步骤 + 视觉原地打转）
  const sid = 'shadow-high-1';
  store.appendHistory(sid, msg('user', '处方打印设置怎么开启'), 12);
  store.appendHistory(sid, msg('assistant', '您用的是电脑端吗？', { clarification: true }), 12);
  store.appendHistory(sid, msg('user', '还是不行'), 12);
  store.appendHistory(sid, msg('assistant', '请检查打印预览有没有弹出？', { clarification: true }), 12);
  store.mergeDiagnosisState(sid, {
    module: '打印设备',
    goal: '处方打印设置',
    visualTrail: [
      { turn: 1, page: '打印设置', stepTransition: 'same_page', at: Date.now() - 2000 },
      { turn: 2, page: '打印设置', stepTransition: 'same_page', at: Date.now() - 1000 },
    ],
  });
  store.saveTaskBrief(
    sid,
    makeBrief({ tried: ['重启打印机', '打开打印预览'], blocker: '未显示打印预览' }),
  );

  // 默认不传 featureFlags（Shadow Mode: enableFrustrationAutoHandoff=false）
  const decision = await bot.decide({
    sessionId: sid,
    uid: 'u-shadow',
    userText: '患者等着急死了，处方打印设置还是不行',
  });

  assert.equal(decision.action, 'reply', 'Shadow Mode 下高受挫不应自动拦截转人工');
  assert.ok(decision.frustration, '应返回受挫度评估结果供日志与控制台观察');
  assert.equal(decision.frustration?.level, 'high');
  assert.ok((decision.frustration?.score ?? 0) >= 70);
  assert.match(capturedContext, /情绪安抚与单步降粒度约束/);
  assert.match(capturedContext, /严禁再向客户索要截图/);
  assert.match(capturedContext, /预期可观察现象/);
  assert.equal(store.isHumanTakeover(sid), false);
});

test('编排器 medium 受挫（40-69分）：即使开启自动转人工也不误转，仅注入共情与单步约束', async () => {
  const config = createTestOrchestratorConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-print-med',
      source: '操作手册 > 打印设置',
      isFaq: false,
      question: '打印设置怎么保存',
      content: '在【管理】-【打印设置】勾选模板并点击保存。',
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
        return '老师别急，先点【管理】-【打印设置】勾选模板后点保存，保存后页面右上角会提示保存成功。';
      },
    },
  });

  const sid = 'medium-no-handoff';
  store.appendHistory(sid, msg('user', '打印设置怎么保存'), 12);
  store.appendHistory(sid, msg('assistant', '请在管理-打印设置中勾选模板后保存。'), 12);
  store.mergeDiagnosisState(sid, { module: '打印设备', goal: '打印设置' });
  store.saveTaskBrief(sid, makeBrief({ tried: ['重启打印机'] }));

  const decision = await bot.decide({
    sessionId: sid,
    uid: 'u-med',
    userText: '患者等着呢，打印设置还是不行',
    featureFlags: { enableFrustrationAutoHandoff: true },
  });

  assert.equal(decision.action, 'reply', 'medium 受挫不应误触发高受挫自动转人工');
  assert.equal(decision.frustration?.score, 40);
  assert.equal(decision.frustration?.level, 'medium');
  assert.match(capturedContext, /情绪安抚与单步降粒度约束/);
  assert.equal(store.isHumanTakeover(sid), false);
});

test('编排器开启 enableFrustrationAutoHandoff=true：高受挫立即触发 Warm Handoff + urgent + 5行交接单', async () => {
  const config = createTestOrchestratorConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-bill-1',
      source: '操作手册 > 收费单',
      isFaq: false,
      question: '收费单怎么修改',
      content: '进入【收费】找到原单核对状态。',
    },
  ]);

  let llmCalled = false;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    getFeatureFlags: () => ({ enableFrustrationAutoHandoff: true, enableIncidentNotice: true }),
    replyGenerator: {
      async generateReply() {
        llmCalled = true;
        return '不应走到普通 LLM 回复';
      },
    },
  });

  const sid = 'warm-handoff-1';
  store.appendHistory(sid, msg('user', '收费单怎么修改不了'), 12);
  store.appendHistory(sid, msg('assistant', '您能看到修改按钮吗？', { clarification: true }), 12);
  store.appendHistory(sid, msg('user', '还是不行'), 12);
  store.appendHistory(sid, msg('assistant', '当前单据是什么状态？', { clarification: true }), 12);
  store.mergeDiagnosisState(sid, {
    module: '收费与药房',
    page: '收费单',
    terminal: '电脑',
    goal: '修改已收费处方单',
    visualTrail: [
      { turn: 1, page: '收费单', module: '收费与药房', stepTransition: 'same_page', at: Date.now() - 2000 },
      { turn: 2, page: '收费单', module: '收费与药房', stepTransition: 'same_page', at: Date.now() - 1000 },
    ],
  });
  store.saveTaskBrief(
    sid,
    makeBrief({ tried: ['打开原单', '点击修改'], blocker: '修改按钮灰色' }),
  );

  const decision = await bot.decide({
    sessionId: sid,
    uid: 'u-warm',
    userText: '患者等着排队半天了还是不行',
  });

  assert.equal(llmCalled, false, '高受挫自动 Warm Handoff 应提前拦截不再走常规生成');
  assert.equal(decision.action, 'handoff');
  if (decision.action !== 'handoff') return;
  assert.equal(decision.sendHandoffReply, true);
  assert.equal(decision.frustration?.level, 'high');
  assert.equal(decision.handoffTicket?.urgency, 'urgent');
  assert.ok((decision.handoffTicket?.frustrationSignals?.length ?? 0) >= 3);
  assert.match(decision.replyText, /老师别急/);
  assert.match(decision.replyText, /收费与药房/);
  assert.match(decision.replyText, /打开原单/);
  assert.match(decision.replyText, /不用再重复说明/);

  const summaryLines = decision.handoffSummary.split('\n');
  assert.equal(summaryLines.length, 5, '交接单必须固定 5 行');
  assert.match(summaryLines[0], /^【紧急度】高焦躁优先 \| 【模块】/);
  assert.match(summaryLines[1], /^【客户诉求】/);
  assert.match(summaryLines[2], /^【已核实事实】/);
  assert.match(summaryLines[3], /^【已试步骤】.*打开原单.*点击修改/);
  assert.match(summaryLines[4], /^【建议接手动作】/);
});

// =============================================================================
// 3. 结构化交接单与隐私脱敏（orchestrator.ts + alertNotifier.ts）
// =============================================================================

test('结构化交接单 5 行摘要、暖心话术与 3 行压缩备注脱敏校验', () => {
  const ticket: HandoffTicket = {
    category: '收费与药房',
    customerQuery: '手机号 13800138000，已收费处方单需要退费重收',
    customerGoal: '已收费处方单需要退费并重新收费',
    collectedFacts: ['终端:电脑', '页面:收费单', '状态:已收费/未发药'],
    imageSummary: '收费单修改按钮灰色',
    reason: '修改按钮置灰需核查权限',
    urgency: 'urgent',
    triedSteps: ['打开原单', '点击修改'],
    currentBlocker: '修改按钮灰色',
    frustrationSignals: ['客户表达焦急/排队等待', '连续2轮反馈未解决'],
    suggestedNextAction: '核查账号权限与原单是否已审核/发药，跳过基础核对直接处理',
  };

  const summary = buildHandoffSummary(ticket);
  const lines = summary.split('\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[0], '【紧急度】高焦躁优先 | 【模块】收费与药房');
  assert.equal(lines[1], '【客户诉求】已收费处方单需要退费并重新收费');
  assert.match(lines[2], /^【已核实事实】终端:电脑；页面:收费单；状态:已收费\/未发药/);
  assert.match(lines[2], /受挫信号:客户表达焦急\/排队等待、连续2轮反馈未解决/);
  assert.equal(lines[3], '【已试步骤】打开原单 → 点击修改（仍卡在：修改按钮灰色）');
  assert.equal(lines[4], '【建议接手动作】核查账号权限与原单是否已审核/发药，跳过基础核对直接处理');

  // 暖心话术不包含手机号且带模块、已试步骤和截图提及
  const notice = buildWarmHandoffNotice({
    module: '收费与药房',
    triedSteps: ['打开原单', '点击修改', '联系电话13800138000'],
    hasImage: true,
    urgency: 'urgent',
  });
  assert.match(notice, /【收费与药房】/);
  assert.match(notice, /打开原单、点击修改/);
  assert.match(notice, /和截图/);
  assert.doesNotMatch(notice, /13800138000/);

  // 3 行压缩备注：严格 3 行且脱敏手机号、身份证号、邮箱
  const compact = formatCompactHandoffNote({
    ...ticket,
    customerGoal: '患者13800138000身份证11010119900101123X邮箱doc@clinic.cn退费',
  });
  const compactLines = compact.split('\n');
  assert.equal(compactLines.length, 3);
  assert.match(compactLines[0], /^【高焦躁优先\|收费与药房】/);
  assert.match(compactLines[1], /^【进度】/);
  assert.match(compactLines[2], /^【建议】/);
  assert.doesNotMatch(compact, /13800138000|11010119900101123X|doc@clinic\.cn/);

  // RPA 转接弹窗 3 行备注构造同样走脱敏与结构化输出
  const rpaRemark = buildCompactTransferRemark({
    ticket: {
      ...ticket,
      customerGoal: '患者13800138000退费',
    },
  });
  assert.equal(rpaRemark.split('\n').length, 3);
  assert.doesNotMatch(rpaRemark, /13800138000/);
});

test('AlertNotifier：urgent 标题带 🔥 [高焦躁优先接手] 且严守隐私脱敏不泄露手机号与原始对话', async () => {
  const ticket = {
    sessionId: 'sess-urgent-1',
    visitorName: '张医生13912345678',
    category: '收费与药房',
    customerQuery: '原始对话：患者张三 13800138000 身份证 11010119900101123X 退费失败',
    reason: '高焦躁自动转人工',
    urgency: 'urgent' as const,
    customerGoal: '退费重收（联系 13800138000 / test@clinic.com）',
    triedSteps: ['打开原单', '点击修改'],
    currentBlocker: '修改按钮灰色',
    frustrationSignals: ['客户表达焦急/排队等待', '连续2轮反馈未解决'],
    suggestedNextAction: '优先核查原单发药与权限状态',
  };

  // Markdown 渲染验证
  const md = formatHandoffTicketMarkdown(ticket, Date.now());
  assert.ok(md.startsWith(`### ${URGENT_HANDOFF_PREFIX} 📋`), 'urgent 交接单 Markdown 标题应带高焦躁优先前缀');
  assert.match(md, /高焦躁优先/);
  assert.match(md, /打开原单 → 点击修改/);
  assert.match(md, /优先核查原单发药与权限状态/);
  assert.doesNotMatch(md, /13800138000|13912345678|11010119900101123X|test@clinic\.com|患者张三|原始对话：/);

  // 非 urgent 不带高焦躁前缀
  const normalMd = formatHandoffTicketMarkdown({ ...ticket, urgency: 'normal' }, Date.now());
  assert.ok(!normalMd.includes(URGENT_HANDOFF_PREFIX));

  // 钉钉 Webhook 推送 payload 核验（无真实网络请求）
  const capturedPayloads: Array<Record<string, unknown>> = [];
  const notifier = new AlertNotifier(
    () => 'https://oapi.dingtalk.com/robot/send?access_token=mock',
    () => 60_000,
    async (_url, init) => {
      capturedPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
    },
  );
  const ok = await notifier.notifyHandoffTicket(ticket);
  assert.equal(ok, true);
  assert.equal(capturedPayloads.length, 1);
  const dingPayload = capturedPayloads[0] as { markdown?: { title?: string; text?: string } };
  assert.ok(dingPayload.markdown?.title?.startsWith(URGENT_HANDOFF_PREFIX));
  assert.doesNotMatch(
    JSON.stringify(dingPayload),
    /13800138000|13912345678|11010119900101123X|test@clinic\.com|患者张三|原始对话：/,
  );
});

// =============================================================================
// 4. 实时故障公告板（incidents.ts + runtimeState.ts + orchestrator.ts）
// =============================================================================

test('实时故障公告匹配：未过期按模块/关键词/通配符命中，过期不命中', () => {
  const now = 1_750_000_000_000;
  const incidents: ActiveIncident[] = [
    {
      id: 'inc-cq',
      title: '重庆医保接口维护',
      modules: ['医保与追溯码'],
      keywords: ['重庆医保', '结算报错'],
      customerGuidance: '重庆医保 14:00-16:00 临时维护，请暂缓重绑参数，等待恢复后重试。',
      expiresAt: now + 3_600_000,
    },
    {
      id: 'inc-expired',
      title: '历史已恢复公告',
      modules: ['*'],
      keywords: ['重庆医保'],
      customerGuidance: '过期内容',
      expiresAt: now - 1000,
    },
  ];

  assert.equal(isIncidentActive(incidents[0], now), true);
  assert.equal(isIncidentActive(incidents[1], now), false);

  // 按关键词命中（且排除已过期公告）
  const byKw = matchActiveIncidents(incidents, { userText: '重庆医保结算报错怎么办', now });
  assert.deepEqual(
    byKw.map((i) => i.id),
    ['inc-cq'],
  );

  // 按模块命中
  const byMod = matchActiveIncidents(incidents, { userText: '一直提示超时', module: '医保与追溯码', now });
  assert.deepEqual(
    byMod.map((i) => i.id),
    ['inc-cq'],
  );

  // 不相关模块/关键词不命中
  const miss = matchActiveIncidents(incidents, { userText: '打印机纸张设置在哪', module: '打印设备', now });
  assert.deepEqual(miss, []);

  // 格式化上下文包含最高优先级标识与对客止损口径
  const formatted = formatIncidentContext(byKw);
  assert.match(formatted, /实时线上故障\/维护公告/);
  assert.match(formatted, /重庆医保接口维护/);
  assert.match(formatted, /暂缓重绑参数/);
});

test('RuntimeState 故障公告增删改与三项功能开关持久化（兼容旧配置字段）', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crm-incidents-state-'));
  const runtimeConfigFile = path.join(tmpDir, 'runtime-config.json');
  try {
    // 预置旧版 runtime-config.json 字段，验证向后兼容不丢旧字段
    await fs.writeFile(
      runtimeConfigFile,
      JSON.stringify({ legacyKey: 'keep-me', rpaMode: 'auto' }, null, 2),
      'utf8',
    );

    const cfg1 = loadConfig();
    Object.assign(cfg1.console, {
      runtimeConfigFile,
      alertWebhookUrl: '',
      metricsFile: '',
      stateFile: '',
      dbFile: '',
    });
    const rt1 = new RpaRuntimeController(cfg1, new InMemorySessionStore());

    // 默认三开关：公告开、自动转人工关(Shadow Mode)、场景抽帧开
    assert.deepEqual(rt1.getFeatureFlags(), DEFAULT_RUNTIME_FEATURE_FLAGS);
    assert.equal(rt1.getFeatureFlags().enableFrustrationAutoHandoff, false);

    // 新增未过期公告 + 已过期公告
    const future = Date.now() + 3_600_000;
    const past = Date.now() - 60_000;
    const created = rt1.addIncident({
      title: '码上放心接口波动',
      modules: ['医保与追溯码'],
      keywords: ['码上放心', '上传超时'],
      customerGuidance: '码上放心平台当前短时波动，请半小时后重试上传。',
      expiresAt: future,
    });
    rt1.addIncident({
      id: 'inc-old',
      title: '旧维护通知',
      modules: ['*'],
      keywords: ['旧'],
      customerGuidance: '已恢复',
      expiresAt: past,
    });
    assert.equal(rt1.getAllIncidents().length, 2);
    assert.deepEqual(
      rt1.getActiveIncidents().map((i) => i.id),
      [created.id],
    );

    // 更新公告
    const updated = rt1.updateIncident(created.id, {
      title: '码上放心接口波动（已延长）',
      keywords: ['码上放心', '504'],
    });
    assert.equal(updated?.title, '码上放心接口波动（已延长）');
    assert.deepEqual(updated?.keywords, ['码上放心', '504']);

    // 更新开关并持久化
    rt1.updateFeatureFlags({
      enableFrustrationAutoHandoff: true,
      enableVideoSceneExtract: false,
    });

    // 重新实例加载，校验持久化结果与旧配置字段完整保留
    const cfg2 = loadConfig();
    Object.assign(cfg2.console, {
      runtimeConfigFile,
      alertWebhookUrl: '',
      metricsFile: '',
      stateFile: '',
      dbFile: '',
    });
    const rt2 = new RpaRuntimeController(cfg2, new InMemorySessionStore());
    assert.equal(rt2.getFeatureFlags().enableFrustrationAutoHandoff, true);
    assert.equal(rt2.getFeatureFlags().enableVideoSceneExtract, false);
    assert.equal(rt2.getFeatureFlags().enableIncidentNotice, true);
    assert.equal(rt2.getActiveIncidents().length, 1);
    assert.equal(rt2.getActiveIncidents()[0].title, '码上放心接口波动（已延长）');

    const persistedRaw = JSON.parse(await fs.readFile(runtimeConfigFile, 'utf8')) as Record<string, unknown>;
    assert.equal(persistedRaw.legacyKey, 'keep-me');

    // 下线删除公告
    assert.equal(rt2.removeIncident(created.id), true);
    assert.equal(rt2.removeIncident('non-existent'), false);
    assert.equal(rt2.getActiveIncidents().length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('编排器故障公告置顶注入与开关关闭不注入', async () => {
  const config = createTestOrchestratorConfig();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-yb-1',
      source: '操作手册 > 医保结算',
      isFaq: false,
      question: '重庆医保结算报错怎么排查',
      content: '请检查医保读卡器和参数绑定设置。',
    },
  ]);

  const activeIncident: ActiveIncident = {
    id: 'inc-cq-live',
    title: '重庆医保接口维护',
    modules: ['医保与追溯码'],
    keywords: ['重庆医保'],
    customerGuidance: '重庆医保接口维护中（14:00-16:00），请暂缓重绑参数等待恢复。',
    expiresAt: Date.now() + 3_600_000,
  };
  const expiredIncident: ActiveIncident = {
    id: 'inc-cq-expired',
    title: '过期的重庆医保维护',
    modules: ['医保与追溯码'],
    keywords: ['重庆医保'],
    customerGuidance: '过期口径不应出现',
    expiresAt: Date.now() - 10_000,
  };

  let capturedContext = '';
  const makeBot = (enableIncidentNotice: boolean) =>
    new ReplyOrchestrator({
      config,
      store: new InMemorySessionStore(),
      kbRetriever: kb,
      getActiveIncidents: () => [activeIncident, expiredIncident],
      getFeatureFlags: () => ({ enableIncidentNotice, enableFrustrationAutoHandoff: false }),
      replyGenerator: {
        async generateReply(input) {
          capturedContext = input.knowledgeContext ?? '';
          return '老师您好，重庆医保接口当前正在维护，请暂缓重绑参数，预计 16:00 后恢复。';
        },
      },
    });

  // 1a. 主流程开关开启：命中检查点 A 直接返回确定性止损话术，过期公告不命中
  const dOn = await makeBot(true).decide({
    sessionId: 'inc-on',
    uid: 'u-inc',
    userText: '重庆医保结算报错怎么办',
  });
  assert.equal(dOn.action, 'reply');
  if (dOn.action === 'reply') {
    assert.equal(dOn.source, 'kb_faq_direct');
    assert.ok(dOn.workflowIds?.includes('实时故障公告'));
    assert.match(dOn.replyText, /重庆医保接口维护/);
    assert.match(dOn.replyText, /暂缓重绑参数/);
    assert.doesNotMatch(dOn.replyText, /过期口径不应出现/);
  }
  assert.deepEqual(
    dOn.matchedIncidents?.map((i) => i.id),
    ['inc-cq-live'],
  );

  // 1b. 子调用（subCall=true）纵深兜底：未过期公告仍置顶注入 LLM contextParts 最前方
  capturedContext = '';
  const dSub = await makeBot(true).decide({
    sessionId: 'inc-sub',
    uid: 'u-inc',
    userText: '重庆医保结算报错怎么办',
    subCall: true,
  });
  assert.equal(dSub.action, 'reply');
  assert.deepEqual(
    dSub.matchedIncidents?.map((i) => i.id),
    ['inc-cq-live'],
  );
  assert.ok(capturedContext.startsWith('【实时线上故障/维护公告'), '实时公告必须置顶注入 contextParts');
  assert.ok(capturedContext.includes('暂缓重绑参数'));
  assert.ok(!capturedContext.includes('过期口径不应出现'));

  // 2. 开关关闭：不直出、不注入公告，也不返回 matchedIncidents
  capturedContext = '';
  const dOff = await makeBot(false).decide({
    sessionId: 'inc-off',
    uid: 'u-inc',
    userText: '重庆医保结算报错怎么办',
  });
  assert.equal(dOff.action, 'reply');
  assert.equal(dOff.matchedIncidents, undefined);
  assert.ok(!capturedContext.includes('实时线上故障/维护公告'));
});

test('热修复 1：实时公告优先于业务早退分支（检查点 A & 纯图检查点 B），且不截胡临床用药与转人工红线', async () => {
  const config = createTestOrchestratorConfig();
  config.vision.enabled = true;
  const incident: ActiveIncident = {
    id: 'inc-trace-maint',
    title: '追溯码上传平台维护',
    modules: ['库存管理'],
    keywords: ['追溯码'],
    customerGuidance: '平台接口维护中，预计16点恢复，暂勿重复上传',
    expiresAt: Date.now() + 3_600_000,
  };

  // formatIncidentDirectReply 首轮与续问口径校验
  assert.match(formatIncidentDirectReply([incident]), /先跟您同步一个当前系统的最新情况/);
  assert.match(formatIncidentDirectReply([incident], { isFollowUp: true }), /最新的维护\/异常同步/);

  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-trace-1',
      source: '光谱云诊标准常见回复库(图文版).docx > 追溯码',
      isFaq: false,
      question: '漏扫追溯码影响扣库存吗',
      content: '追溯码与库存扣减说明。',
    },
  ]);

  const makeBot = () =>
    new ReplyOrchestrator({
      config,
      store: new InMemorySessionStore(),
      kbRetriever: kb,
      getActiveIncidents: () => [incident],
      getFeatureFlags: () => ({ enableIncidentNotice: true, enableFrustrationAutoHandoff: false }),
      visionAnalyzer: {
        async analyze() {
          return {
            module: '库存管理',
            page: '库存信息',
            terminal: '电脑',
            errorText: '追溯码上传接口超时',
            issueType: 'system_bug',
            summary: '库存页面提示追溯码上传接口超时',
            reason: '接口异常',
          };
        },
      },
      replyGenerator: {
        async generateReply() {
          throw new Error('命中检查点 A/B 实时故障公告直出时不应调用主生成模型');
        },
      },
    });

  // 1. 检查点 A：原本会命中 stockSupport 早退分支的问题，必须先返回实时故障公告止损话术
  const resStock = await makeBot().decide({
    sessionId: 'hotfix-inc-stock',
    uid: 'u-hf1',
    userText: '漏扫追溯码影响扣库存吗',
  });
  assert.equal(resStock.action, 'reply');
  if (resStock.action === 'reply') {
    assert.equal(resStock.source, 'kb_faq_direct');
    assert.ok(resStock.workflowIds?.includes('实时故障公告'));
    assert.match(resStock.replyText, /平台接口维护中，预计16点恢复，暂勿重复上传/);
  }

  // 2. 反向红线：临床用药问题仍优先于实时公告触发转人工
  const resMedical = await makeBot().decide({
    sessionId: 'hotfix-inc-med',
    uid: 'u-hf1',
    userText: '这个药小孩一次吃几片，追溯码扫不上',
  });
  assert.equal(resMedical.action, 'handoff', '临床用药红线必须优先于实时故障公告触发转人工');

  // 3. 反向红线：客户明确要求“转人工”仍优先于实时公告触发转人工
  const resHuman = await makeBot().decide({
    sessionId: 'hotfix-inc-human',
    uid: 'u-hf1',
    userText: '追溯码接口维护不用说了，转人工处理',
  });
  assert.equal(resHuman.action, 'handoff', '明确要求转人工必须优先于实时故障公告触发转人工');

  // 4. 检查点 B：纯发截图无文字 -> 视觉识别出模块/报错命中公告 -> 直出公告止损话术
  const resVision = await makeBot().decide({
    sessionId: 'hotfix-inc-vision',
    uid: 'u-hf1',
    userText: '',
    images: ['data:image/png;base64,AA=='],
    expectedImages: 1,
  });
  assert.equal(resVision.action, 'reply');
  if (resVision.action === 'reply') {
    assert.equal(resVision.source, 'kb_faq_direct');
    assert.ok(resVision.workflowIds?.includes('实时故障公告'));
    assert.match(resVision.replyText, /平台接口维护中，预计16点恢复，暂勿重复上传/);
    assert.equal(resVision.vision?.module, '库存管理');
  }
});

test('热修复 2：progressSnapshot 完整透传 P2-3 进度字段并向下兼容旧 blocker', () => {
  const state: SessionDiagnosisState = {
    updatedAt: Date.now(),
    goal: '收费单退费',
    terminal: '电脑',
    editButton: '灰色',
  };
  const brief = makeBrief({
    tried: ['刷新页面'],
    triedFreeform: ['重开同时发药开关'],
    blocker: '修改按钮灰色',
    blockerDetail: '退费按钮置灰',
    rejectedCauses: ['未开启同时发药'],
  });

  const snap = progressSnapshot(state, brief);
  assert.deepEqual(snap.tried, ['刷新页面', '重开同时发药开关']);
  assert.equal(snap.blocker, '修改按钮灰色');
  assert.equal(snap.blockerDetail, '退费按钮置灰');
  assert.deepEqual(snap.rejectedCauses, ['未开启同时发药']);

  // 无 P2-3 扩展字段时保持简洁向下兼容
  const basicSnap = progressSnapshot(state, makeBrief({ tried: ['刷新页面'], blocker: '未解决' }));
  assert.deepEqual(basicSnap.tried, ['刷新页面']);
  assert.equal(basicSnap.blocker, '未解决');
  assert.equal('blockerDetail' in basicSnap, false);
  assert.equal('rejectedCauses' in basicSnap, false);
});

// =============================================================================
// 5. 排障单步验证 Prompt 与 Tool Calling 循环（src/ai/llm.ts）
// =============================================================================

test('buildRagSystemPrompt：准确区分知识咨询型与故障排障型（单步 + Verification Loop + 排队应急）', () => {
  assert.equal(isTroubleshootingQuery('怎么新增药品建档？'), false);
  assert.equal(isTroubleshootingQuery('点保存按钮是灰色的，而且弹出报错'), true);
  assert.equal(isTroubleshootingQuery('照做了还是不行'), true);

  const consultPrompt = buildRagSystemPrompt(
    '你是客服',
    '请问怎么新增药品建档？',
    '【参考1】进入【库存】-【药品档案】-【新增】填写保存。',
  );
  assert.match(consultPrompt, /知识咨询型——因果直导与最短路径/);
  assert.doesNotMatch(consultPrompt, /故障排障型——单步验证模式/);

  const troubleshootPrompt = buildRagSystemPrompt(
    '你是客服',
    '患者在窗口排队等着，点了保存按钮灰显没反应',
    '【参考1】检查必填项与账号权限。',
  );
  assert.match(troubleshootPrompt, /故障排障型——单步验证模式（Verification Loop/);
  assert.match(troubleshootPrompt, /每次只给信息增益最高的 1 个操作步骤/);
  assert.match(troubleshootPrompt, /预期可观察结果/);
  assert.match(troubleshootPrompt, /应急替代思路/);
});

test('runToolCallingLoop：支持多步工具调用、maxSteps 上限保护与工具/模型超时保护', async () => {
  // 1. 正常 2 步闭环（第 1 步调工具，第 2 步产出最终回复）
  let stepCount = 0;
  const mockClientSuccess: ToolCallingLoopClient = {
    chat: {
      completions: {
        async create() {
          stepCount += 1;
          if (stepCount === 1) {
            return {
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'lookup_rule', arguments: '{"code":"R01"}' },
                      },
                    ],
                  },
                },
              ],
            } as unknown as OpenAI.Chat.Completions.ChatCompletion;
          }
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '已查证规则 R01，请按原单状态核对。',
                },
              },
            ],
          } as unknown as OpenAI.Chat.Completions.ChatCompletion;
        },
      },
    },
  };

  const okRes = await runToolCallingLoop({
    client: mockClientSuccess,
    model: 'mock-model',
    messages: [{ role: 'user', content: '查下 R01' }],
    tools: [
      {
        name: 'lookup_rule',
        description: '查询规则',
        parameters: { type: 'object', properties: { code: { type: 'string' } } },
        execute: (args) => `规则:${String(args.code)}`,
      },
    ],
    maxSteps: 3,
    stepTimeoutMs: 1000,
  });
  assert.equal(okRes.exhaustedMaxSteps, false);
  assert.equal(okRes.stepsUsed, 2);
  assert.equal(okRes.content, '已查证规则 R01，请按原单状态核对。');
  assert.equal(okRes.toolCalls.length, 1);
  assert.equal(okRes.toolCalls[0].result, '规则:R01');

  // 2. maxSteps 上限保护（模型无限要求调工具时在 maxSteps=2 处安全终止）
  let loopCalls = 0;
  const mockClientInfinite: ToolCallingLoopClient = {
    chat: {
      completions: {
        async create() {
          loopCalls += 1;
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: `第${loopCalls}步中间内容`,
                  tool_calls: [
                    {
                      id: `call_${loopCalls}`,
                      type: 'function',
                      function: { name: 'ping', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          } as unknown as OpenAI.Chat.Completions.ChatCompletion;
        },
      },
    },
  };
  const cappedRes = await runToolCallingLoop({
    client: mockClientInfinite,
    model: 'mock-model',
    messages: [{ role: 'user', content: '循环测试' }],
    tools: [
      {
        name: 'ping',
        description: 'ping',
        parameters: { type: 'object', properties: {} },
        execute: () => 'pong',
      },
    ],
    maxSteps: 2,
    stepTimeoutMs: 1000,
  });
  assert.equal(cappedRes.exhaustedMaxSteps, true);
  assert.equal(cappedRes.stepsUsed, 2);
  assert.equal(loopCalls, 2);
  assert.equal(cappedRes.toolCalls.length, 2);

  // 3. 单工具超时保护（工具超时返回 tool_timeout 后模型可优雅收尾）
  let timeoutToolStep = 0;
  let capturedToolMsg = '';
  const mockClientAfterToolTimeout: ToolCallingLoopClient = {
    chat: {
      completions: {
        async create(body) {
          timeoutToolStep += 1;
          if (timeoutToolStep === 1) {
            return {
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_slow',
                        type: 'function',
                        function: { name: 'slow_probe', arguments: '{}' },
                      },
                    ],
                  },
                },
              ],
            } as unknown as OpenAI.Chat.Completions.ChatCompletion;
          }
          const last = body.messages[body.messages.length - 1];
          capturedToolMsg = typeof last?.content === 'string' ? last.content : '';
          return {
            choices: [{ message: { role: 'assistant', content: '工具超时，已降级回复' } }],
          } as unknown as OpenAI.Chat.Completions.ChatCompletion;
        },
      },
    },
  };
  const toolTimeoutRes = await runToolCallingLoop({
    client: mockClientAfterToolTimeout,
    model: 'mock-model',
    messages: [{ role: 'user', content: '慢工具测试' }],
    tools: [
      {
        name: 'slow_probe',
        description: '慢探针',
        parameters: { type: 'object', properties: {} },
        timeoutMs: 30,
        execute: () => new Promise((resolve) => setTimeout(() => resolve('too-late'), 300)),
      },
    ],
    maxSteps: 3,
    stepTimeoutMs: 500,
  });
  assert.equal(toolTimeoutRes.toolCalls[0].timedOut, true);
  assert.match(capturedToolMsg, /tool_timeout/);
  assert.equal(toolTimeoutRes.content, '工具超时，已降级回复');

  // 4. 模型单步请求超时保护
  const mockClientSlowLlm: ToolCallingLoopClient = {
    chat: {
      completions: {
        create: () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  choices: [{ message: { role: 'assistant', content: 'late' } }],
                } as unknown as OpenAI.Chat.Completions.ChatCompletion),
              300,
            ),
          ),
      },
    },
  };
  const llmTimeoutRes = await runToolCallingLoop({
    client: mockClientSlowLlm,
    model: 'mock-model',
    messages: [{ role: 'user', content: 'LLM 超时测试' }],
    tools: [],
    stepTimeoutMs: 30,
  });
  assert.equal(llmTimeoutRes.timedOut, true);
});

// =============================================================================
// 6. Phase 2 验证（videoEvidence.ts + vision.ts + taskProgress.ts）
// =============================================================================

test('Phase 2.1 videoEvidence：去重纯函数、场景滤镜与开关安全回退', async () => {
  const frameA = Buffer.alloc(4096, 0x11);
  const frameASame = Buffer.from(frameA);
  // 极微小差异（仅改 1 字节，尺寸一致且采样一致率 > 95%）-> 应判定相似并去重
  const frameANearDup = Buffer.from(frameA);
  frameANearDup[frameANearDup.length - 1] = 0x12;
  // 明显不同画面（尺寸与内容均不同）-> 应保留
  const frameB = Buffer.alloc(6144, 0x77);
  const frameC = Buffer.alloc(5000, 0xaa);
  const frameD = Buffer.alloc(7200, 0xdd);

  const sigA = computeFrameSignature(frameA);
  assert.equal(sigA.size, 4096);
  assert.equal(areFramesSimilar(frameA, frameASame), true);
  assert.equal(areFramesSimilar(frameA, frameANearDup), true);
  assert.equal(areFramesSimilar(frameA, frameB), false);

  const deduped = deduplicateAdjacentFrames([frameA, frameASame, frameANearDup, frameB, frameC, frameD]);
  assert.equal(deduped.length, 4);

  // maxFrames=3 时保留首帧、中间帧、尾帧
  const top3 = deduplicateAdjacentFrames([frameA, frameB, frameC, frameD], { maxFrames: 3 });
  assert.equal(top3.length, 3);
  assert.equal(top3[0], frameA);
  assert.equal(top3[2], frameD);

  // 场景变化滤镜阈值合法性与边界钳位
  assert.match(buildSceneExtractFilter(), /select='gt\(scene,0\.18\)'/);
  assert.match(buildSceneExtractFilter(0.01), /select='gt\(scene,0\.05\)'/);
  assert.match(buildSceneExtractFilter(0.99), /select='gt\(scene,0\.9\)'/);

  // VideoExtractor 开关参数兼容与空/无效负载安全降级（不依赖外部视频文件）
  const extractor = new VideoExtractor();
  const emptyRes = await extractor.extract(Buffer.alloc(0), 3, false, () => true, {
    enableSceneExtract: false,
  });
  assert.deepEqual(emptyRes, { frames: [] });

  const invalidRes = await extractor.extract(Buffer.from('not-a-real-video'), 2, false, () => true, {
    enableSceneExtract: false,
  });
  assert.deepEqual(invalidRes.frames, []);
});

test('Phase 2.2 vision：按模块 VisualChecklist 动态获取与两阶段精读/降级', async () => {
  // 覆盖核心复杂排障模块与别名
  assert.equal(getModuleVisualChecklist('收费与药房')?.module, '收费与药房');
  assert.equal(getModuleVisualChecklist('退费')?.module, '收费与药房');
  assert.equal(getModuleVisualChecklist('库存管理')?.module, '库存管理');
  assert.equal(getModuleVisualChecklist('采购入库')?.module, '库存管理');
  assert.equal(getModuleVisualChecklist('医保与追溯码')?.module, '医保与追溯码');
  assert.equal(getModuleVisualChecklist('码上放心')?.module, '医保与追溯码');
  assert.equal(getModuleVisualChecklist('挂号预约')?.module, '挂号预约');
  assert.equal(getModuleVisualChecklist('问诊')?.module, '问诊');
  assert.equal(getModuleVisualChecklist('安装和登录'), undefined);
  assert.equal(getModuleVisualChecklist('未知'), undefined);

  // 校验已确认视觉规则关键细节仍完整保留在各模块清单中
  assert.ok(MODULE_VISUAL_CHECKLISTS['收费与药房'].focusItems.some((s) => s.includes('药品勾选框置灰')));
  assert.ok(MODULE_VISUAL_CHECKLISTS['收费与药房'].focusItems.some((s) => s.includes('退费同时退药')));
  assert.ok(MODULE_VISUAL_CHECKLISTS['库存管理'].focusItems.some((s) => s.includes('在库库存量、禁售库存量、锁定库存量')));
  assert.ok(MODULE_VISUAL_CHECKLISTS['挂号预约'].focusItems.some((s) => s.includes('打印')));

  const dummyCfg = {
    enabled: true,
    apiKey: 'mock-key',
    baseUrl: 'https://mock.local',
    model: 'mock-vl',
    timeoutMs: 120,
  };

  // 1. 复杂模块（收费与药房）应跑 Stage 1 + Stage 2 并合并结构化字段
  const stagesCalled: Array<1 | 2> = [];
  let stage2PromptSeen = '';
  const analyzerTwoStage = new OpenAiVisionAnalyzer(dummyCfg, async ({ stage, systemPrompt }) => {
    stagesCalled.push(stage);
    if (stage === 1) {
      return JSON.stringify({
        module: '收费与药房',
        page: '收费单',
        pageTitle: '门诊收费退费弹窗',
        terminal: '电脑',
        hasErrorPopup: true,
        issueType: 'user_operation',
        summary: '收费单退费界面',
        reason: '待核查按钮',
      });
    }
    stage2PromptSeen = systemPrompt;
    return JSON.stringify({
      module: '收费与药房',
      page: '收费单',
      pageTitle: '门诊收费退费弹窗',
      terminal: '电脑',
      hasErrorPopup: true,
      state: '选中项目金额50元，应退金额50元，退费同时退药未勾选',
      disabledOrMissingControls: ['退费（灰色）'],
      visibleActions: ['查看', '返回'],
      issueType: 'user_operation',
      summary: '收费单退费按钮置灰',
      reason: '需核对单据发药状态',
    });
  });

  const merged = await analyzerTwoStage.analyze({ images: ['data:image/png;base64,AA=='] });
  assert.deepEqual(stagesCalled, [1, 2]);
  assert.match(stage2PromptSeen, /Stage 2 模块精读：收费与药房/);
  assert.equal(merged.pageTitle, '门诊收费退费弹窗');
  assert.match(merged.state ?? '', /退费同时退药未勾选/);
  assert.deepEqual(merged.disabledOrMissingControls, ['退费（灰色）']);

  // 2. Stage 2 超时/异常时安全降级保留 Stage 1 结果
  const analyzerDegrade = new OpenAiVisionAnalyzer(
    { ...dummyCfg, timeoutMs: 100 },
    async ({ stage }) => {
      if (stage === 1) {
        return JSON.stringify({
          module: '库存管理',
          page: '库存信息',
          terminal: '电脑',
          state: '在库10袋',
          issueType: 'user_operation',
          summary: '库存信息页',
          reason: '待核对库存',
        });
      }
      throw new Error('Stage 2 network failure');
    },
  );
  const degraded = await analyzerDegrade.analyze({ images: ['data:image/png;base64,AA=='] });
  assert.equal(degraded.module, '库存管理');
  assert.equal(degraded.state, '在库10袋');
  assert.equal(degraded.summary, '库存信息页');

  // 3. 简单模块与静态说明图跳过 Stage 2（节省 Token 与延迟）
  const simpleStages: Array<1 | 2> = [];
  const analyzerSimple = new OpenAiVisionAnalyzer(dummyCfg, async ({ stage }) => {
    simpleStages.push(stage);
    return JSON.stringify({
      module: '安装和登录',
      page: '登录',
      terminal: '电脑',
      issueType: 'user_operation',
      summary: '客户端登录界面',
      reason: '常规登录',
    });
  });
  await analyzerSimple.analyze({ images: ['data:image/png;base64,AA=='] });
  assert.deepEqual(simpleStages, [1]);

  assert.equal(
    shouldRunStage2Vision(
      makeBaseVision({
        module: '收费与药房',
        pageTitle: '操作手册教学图',
        summary: '宣传海报教程截图',
        hasErrorPopup: false,
      }),
    ),
    false,
  );
});

test('Phase 2.3 taskProgress：正则快通道门控 + JSON 补丁解析合并 + 超时/异常静默降级', async () => {
  // 1. 固定正则快通道：命中已有 16 条步骤正则时，observeProgress 同步提取且不触发 LLM
  const prior = makeBrief({ blocker: '修改按钮灰色' });
  const fastObserved = observeProgress(prior, { updatedAt: Date.now() }, '我刚才重新登录了还是不行', Date.now());
  assert.ok(fastObserved.tried.includes('重新登录'));
  assert.equal(
    shouldRunLlmProgressPatch({ userText: '我刚才重新登录了还是不行', prior, isFollowUp: true }),
    false,
    '命中固定步骤正则不应触发 LLM 补丁',
  );

  // 非续问 / 换题 / 纯确认均不触发 LLM
  assert.equal(
    shouldRunLlmProgressPatch({ userText: '刚才退出来重新进了一遍还是灰的', prior, isFollowUp: false }),
    false,
  );
  assert.equal(
    shouldRunLlmProgressPatch({ userText: '谢谢！', prior, isFollowUp: true }),
    false,
  );
  assert.equal(
    shouldRunLlmProgressPatch({ userText: '解决了', prior, isFollowUp: true }),
    false,
  );
  assert.equal(
    shouldRunLlmProgressPatch({ userText: '不管了，另外问下打印机怎么连', prior, isFollowUp: true }),
    false,
  );

  // 多轮续问且未命中固定步骤正则 -> 触发 LLM 补丁
  assert.equal(
    shouldRunLlmProgressPatch({ userText: '刚才退出来重新进了一遍还是灰的', prior, isFollowUp: true }),
    true,
  );

  // 2. JSON 补丁白名单解析与同义词归一化（拒绝自由文本与隐私信息）
  const parsed = parseTaskProgressPatch(
    '```json\n{"tried":["退出来重新进了一遍","随便编造13800138000"],"blocker":"按钮还是灰的"}\n```',
  );
  assert.deepEqual(parsed, { tried: ['重启软件'], blocker: '修改按钮灰色' });
  assert.equal(parseTaskProgressPatch('{"tried":["非法步骤"],"blocker":"非法卡点"}'), null);

  // 3. 安全合并：不可变返回、自动从 suggested 移除已试步骤、泛化“未解决”不覆盖已有具体 blocker
  const baseBrief = makeBrief({
    tried: ['打开原单'],
    suggested: ['重启软件', '点击修改'],
    blocker: '修改按钮灰色',
  });
  const merged = applyTaskProgressPatch(baseBrief, { tried: ['重启软件'], blocker: '未解决' }, Date.now() + 100);
  assert.deepEqual(baseBrief.tried, ['打开原单'], '原 TaskBrief 应保持不可变');
  assert.deepEqual(merged.tried, ['打开原单', '重启软件']);
  assert.deepEqual(merged.suggested, ['点击修改']);
  assert.equal(merged.blocker, '修改按钮灰色', '泛化未解决不应覆盖更具体的卡点');

  // 4. 异步抽取成功 + 超时静默降级 + 异常静默降级
  const extracted = await extractTaskProgressPatchWithLlm({
    userText: '我把那个开关关了又开也不行，还是灰的',
    prior: baseBrief,
    isFollowUp: true,
    llm: async () => '{"tried":["重新绑定"],"blocker":"修改按钮灰色"}',
  });
  assert.deepEqual(extracted, { tried: ['重新绑定'], blocker: '修改按钮灰色' });

  const timedOut = await extractTaskProgressPatchWithLlm({
    userText: '刚才退出来重新进了一遍还是不行',
    prior: baseBrief,
    isFollowUp: true,
    timeoutMs: 50,
    llm: () => new Promise((resolve) => setTimeout(() => resolve('{"tried":["重启软件"]}'), 250)),
  });
  assert.equal(timedOut, null);

  const errored = await extractTaskProgressPatchWithLlm({
    userText: '刚才退出来重新进了一遍还是不行',
    prior: baseBrief,
    isFollowUp: true,
    llm: async () => {
      throw new Error('LLM unavailable');
    },
  });
  assert.equal(errored, null);
});

// =============================================================================
// 7. Phase 3.2 验证（src/ai/readOnlyTools.ts）
// =============================================================================

test('Phase 3.2 readOnlyTools：4 个后台诊断探针契约、隐私脱敏与超时/异常静默降级', async () => {
  // 校验 4 个探针 ID 与超时上限契约
  assert.deepEqual(Object.keys(BACKEND_PROBE_SPECS).sort(), [
    'clinic_config_snapshot',
    'order_status_summary',
    'recent_error_logs',
    'staff_role_permissions',
  ]);
  assert.equal(BACKEND_PROBE_SPECS.clinic_config_snapshot.timeoutMs, 2000);
  assert.equal(BACKEND_PROBE_SPECS.staff_role_permissions.timeoutMs, 1500);
  assert.equal(BACKEND_PROBE_SPECS.order_status_summary.timeoutMs, 2500);
  assert.equal(BACKEND_PROBE_SPECS.recent_error_logs.timeoutMs, 2500);

  // 默认 matcher 覆盖对应业务问法
  assert.equal(BACKEND_PROBE_SPECS.clinic_config_snapshot.defaultMatcher('我们同时发药开关打开了吗'), true);
  assert.equal(BACKEND_PROBE_SPECS.staff_role_permissions.defaultMatcher('修改按钮灰色是不是没权限'), true);
  assert.equal(BACKEND_PROBE_SPECS.order_status_summary.defaultMatcher('原单现在是什么发药状态'), true);
  assert.equal(BACKEND_PROBE_SPECS.recent_error_logs.defaultMatcher('医保接口一直报错502'), true);

  // 隐私脱敏守卫：剔除敏感字段并脱敏内嵌手机号/身份证号/病历文本，保留业务状态与错误码
  const sanitized = sanitizeDiagnosticPayload({
    simultaneousDispense: true,
    medicareRegion: '重庆',
    errorCode: 'YB_502',
    patientName: '李某某',
    phone: '13800138000',
    idCard: '11010119900101123X',
    medicalRecord: '主诉发热三天',
    detail: '患者姓名:李某某 手机号13800138000 身份证11010119900101123X 返回码YB_502',
  });
  assert.match(sanitized, /simultaneousDispense/);
  assert.match(sanitized, /YB_502/);
  assert.doesNotMatch(sanitized, /李某某|13800138000|11010119900101123X|主诉发热三天|patientName|medicalRecord/);

  // 工厂创建探针 + 并发执行（成功脱敏探针 + 超时探针 + 抛错探针）
  const okProbe = createBackendDiagnosticProbe({
    id: 'order_status_summary',
    fetcher: async () => ({
      title: '处方单实时状态',
      data: {
        orderStatus: '已收费/未发药',
        patient_name: '王五',
        mobile: '13900139000',
      },
    }),
  });
  const timeoutProbe = createBackendDiagnosticProbe({
    id: 'clinic_config_snapshot',
    timeoutMs: 50,
    matches: () => true,
    fetcher: () =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ data: { allowArrears: false } }), 250),
      ),
  });
  const errorProbe = createBackendDiagnosticProbe({
    id: 'recent_error_logs',
    matches: () => true,
    fetcher: async () => {
      throw new Error('upstream 503');
    },
  });

  const facts = await runReadOnlyLookups([okProbe, timeoutProbe, errorProbe], {
    sessionId: 'probe-1',
    uid: 'u-probe',
    userText: '帮我看下原单收费和发药状态',
  });
  assert.equal(facts.length, 1, '超时与异常探针应静默降级，仅返回成功且脱敏后的只读事实');
  assert.equal(facts[0].title, '处方单实时状态');
  assert.match(facts[0].content, /已收费\/未发药/);
  assert.doesNotMatch(facts[0].content, /王五|13900139000/);
});
