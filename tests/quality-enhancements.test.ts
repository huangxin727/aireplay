import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import Fastify from 'fastify';

import { loadConfig } from '../src/config/env.js';
import { RpaRuntimeController, type SessionSummary } from '../src/rpa/runtimeState.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import {
  MISSING_GUIDE_FOLLOWUP_RE,
  classifyHandoffBucket,
  clusterHandoffs,
  extractGuideGapItems,
  qualityRoutes,
  summarizeHandoffBuckets,
} from '../src/rpa/quality.js';

import * as orchestratorMod from '../src/ai/orchestrator.js';
import * as handoffFormatterMod from '../src/ai/handoffFormatter.js';
import * as companionMediaMod from '../src/ai/companionMedia.js';
import * as preGatesMod from '../src/ai/preGates.js';
import * as domainFastPathsMod from '../src/ai/domainFastPaths.js';

// =============================================================================
// 1. classifyHandoffBucket & clusterHandoffs 分桶与置顶排序
// =============================================================================

test('classifyHandoffBucket：准确区分操作盲区(operation_gap)与合理排查(expected_troubleshoot)', () => {
  // 操作类问题 -> operation_gap
  assert.equal(classifyHandoffBucket('怎么打印处方模板', '知识库未检索到'), 'operation_gap');
  assert.equal(classifyHandoffBucket('挂单在哪里修改', '超出知识库范围'), 'operation_gap');
  assert.equal(classifyHandoffBucket('采购入库能不能导入模板', '知识库未覆盖'), 'operation_gap');
  assert.equal(classifyHandoffBucket('排队小票纸张怎么设置', '答复复核未通过'), 'operation_gap');

  // 排查报错 / 按钮灰置 / 权限 / 高受挫 / 对不上 -> expected_troubleshoot
  assert.equal(classifyHandoffBucket('点击收费报错 500 闪退', '疑似系统Bug'), 'expected_troubleshoot');
  assert.equal(classifyHandoffBucket('收费单退费按钮灰色点不了', '追问后信息仍不足'), 'expected_troubleshoot');
  assert.equal(classifyHandoffBucket('怎么修改入库单', '账号权限不足需后台核查'), 'expected_troubleshoot');
  assert.equal(classifyHandoffBucket('怎么打印小票', '客户隐性受挫度高(80分)自动转人工'), 'expected_troubleshoot');
  assert.equal(classifyHandoffBucket('库存数量和账面对不上', '需排查单据'), 'expected_troubleshoot');
});

test('clusterHandoffs 与 summarizeHandoffBuckets：默认 operation_gap 置顶且桶内按频次降序', () => {
  const clusters = clusterHandoffs([
    { question: '点击保存报错 500 闪退', reason: '疑似系统Bug' },
    { question: '接口超时报错 502', reason: '疑似系统Bug' },
    { question: '退费按钮灰色无法点击', reason: '需核实单据状态' },
    { question: '怎么打印处方模板', reason: '知识库未检索到' },
    { question: '挂单在哪里修改', reason: '知识库未检索到' },
    { question: '排班在哪里设置', reason: '答复复核未通过' },
  ]);

  assert.ok(clusters.length >= 3);
  // operation_gap 必须排在 expected_troubleshoot 之前
  const firstTroubleshootIdx = clusters.findIndex((c) => c.bucket === 'expected_troubleshoot');
  const lastOperationGapIdx = clusters.map((c) => c.bucket).lastIndexOf('operation_gap');
  assert.ok(lastOperationGapIdx >= 0, '应包含 operation_gap 聚类');
  assert.ok(firstTroubleshootIdx > lastOperationGapIdx, 'operation_gap 必须默认置顶于 expected_troubleshoot 之前');

  // 同桶内按 count 降序
  const opClusters = clusters.filter((c) => c.bucket === 'operation_gap');
  assert.equal(opClusters[0].count, 2);
  assert.equal(opClusters[1].count, 1);

  const stats = summarizeHandoffBuckets(clusters);
  assert.equal(stats.total, 6);
  assert.equal(stats.operationGapCount, 3);
  assert.equal(stats.expectedTroubleshootCount, 3);
  assert.equal(stats.operationGapRate, 50);
});

// =============================================================================
// 2. extractGuideGapItems 标红图缺口扫描、过滤与脱敏 + /quality/data 集成
// =============================================================================

