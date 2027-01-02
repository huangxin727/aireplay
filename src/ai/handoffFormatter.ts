import type { KnowledgeHit } from '../kb/retriever.js';
import {
  FOLLOW_UP_WINDOW_MS,
  mergeDiagnosis,
  type ChatMessage,
  type SessionDiagnosisState,
  type SessionStore,
  type VisualEvidence,
} from '../store/memoryStore.js';
import { allTriedSteps, briefProgress, type TaskBrief } from '../store/taskBrief.js';
import { extractDiagnosisPatch } from './clinicIntent.js';
import { formatIncidentDirectReply, type ActiveIncident } from './incidents.js';
import { sanitizeReplyForQiyu } from './llm.js';
import { briefText, observeProgress } from './taskProgress.js';
import type { OrchestratorDecision, OrchestratorFeatureFlags } from './orchestrator.js';
import {
  findWorkflowSpecs,
  matchWorkflowException,
  type MatchedWorkflowException,
  type WorkflowProcessSpec,
} from '../domain/workflowSpecs.js';
import { taskSummary } from './conversation.js';
import type { FrustrationAssessment } from './frustration.js';
import { primaryDomainLabel } from './multiQuestion.js';
import { linkedPrompts } from './targetedQuestions.js';
import { formatImageSummary, type VisionAnalysis } from './vision.js';

export interface HandoffTicket {
  category?: string;
  customerQuery: string;
  collectedFacts?: string[];
  imageSummary?: string;
  reason: string;
  urgency?: 'normal' | 'high' | 'urgent';
  customerGoal?: string;
  triedSteps?: string[];
  currentBlocker?: string;
  frustrationSignals?: string[];
  suggestedNextAction?: string;
}

export interface BuildHandoffSummaryExtras {
  extraGoalContext?: string;
  extraFactContext?: string;
}

export interface WarmHandoffNoticeInput {
  module?: string;
  category?: string;
  triedSteps?: string[];
  currentBlocker?: string;
  hasImage?: boolean;
  imageSummary?: string;
  urgency?: 'normal' | 'high' | 'urgent';
}

