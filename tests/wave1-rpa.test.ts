import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { FileBackedSessionStore, InMemorySessionStore, type PendingTopic } from '../src/store/memoryStore.js';
import {
  AlertNotifier,
  formatHandoffTicketMarkdown,
  HANDOFF_TICKET_DEDUP_MS,
} from '../src/rpa/alertNotifier.js';
import {
  FILE_MEDIA_PLACEHOLDER,
  QiyuWorkbenchRpa,
  VIDEO_MEDIA_PLACEHOLDER,
  VISITOR_IMAGE_MAX_SIDE,
  VOICE_MEDIA_PLACEHOLDER,
  evaluateNonTextMediaFallback,
} from '../src/rpa/qiyuWorkbenchRpa.js';
import { sanitizeBlindEvalText } from '../scripts/build-blind-eval-set.js';
import { labels as replayLabels } from '../src/evaluation/replaySet.js';

test('memoryStore 解除 workflowId 2 值硬编码白名单并保留长度与字符安全校验', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave1-wf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');

  const store = new FileBackedSessionStore(file);
  const now = Date.now();

  // 支持任意合法非空 workflowId（不再局限于 采购入库纠错 / 新到货入库）
  store.saveTaskBrief('s1', {
    at: now,
    tried: [],
    suggested: [],
    facts: { workflowId: '医保对码入口' },
  });
  assert.equal(store.getTaskBrief('s1', now)?.facts.workflowId, '医保对码入口');

  store.saveTaskBrief('s2', {
    at: now,
    tried: [],
    suggested: [],
    facts: { workflowId: '  refund-partial-01  ' },
  });
  assert.equal(store.getTaskBrief('s2', now)?.facts.workflowId, 'refund-partial-01');

  // 非法值（空串、超长 >64、含换行控制字符）被安全剔除
  store.saveTaskBrief('s3', {
    at: now,
    tried: [],
    suggested: [],
    facts: { workflowId: '   ' },
  });
  assert.equal(store.getTaskBrief('s3', now)?.facts.workflowId, undefined);

  store.saveTaskBrief('s4', {
    at: now,
    tried: [],
    suggested: [],
    facts: { workflowId: 'a'.repeat(65) },
  });
  assert.equal(store.getTaskBrief('s4', now)?.facts.workflowId, undefined);

  store.saveTaskBrief('s5', {
    at: now,
    tried: [],
    suggested: [],
    facts: { workflowId: 'bad\nworkflow' },
  });
  assert.equal(store.getTaskBrief('s5', now)?.facts.workflowId, undefined);

  store.mergeDiagnosisState('s1', { workflowId: '码上放心一键入库' }, now);
  store.flushNow();

  const reloaded = new FileBackedSessionStore(file);
  assert.equal(reloaded.getTaskBrief('s1', now)?.facts.workflowId, '医保对码入口');
  assert.equal(reloaded.getTaskBrief('s2', now)?.facts.workflowId, 'refund-partial-01');
  assert.equal(reloaded.getDiagnosisState('s1', now)?.workflowId, '码上放心一键入库');
});

test('FileBackedSessionStore 落盘与重启完整保留 pendingTopics', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave1-topics-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');

  const store = new FileBackedSessionStore(file);
  const now = Date.now();
  const topics: PendingTopic[] = [
    {
      goal: '打印机不出小票',
      query: '打印机点击打印没反应怎么办',
      status: 'answered',
      reply: '请先检查打印设置和连接线。',
      active: false,
      workflowId: '打印异常排查',
    },
    {
      goal: '部分退费',
      query: '另外已收费单怎么部分退费',
      status: 'clarifying',
      active: true,
      workflowId: '收费退费流程',
      recent: [{ question: '是已发药还是未发药？', answer: '还没发药' }],
    },
  ];

  // 场景 A：伴随对话历史落盘
  store.mergeDiagnosisState('sess-multi', { goal: '打印与退费', pendingTopics: topics, workflowId: '收费退费流程' }, now);
  store.appendHistory('sess-multi', { role: 'user', content: '打印机没反应，另外怎么部分退费', timestamp: now }, 12);
  store.appendHistory('sess-multi', { role: 'assistant', content: '已先回答打印问题，退费请问发药了吗？', timestamp: now }, 12);

  // 场景 B：仅更新诊断状态（无 history）也应落盘保留 pendingTopics
  store.mergeDiagnosisState('sess-standalone', { pendingTopics: [topics[1]] }, now);
  store.flushNow();

  const reloaded = new FileBackedSessionStore(file);
  const restoredA = reloaded.getDiagnosisState('sess-multi', now + 1000);
  assert.ok(restoredA?.pendingTopics);
  assert.equal(restoredA.pendingTopics.length, 2);
  assert.equal(restoredA.pendingTopics[0].goal, '打印机不出小票');
  assert.equal(restoredA.pendingTopics[0].status, 'answered');
  assert.equal(restoredA.pendingTopics[0].workflowId, '打印异常排查');
  assert.equal(restoredA.pendingTopics[1].goal, '部分退费');
  assert.equal(restoredA.pendingTopics[1].active, true);
  assert.deepEqual(restoredA.pendingTopics[1].recent, [{ question: '是已发药还是未发药？', answer: '还没发药' }]);

  const restoredB = reloaded.getDiagnosisState('sess-standalone', now + 1000);
  assert.equal(restoredB?.pendingTopics?.length, 1);
  assert.equal(restoredB?.pendingTopics?.[0].goal, '部分退费');
});