test('extractGuideGapItems：仅捕获 AI 有效回复后的找不到入口追问，排除 clarify/handoff 并脱敏', () => {
  assert.equal(MISSING_GUIDE_FOLLOWUP_RE.test('找不到按钮在哪点呀'), true);
  assert.equal(MISSING_GUIDE_FOLLOWUP_RE.test('页面上看不到这个入口'), true);
  assert.equal(MISSING_GUIDE_FOLLOWUP_RE.test('具体位置是哪个按钮？'), true);

  const now = Date.now();
  const sessions: Array<Pick<SessionSummary, 'sessionId' | 'messages' | 'diagnosis'>> = [
    // 1. 合法命中：AI 有效回复（kb_rag_llm）后客户追问“找不到/在哪点”，且含敏感手机号/身份证需脱敏
    {
      sessionId: 's-hit-1',
      diagnosis: '模块:打印设备',
      messages: [
        {
          role: 'visitor',
          text: '怎么设置处方打印模板，联系13800138000',
          time: now - 3000,
        },
        {
          role: 'ai',
          text: '请进入【管理】-【打印设置】选择处方模板并保存。',
          time: now - 2000,
          evidence: {
            workflows: [],
            sources: ['打印设置'],
            expectedImages: 0,
            sentImages: 0,
            hasVideo: false,
            source: 'kb_rag_llm',
          },
        },
        {
          role: 'visitor',
          text: '我在电脑上找不到打印设置在哪个按钮，身份证11010119900101123X',
          time: now - 1000,
        },
      ],
    },
    // 2. 不应命中：AI 上一条为 clarify（追问），不是有效操作解答
    {
      sessionId: 's-clarify-skip',
      messages: [
        { role: 'visitor', text: '怎么修改单据', time: now - 3000 },
        {
          role: 'ai',
          text: '请问您用的是电脑端还是手机端？',
          time: now - 2000,
          evidence: {
            workflows: [],
            sources: [],
            expectedImages: 0,
            sentImages: 0,
            hasVideo: false,
            source: 'clarify',
          },
        },
        { role: 'visitor', text: '找不到入口在哪点', time: now - 1000 },
      ],
    },
    // 3. 不应命中：AI 上一条为 handoff 或后续系统已转人工
    {
      sessionId: 's-handoff-skip',
      messages: [
        { role: 'visitor', text: '系统报错500', time: now - 4000 },
        {
          role: 'ai',
          text: '我马上转人工同事处理',
          time: now - 3000,
          meta: '来源: handoff',
        },
        { role: 'visitor', text: '看不到按钮在哪', time: now - 2000 },
      ],
    },
    // 4. 不应命中：AI 有效回复后中间夹了系统转人工消息
    {
      sessionId: 's-sys-handoff-skip',
      messages: [
        { role: 'visitor', text: '挂单怎么修改', time: now - 4000 },
        {
          role: 'ai',
          text: '请在零售收费页面打开挂单列表修改。',
          time: now - 3000,
          evidence: {
            workflows: [],
            sources: ['挂单'],
            expectedImages: 0,
            sentImages: 0,
            hasVideo: false,
            source: 'kb_faq_direct',
          },
        },
        { role: 'system', text: '已触发转人工接管', time: now - 2500 },
        { role: 'visitor', text: '找不到在哪里点', time: now - 2000 },
      ],
    },
  ];

  const gaps = extractGuideGapItems(sessions);
  assert.equal(gaps.length, 1, '应仅捕获 AI 有效回复后的找不到入口追问');
  assert.equal(gaps[0].sessionId, 's-hit-1');
  assert.equal(gaps[0].module, '打印设备');
  assert.match(gaps[0].followUpText, /找不到/);
  assert.doesNotMatch(
    JSON.stringify(gaps[0]),
    /13800138000|11010119900101123X/,
    'guideGapItems 必须完成手机号与身份证号脱敏',
  );
});