export function formatVisualEvidenceSummary(v: VisualEvidence): string {
  const displayPage =
    v.pageTitle && v.page && v.pageTitle !== v.page
      ? `${v.pageTitle}(${v.page})`
      : (v.pageTitle ?? v.page ?? '');
  const errDesc = v.popupErrorText || v.errorText;
  const billDesc = v.bill
    ? [
        v.bill.payment && v.bill.payment !== '未知' ? `单据=${v.bill.payment}` : '',
        v.bill.rows.length
          ? `明细=${v.bill.rows
              .slice(0, 4)
              .map((r) => `${r.kind}:${r.medicine}/${r.refund}`)
              .join(';')}`
          : '',
      ]
        .filter(Boolean)
        .join(',')
    : '';
  return [
    displayPage ? `页面:${displayPage}` : '',
    v.module && v.module !== '未知' ? `模块:${v.module}` : '',
    v.terminal && v.terminal !== '未知' ? `终端:${v.terminal}` : '',
    v.state ? `状态:${v.state}` : '',
    errDesc ? `弹窗/报错:${errDesc}` : '',
    v.disabledOrMissingControls?.length ? `灰置/缺失控件:${v.disabledOrMissingControls.join('、')}` : '',
    v.formAnomaly ? `表单异常:${v.formAnomaly}` : '',
    v.visibleActions?.length ? `可见按钮:${v.visibleActions.join('、')}` : '',
    v.trace ? `追溯字段:${Object.values(v.trace).join('、')}` : '',
    billDesc ? `收费枚举:${billDesc}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
}

function cleanSingleLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function maskCompactSensitive(text: string): string {
  return cleanSingleLine(text)
    .replace(/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, '[证件已脱敏]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机已脱敏]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[邮箱已脱敏]');
}

function urgencyDisplayLabel(urgency?: HandoffTicket['urgency']): string {
  if (urgency === 'urgent') return '高焦躁优先';
  if (urgency === 'high') return '优先处理';
  return '普通';
}

export function inferSuggestedNextAction(ticket: HandoffTicket): string {
  if (ticket.suggestedNextAction?.trim()) {
    return cleanSingleLine(ticket.suggestedNextAction);
  }
  const blocker = ticket.currentBlocker ?? '';
  if (/修改按钮灰色|未找到修改入口/.test(blocker)) {
    return '核查账号角色配置与原单审核/业务状态，跳过基础核对直接处理';
  }
  if (/退费|退药|收费/.test(ticket.category ?? '') || /退费|退药/.test(ticket.reason)) {
    return '核查原单收费、发药及退费状态，跳过基础核对直接协助处理';
  }
  if (ticket.urgency === 'urgent') {
    return '客户当前较焦急，请先简短安抚并跳过已核对项，结合已核实事实直接处理';
  }
  if (ticket.triedSteps?.length) {
    return '跳过客户已尝试步骤，直接定位当前卡点并协助处理';
  }
  return '结合已核实事实与当前卡点直接接手排查，避免二次盘问客户';
}

/**
 * 固定 5 行高可读结构化交接摘要（供 /console、告警卡片及工作台坐席 5 秒接手）：
 * 1. 【紧急度】... | 【模块】...
 * 2. 【客户诉求】...
 * 3. 【已核实事实】...
 * 4. 【已试步骤】...
 * 5. 【建议接手动作】...
 */
export function buildHandoffSummary(
  ticket: HandoffTicket,
  extras?: BuildHandoffSummaryExtras,
): string {
  const urgencyLabel = urgencyDisplayLabel(ticket.urgency);
  const moduleLabel = cleanSingleLine(ticket.category || '综合售后') || '综合售后';

  const baseGoal = cleanSingleLine(ticket.customerGoal || ticket.customerQuery || '待核实');
  const goalParts = [baseGoal];
  if (extras?.extraGoalContext?.trim()) {
    goalParts.push(cleanSingleLine(extras.extraGoalContext));
  }
  const line2 = `【客户诉求】${goalParts.filter(Boolean).join(' | ')}`;

  const factParts: string[] = [];
  for (const fact of ticket.collectedFacts ?? []) {
    const cleaned = cleanSingleLine(fact);
    if (cleaned) factParts.push(cleaned);
  }
  if (ticket.imageSummary?.trim()) {
    const imgCleaned = cleanSingleLine(ticket.imageSummary);
    if (imgCleaned && !factParts.some((f) => f.includes(imgCleaned))) {
      factParts.push(`截图:${imgCleaned}`);
    }
  }
  if (ticket.frustrationSignals?.length) {
    factParts.push(`受挫信号:${cleanSingleLine(ticket.frustrationSignals.join('、'))}`);
  }
  if (extras?.extraFactContext?.trim()) {
    factParts.push(cleanSingleLine(extras.extraFactContext));
  }
  const line3 = `【已核实事实】${factParts.length ? factParts.join('；') : cleanSingleLine(ticket.reason || '暂无已核实字段')}`;

  const tried = (ticket.triedSteps ?? []).map(cleanSingleLine).filter(Boolean);
  const blocker = ticket.currentBlocker ? cleanSingleLine(ticket.currentBlocker) : '';
  let triedDesc: string;
  if (tried.length > 0) {
    triedDesc = `${tried.join(' → ')}${blocker ? `（仍卡在：${blocker}）` : ''}`;
  } else if (blocker) {
    triedDesc = `暂未记录已试步骤（当前卡点：${blocker}）`;
  } else {
    triedDesc = '暂无已尝试步骤记录';
  }
  const line4 = `【已试步骤】${triedDesc}`;

  const line5 = `【建议接手动作】${inferSuggestedNextAction(ticket)}`;

  return [
    `【紧急度】${urgencyLabel} | 【模块】${moduleLabel}`,
    line2,
    line3,
    line4,
    line5,
  ].join('\n');
}

/**
 * 生成对客暖心承接话术（含模块与已尝试步骤，自然不生硬，绝不泄露敏感隐私）。
 */
export function buildWarmHandoffNotice(input: WarmHandoffNoticeInput): string {
  const rawMod = cleanSingleLine(input.module || input.category || '');
  const safeMod =
    rawMod &&
    rawMod !== '未知' &&
    !/\d{6,}|@/.test(rawMod)
      ? rawMod.slice(0, 20)
      : '';
  const tried = (input.triedSteps ?? [])
    .map((s) => cleanSingleLine(s))
    .filter((s) => s.length > 0 && s.length <= 24 && !/\d{6,}/.test(s))
    .slice(0, 3);
  const hasImage = Boolean(input.hasImage || input.imageSummary);
  const topicText = safeMod ? `您这边【${safeMod}】的情况` : '您这边遇到的情况';
  const triedText = tried.length ? `（已尝试${tried.join('、')}）` : '';
  const mediaText = hasImage ? '和截图' : '';
  return `老师别急，${topicText}${triedText}我都记下来了。为了不耽误您时间，我马上把刚才核对的信息${mediaText}一并转给售后同事直接接着帮您处理，您不用再重复说明~`;
}

/**
 * 3 行压缩版交接备注（专供七鱼 RPA 转接弹窗「转接备注 / 转接原因」自动填充使用，内置隐私脱敏）。
 */
export function formatCompactHandoffNote(ticket: HandoffTicket): string {
  const urgencyLabel = urgencyDisplayLabel(ticket.urgency);
  const moduleLabel = maskCompactSensitive(ticket.category || '综合售后').slice(0, 20) || '综合售后';
  const goal = maskCompactSensitive(ticket.customerGoal || ticket.customerQuery || ticket.reason || '待核实').slice(0, 60);
  const tried = (ticket.triedSteps ?? []).map(maskCompactSensitive).filter(Boolean).slice(0, 3);
  const blocker = ticket.currentBlocker ? maskCompactSensitive(ticket.currentBlocker).slice(0, 40) : '';
  const progressParts = [
    tried.length ? `已试:${tried.join('→')}` : '',
    blocker ? `卡点:${blocker}` : '',
  ].filter(Boolean);
  const progressText = progressParts.length
    ? progressParts.join('；')
    : maskCompactSensitive(ticket.reason || '待坐席核实').slice(0, 70);
  const nextAction = maskCompactSensitive(inferSuggestedNextAction(ticket)).slice(0, 70);

  return [
    `【${urgencyLabel}|${moduleLabel}】诉求：${goal}`,
    `【进度】${progressText}`,
    `【建议】${nextAction}`,
  ].join('\n');
}

export interface OrchestratorHandoffContext {
  inputUserText: string;
  userText: string;
  activeDiagnosis: SessionDiagnosisState;
  progress: TaskBrief;
  frustration: FrustrationAssessment;
  referencedSteps?: string;
  matchedWorkflowSpecs: WorkflowProcessSpec[];
  matchedWorkflowEx?: MatchedWorkflowException;
  followUp: boolean;
  detailReply: boolean;
  secondClarification: boolean;
  followUpBase: string;
  history: ChatMessage[];
  splitRoute?: string;
}

/**
 * 编排器内部 5 行结构化交接摘要组装器（完整兼容历史流程、异常分支、截图演进与多轮追问摘要）。
 */
export function formatOrchestratorHandoffSummary(
  ctx: OrchestratorHandoffContext,
  ticket: HandoffTicket,
  reason: string,
  matchedHits: KnowledgeHit[] = [],
  v?: VisionAnalysis,
): string {
  const factExtras: string[] = [`【转人工原因】${reason}`];
  if (ctx.referencedSteps) factExtras.push('【前面建议的操作，未确认执行】' + ctx.referencedSteps);
  const trail = ctx.activeDiagnosis?.visualTrail ?? [];
  const lastTrail = trail.at(-1);
  const mod = v?.module && v.module !== '未知' ? v.module : ctx.activeDiagnosis?.module ?? lastTrail?.module;
  const page =
    v?.pageTitle ||
    (v?.page && v.page !== '未知' ? v.page : undefined) ||
    lastTrail?.pageTitle ||
    ctx.activeDiagnosis?.page ||
    lastTrail?.page;
  const terminal = v?.terminal && v.terminal !== '未知' ? v.terminal : ctx.activeDiagnosis?.terminal ?? lastTrail?.terminal;
  const errText =
    v?.popupErrorText || v?.errorText || ctx.activeDiagnosis?.errorText || lastTrail?.popupErrorText || lastTrail?.errorText;
  const disabledCtrls = v?.disabledOrMissingControls?.length
    ? v.disabledOrMissingControls
    : lastTrail?.disabledOrMissingControls;
  const formAnomaly = v?.formAnomaly || lastTrail?.formAnomaly;
  const trailSummary =
    trail.length > 0 || v
      ? [
          ...trail.map((item) => `${item.pageTitle ?? item.page ?? item.module ?? '截图'}${item.state ? `(${item.state})` : ''}`),
          ...(v ? [`${v.pageTitle || (v.page && v.page !== '未知' ? v.page : v.module)}${v.state ? `(${v.state})` : ''}`] : []),
        ]
          .filter(Boolean)
          .slice(-3)
          .join(' → ')
      : '';
  const diagInfo = [
    taskSummary({ ...ctx.activeDiagnosis, terminal: undefined }),
    briefProgress(ctx.progress),
    mod ? `模块:${mod}` : '',
    page ? `页面:${page}` : '',
    terminal ? `终端:${terminal}` : '',
    errText ? `报错:${errText}` : '',
    disabledCtrls?.length ? `灰置/缺失控件:${disabledCtrls.join('/')}` : '',
    formAnomaly ? `表单异常:${formAnomaly}` : '',
    v?.visibleActions?.length ? `可见按钮:${v.visibleActions.join('/')}` : '',
    trailSummary && trail.length > 0 ? `截图演进:${trailSummary}` : '',
  ].filter(Boolean);
  if (diagInfo.length) factExtras.push(`【已确认信息】${diagInfo.join(' | ')}`);
  const handoffSpecs = ctx.matchedWorkflowSpecs.length
    ? ctx.matchedWorkflowSpecs
    : findWorkflowSpecs(ctx.activeDiagnosis?.workflowId ? [ctx.activeDiagnosis.workflowId] : [], ctx.userText);
  const handoffDiag = v?.errorText
    ? { ...ctx.activeDiagnosis, errorText: v.errorText }
    : ctx.activeDiagnosis;
  const handoffEx =
    ctx.matchedWorkflowEx ?? matchWorkflowException(handoffSpecs, ctx.userText, handoffDiag);
  if (handoffSpecs.length > 0) {
    factExtras.push(`【命中流程】${handoffSpecs.map((s) => `${s.workflowId}(${s.module})`).join('、')}`);
  }
  if (handoffEx) {
    factExtras.push(`【异常分支】${handoffEx.label}：${handoffEx.guidance}`);
  }
  if (matchedHits.length > 0) {
    factExtras.push(`【已检参考】${matchedHits.slice(0, 2).map((h) => h.item.question || h.item.source).join('；')}`);
  }
  const goalExtras: string[] = [];
  if (ctx.followUp && !ctx.detailReply) {
    const first = ctx.history.at(-4);
    const prompt = ctx.history.at(-3);
    if (
      first?.role === 'user' &&
      prompt?.role === 'assistant' &&
      Date.now() - first.timestamp < FOLLOW_UP_WINDOW_MS &&
      (ctx.secondClarification || linkedPrompts(prompt.content, ctx.history.at(-1)!.content))
    ) {
      goalExtras.push('【最初问题】' + first.content.slice(0, 120), '【首次追问】' + prompt.content.slice(0, 120));
    }
    goalExtras.push('【之前的问题】' + ctx.followUpBase.slice(0, 120), '【已追问】' + ctx.history.at(-1)!.content);
  }
  if (ctx.detailReply) goalExtras.push('【已追问】' + ctx.history.at(-1)!.content);
  if (ctx.splitRoute) goalExtras.push('【打印诉求】' + ctx.splitRoute.slice(0, 100));
  const latest = ctx.inputUserText.replace(/\s+/g, ' ').trim();
  const snippet = ctx.detailReply
    ? ctx.userText.trim().slice(-180)
    : latest.length > 180
      ? latest.slice(0, 80) + '…' + latest.slice(-96)
      : latest;
  if (snippet) goalExtras.push(`【客户原话】${snippet}`);
  return buildHandoffSummary(ticket, {
    extraGoalContext: goalExtras.join(' '),
    extraFactContext: factExtras.join(' '),
  });
}

/**
 * 编排器内部结构化 HandoffTicket 构建器。
 */
export function createOrchestratorHandoffTicket(
  ctx: Pick<
    OrchestratorHandoffContext,
    'inputUserText' | 'userText' | 'activeDiagnosis' | 'progress' | 'frustration' | 'matchedWorkflowSpecs'
  >,
  reason: string,
  v?: VisionAnalysis,
): HandoffTicket {
  const lastTrail = ctx.activeDiagnosis?.visualTrail?.at(-1);
  const prog = ctx.progress;
  const mod = v?.module && v.module !== '未知' ? v.module : ctx.activeDiagnosis?.module ?? lastTrail?.module;
  const page =
    v?.pageTitle ||
    (v?.page && v.page !== '未知' ? v.page : undefined) ||
    lastTrail?.pageTitle ||
    ctx.activeDiagnosis?.page ||
    lastTrail?.page;
  const terminal = v?.terminal && v.terminal !== '未知' ? v.terminal : ctx.activeDiagnosis?.terminal ?? lastTrail?.terminal;
  const errText =
    v?.popupErrorText || v?.errorText || ctx.activeDiagnosis?.errorText || lastTrail?.popupErrorText || lastTrail?.errorText;
  const disabledCtrls = v?.disabledOrMissingControls?.length
    ? v.disabledOrMissingControls
    : lastTrail?.disabledOrMissingControls;
  const formAnomaly = v?.formAnomaly || lastTrail?.formAnomaly;
  const collectedFacts = [
    mod ? `模块: ${mod}` : '',
    page ? `页面: ${page}` : '',
    terminal ? `终端: ${terminal}` : '',
    ctx.activeDiagnosis?.account ? `账号角色: ${ctx.activeDiagnosis.account}` : '',
    ctx.activeDiagnosis?.orderStatus ? `单据状态: ${ctx.activeDiagnosis.orderStatus}` : '',
    ctx.activeDiagnosis?.billStatus ? `业务状态: ${ctx.activeDiagnosis.billStatus}` : '',
    ctx.activeDiagnosis?.editButton ? `修改入口: ${ctx.activeDiagnosis.editButton}` : '',
    ctx.activeDiagnosis?.preview ? `打印预览: ${ctx.activeDiagnosis.preview}` : '',
    ctx.activeDiagnosis?.printerModel ? `打印机型号: ${ctx.activeDiagnosis.printerModel}` : '',
    ctx.activeDiagnosis?.connectionType ? `连接方式: ${ctx.activeDiagnosis.connectionType}` : '',
    errText ? `报错提示: ${errText}` : '',
    disabledCtrls?.length ? `灰置/缺失控件: ${disabledCtrls.join('、')}` : '',
    formAnomaly ? `表单异常: ${formAnomaly}` : '',
    briefProgress(prog),
  ].filter(Boolean);
  const category =
    mod ||
    ctx.matchedWorkflowSpecs[0]?.module ||
    primaryDomainLabel(ctx.inputUserText || ctx.userText);
  const customerQuery = (ctx.inputUserText || ctx.userText || '[仅发送了截图]').replace(/\s+/g, ' ').trim().slice(0, 300);
  const customerGoal =
    taskSummary({ ...ctx.activeDiagnosis, terminal: undefined }) ||
    ctx.activeDiagnosis?.goal ||
    customerQuery.slice(0, 120);
  const currentBlocker =
    prog.blockerDetail?.trim() ||
    prog.blocker ||
    errText ||
    (disabledCtrls?.length ? disabledCtrls.join('、') : undefined) ||
    formAnomaly ||
    undefined;
  const mergedTried = allTriedSteps(prog);
  const urgency: HandoffTicket['urgency'] =
    ctx.frustration.level === 'high'
      ? 'urgent'
      : ctx.frustration.level === 'medium' ||
          /系统Bug|服务器|报错|500|崩溃|投诉|退款|扣款|数据异常|重复/.test(reason)
        ? 'high'
        : 'normal';
  const imageSummary = v
    ? formatImageSummary(v) || undefined
    : lastTrail
      ? formatVisualEvidenceSummary(lastTrail) || undefined
      : undefined;
  const ticket: HandoffTicket = {
    category,
    customerQuery,
    ...(collectedFacts.length ? { collectedFacts } : {}),
    ...(imageSummary ? { imageSummary } : {}),
    reason,
    urgency,
    customerGoal,
    ...(mergedTried.length ? { triedSteps: mergedTried } : {}),
    ...(currentBlocker ? { currentBlocker } : {}),
    ...(ctx.frustration.signals.length ? { frustrationSignals: [...ctx.frustration.signals] } : {}),
  };
  ticket.suggestedNextAction = inferSuggestedNextAction(ticket);
  return ticket;
}

export interface HandoffHelperDeps {
  store: SessionStore;
  sessionId: string;
  deferState?: boolean;
  subCall?: boolean;
  handoffReplyText: string;
  featureFlags: OrchestratorFeatureFlags;
  inputUserText: string;
  userText: string;
  diagText: string;
  images?: string[];
  history: ChatMessage[];
  referencedSteps?: string;
  followUp: boolean;
  detailReply: boolean;
  secondClarification: boolean;
  followUpBase: string;
  splitRoute?: string;
  getBrief: () => TaskBrief | undefined;
  getEnrichedProgress: () => TaskBrief | undefined;
  getActiveDiagnosis: () => SessionDiagnosisState;
  getCurrentProgress: () => TaskBrief;
  getCurrentFrustration: () => FrustrationAssessment;
  getCurrentMatchedIncidents: () => ActiveIncident[];
  getMatchedWorkflowSpecs: () => WorkflowProcessSpec[];
  getMatchedWorkflowEx: () => MatchedWorkflowException | undefined;
}

/** 构造编排器统一 handoff / 高受挫自动 Warm Handoff / 实时故障公告直出辅助函数 */
export function createOrchestratorHandoffHelpers(deps: HandoffHelperDeps) {
  const handoff = (
    reason: string,
    matchedHits: KnowledgeHit[] = [],
    v?: VisionAnalysis,
    options?: {
      silentHandoff?: boolean;
      sendHandoffReply?: boolean;
      replyText?: string;
      muteDurationMs?: number;
      ticketOverride?: Partial<HandoffTicket>;
    },
  ): Extract<OrchestratorDecision, { action: 'handoff' }> => {
    if (!deps.deferState) deps.store.setHumanTakeover(deps.sessionId, true);
    const handoffCtx: OrchestratorHandoffContext = {
      inputUserText: deps.inputUserText,
      userText: deps.userText,
      activeDiagnosis: deps.getActiveDiagnosis(),
      progress: deps.getCurrentProgress(),
      frustration: deps.getCurrentFrustration(),
      referencedSteps: deps.referencedSteps,
      matchedWorkflowSpecs: deps.getMatchedWorkflowSpecs(),
      matchedWorkflowEx: deps.getMatchedWorkflowEx(),
      followUp: deps.followUp,
      detailReply: deps.detailReply,
      secondClarification: deps.secondClarification,
      followUpBase: deps.followUpBase,
      history: deps.history,
      splitRoute: deps.splitRoute,
    };
    const baseTicket = createOrchestratorHandoffTicket(handoffCtx, reason, v);
    const handoffTicket: HandoffTicket = options?.ticketOverride
      ? {
          ...baseTicket,
          ...options.ticketOverride,
          ...(options.ticketOverride.customerQuery && !options.ticketOverride.customerGoal
            ? { customerGoal: options.ticketOverride.customerQuery }
            : {}),
        }
      : baseTicket;
    if (!handoffTicket.suggestedNextAction) {
      handoffTicket.suggestedNextAction = inferSuggestedNextAction(handoffTicket);
    }
    const isCollectMaterialHandoff = Boolean(handoffTicket.collectedFacts?.some((f) => f.startsWith('前置收料流程')));
    return {
      action: 'handoff',
      reason,
      ...(options?.silentHandoff ? { silentHandoff: true } : {}),
      ...(options?.sendHandoffReply ? { sendHandoffReply: true } : {}),
      ...(options?.muteDurationMs ? { muteDurationMs: options.muteDurationMs } : {}),
      handoffSummary: isCollectMaterialHandoff
        ? buildHandoffSummary(handoffTicket, {
            extraFactContext: [reason, ...(handoffTicket.collectedFacts ?? [])].join(' | '),
          })
        : formatOrchestratorHandoffSummary(handoffCtx, handoffTicket, reason, matchedHits, v),
      handoffTicket,
      replyText: options?.silentHandoff ? '' : (options?.replyText ?? deps.handoffReplyText),
      hits: matchedHits,
      vision: v,
    };
  };

  const maybeFrustrationAutoHandoff = (
    v?: VisionAnalysis,
  ): Extract<OrchestratorDecision, { action: 'handoff' }> | undefined => {
    const frustration = deps.getCurrentFrustration();
    if (deps.subCall || deps.featureFlags.enableFrustrationAutoHandoff !== true) return undefined;
    if (frustration.level !== 'high') return undefined;
    const activeDiagnosis = deps.getActiveDiagnosis();
    const diag = v ? mergeDiagnosis(activeDiagnosis, extractDiagnosisPatch(deps.diagText, v)) : activeDiagnosis;
    const prog = observeProgress(deps.getEnrichedProgress() ?? deps.getBrief(), diag, deps.diagText, Date.now());
    const mergedTried = allTriedSteps(prog);
    const mod =
      (v?.module && v.module !== '未知' ? v.module : undefined) ??
      diag?.module ??
      primaryDomainLabel(deps.inputUserText || deps.userText);
    const blocker = prog.blockerDetail?.trim() || prog.blocker || v?.popupErrorText || v?.errorText || diag?.errorText || undefined;
    const warmNotice = buildWarmHandoffNotice({
      module: mod,
      triedSteps: mergedTried,
      currentBlocker: blocker,
      hasImage: Boolean(v || deps.images?.length || diag?.visualTrail?.length),
      urgency: 'urgent',
    });
    const reason = `客户隐性受挫度高(${frustration.score}分)：${frustration.signals.join('；')}`;
    return handoff(reason, [], v, {
      sendHandoffReply: true,
      replyText: warmNotice,
      ticketOverride: {
        urgency: 'urgent',
        ...(mergedTried.length ? { triedSteps: mergedTried } : {}),
        ...(blocker ? { currentBlocker: blocker } : {}),
        frustrationSignals: [...frustration.signals],
      },
    });
  };

  const maybeIncidentDirectReply = (
    v?: VisionAnalysis,
  ): Extract<OrchestratorDecision, { action: 'reply' }> | undefined => {
    const matchedIncidents = deps.getCurrentMatchedIncidents();
    if (deps.subCall || !matchedIncidents.length) return undefined;
    const isFollowUp = deps.history.some((m) => m.role === 'assistant');
    const rawReply = formatIncidentDirectReply(matchedIncidents, { isFollowUp });
    if (!rawReply) return undefined;
    const replyText = sanitizeReplyForQiyu(rawReply, { isFollowUp });
    return {
      action: 'reply',
      source: 'kb_faq_direct',
      replyText,
      hits: [],
      workflowIds: ['实时故障公告'],
      ...(v ? { vision: v } : {}),
    };
  };

  return { handoff, maybeFrustrationAutoHandoff, maybeIncidentDirectReply };
}

/** 重复追问/已试步骤兜底转人工决策构建器 */
export function buildRepeatGuardHandoff(params: {
  inputUserText: string;
  state: SessionDiagnosisState;
  progress: TaskBrief;
  frustration?: FrustrationAssessment;
  handoffReplyText: string;
  hits: KnowledgeHit[];
  vision?: VisionAnalysis;
}): Extract<OrchestratorDecision, { action: 'handoff' }> {
  const reason = '已问过相关信息或客户已尝试该操作，需人工继续核实';
  const mergedTried = allTriedSteps(params.progress);
  const activeBlocker = params.progress.blockerDetail?.trim() || params.progress.blocker;
  const ticket: HandoffTicket = {
    category: params.state.module || primaryDomainLabel(params.inputUserText),
    customerQuery: params.inputUserText.replace(/\s+/g, ' ').trim().slice(0, 300),
    collectedFacts: [briefText(params.progress)].filter(Boolean),
    imageSummary: params.vision ? formatImageSummary(params.vision) || undefined : undefined,
    reason,
    urgency: params.frustration?.level === 'high' ? 'urgent' : params.frustration?.level === 'medium' ? 'high' : 'normal',
    customerGoal: taskSummary({ ...params.state, terminal: undefined }) || params.inputUserText.replace(/\s+/g, ' ').trim().slice(0, 120),
    ...(mergedTried.length ? { triedSteps: mergedTried } : {}),
    ...(activeBlocker ? { currentBlocker: activeBlocker } : {}),
    ...(params.frustration?.signals.length ? { frustrationSignals: [...params.frustration.signals] } : {}),
  };
  return {
    action: 'handoff',
    reason,
    handoffSummary: buildHandoffSummary(ticket, {
      extraFactContext: `【转人工原因】${reason} 【排查进度】${briefText(params.progress)}`,
    }),
    handoffTicket: ticket,
    replyText: params.handoffReplyText,
    hits: params.hits,
    vision: params.vision,
  };
}