test('memoryStore 会话静音冷却支持持久化、自动过期、clearTask 保留与 clearSession 清除', async (t) => {
  const mem = new InMemorySessionStore();
  const base = Date.now();
  assert.equal(mem.isSessionMuted('m1', base), false);

  mem.muteSession('m1', 60_000, '客户反感AI要求静默', base);
  assert.equal(mem.isSessionMuted('m1', base + 10_000), true);
  assert.equal(mem.getSessionMute('m1', base + 10_000)?.muteReason, '客户反感AI要求静默');

  // clearTask 不解除静音防打扰
  mem.clearTask('m1');
  assert.equal(mem.isSessionMuted('m1', base + 20_000), true);

  // 过期后自动失效
  assert.equal(mem.isSessionMuted('m1', base + 60_000), false);
  assert.equal(mem.getSessionMute('m1', base + 60_000), undefined);

  // clearSession 立即解除静音
  mem.muteSession('m2', 60_000, '防打扰', base);
  assert.equal(mem.isSessionMuted('m2', base + 1000), true);
  mem.clearSession('m2');
  assert.equal(mem.isSessionMuted('m2', base + 1000), false);

  // FileBackedSessionStore 落盘持久化与重启恢复
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave1-mute-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');

  const fsStore = new FileBackedSessionStore(file);
  const now = Date.now();
  fsStore.muteSession('persist-active', 24 * 60 * 60 * 1000, '客户要求关闭AI', now);
  fsStore.muteSession('persist-short', 500, '短静音', now);

  const reopened = new FileBackedSessionStore(file);
  assert.equal(reopened.isSessionMuted('persist-active', now + 1000), true);
  assert.equal(reopened.getSessionMute('persist-active', now + 1000)?.muteReason, '客户要求关闭AI');
  assert.equal(reopened.isSessionMuted('persist-active', now + 24 * 60 * 60 * 1000 + 1), false);
  assert.equal(reopened.isSessionMuted('persist-short', now + 600), false);
});