test('/quality/data 接口返回 guideGapItems、带 bucket 的 handoffClusters 与 handoffBucketStats', async (t) => {
  const cfg = loadConfig();
  Object.assign(cfg.console, { stateFile: '', metricsFile: '', dbFile: '', alertWebhookUrl: '' });
  const runtime = new RpaRuntimeController(cfg, new InMemorySessionStore());

  // 注入一条有效回复后追问“找不到入口”的会话
  runtime.appendSessionMessage('sess-gap-api', '诊所A', {
    role: 'visitor',
    text: '怎么设置处方打印模板',
  });
  runtime.appendSessionMessage('sess-gap-api', '诊所A', {
    role: 'ai',
    text: '请进入【管理】-【打印设置】勾选处方模板并保存。',
    evidence: {
      workflows: [],
      sources: ['打印设置'],
      expectedImages: 0,
      sentImages: 0,
      hasVideo: false,
      source: 'kb_rag_llm',
    },
  });
  runtime.appendSessionMessage('sess-gap-api', '诊所A', {
    role: 'visitor',
    text: '点进去看不到打印设置在哪个按钮呀',
  });

  // 注入两条转人工会话（1 条操作盲区 + 1 条合理排查）
  runtime.upsertSession('sess-op-gap', {
    title: '诊所B',
    status: 'human',
    lastVisitorText: '怎么打印处方模板',
    handoffReason: '知识库未检索到',
  });
  runtime.upsertSession('sess-trouble', {
    title: '诊所C',
    status: 'human',
    lastVisitorText: '收费单报错 500 闪退',
    handoffReason: '疑似系统Bug',
  });

  const app = Fastify();
  t.after(() => app.close());
  app.register(qualityRoutes, { runtime });

  const res = await app.inject({ url: '/quality/data' });
  assert.equal(res.statusCode, 200);
  const data = res.json() as {
    guideGapItems: Array<{ sessionId: string; followUpText: string; module: string }>;
    handoffClusters: Array<{ category: string; bucket: string; count: number }>;
    handoffBucketStats: {
      total: number;
      operationGapCount: number;
      expectedTroubleshootCount: number;
      operationGapRate: number;
    };
  };

  assert.ok(Array.isArray(data.guideGapItems));
  assert.ok(data.guideGapItems.some((g) => g.sessionId === 'sess-gap-api'));
  assert.ok(Array.isArray(data.handoffClusters));
  assert.ok(data.handoffClusters.length >= 2);
  assert.equal(data.handoffClusters[0].bucket, 'operation_gap', 'operation_gap 应置顶返回');
  assert.ok(data.handoffBucketStats.operationGapCount >= 1);
  assert.ok(data.handoffBucketStats.expectedTroubleshootCount >= 1);
  assert.equal(
    data.handoffBucketStats.total,
    data.handoffBucketStats.operationGapCount + data.handoffBucketStats.expectedTroubleshootCount,
  );
  assert.ok(data.handoffBucketStats.operationGapRate > 0 && data.handoffBucketStats.operationGapRate < 100);
});

// =============================================================================
// 3. orchestrator.ts 瘦身结构（<= 1200 行）与拆分模块导出兼容校验
// =============================================================================

test('orchestrator.ts 瘦身结构与 4 个拆分模块导出完全兼容且行数 <= 1200', async () => {
  // 1. 精确核查 orchestrator.ts 行数 <= 1200
  const orchestratorPath = path.resolve(process.cwd(), 'src/ai/orchestrator.ts');
  const orchestratorLines = (await fs.readFile(orchestratorPath, 'utf8')).split(/\r?\n/).length;
  assert.ok(
    orchestratorLines <= 1200,
    `src/ai/orchestrator.ts 行数应 <= 1200，当前为 ${orchestratorLines} 行`,
  );

  // 2. 校验 4 个拆分模块与 orchestrator.ts re-export 引用一致且可正常调用
  assert.equal(orchestratorMod.buildHandoffSummary, handoffFormatterMod.buildHandoffSummary);
  assert.equal(orchestratorMod.buildWarmHandoffNotice, handoffFormatterMod.buildWarmHandoffNotice);
  assert.equal(orchestratorMod.formatCompactHandoffNote, handoffFormatterMod.formatCompactHandoffNote);
  assert.equal(orchestratorMod.inferSuggestedNextAction, handoffFormatterMod.inferSuggestedNextAction);
  assert.equal(orchestratorMod.pickCompanionMedia, companionMediaMod.pickCompanionMedia);
  assert.equal(orchestratorMod.isBriefAckOrThanks, companionMediaMod.isBriefAckOrThanks);
  assert.equal(orchestratorMod.USER_REJECT_AI_MUTE_MS, preGatesMod.USER_REJECT_AI_MUTE_MS);
  assert.equal(orchestratorMod.NEW_GROUP_ONBOARDING_REPLY, preGatesMod.NEW_GROUP_ONBOARDING_REPLY);
  assert.equal(
    orchestratorMod.isNewCustomerOnboardingServiceRequest,
    preGatesMod.isNewCustomerOnboardingServiceRequest,
  );
  assert.equal(typeof preGatesMod.runPreGates, 'function');
  assert.equal(typeof domainFastPathsMod.runDomainFastPaths, 'function');
  assert.equal(typeof orchestratorMod.ReplyOrchestrator, 'function');

  // 3. 冒烟调用拆分模块核心纯函数确认可用
  const summary = orchestratorMod.buildHandoffSummary({
    category: '打印设备',
    customerQuery: '处方打印模板怎么改',
    reason: '测试交接',
    urgency: 'normal',
  });
  assert.equal(summary.split('\n').length, 5);
  assert.equal(orchestratorMod.isBriefAckOrThanks('好的谢谢老师'), true);
  assert.equal(orchestratorMod.isBriefAckOrThanks('打印机怎么连接？'), false);
});
