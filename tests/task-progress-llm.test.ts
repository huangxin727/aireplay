import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config/env.js';
import {
  FileBackedSessionStore,
  InMemorySessionStore,
  cleanBrief,
  type ChatMessage,
} from '../src/store/memoryStore.js';
import { allTriedSteps, briefProgress, type TaskBrief } from '../src/store/taskBrief.js';
import {
  enrichProgressWithLlm,
  observeProgress,
  parseEnrichProgressPayload,
  shouldEnrichProgressWithLlm,
} from '../src/ai/taskProgress.js';
import { assessFrustration } from '../src/ai/frustration.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import type { VisionInput } from '../src/ai/vision.js';
import {
  DEFAULT_RUNTIME_FEATURE_FLAGS,
  RpaRuntimeController,
} from '../src/rpa/runtimeState.js';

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

// =============================================================================
// 1. TaskBrief 新字段持久化、恢复与 100% 隐私脱敏（cleanBrief + FileBackedSessionStore）
// =============================================================================

test('TaskBrief 新字段在 cleanBrief 与 FileBackedSessionStore 重启恢复后完整保留且 100% 脱敏', async () => {
  const dirty: TaskBrief = {
    at: Date.now(),
    facts: { goal: '采购入库单修改', terminal: '电脑' },
    tried: ['打开原单'],
    triedFreeform: [
      '切换管理员账号核对',
      '核对原单发药状态',
      '患者姓名:张三 联系13800138000',
      '13800138000', // 纯敏感信息脱敏为 [已遮盖] 后应被过滤掉
      '反审核后重试保存',
      '重开收费页刷新列表',
      '检查药房发药记录明细', // 超过 5 条上限时保留最新 5 条
    ],
    blocker: '未解决',
    blockerDetail: '患者:李四 身份证11010119900101123X 修改灰置',
    rejectedCauses: [
      '排除打印机硬件故障',
      '排除网络断连 13900139000',
      '排除非管理员权限问题',
      '排除浏览器缓存干扰', // 超过 3 条上限保留最新 3 条
    ],
    suggested: ['点击修改'],
  };

  const cleaned = cleanBrief(dirty);
  assert.ok(cleaned.triedFreeform && cleaned.triedFreeform.length <= 5);
  assert.ok(cleaned.triedFreeform.every((s) => s.length <= 16));
  assert.ok(cleaned.blockerDetail && cleaned.blockerDetail.length <= 30);
  assert.ok(cleaned.rejectedCauses && cleaned.rejectedCauses.length <= 3);
  assert.ok(cleaned.rejectedCauses.every((s) => s.length <= 20));
  assert.doesNotMatch(
    JSON.stringify(cleaned),
    /张三|李四|13800138000|13900139000|11010119900101123X/,
    'cleanBrief 必须 100% 遮盖患者姓名、手机号与身份证号',
  );

  // 落盘并重新实例化 FileBackedSessionStore 验证重启恢复完整保留且无敏感泄漏
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crm-taskbrief-persist-'));
  const stateFile = path.join(tmpDir, 'session-state.json');
  try {
    const store1 = new FileBackedSessionStore(stateFile);
    store1.saveTaskBrief('s-p23', dirty);
    store1.flushNow();

    const diskRaw = await fs.readFile(stateFile, 'utf8');
    assert.doesNotMatch(
      diskRaw,
      /张三|李四|13800138000|13900139000|11010119900101123X/,
      '落盘 JSON 严禁包含敏感原文',
    );

    const store2 = new FileBackedSessionStore(stateFile);
    const restored = store2.getTaskBrief('s-p23');
    assert.ok(restored, '重启恢复后应保留 TaskBrief');
    assert.deepEqual(restored?.tried, ['打开原单']);
    assert.ok((restored?.triedFreeform?.length ?? 0) >= 3);
    assert.ok(restored?.triedFreeform?.includes('反审核后重试保存'));
    assert.ok(restored?.blockerDetail && restored.blockerDetail.includes('[已遮盖]'));
    assert.equal(restored?.rejectedCauses?.length, 3);
    assert.ok(restored?.rejectedCauses?.includes('排除浏览器缓存干扰'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. briefProgress 合并去重与展示优先级
// =============================================================================

test('briefProgress：合并去重 tried + triedFreeform，优先展示 blockerDetail 并追加已排除原因', () => {
  const b = makeBrief({
    tried: ['打开原单', '点击修改'],
    triedFreeform: ['点击修改', '切换管理员账号', '关闭同时发药开关'],
    blocker: '未解决',
    blockerDetail: '右侧仅显示查看和打印，无修改按钮',
    rejectedCauses: ['已确认不是店员权限问题', '已确认单据未发药'],
  });

  assert.deepEqual(allTriedSteps(b), ['打开原单', '点击修改', '切换管理员账号', '关闭同时发药开关']);
  const text = briefProgress(b);
  assert.match(text, /客户已尝试：打开原单、点击修改、切换管理员账号、关闭同时发药开关/);
  assert.match(text, /当前卡点：右侧仅显示查看和打印，无修改按钮/);
  assert.doesNotMatch(text, /当前卡点：未解决/, '存在更具体 blockerDetail 时不应退回展示泛化“未解决”');
  assert.match(text, /已排除原因：已确认不是店员权限问题、已确认单据未发药/);
});

// =============================================================================
// 3. enrichProgressWithLlm 双通道触发门控、口语抽取、否定保护与降级
// =============================================================================

test('shouldEnrichProgressWithLlm：严格校验 4 项触发门控条件', () => {
  const prior = makeBrief({ tried: ['打开原单'] });
  const history = [msg('user', '采购入库单改不了'), msg('assistant', '请问您试过切换管理员账号吗？')];
  const noNewStepObserved = observeProgress(prior, { updatedAt: Date.now() }, '我切换管理员账号看了还是灰的', Date.now());

  // 1. 开关关闭 -> false
  assert.equal(
    shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: false,
      aiMode: 'llm',
      userText: '我切换管理员账号看了还是灰的',
      history,
      prior,
      observed: noNewStepObserved,
    }),
    false,
  );

  // 2. 非 LLM 模式 -> false
  assert.equal(
    shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: true,
      aiMode: 'mock',
      userText: '我切换管理员账号看了还是灰的',
      history,
      prior,
      observed: noNewStepObserved,
    }),
    false,
  );

  // 3. 首轮（无 assistant 历史）-> false
  assert.equal(
    shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: true,
      aiMode: 'llm',
      userText: '我切换管理员账号看了还是灰的',
      history: [msg('user', '你好')],
      prior,
      observed: noNewStepObserved,
    }),
    false,
  );

  // 4. 切换话题 -> false
  assert.equal(
    shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: true,
      aiMode: 'llm',
      userText: '算了不管这个了，另外问下打印机怎么连接',
      history,
      prior,
      observed: noNewStepObserved,
    }),
    false,
  );

  // 5. 短句 (<5字) -> false
  assert.equal(
    shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: true,
      aiMode: 'llm',
      userText: '还是不行',
      history,
      prior,
      observed: noNewStepObserved,
    }),
    false,
  );

  // 6. 通道 1 已新增固定步骤且提取出具体 blocker（非未解决）-> false（走零延迟快通道）
  const fastHitObserved = observeProgress(
    prior,
    { updatedAt: Date.now(), editButton: '灰色' },
    '我刚才重新登录了，修改按钮还是灰色的',
    Date.now(),
  );
  assert.equal(
    shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: true,
      aiMode: 'llm',
      userText: '我刚才重新登录了，修改按钮还是灰色的',
      history,
      prior,
      observed: fastHitObserved,
    }),
    false,
  );

  // 7. 满足全部条件且通道 1 未命中新步骤 -> true
  assert.equal(
    shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: true,
      aiMode: 'llm',
      userText: '我切换管理员账号看了还是灰的',
      history,
      prior,
      observed: noNewStepObserved,
    }),
    true,
  );
});