test('AlertNotifier.notifyHandoffTicket 未配置或非法 URL 安全返回 false，支持企微/钉钉 Markdown、按会话 60s 去重且不受 10 分钟全局冷却影响', async () => {
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    return new Response('{"errcode":0}', { status: 200 });
  };

  // 1. 未配置 URL 或非法非 HTTPS URL 安全返回 false
  const unconfigured = new AlertNotifier(() => '', () => 600_000, mockFetch as typeof fetch);
  assert.equal(
    await unconfigured.notifyHandoffTicket({
      sessionId: 's-1',
      customerQuery: '医保报错',
      reason: '医保对接需人工',
    }),
    false,
  );
  const badUrl = new AlertNotifier(() => 'http://evil.example.com/hook', () => 600_000, mockFetch as typeof fetch);
  assert.equal(
    await badUrl.notifyHandoffTicket({
      sessionId: 's-1',
      customerQuery: '医保报错',
      reason: '医保对接需人工',
    }),
    false,
  );
  assert.equal(fetchCalls, 0);

  // 2. 企微 Markdown 格式 + 60s 按会话去重 + 不被 10 分钟全局告警冷却吞掉
  const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  const captureFetch = async (url: string | URL | Request, init?: RequestInit) => {
    sentPayloads.push({
      url: String(url),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response('{"errcode":0}', { status: 200 });
  };

  const wecomUrl = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=mock';
  const notifier = new AlertNotifier(() => wecomUrl, () => 600_000, captureFetch as typeof fetch);
  const t0 = 1_760_000_000_000;

  // 先发一条常规告警（触发 10 分钟冷却）
  const alertRes = await notifier.notify(
    { code: 'llm_down', severity: 'error', title: '模型异常', detail: 'timeout' },
    { now: t0 },
  );
  assert.equal(alertRes.sent, true);

  // 紧接着推送交接单：不能被 10 分钟冷却吞掉
  const ok1 = await notifier.notifyHandoffTicket(
    {
      sessionId: 'sess-100',
      visitorName: '康宁诊所',
      category: '医保与追溯码',
      customerQuery: '医保结算报错 502',
      collectedFacts: ['终端:电脑', '模块:收费'],
      imageSummary: '弹窗提示医保接口超时',
      reason: '疑似系统接口异常',
      handoffSummary: '已核对电脑端收费页报错，建议人工查医保网关日志',
    },
    { now: t0 + 1000 },
  );
  assert.equal(ok1, true);

  const wecomBody = sentPayloads[1].body as { msgtype: string; markdown: { content: string } };
  assert.equal(wecomBody.msgtype, 'markdown');
  assert.match(wecomBody.markdown.content, /《AI客服预诊断交接单》/);
  assert.match(wecomBody.markdown.content, /sess-100/);
  assert.doesNotMatch(wecomBody.markdown.content, /康宁诊所|医保结算报错 502/);
  assert.match(wecomBody.markdown.content, /医保与追溯码/);
  assert.match(wecomBody.markdown.content, /终端:电脑；模块:收费/);
  assert.doesNotMatch(wecomBody.markdown.content, /弹窗提示医保接口超时|已核对电脑端收费页报错/);

  // 同一 sessionId 60 秒内去重，不重复推
  const dup = await notifier.notifyHandoffTicket(
    { sessionId: 'sess-100', customerQuery: '还在吗', reason: '重复触发' },
    { now: t0 + 30_000 },
  );
  assert.equal(dup, false);

  // 不同 sessionId 在同一秒内不受影响，正常推送
  const otherSess = await notifier.notifyHandoffTicket(
    { sessionId: 'sess-200', customerQuery: '发票抬头要改', reason: '财务开票需人工' },
    { now: t0 + 31_000 },
  );
  assert.equal(otherSess, true);

  // 同一 sessionId 超过 60 秒（HANDOFF_TICKET_DEDUP_MS）后可再次推送
  const afterDedup = await notifier.notifyHandoffTicket(
    { sessionId: 'sess-100', customerQuery: '又报错了', reason: '二次转人工' },
    { now: t0 + 1000 + HANDOFF_TICKET_DEDUP_MS },
  );
  assert.equal(afterDedup, true);

  // 3. 钉钉 Markdown 格式与 HTTP 失败安全返回 false
  const dingPayloads: Array<Record<string, unknown>> = [];
  const dingNotifier = new AlertNotifier(
    () => 'https://oapi.dingtalk.com/robot/send?access_token=mock',
    () => 600_000,
    (async (_url: string | URL | Request, init?: RequestInit) => {
      dingPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response('ok', { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(
    await dingNotifier.notifyHandoffTicket({
      sessionId: 'ding-1',
      customerQuery: '数据迁移',
      reason: '后台操作',
    }),
    true,
  );
  const dingBody = dingPayloads[0] as { msgtype: string; markdown: { title: string; text: string } };
  assert.equal(dingBody.msgtype, 'markdown');
  assert.equal(dingBody.markdown.title, 'AI客服预诊断交接单');
  assert.match(dingBody.markdown.text, /《AI客服预诊断交接单》/);

  const failingNotifier = new AlertNotifier(
    () => wecomUrl,
    () => 600_000,
    (async () => new Response('fail', { status: 502 })) as typeof fetch,
  );
  assert.equal(
    await failingNotifier.notifyHandoffTicket({
      sessionId: 'fail-1',
      customerQuery: '测试',
      reason: '测试',
    }),
    false,
  );
  assert.match(formatHandoffTicketMarkdown({ sessionId: 'fmt-1', customerQuery: 'Q', reason: 'R' }), /《AI客服预诊断交接单》/);
});

test('RPA 高清截图上限为 1600px，非文本语音/视频/文件消息承接与静音/0延迟静默转人工正确执行', async () => {
  assert.equal(VISITOR_IMAGE_MAX_SIDE, 1600);

  // 1. 纯语音/视频/文件承接策略
  const singleVoice = evaluateNonTextMediaFallback(VOICE_MEDIA_PLACEHOLDER, 0);
  assert.equal(singleVoice?.action, 'reply');
  assert.match(singleVoice?.replyText ?? '', /文字|截图/);

  const multiVoiceInOneTurn = evaluateNonTextMediaFallback(VOICE_MEDIA_PLACEHOLDER, 0, {
    turnBubbles: [{ text: VOICE_MEDIA_PLACEHOLDER }, { text: VOICE_MEDIA_PLACEHOLDER }],
  });
  assert.equal(multiVoiceInOneTurn?.action, 'handoff');

  const consecutiveVoiceAcrossTurns = evaluateNonTextMediaFallback(VOICE_MEDIA_PLACEHOLDER, 0, {
    recentUserTexts: [VOICE_MEDIA_PLACEHOLDER],
  });
  assert.equal(consecutiveVoiceAcrossTurns?.action, 'handoff');

  const singleVideo = evaluateNonTextMediaFallback(VIDEO_MEDIA_PLACEHOLDER, 0);
  assert.equal(singleVideo?.action, 'reply');
  assert.match(singleVideo?.replyText ?? '', /视频|录屏/);

  const singleFile = evaluateNonTextMediaFallback(FILE_MEDIA_PLACEHOLDER, 0);
  assert.equal(singleFile?.action, 'reply');

  // 若同时带文字或截图，则返回 null 交由正常 AI 流程
  assert.equal(evaluateNonTextMediaFallback(`${VIDEO_MEDIA_PLACEHOLDER}\n打印报错怎么办`, 0), null);
  assert.equal(evaluateNonTextMediaFallback(VOICE_MEDIA_PLACEHOLDER, 1), null);

  // 2. 静音跳过 & silentHandoff + muteDurationMs + notifyHandoffTicket 集成验证
  const store = new InMemorySessionStore();
  let decideCalls = 0;
  let sentReplyCalls = 0;
  const pushedTickets: Array<Record<string, unknown>> = [];

  const mockAlertNotifier = {
    notifyHandoffTicket: async (ticket: Record<string, unknown>) => {
      pushedTickets.push(ticket);
      return true;
    },
  } as unknown as AlertNotifier;

  const mockRuntime = {
    getMode: () => 'auto',
    upsertSession: () => {},
    setSessionAiStage: () => {},
    addLog: () => {},
    appendSessionMessage: () => {},
    setSessionTakeover: () => {},
    recordDecision: () => {},
    clearPendingDraft: () => {},
    getSessionDetail: () => ({ status: 'ai' }),
  };

  const mockOrchestrator = {
    decide: async () => {
      decideCalls += 1;
      return {
        action: 'handoff',
        replyText: '正在为您转接人工',
        reason: '客户明确排斥AI',
        silentHandoff: true,
        muteDurationMs: 24 * 60 * 60 * 1000,
        handoffSummary: '客户要求关闭AI并转人工',
        handoffTicket: {
          category: '客户排斥AI',
          customerQuery: '别让机器人回了，转人工',
          collectedFacts: ['触发反感词'],
          reason: '客户明确排斥AI',
        },
        hits: [],
      };
    },
  };

  const rpa = new QiyuWorkbenchRpa({
    config: {
      rpa: { headless: true, sendHandoffMessage: true, autoTransfer: false, transferTarget: '客服组' },
      session: { debounceMs: 0 },
      vision: { enabled: false },
      console: { alertWebhookUrl: '', alertCooldownMs: 600_000 },
    } as any,
    orchestrator: mockOrchestrator as any,
    store,
    runtime: mockRuntime as any,
    alertNotifier: mockAlertNotifier,
  });

  const bubbleTurn = [{ text: '别让机器人回了，转人工', imageUrls: [] as string[], afterStaff: true }];
  Object.assign(rpa, {
    readActiveSessionId: async () => 'session-999',
    readActiveSessionTitle: async () => '测试诊所',
    hasTransferNotice: async () => false,
    readVisitorMessages: async () => bubbleTurn,
    syncSessionTimelineFromDom: async () => ({ visitor: true, staff: false }),
    readMessageTexts: async () => [],
    isLastMessageFromVisitor: async () => true,
    fillAndOptionallySend: async () => {
      sentReplyCalls += 1;
      return true;
    },
  });

  const handled = await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.equal(handled, true);
  assert.equal(decideCalls, 1);
  // 0 延迟静默转人工：即使 sendHandoffMessage=true 也严禁发送安抚话术
  assert.equal(sentReplyCalls, 0);
  // 自动写入 24h 静音冷却
  assert.equal(store.isSessionMuted('session-999'), true);
  // 异步推送了交接单
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pushedTickets.length, 1);
  assert.equal(pushedTickets[0].sessionId, 'session-999');
  assert.equal(pushedTickets[0].category, '客户排斥AI');

  // 静音冷却期内新消息直接跳过，不再调用 orchestrator.decide
  bubbleTurn.push({ text: '怎么还没人回', imageUrls: [], afterStaff: true });
  const skippedWhileMuted = await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.equal(skippedWhileMuted, false);
  assert.equal(decideCalls, 1);
});

test('sendHandoffMessage=false 时普通 handoff 静默不发话术，而 sendHandoffReply=true 先发确认话术再推交接单并转接', async () => {
  const store = new InMemorySessionStore();
  const timeline: string[] = [];
  const sentTexts: string[] = [];
  const pushedTickets: Array<Record<string, unknown>> = [];
  let nextDecision: Record<string, unknown> = {};

  const mockAlertNotifier = {
    notifyHandoffTicket: async (ticket: Record<string, unknown>) => {
      timeline.push('ticket');
      pushedTickets.push(ticket);
      return true;
    },
  } as unknown as AlertNotifier;

  const mockRuntime = {
    getMode: () => 'auto',
    upsertSession: () => {},
    setSessionAiStage: () => {},
    addLog: () => {},
    appendSessionMessage: () => {},
    setSessionTakeover: () => {},
    recordDecision: () => {},
    clearPendingDraft: () => {},
    getSessionDetail: () => ({ status: 'ai' }),
  };

  const mockOrchestrator = {
    decide: async () => nextDecision,
  };

  const rpa = new QiyuWorkbenchRpa({
    config: {
      rpa: { headless: true, sendHandoffMessage: false, autoTransfer: true, transferTarget: '客服组' },
      session: { debounceMs: 0 },
      vision: { enabled: false },
      console: { alertWebhookUrl: '', alertCooldownMs: 600_000 },
    } as any,
    orchestrator: mockOrchestrator as any,
    store,
    runtime: mockRuntime as any,
    alertNotifier: mockAlertNotifier,
  });

  let activeSessionId = 'session-plain-handoff';
  let currentBubbles = [{ text: '系统报错500', imageUrls: [] as string[], afterStaff: true }];
  Object.assign(rpa, {
    readActiveSessionId: async () => activeSessionId,
    readActiveSessionTitle: async () => '康乐诊所',
    hasTransferNotice: async () => false,
    readVisitorMessages: async () => currentBubbles,
    syncSessionTimelineFromDom: async () => ({ visitor: true, staff: false }),
    readMessageTexts: async () => [],
    isLastMessageFromVisitor: async () => true,
    fillAndOptionallySend: async (_frame: unknown, _input: unknown, _sid: string, text: string) => {
      timeline.push('reply');
      sentTexts.push(text);
      return true;
    },
    transferSessionToGroup: async () => {
      timeline.push('transfer');
      return { ok: true };
    },
  });

  // 场景 1：sendHandoffMessage=false 下的普通 handoff（未设 sendHandoffReply）—— 不发废话直接推交接单+转接
  nextDecision = {
    action: 'handoff',
    replyText: '正在帮您核实处理',
    reason: '知识库未覆盖',
    handoffSummary: '系统报错500需研发核查',
    hits: [],
  };
  const handledPlain = await (rpa as any).processActiveSession({}, { waitForTimeout: async () => {} }, {}, true);
  assert.equal(handledPlain, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sentTexts, []);
  assert.deepEqual(timeline, ['ticket', 'transfer']);
  assert.equal(pushedTickets.length, 1);

  // 场景 2：sendHandoffMessage=false 但 decision.sendHandoffReply=true（收齐资料秒转）—— 先发确认话术，再推交接单与转接
  timeline.length = 0;
  activeSessionId = 'session-collect-handoff';
  currentBubbles = [{ text: '税号91440100MA59XXXXXX，康乐诊所，帮我开票', imageUrls: [] as string[], afterStaff: true }];
  nextDecision = {
    action: 'handoff',
    sendHandoffReply: true,
    replyText: '收到您发来的资料啦，这边马上转给负责同事帮您提交处理，请稍等~',
    reason: '前置资料已收齐，转人工代办处理',
    handoffSummary: '已收齐开票资料',
    handoffTicket: {
      category: '申请开具发票',
      customerQuery: '税号91440100MA59XXXXXX，康乐诊所，帮我开票',
      collectedFacts: ['已收齐税号与抬头'],
      reason: '前置资料已收齐，转人工代办处理',
    },
    hits: [],
  };
  const handledCollect = await (rpa as any).processActiveSession({}, { waitForTimeout: async () => {} }, {}, true);
  assert.equal(handledCollect, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sentTexts, ['收到您发来的资料啦，这边马上转给负责同事帮您提交处理，请稍等~']);
  assert.deepEqual(timeline, ['reply', 'ticket', 'transfer']);
  assert.equal(pushedTickets.length, 2);
  assert.equal(pushedTickets[1].category, '申请开具发票');

  timeline.length = 0;
  activeSessionId = 'session-handoff-notice-failed';
  Object.assign(rpa,{fillAndOptionallySend:async()=>{throw Error('发送失败')}});
  await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.deepEqual(timeline,['ticket','transfer'],'提示语失败仍应转组');

  // 场景 3：即使 sendHandoffReply=true，只要 silentHandoff=true 仍绝对静默不发话术
  timeline.length = 0;
  sentTexts.length = 0;
  activeSessionId = 'session-silent-override';
  currentBubbles = [{ text: '不要AI回我', imageUrls: [] as string[], afterStaff: true }];
  nextDecision = {
    action: 'handoff',
    silentHandoff: true,
    sendHandoffReply: true,
    replyText: '不应该发出这句话',
    reason: '客户排斥AI',
    hits: [],
  };
  const handledSilent = await (rpa as any).processActiveSession({}, { waitForTimeout: async () => {} }, {}, true);
  assert.equal(handledSilent, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sentTexts, []);
  assert.deepEqual(timeline, ['ticket', 'transfer']);
});

test('RPA deferState=true 模式下 auto 发送与 dry_run 草稿确认均完整透传 collectHandoffId 至 recordExchange 落盘', async () => {
  const store = new InMemorySessionStore();
  let mode: 'auto' | 'dry_run' = 'auto';
  const recordedMetas: Array<{ sessionId: string; meta?: Record<string, unknown> }> = [];
  const pendingDrafts = new Map<string, Record<string, unknown>>();

  const mockRuntime = {
    getMode: () => mode,
    upsertSession: () => {},
    setSessionAiStage: () => {},
    addLog: () => {},
    appendSessionMessage: () => {},
    setSessionTakeover: () => {},
    recordDecision: () => {},
    recordReply: () => {},
    recordPendingDraft: (sid: string, _title: string, draft: Record<string, unknown>) => {
      pendingDrafts.set(sid, draft);
    },
    clearPendingDraft: (sid: string) => {
      pendingDrafts.delete(sid);
    },
    getSessionDetail: (sid: string) => ({
      title: '测试诊所',
      pendingDraft: pendingDrafts.get(sid),
      aiStage: 'draft_ready',
      status: 'ai',
    }),
  };

  let decideInputDeferState: boolean | undefined;
  let replyCollectId: string | undefined = 'invoice_request';
  const mockOrchestrator = {
    decide: async (input: { deferState?: boolean }) => {
      decideInputDeferState = input.deferState;
      return {
        action: 'reply',
        source: 'clarify',
        replyText: '请发一下公司名称、税号及开户行信息，收到后立刻帮您转人工开票~',
        collectHandoffId: replyCollectId,
        hits: [],
      };
    },
    recordExchange: (
      sessionId: string,
      _userText: string,
      _assistantText: string,
      _screenshotUrls: unknown,
      _hadImage: unknown,
      _vision: unknown,
      meta?: { collectHandoffId?: string },
    ) => {
      recordedMetas.push({ sessionId, meta: meta as Record<string, unknown> });
      store.mergeDiagnosisState(sessionId, { collectHandoffId: meta?.collectHandoffId });
    },
  };

  const rpa = new QiyuWorkbenchRpa({
    config: {
      rpa: { headless: true, sendHandoffMessage: false, autoTransfer: false, transferTarget: '客服组' },
      session: { debounceMs: 0 },
      vision: { enabled: false },
      console: { alertWebhookUrl: '', alertCooldownMs: 600_000 },
    } as any,
    orchestrator: mockOrchestrator as any,
    store,
    runtime: mockRuntime as any,
  });

  let activeSessionId = 'session-collect-auto';
  let currentBubbles = [{ text: '帮我开张发票', imageUrls: [] as string[], afterStaff: true }];
  Object.assign(rpa, {
    resolveWorkbenchPage: () => ({ url: () => 'https://ysb08.qiyukf.com/chat/?id=1' }),
    resolveChatFrame: async () => ({ frame: {}, input: {} }),
    activateSessionInSidebar: async () => true,
    readActiveSessionId: async () => activeSessionId,
    readActiveSessionTitle: async () => '测试诊所',
    hasTransferNotice: async () => false,
    readVisitorMessages: async () => currentBubbles,
    syncSessionTimelineFromDom: async () => ({ visitor: true, staff: false }),
    readMessageTexts: async () => [],
    isLastMessageFromVisitor: async () => true,
    fillAndOptionallySend: async (_frame: unknown, _input: unknown, _sid: string, _text: string, _h: boolean, forceSend = false) =>
      mode === 'auto' || forceSend,
  });

  // 1. auto 模式：deferState=true -> 发送后 recordExchange 落盘 collectHandoffId
  await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.equal(decideInputDeferState, true);
  assert.equal(recordedMetas.length, 1);
  assert.equal(recordedMetas[0].meta?.collectHandoffId, 'invoice_request');
  assert.equal(store.getDiagnosisState('session-collect-auto')?.collectHandoffId, 'invoice_request');

  // 2. dry_run 模式：草稿暂存 collectHandoffId -> sendPendingDraft 确认发送后落盘 collectHandoffId
  mode = 'dry_run';
  replyCollectId = 'data_migration_import';
  activeSessionId = 'session-collect-dry';
  currentBubbles = [{ text: '帮我把旧系统库存表导入一下', imageUrls: [] as string[], afterStaff: true }];
  await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.equal((rpa as any).pendingDraftMeta.get('session-collect-dry')?.collectHandoffId, 'data_migration_import');
  const draftCreatedAt = pendingDrafts.get('session-collect-dry')?.createdAt as number;
  const confirmRes = await rpa.sendPendingDraft('session-collect-dry', undefined, draftCreatedAt);
  assert.equal(confirmRes.ok, true);
  assert.equal(recordedMetas.length, 2);
  assert.equal(recordedMetas[1].meta?.collectHandoffId, 'data_migration_import');
  assert.equal(store.getDiagnosisState('session-collect-dry')?.collectHandoffId, 'data_migration_import');
});

test('单会话 60 秒内连续自动回复 3 次后第 4 次触发防刷屏退让并开启 10 分钟静音冷却', async () => {
  const store = new InMemorySessionStore();
  let decideCalls = 0;
  let sendCalls = 0;
  let takeoverCalls = 0;
  const pushedTickets: Array<Record<string, unknown>> = [];

  const mockAlertNotifier = {
    notifyHandoffTicket: async (ticket: Record<string, unknown>) => {
      pushedTickets.push(ticket);
      return true;
    },
  } as unknown as AlertNotifier;

  const mockRuntime = {
    getMode: () => 'auto',
    upsertSession: () => {},
    setSessionAiStage: () => {},
    addLog: () => {},
    appendSessionMessage: () => {},
    setSessionTakeover: () => {
      takeoverCalls += 1;
    },
    recordDecision: () => {},
    recordReply: () => {},
    clearPendingDraft: () => {},
    getSessionDetail: () => ({ status: 'ai' }),
  };

  const mockOrchestrator = {
    decide: async () => {
      decideCalls += 1;
      return {
        action: 'reply',
        source: 'kb_faq_direct',
        replyText: `自动回复第 ${decideCalls} 次`,
        hits: [],
      };
    },
    recordExchange: () => {},
  };

  const rpa = new QiyuWorkbenchRpa({
    config: {
      rpa: { headless: true, sendHandoffMessage: false, autoTransfer: false, transferTarget: '客服组' },
      session: { debounceMs: 0 },
      vision: { enabled: false },
      asr: { enabled: false, baseUrl: '', apiKey: '', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 8000 },
      console: { alertWebhookUrl: '', alertCooldownMs: 600_000 },
    } as any,
    orchestrator: mockOrchestrator as any,
    store,
    runtime: mockRuntime as any,
    alertNotifier: mockAlertNotifier,
  });

  let bubbles = [{ text: '第1条问题：怎么入库', imageUrls: [] as string[], afterStaff: true }];
  Object.assign(rpa, {
    readActiveSessionId: async () => 'session-burst-group',
    readActiveSessionTitle: async () => '高频测试群',
    hasTransferNotice: async () => false,
    readVisitorMessages: async () => bubbles,
    syncSessionTimelineFromDom: async () => ({ visitor: true, staff: false }),
    readMessageTexts: async () => [],
    isLastMessageFromVisitor: async () => true,
    fillAndOptionallySend: async () => {
      sendCalls += 1;
      return true;
    },
  });

  // 连续 3 次正常自动回复
  for (let i = 1; i <= 3; i += 1) {
    bubbles = [{ text: `第${i}条问题：怎么操作`, imageUrls: [], afterStaff: true }];
    const ok = await (rpa as any).processActiveSession({}, {}, {}, true);
    assert.equal(ok, true);
  }
  assert.equal(decideCalls, 3);
  assert.equal(sendCalls, 3);
  assert.equal(store.isSessionMuted('session-burst-group'), false);

  // 60 秒内第 4 次触发防刷屏保护：不再调用 decide / send，直接静默退让并静音 10 分钟
  bubbles = [{ text: '第4条问题：还在吗', imageUrls: [], afterStaff: true }];
  const blocked = await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.equal(blocked, false);
  assert.equal(decideCalls, 3);
  assert.equal(sendCalls, 3);
  assert.equal(takeoverCalls, 1);
  assert.equal(store.isSessionMuted('session-burst-group'), true);
  assert.match(store.getSessionMute('session-burst-group')?.muteReason ?? '', /防刷屏/);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pushedTickets.length, 1);
  assert.equal(pushedTickets[0].category, '单群防刷屏退让');
});

test('语音气泡抓到音频且 ASR 转写成功时拼入 [客户语音转文字] 进主排障，ASR 返回 null 时无缝降级礼貌文字引导', async () => {
  const store = new InMemorySessionStore();
  const decidedUserTexts: string[] = [];
  const sentReplies: string[] = [];
  let asrReturn: string | null = '打印机点击打印没反应怎么办';

  const mockRuntime = {
    getMode: () => 'auto',
    upsertSession: () => {},
    setSessionAiStage: () => {},
    addLog: () => {},
    appendSessionMessage: () => {},
    setSessionTakeover: () => {},
    recordDecision: () => {},
    recordReply: () => {},
    clearPendingDraft: () => {},
    getSessionDetail: () => ({ status: 'ai' }),
  };

  const mockOrchestrator = {
    decide: async (input: { userText: string }) => {
      decidedUserTexts.push(input.userText);
      return {
        action: 'reply',
        source: 'kb_rag_llm',
        replyText: '请先检查打印机电源与打印预览设置。',
        hits: [],
      };
    },
    recordExchange: () => {},
  };

  const rpa = new QiyuWorkbenchRpa({
    config: {
      rpa: { headless: true, sendHandoffMessage: false, autoTransfer: false, transferTarget: '客服组' },
      session: { debounceMs: 0 },
      vision: { enabled: false },
      asr: {
        enabled: true,
        baseUrl: 'https://mock.asr.local/v1',
        apiKey: 'mock-key',
        model: 'qwen-audio-3.0-asr-flash',
        timeoutMs: 8000,
      },
      console: { alertWebhookUrl: '', alertCooldownMs: 600_000 },
    } as any,
    orchestrator: mockOrchestrator as any,
    store,
    runtime: mockRuntime as any,
    transcribeAudio: async () => asrReturn,
  });

  const sampleDataAudio = `data:audio/wav;base64,${Buffer.from('RIFFdemo-wav').toString('base64')}`;
  let activeSessionId = 'session-asr-ok';
  let bubbles = [
    {
      text: VOICE_MEDIA_PLACEHOLDER,
      imageUrls: [] as string[],
      audioUrls: [sampleDataAudio],
      afterStaff: true,
    },
  ];
  Object.assign(rpa, {
    readActiveSessionId: async () => activeSessionId,
    readActiveSessionTitle: async () => '语音测试诊所',
    hasTransferNotice: async () => false,
    readVisitorMessages: async () => bubbles,
    syncSessionTimelineFromDom: async () => ({ visitor: true, staff: false }),
    readMessageTexts: async () => [],
    isLastMessageFromVisitor: async () => true,
    fillAndOptionallySend: async (_frame: unknown, _input: unknown, _sid: string, text: string) => {
      sentReplies.push(text);
      return true;
    },
  });

  // 场景 1：ASR 成功转写 -> 拼入 [客户语音转文字] 并正常走 orchestrator.decide
  const okAsr = await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.equal(okAsr, true);
  assert.equal(decidedUserTexts.length, 1);
  assert.equal(decidedUserTexts[0], '[客户语音转文字]: 打印机点击打印没反应怎么办');
  assert.equal(sentReplies[0], '请先检查打印机电源与打印预览设置。');

  // 场景 2：ASR 返回 null -> 无缝降级回礼貌引导打字/截图，不抛错且不静默跳过
  asrReturn = null;
  activeSessionId = 'session-asr-fallback';
  bubbles = [
    {
      text: VOICE_MEDIA_PLACEHOLDER,
      imageUrls: [],
      audioUrls: [sampleDataAudio],
      afterStaff: true,
    },
  ];
  const fallbackHandled = await (rpa as any).processActiveSession({}, {}, {}, true);
  assert.equal(fallbackHandled, true);
  assert.equal(decidedUserTexts.length, 1); // 未调用 orchestrator，走礼貌语音兜底
  assert.match(sentReplies[1] ?? '', /暂时无法直接收听语音消息.*文字|截图/);
});

test('盲测集脚本脱敏规则保留 20 位追溯码并冻结 100 条不重叠回放样本的盲测集', async (t) => {
  const sanitized = sanitizeBlindEvalText(
    '@光谱云诊-宇宇 手机号13812345678 身份证11010519900101123X 邮箱test@clinic.cn 追溯码81234567890123456789 康安诊所报错',
  );
  assert.match(sanitized, /\[手机号\]/);
  assert.match(sanitized, /\[身份证号\]/);
  assert.match(sanitized, /\[邮箱\]/);
  assert.match(sanitized, /81234567890123456789/);
  assert.match(sanitized, /\[机构名\]/);
  assert.doesNotMatch(sanitized, /13812345678|11010519900101123X|test@clinic\.cn/);

  const blindPath = path.resolve(process.cwd(), 'drafts', 'blind-eval-100.json');
  if (!fsSync.existsSync(blindPath)) {
    t.skip('CI 环境无本地 drafts/blind-eval-100.json');
    return;
  }
  const raw = await fs.readFile(blindPath, 'utf8');
  const dataset = JSON.parse(raw) as {
    totalSamples: number;
    strataCounts: Record<string, number>;
    samples: Array<{ id: string; sessionHash: string; stratum: string; query: string }>;
  };
  assert.equal(dataset.totalSamples, 100);
  assert.equal(dataset.samples.length, 100);
  assert.equal(dataset.strataCounts.short_query, 20);
  assert.equal(dataset.strataCounts.colloquial, 20);
  assert.equal(dataset.strataCounts.with_image, 20);
  assert.equal(dataset.strataCounts.multi_turn, 20);
  assert.equal(dataset.strataCounts.handoff_boundary, 20);

  // 确保与 replaySet.ts 已知回放样本零重叠
  const replayHashes = new Set(replayLabels.map(([k]) => k.split('.')[0]));
  for (const sample of dataset.samples) {
    assert.equal(replayHashes.has(sample.sessionHash.slice(0, 10)), false);
  }
});

test('readVisitorMessages 正确提取气泡中的语音/视频/文件占位标记而不静默丢弃', async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium
    .launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) })
    .catch((error) => {
      if (/Executable doesn't exist|not found at/.test(String(error))) return;
      throw error;
    });
  if (!browser) return t.skip('未安装本地浏览器');
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent(`
      <div class="msg msg-left"><div class="msg-bubble"><div class="msg-voice" data-audio-url="https://res.qiyukf.net/voice-1.mp3"></div></div></div>
      <div class="msg msg-left"><div class="msg-bubble"><video src="demo.mp4"></video></div></div>
      <div class="msg msg-left"><div class="msg-bubble"><a class="file-card" href="report.pdf" download></a></div></div>
    `);
    const rpa = new QiyuWorkbenchRpa({} as any);
    const messages = await (rpa as any).readVisitorMessages(page.mainFrame());
    assert.equal(messages.length, 3);
    assert.equal(messages[0].text, VOICE_MEDIA_PLACEHOLDER);
    assert.deepEqual(messages[0].audioUrls, ['https://res.qiyukf.net/voice-1.mp3']);
    assert.equal(messages[1].text, VIDEO_MEDIA_PLACEHOLDER);
    assert.equal(messages[2].text, FILE_MEDIA_PLACEHOLDER);

    // 微信专属群多人发言人提取：区分 张医生 / 王护士，过滤 访客 / 12:30 / 超长文本 等噪声
    await page.setContent(`
      <div class="msg-item">
        <div class="msg msg-left">
          <div class="msg-name">张医生 <span class="msg-time">12:30</span></div>
          <div class="msg-bubble">医保结算报错怎么处理</div>
        </div>
      </div>
      <div class="msg-item">
        <div class="sender-nick">王护士</div>
        <div class="msg msg-left">
          <div class="msg-bubble">打印机打不出来小票</div>
        </div>
      </div>
      <div class="msg-item">
        <div class="msg msg-left">
          <div class="user-name">访客</div>
          <div class="msg-bubble">过滤默认访客占位名</div>
        </div>
      </div>
      <div class="msg-item">
        <div class="msg msg-left">
          <div class="member-name">12:30</div>
          <div class="msg-bubble">过滤纯时间占位</div>
        </div>
      </div>
      <div class="msg-item">
        <div class="msg msg-left">
          <div class="author-name">这是一个超过二十四个字的超级长无效占位昵称文本绝对应该被过滤掉</div>
          <div class="msg-bubble">过滤超长昵称</div>
        </div>
      </div>
    `);
    const groupMessages = await (rpa as any).readVisitorMessages(page.mainFrame());
    assert.equal(groupMessages.length, 5);
    assert.equal(groupMessages[0].speaker, '张医生');
    assert.equal(groupMessages[0].text, '医保结算报错怎么处理');
    assert.equal(groupMessages[1].speaker, '王护士');
    assert.equal(groupMessages[1].text, '打印机打不出来小票');
    assert.equal(groupMessages[2].speaker, undefined);
    assert.equal(groupMessages[3].speaker, undefined);
    assert.equal(groupMessages[4].speaker, undefined);
  } finally {
    await browser.close();
  }
});