test('enrichProgressWithLlm：口语动作抽取、否定保护、隐私清洗、超时与非法 JSON 静默降级', async () => {
  const prior = makeBrief({ tried: ['打开原单'] });
  const history = [
    msg('user', '收费单修改按钮点不了'),
    msg('assistant', '您方便先用管理员账号进原单核对一下是否发药吗？'),
  ];

  // 1. 正常口语抽取：写入 triedFreeform / blockerDetail / rejectedCauses 并脱敏
  const userText = '我换了管理员账号看原单，也确认没发药，但右侧只有查看按钮没有修改';
  const observed = observeProgress(prior, { updatedAt: Date.now() }, userText, Date.now());
  const enriched = await enrichProgressWithLlm({
    prior,
    observed,
    userText,
    history,
    taskProgressLlmFallback: true,
    aiMode: 'llm',
    llm: async () =>
      JSON.stringify({
        tried: ['切换管理员账号', '核对原单未发药'],
        blocker: '右侧仅见查看无修改按钮',
        rejected: ['已排除未发药原因', '排除患者:张三 13800138000'],
      }),
  });
  assert.deepEqual(enriched.triedFreeform, ['切换管理员账号', '核对原单未发药']);
  assert.equal(enriched.blockerDetail, '右侧仅见查看无修改按钮');
  assert.ok(enriched.rejectedCauses?.includes('已排除未发药原因'));
  assert.doesNotMatch(JSON.stringify(enriched), /张三|13800138000/);

  // 2. 否定保护：客户只说“还没试过/不敢点/如果…”，即使模型幻觉输出 tried，代码层也必须拦截
  for (const negText of [
    '我还没试过反审核，不敢点怕影响账目数据',
    '如果我点退费同时退药会不会把库存扣错？',
  ]) {
    const parsed = parseEnrichProgressPayload(
      JSON.stringify({
        tried: ['点击反审核', '勾选退费同时退药'],
        blocker: '担心影响数据',
        rejected: [],
      }),
      negText,
    );
    assert.equal(parsed?.tried, undefined, `否定/假设句「${negText}」绝不可写入 tried`);
  }

  // 混合句：前面已做过某事，后面说没试过另一件事 -> 只放行肯定动作，拦截否定动作
  const mixedParsed = parseEnrichProgressPayload(
    JSON.stringify({
      tried: ['切换管理员账号', '点击反审核'],
      blocker: '不敢点反审核',
    }),
    '我切换管理员账号看了，但是还没试过反审核',
  );
  assert.deepEqual(mixedParsed?.tried, ['切换管理员账号']);

  // 3. 超时静默降级回通道 1 结果
  const timedOut = await enrichProgressWithLlm({
    prior,
    observed,
    userText,
    history,
    taskProgressLlmFallback: true,
    aiMode: 'llm',
    timeoutMs: 40,
    llm: () =>
      new Promise((resolve) =>
        setTimeout(() => resolve('{"tried":["超时动作"],"blocker":"超时卡点"}'), 250),
      ),
  });
  assert.deepEqual(timedOut, observed);

  // 4. 非法 JSON / 抛错静默降级回通道 1 结果
  const badJson = await enrichProgressWithLlm({
    prior,
    observed,
    userText,
    history,
    taskProgressLlmFallback: true,
    aiMode: 'llm',
    llm: async () => '这不是合法JSON内容',
  });
  assert.deepEqual(badJson, observed);

  const thrown = await enrichProgressWithLlm({
    prior,
    observed,
    userText,
    history,
    taskProgressLlmFallback: true,
    aiMode: 'llm',
    llm: async () => {
      throw new Error('upstream 502');
    },
  });
  assert.deepEqual(thrown, observed);
});