test('RPA 将访客气泡 speaker 完整透传给 orchestrator.decide 与 recordExchange（含 dry_run pendingDraftMeta）', async () => {
  const store = new InMemorySessionStore();
  const seenDecideSpeakers: Array<string | undefined> = [];
  const seenRecordedSpeakers: Array<string | undefined> = [];
  const recordedWorkflows: Array<string[] | undefined> = [];
  const pendingDrafts = new Map<string, Record<string, unknown>>();
  let runMode: 'auto' | 'dry_run' = 'auto';

  const mockRuntime = {
    getMode: () => runMode,
    upsertSession: () => {},
    setSessionAiStage: () => {},
    addLog: () => {},
    appendSessionMessage: () => {},
    setSessionTakeover: () => {},
    recordDecision: () => {},
    recordReply: () => {},
    recordPendingDraft: (sid: string, _title: string, draft: Record<string, unknown>) => {
      pendingDrafts.set(sid, draft);
    },
    clearPendingDraft: (sid: string) => {
      pendingDrafts.delete(sid);
    },
    getSessionDetail: (sid: string) => ({
      title: '康宁专属群',
      pendingDraft: pendingDrafts.get(sid),
      aiStage: 'draft_ready',
      status: 'ai',
    }),
  };
  const mockOrchestrator = {
    decide: async (input: { speaker?: string }) => {
      seenDecideSpeakers.push(input.speaker);
      return {
        action: 'reply',
        source: 'kb_rag_llm',
        replyText: '收到，请先检查对应设置。',
        workflowIds: ['间歇打印入口'],
        hits: [],
      };
    },
    recordExchange: (
      _sid: string,
      _u: string,
      _a: string,
      _s: unknown,
      _h: unknown,
      _v: unknown,
      meta?: { speaker?: string; workflowIds?: string[] },
    ) => {
      seenRecordedSpeakers.push(meta?.speaker);
      recordedWorkflows.push(meta?.workflowIds);
    },
  };
  const speakerRpa = new QiyuWorkbenchRpa({
    config: {
      rpa: { headless: true, sendHandoffMessage: false, autoTransfer: false, transferTarget: '客服组' },
      session: { debounceMs: 0 },
      vision: { enabled: false },
      asr: { enabled: false, baseUrl: '', apiKey: '', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 8000 },
      console: { alertWebhookUrl: '', alertCooldownMs: 600_000 },
    } as any,
    orchestrator: mockOrchestrator as any,
    store,
    runtime: mockRuntime as any,
  });
  let currentTurn = [{ text: '医保结算报错', imageUrls: [] as string[], speaker: '张医生', afterStaff: true }];
  let currentSid = 'session-group-auto';
  Object.assign(speakerRpa, {
    resolveWorkbenchPage: () => ({ url: () => 'https://ysb08.qiyukf.com/chat/?id=88' }),
    resolveChatFrame: async () => ({ frame: {}, input: {} }),
    activateSessionInSidebar: async () => true,
    readActiveSessionId: async () => currentSid,
    readActiveSessionTitle: async () => '康宁专属群',
    hasTransferNotice: async () => false,
    readVisitorMessages: async () => currentTurn,
    syncSessionTimelineFromDom: async () => ({ visitor: true, staff: false }),
    readMessageTexts: async () => [],
    isLastMessageFromVisitor: async () => true,
    fillAndOptionallySend: async (_f: unknown, _i: unknown, _s: string, _t: string, _h: boolean, forceSend = false) =>
      runMode === 'auto' || forceSend,
  });

  await (speakerRpa as any).processActiveSession({}, {}, {}, true);
  assert.deepEqual(seenDecideSpeakers, ['张医生']);
  assert.deepEqual(seenRecordedSpeakers, ['张医生']);

  runMode = 'dry_run';
  currentSid = 'session-group-dry';
  currentTurn = [{ text: '打印机打不出来', imageUrls: [], speaker: '王护士', afterStaff: true }];
  await (speakerRpa as any).processActiveSession({}, {}, {}, true);
  assert.equal((speakerRpa as any).pendingDraftMeta.get('session-group-dry')?.speaker, '王护士');
  const createdAt = pendingDrafts.get('session-group-dry')?.createdAt as number;
  const sendRes = await speakerRpa.sendPendingDraft('session-group-dry', undefined, createdAt);
  assert.equal(sendRes.ok, true);
  assert.deepEqual(seenDecideSpeakers, ['张医生', '王护士']);
  assert.deepEqual(seenRecordedSpeakers, ['张医生', '王护士']);
  assert.deepEqual(recordedWorkflows.at(-1), ['间歇打印入口']);
  currentSid = 'session-group-edited';
  await (speakerRpa as any).processActiveSession({}, {}, {}, true);
  const edited = await speakerRpa.sendPendingDraft(currentSid, '已改为其他处理方式。', pendingDrafts.get(currentSid)?.createdAt as number);
  assert.equal(edited.ok, true);
  assert.equal(recordedWorkflows.length, 3);
  assert.equal(recordedWorkflows.at(-1), undefined, '人工改写后，不能按原草稿的流程给下一位成员续答');
});