// =============================================================================
// 4. 端到端联动：通道 2 进度 -> frustration 评分 + HandoffTicket + 视觉开关透传 + 5 开关持久化
// =============================================================================

test('端到端联动：通道 2 抽取反哺 frustration 评分与 5 行 HandoffTicket，并透传 visionDynamicChecklist', async () => {
  // 4a. frustration 直接统计 tried + triedFreeform 并优先展示 blockerDetail
  const f = assessFrustration({
    userText: '还在看，没解决',
    history: [
      msg('assistant', '追问1', { clarification: true }),
      msg('assistant', '追问2', { clarification: true }),
    ],
    brief: makeBrief({
      tried: ['打开原单'],
      triedFreeform: ['切换管理员账号'],
      blocker: '未解决',
      blockerDetail: '右侧仅显示查看无修改入口',
    }),
  });
  // 单次试后 unresolved (+15) + 多轮拉扯 2 步 (+20) = 35
  assert.equal(f.score, 35);
  assert.ok(f.signals.some((s) => s.includes('右侧仅显示查看无修改入口')));

  // 4b. ReplyOrchestrator 开启 taskProgressLlmFallback + enableFrustrationAutoHandoff 端到端联动
  const config = loadConfig();
  config.ai.mode = 'llm';
  config.ai.inlineVerify = false;
  config.kb.enabled = true;
  config.kb.strictMode = true;
  config.kb.catalogRoutingEnabled = false;
  config.kb.minScore = 0.05;
  config.vision.enabled = true;

  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-bill-p23',
      source: '操作手册 > 收费单',
      isFaq: false,
      question: '收费单怎么修改',
      content: '进入【收费】核对原单状态。',
    },
  ]);

  let progressLlmCalls = 0;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    progressLlmFn: async () => {
      progressLlmCalls += 1;
      return JSON.stringify({
        tried: ['切换管理员账号', '关闭同时发药开关'],
        blocker: '退费按钮始终置灰点不动',
        rejected: ['已排除账号权限不足'],
      });
    },
    replyGenerator: {
      async generateReply() {
        return '常规回复';
      },
    },
  });

  const sid = 'p23-e2e-handoff';
  store.appendHistory(sid, msg('user', '收费单怎么修改不了'), 12);
  store.appendHistory(sid, msg('assistant', '请问您切换管理员账号核对过吗？', { clarification: true }), 12);
  store.appendHistory(sid, msg('user', '还是不行'), 12);
  store.appendHistory(sid, msg('assistant', '同时发药开关那边核对了吗？', { clarification: true }), 12);
  store.mergeDiagnosisState(sid, {
    module: '收费与药房',
    page: '收费单',
    terminal: '电脑',
    goal: '修改已收费单据',
  });
  store.saveTaskBrief(sid, makeBrief({ tried: [] }));

  // 客户本轮口语反馈：未命中 16 条固定步骤正则，靠通道 2 补抽 2 个口语动作 + 具体卡点，
  // 从而触发：焦躁(+25) + 连续2轮未解决(+30) + 多轮拉扯(+20，依赖通道2补出的2步triedFreeform与blockerDetail) = 75 (high)
  const decision = await bot.decide({
    sessionId: sid,
    uid: 'u-p23',
    userText: '患者等着排队半天了，换了管理员也关了那个开关还是不行',
    featureFlags: {
      taskProgressLlmFallback: true,
      enableFrustrationAutoHandoff: true,
    },
  });

  assert.equal(progressLlmCalls, 1, '应触发一次通道 2 轻量进度补抽');
  assert.equal(decision.action, 'handoff', '通道 2 反哺受挫度达到 high 后应触发 Warm Handoff');
  if (decision.action !== 'handoff') return;
  assert.equal(decision.frustration?.level, 'high');
  assert.ok((decision.frustration?.score ?? 0) >= 70);
  assert.equal(decision.handoffTicket?.urgency, 'urgent');
  assert.equal(decision.handoffTicket?.currentBlocker, '退费按钮始终置灰点不动');
  assert.ok(decision.handoffTicket?.triedSteps?.includes('切换管理员账号'));
  assert.ok(decision.handoffTicket?.triedSteps?.includes('关闭同时发药开关'));
  assert.match(decision.handoffSummary, /切换管理员账号/);
  assert.match(decision.handoffSummary, /退费按钮始终置灰点不动/);

  // 4c. Orchestrator 将 featureFlags.visionDynamicChecklist 透传到 visionAnalyzer.analyze
  let seenDynamicChecklist: boolean | undefined;
  const botVision = new ReplyOrchestrator({
    config,
    store: new InMemorySessionStore(),
    kbRetriever: kb,
    visionAnalyzer: {
      async analyze(input: VisionInput) {
        seenDynamicChecklist = input.dynamicChecklist;
        return {
          module: '收费与药房',
          page: '收费单',
          terminal: '电脑',
          errorText: '',
          issueType: 'user_operation',
          summary: '收费单界面',
          reason: '核对',
        };
      },
    },
    replyGenerator: {
      async generateReply() {
        return '老师您好，请在收费单页面核对原单状态。';
      },
    },
  });
  await botVision.decide({
    sessionId: 'p23-vis-flag',
    uid: 'u-vis',
    userText: '帮我看下收费单',
    images: ['data:image/png;base64,AA=='],
    featureFlags: { visionDynamicChecklist: false },
  });
  assert.equal(seenDynamicChecklist, false, 'Orchestrator 应将 visionDynamicChecklist 透传给 VisionAnalyzer');
});

test('RuntimeState：Phase 2 新增 3 个开关与既有 2 个开关持久化及双向兼容同步', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crm-phase2-flags-'));
  const runtimeConfigFile = path.join(tmpDir, 'runtime-config.json');
  try {
    const cfg1 = loadConfig();
    Object.assign(cfg1.console, {
      runtimeConfigFile,
      alertWebhookUrl: '',
      metricsFile: '',
      stateFile: '',
      dbFile: '',
    });
    const rt1 = new RpaRuntimeController(cfg1, new InMemorySessionStore());

    // 默认值：visionDynamicChecklist=true, videoSceneScanEnabled=true, taskProgressLlmFallback=false
    assert.equal(DEFAULT_RUNTIME_FEATURE_FLAGS.visionDynamicChecklist, true);
    assert.equal(DEFAULT_RUNTIME_FEATURE_FLAGS.videoSceneScanEnabled, true);
    assert.equal(DEFAULT_RUNTIME_FEATURE_FLAGS.taskProgressLlmFallback, false);
    assert.deepEqual(rt1.getFeatureFlags(), DEFAULT_RUNTIME_FEATURE_FLAGS);

    // 更新 videoSceneScanEnabled=false 时应同步 enableVideoSceneExtract=false
    rt1.updateFeatureFlags({
      visionDynamicChecklist: false,
      videoSceneScanEnabled: false,
      taskProgressLlmFallback: true,
    });
    assert.equal(rt1.getFeatureFlags().enableVideoSceneExtract, false);
    assert.equal(rt1.getFeatureFlags().videoSceneScanEnabled, false);

    // 重启重新加载持久化文件校验
    const cfg2 = loadConfig();
    Object.assign(cfg2.console, {
      runtimeConfigFile,
      alertWebhookUrl: '',
      metricsFile: '',
      stateFile: '',
      dbFile: '',
    });
    const rt2 = new RpaRuntimeController(cfg2, new InMemorySessionStore());
    assert.equal(rt2.getFeatureFlags().visionDynamicChecklist, false);
    assert.equal(rt2.getFeatureFlags().videoSceneScanEnabled, false);
    assert.equal(rt2.getFeatureFlags().enableVideoSceneExtract, false);
    assert.equal(rt2.getFeatureFlags().taskProgressLlmFallback, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
