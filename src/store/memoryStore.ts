import { parseBill, type BillEvidence } from '../domain/billEvidence.js';
import { cleanBillingProgress, type BillingProgress } from '../domain/billingProgress.js';
import { parseTraceEvidence, type TraceEvidence } from '../domain/traceEvidence.js';
import { cleanTraceProgress, type TraceProgress } from '../domain/traceProgress.js';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeVisionText } from '../ai/vision.js';
import {blockers, briefTtlMs, goalTerms, steps, type TaskBrief} from './taskBrief.js';

export interface ChatMessage {
  /** 仅限已发送回复对应的固定公开指引编号，不包含原消息或业务数据。 */
  publicStep?: import('../ai/publicGuidance.js').PublicStep;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  /** 可选：微信专属服务群等多人会话中的发言人昵称（与历史记录一起持久化） */
  speaker?: string;
  /** 仅作为一次追问的本地引用，不拼接进模型上下文。 */
  screenshotUrls?: string[];
  hadImage?: boolean;
  /** 只标记已经发出的追问，用于区分首次追问和进一步核对。 */
  clarification?: boolean;
}

/** 续聊与短期诊断记忆窗口（60 分钟，兼顾诊所接诊忙碌间隔，显式换题仍立即清空） */
export const FOLLOW_UP_WINDOW_MS = 60 * 60_000;
export const taskTtlMs = FOLLOW_UP_WINDOW_MS;

/** 隔轮历史截图原图纯内存缓存 TTL（30 分钟，严禁落盘） */
export const RECENT_IMAGE_TTL_MS = 30 * 60_000;
/** 内存原图缓存最大活跃会话数（LRU 淘汰，严控 2C2G 内存占用） */
export const MAX_RECENT_IMAGE_SESSIONS = 20;
/** 单会话最多缓存的最新截图原图张数 */
export const MAX_RECENT_IMAGES_PER_SESSION = 2;

export interface VisualEvidence {
  turn: number;
  page?: string;
  /** 开放式页面标题/面包屑（不受固定页面白名单限制） */
  pageTitle?: string;
  module?: string;
  terminal?: string;
  state?: string;
  focus?: string;
  errorText?: string;
  /** 截图中明确可见的弹窗/Toast 报错完整文本（脱敏后持久化） */
  popupErrorText?: string;
  /** 截图中灰置、禁用或缺失的关键按钮/控件列表 */
  disabledOrMissingControls?: string[];
  /** 表单异常/标红必填项/字段校验异常描述 */
  formAnomaly?: string;
  visibleActions?: string[];
  /** 受控枚举追溯状态快照（不含完整码、企业名或单号） */
  trace?: TraceEvidence;
  /** 受控枚举收费单状态快照（不含姓名、金额或单号） */
  bill?: BillEvidence;
  stepTransition?: 'same_page' | 'next_step' | 'switched_page' | 'unrelated';
  issueType?: 'user_operation' | 'system_bug' | 'need_more_info' | 'unknown';
  at: number;
}

export interface PendingTopic {
  /** 原始显示顺序保持不变，原文和最近补充只在内存中使用。 */
  goal: string;
  query: string;
  reply?: string;
  active?: boolean;
  recent?: Array<{question:string; answer:string; vision?:import('../ai/vision.js').VisionAnalysis}>;
  workflowId?: string;
  status: 'clarifying' | 'answered' | 'handoff' | 'resolved';
}

export type DiagnosisDocType = '处方单' | '收费单' | '采购入库单' | '病历' | '小票' | '医疗收费票据' | '标签';
export type DiagnosisActionGoal = '新增入库' | '修改原单' | '盘点核对' | '退费' | '退药' | '重新收费' | '删除' | '打印' | '扫码' | '绑定';
export type DiagnosisBillStatus = '未收费' | '已收费' | '已退费' | '未退费' | '已退药' | '已发药' | '已执行' | '已保存' | '已接诊';
export type DiagnosisConnectionType = '有线' | '无线' | '蓝牙';

const SAFE_DOC_TYPES = new Set<string>(['处方单', '收费单', '采购入库单', '病历', '小票', '医疗收费票据', '标签']);
const SAFE_ACTION_GOALS = new Set<string>(['新增入库', '修改原单', '盘点核对', '退费', '退药', '重新收费', '删除', '打印', '扫码', '绑定']);
const SAFE_BILL_STATUSES = new Set<string>(['未收费', '已收费', '已退费', '未退费', '已退药', '已发药', '已执行', '已保存', '已接诊']);
const SAFE_CONNECTION_TYPES = new Set<string>(['有线', '无线', '蓝牙']);
const SAFE_ASKED_SLOTS = new Set<string>([
  'terminal',
  'module',
  'page',
  'docType',
  'actionGoal',
  'openingGoal', 'supplyGoal', 'purchaseGoal', 'registrationGoal', 'accessGoal',
  'operationImpact',
  'deliveryRows',
  'unidentifiedStock',
  'importSource',
  'turnoverRows',
  'displayField',
  'executionTarget',
  'stockScope',
  'drugSearchScope',
  'traceSettlement',
  'traceCountScope',
  'traceCountBreakdown',
  'receiptPosted',
  'receiptLine',
  'billCheck',
  'returnCodes',
  'returnPosted',
  'traceLookup',
  'refundItem',
  'refundCheck',
  'refundScope',
  'refundReceipt', 'refundLines', 'refundZero', 'billRetry', 'retryButton', 'staffPrint',
  'importKind', 'inventoryPhoto', 'verifySelection', 'verifyRecord', 'duplicateInventory', 'duplicateReason',
  'inventoryRange', 'inventorySheet', 'dispenseLock',
  'deliveryQuantity', 'receiptField', 'traceDeletePage', 'stockCountOrAlert', 'voiceUploadPage', 'voiceDeviceTask', 'voiceDeviceTemplate',
  'packMismatch', 'packPage', 'packPurchase', 'packSale',
  'traceDispense', 'traceSyncCheck', 'syncWait', 'syncResult', 'traceIdentifier',
  'refundMode', 'resumeDispensing',
  'paymentLedger',
  'staffPurpose',
  'loadingScope',
  'loginStep', 'loginGoal', 'loginView', 'labContent',
  'deviceVisibility',
  'staffField',
  'displayTarget',
  'outboundKind',
  'memberKind',
  'branchScope',
  'branchField',
  'duplicateSale',
  'inventoryGoal',
  'receiptMethod',
  'receiptInput',
  'loginProduct',
  'staffGoal',
  'recordKind',
  'paymentResult',
  'permissionControl',
  'saveFeedback',
  'orderOpened',
  'orderStatus',
  'editButton',
  'billStatus',
  'errorText',
  'preview',
  'printerModel',
  'connectionType',
  'account',
  'screenshot',
]);
const SAFE_TOPIC_STATUSES = new Set<PendingTopic['status']>(['clarifying', 'answered', 'handoff', 'resolved']);

function sanitizeWorkflowId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  if (!clean || clean.length > 64) return undefined;
  if (/[\r\n\t\x00-\x1f]/.test(clean)) return undefined;
  return clean;
}

function sanitizePendingTopics(topics: unknown): PendingTopic[] | undefined {
  if (!Array.isArray(topics)) return undefined;
  const safe: PendingTopic[] = [];
  for (const raw of topics) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const goal = typeof item.goal === 'string' ? item.goal.trim().slice(0, 120) : '';
    const query = typeof item.query === 'string' ? item.query.trim().slice(0, 300) : '';
    if (!goal && !query) continue;
    const status =
      typeof item.status === 'string' && SAFE_TOPIC_STATUSES.has(item.status as PendingTopic['status'])
        ? (item.status as PendingTopic['status'])
        : 'clarifying';
    const next: PendingTopic = {
      goal,
      query,
      status,
    };
    if (typeof item.reply === 'string' && item.reply.trim()) {
      next.reply = item.reply.slice(0, 500);
    }
    if (typeof item.active === 'boolean') {
      next.active = item.active;
    }
    const wf = sanitizeWorkflowId(item.workflowId);
    if (wf) {
      next.workflowId = wf;
    }
    if (Array.isArray(item.recent)) {
      const recent = item.recent
        .filter(
          (r): r is { question: string; answer: string; vision?: import('../ai/vision.js').VisionAnalysis } =>
            Boolean(r) &&
            typeof r === 'object' &&
            typeof (r as { question?: unknown }).question === 'string' &&
            typeof (r as { answer?: unknown }).answer === 'string',
        )
        .slice(-3)
        .map((r) => ({
          question: r.question.slice(0, 300),
          answer: r.answer.slice(0, 500),
          ...(r.vision && typeof r.vision === 'object' ? { vision: structuredClone(r.vision) } : {}),
        }));
      if (recent.length) next.recent = recent;
    }
    safe.push(next);
    if (safe.length >= 5) break;
  }
  return safe.length ? safe : undefined;
}

function sanitizeMuteReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  if (!clean) return undefined;
  return clean.slice(0, 120);
}

export function sanitizeSpeaker(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\r\n\t\x00-\x1f\[\]]/g, '').trim();
  if (!clean) return undefined;
  return clean.slice(0, 24);
}

function sanitizePrinterModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  if (clean.length < 2 || clean.length > 24) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9\- ]{1,23}$/.test(clean)) return undefined;
  // 排除纯长数字（如手机号/单号/身份证片段）
  if (/^\d{7,}$/.test(clean.replace(/[\-\s]/g, ''))) return undefined;
  return clean;
}

function sanitizeAskedSlots(slots: unknown): string[] | undefined {
  if (!Array.isArray(slots)) return undefined;
  const safe = [...new Set(slots.filter((s): s is string => typeof s === 'string' && SAFE_ASKED_SLOTS.has(s)))].slice(-12);
  return safe.length ? safe : undefined;
}

function sanitizeVisualTextField(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = sanitizeVisionText(value, max);
  if (!clean || clean === '[已遮盖]') return undefined;
  return clean;
}

function sanitizeVisualControls(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const safe = Array.from(
    new Set(
      values
        .filter((x): x is string => typeof x === 'string')
        .map((x) => sanitizeVisionText(x, 30))
        .filter((x) => x.length > 0 && x !== '[已遮盖]'),
    ),
  ).slice(0, 8);
  return safe.length ? safe : undefined;
}

function sanitizeVisualTrail(
  trail: unknown,
  options?: { stripErrorText?: boolean },
): VisualEvidence[] | undefined {
  if (!Array.isArray(trail)) return undefined;
  const safe: VisualEvidence[] = [];
  for (const raw of trail) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<VisualEvidence>;
    if (typeof item.turn !== 'number' || !Number.isFinite(item.turn)) continue;
    if (typeof item.at !== 'number' || !Number.isFinite(item.at)) continue;
    const pageTitle = sanitizeVisualTextField(item.pageTitle, 50);
    const popupErrorText = sanitizeVisualTextField(item.popupErrorText, 200);
    const disabledOrMissingControls = sanitizeVisualControls(item.disabledOrMissingControls);
    const formAnomaly = sanitizeVisualTextField(item.formAnomaly, 120);
    const visibleActions = Array.isArray(item.visibleActions)
      ? item.visibleActions.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8)
      : undefined;
    const trace = parseTraceEvidence(item.trace);
    const bill = parseBill(item.bill);
    const entry: VisualEvidence = {
      turn: item.turn,
      at: item.at,
      ...(typeof item.page === 'string' && item.page.trim() ? { page: item.page.trim().slice(0, 40) } : {}),
      ...(pageTitle ? { pageTitle } : {}),
      ...(typeof item.module === 'string' && item.module.trim() ? { module: item.module.trim().slice(0, 40) } : {}),
      ...(typeof item.terminal === 'string' && item.terminal.trim() ? { terminal: item.terminal.trim().slice(0, 20) } : {}),
      ...(typeof item.state === 'string' && item.state.trim() ? { state: sanitizeVisionText(item.state, 60) } : {}),
      ...(typeof item.focus === 'string' && item.focus.trim() ? { focus: sanitizeVisionText(item.focus, 60) } : {}),
      ...(!options?.stripErrorText && typeof item.errorText === 'string' && item.errorText.trim()
        ? { errorText: item.errorText.trim().slice(0, 200) }
        : {}),
      ...(popupErrorText ? { popupErrorText } : {}),
      ...(disabledOrMissingControls?.length ? { disabledOrMissingControls } : {}),
      ...(formAnomaly ? { formAnomaly } : {}),
      ...(visibleActions?.length ? { visibleActions } : {}),
      ...(trace ? { trace } : {}),
      ...(bill ? { bill } : {}),
      ...(item.stepTransition ? { stepTransition: item.stepTransition } : {}),
      ...(item.issueType ? { issueType: item.issueType } : {}),
    };
    safe.push(entry);
  }
  return safe.length ? safe.slice(-3) : undefined;
}

export interface SessionDiagnosisState {
  billing?: BillingProgress;
  trace?: TraceProgress;
  startedAt?: number;
  /** 仅记录七鱼已确认发送的问题，按首次发送日期归属。 */
  outcome?: { date:string; sent:number; confirmed:boolean; lastClarified:boolean; answered:boolean };
  turn?: number;
  /** 仅保留业务词，不在滚动窗口外保存客户原话。 */
  goal?: string;
  account?: '店员' | '管理员' | '医生';
  orderOpened?: boolean;
  orderStatus?: '已完成' | '已审核' | '未审核' | '已入库' | '待入库';
  docType?: DiagnosisDocType;
  actionGoal?: DiagnosisActionGoal;
  billStatus?: DiagnosisBillStatus;
  connectionType?: DiagnosisConnectionType;
  /** 受控打印机型号编码（仅字母/数字/连字符，不含隐私） */
  printerModel?: string;
  /** 本任务已追问过的槽位名白名单（防重复追问同一槽位） */
  askedSlots?: string[];
  fromStaff?: boolean;
  editButton?: '未显示' | '灰色' | '可见';
  preview?: '可见' | '未显示';
  progress?: '已建议修改入库单' | '待确认入库单状态' | '待确认打印故障';
  terminal?: '电脑' | '手机' | '网页';
  module?: string;
  page?: string;
  errorText?: string;
  /** 最近 3 轮受控视觉证据快照（仅界面白名单事实，不含原图和隐私） */
  visualTrail?: VisualEvidence[];
  /** 复合问题按原顺序保留已答、待补充和待核实项（最多 3 项） */
  pendingTopics?: PendingTopic[];
  /** 最近一次命中的业务流程 ID（用于正常回答后继续追问时继承上下文） */
  workflowId?: string;
  /** 最近一次客户原始问题（不含换话题前的旧问题） */
  lastQuestion?: string;
  /** 最近一次已提交给客户的回复文本（用于防止机械原样复读） */
  lastReply?: string;
  /** 当前正在进行的前置收料转人工流程 ID（collect_then_handoff） */
  collectHandoffId?: string;
  collectedFields?: string[];
  /** 会话静音/防打扰冷却截止时间戳（毫秒） */
  mutedUntil?: number;
  /** 会话静音原因 */
  muteReason?: string;
  updatedAt: number;
}

export function mergeDiagnosis(
  prev: SessionDiagnosisState | undefined,
  patch: Partial<Omit<SessionDiagnosisState, 'updatedAt'>>,
  now = Date.now(),
): SessionDiagnosisState {
  const mergedAskedSlots =
    patch.askedSlots === undefined
      ? prev?.askedSlots
      : patch.askedSlots.length === 0
        ? undefined
        : sanitizeAskedSlots([...(prev?.askedSlots ?? []), ...patch.askedSlots]);
  const next: SessionDiagnosisState = { ...prev, ...patch, updatedAt: now };
  if (next.billing) next.billing=cleanBillingProgress(next.billing);
  if (next.trace) next.trace=cleanTraceProgress(next.trace);
  if (mergedAskedSlots?.length) next.askedSlots = mergedAskedSlots;
  else delete next.askedSlots;
  if (next.printerModel !== undefined) {
    const cleanModel = sanitizePrinterModel(next.printerModel);
    if (cleanModel) next.printerModel = cleanModel;
    else delete next.printerModel;
  }
  if (next.workflowId !== undefined) {
    const cleanWorkflowId = sanitizeWorkflowId(next.workflowId);
    if (cleanWorkflowId) next.workflowId = cleanWorkflowId;
    else delete next.workflowId;
  }
  if (next.collectHandoffId !== undefined) {
    const cleanCollectId = sanitizeWorkflowId(next.collectHandoffId);
    if (cleanCollectId) next.collectHandoffId = cleanCollectId;
    else delete next.collectHandoffId;
  }
  if (!next.collectHandoffId) delete next.collectedFields;
  else if (next.collectedFields) {
    next.collectedFields = Array.isArray(next.collectedFields)
      ? next.collectedFields.filter(k=>/^(attachment|certificate|mobile|email|title|tax|address|phone|bank|account)$/.test(k))
      : undefined;
  }
  if (next.pendingTopics !== undefined) {
    const cleanTopics = sanitizePendingTopics(next.pendingTopics);
    if (cleanTopics) next.pendingTopics = cleanTopics;
    else delete next.pendingTopics;
  }
  if (next.muteReason !== undefined) {
    const cleanReason = sanitizeMuteReason(next.muteReason);
    if (cleanReason) next.muteReason = cleanReason;
    else delete next.muteReason;
  }
  if (next.visualTrail !== undefined) {
    const cleanTrail = sanitizeVisualTrail(next.visualTrail, { stripErrorText: false });
    if (cleanTrail) next.visualTrail = cleanTrail;
    else delete next.visualTrail;
  }
  return next;
}

function sanitizeBriefText(raw: string, maxLen: number): string {
  const preMasked = raw
    .replace(/((?:患者|病人|就诊人|患者姓名|病人姓名|姓名)\s*[:：=]\s*)[\u4e00-\u9fa5·]{2,6}/g, '$1[已遮盖]')
    .replace(/((?:患者|病人|就诊人)(?:叫|名字叫|名字是))[\u4e00-\u9fa5·]{2,4}/g, '$1[已遮盖]');
  return sanitizeVisionText(preMasked, maxLen);
}

function cleanShortList(list: unknown, maxLen: number, maxItems: number): string[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const cleaned = Array.from(
    new Set(
      list
        .filter((x): x is string => typeof x === 'string')
        .map((x) => sanitizeBriefText(x, maxLen))
        .filter((x) => x.length >= 2 && x !== '[已遮盖]'),
    ),
  ).slice(-maxItems);
  return cleaned.length ? cleaned : undefined;
}

// 长摘要和短期对话分开存储，写入与重启恢复共用白名单，禁止扩展运算符带入原话、账号标识或截图。
export function cleanBrief(b:TaskBrief):TaskBrief {
  const f=b.facts;
  const pick=<T extends string>(v:T|undefined,allowed:readonly string[] | Set<string>) =>
    v && (allowed instanceof Set ? allowed.has(v) : allowed.includes(v)) ? v : undefined;
  const actions=(list:TaskBrief['tried'])=>Array.isArray(list)?[...new Set(list.filter(s=>steps.includes(s)))].slice(-8):[];
  const triedFreeform = cleanShortList(b.triedFreeform, 16, 5);
  const rawBlockerDetail = typeof b.blockerDetail === 'string' ? sanitizeBriefText(b.blockerDetail, 30) : '';
  const blockerDetail = rawBlockerDetail.length >= 2 && rawBlockerDetail !== '[已遮盖]' ? rawBlockerDetail : undefined;
  const rejectedCauses = cleanShortList(b.rejectedCauses, 20, 3);
  return {
    at:b.at, tried:actions(b.tried),
    ...(triedFreeform ? { triedFreeform } : {}),
    suggested:actions(b.suggested).slice(-3),
    directSuggestion:b.directSuggestion===true || undefined,
    blocker:pick(b.blocker,blockers),
    ...(blockerDetail ? { blockerDetail } : {}),
    ...(rejectedCauses ? { rejectedCauses } : {}),
    noError:b.noError===true || undefined,
    facts:{
      goal:typeof f.goal==='string'?goalTerms(f.goal):undefined,
      terminal:pick(f.terminal,['电脑','手机','网页']),
      account:pick(f.account,['管理员','店员','医生']),
      orderOpened:f.orderOpened===true || undefined,
      orderStatus:pick(f.orderStatus,['已完成','已审核','未审核','已入库','待入库']),
      editButton:pick(f.editButton,['未显示','灰色','可见']),
      preview:pick(f.preview,['可见','未显示']),
      docType:pick(f.docType,SAFE_DOC_TYPES), actionGoal:pick(f.actionGoal,SAFE_ACTION_GOALS),
      billStatus:pick(f.billStatus,SAFE_BILL_STATUSES), connectionType:pick(f.connectionType,SAFE_CONNECTION_TYPES),
      askedSlots:sanitizeAskedSlots(f.askedSlots),
      workflowId:sanitizeWorkflowId(f.workflowId),
    },
  };
}

export interface SessionStore {
  getTaskBrief?(sessionId:string,now?:number):TaskBrief|undefined;
  saveTaskBrief?(sessionId:string,brief:TaskBrief):void;
  clearTask(sessionId: string): void;
  /** 判断消息是否已处理过；若未处理则标记为已处理并返回 false */
  markMessageIfNew(dedupKey: string, ttlMs?: number): boolean;
  /** 标记某会话已由人工接管，AI 静默 */
  setHumanTakeover(sessionId: string, takeover: boolean): void;
  isHumanTakeover(sessionId: string): boolean;
  /** 会话静音/防打扰冷却（冷却期内 AI 静默不打扰） */
  isSessionMuted(sessionId: string, now?: number): boolean;
  muteSession(sessionId: string, durationMs: number, reason?: string): void;
  /** 会话历史上下文 */
  appendHistory(sessionId: string, message: ChatMessage, maxMessages: number): void;
  getHistory(sessionId: string): ChatMessage[];
  /** 模糊提问追问次数（最多追问 1 轮，防止死循环） */
  getClarificationCount?(sessionId: string): number;
  incrementClarificationCount?(sessionId: string): number;
  resetClarificationCount?(sessionId: string): void;
  /** 会话级结构化诊断槽位（60 分钟有效，用于多轮排障记忆已确认事实） */
  getDiagnosisState?(sessionId: string, now?: number): SessionDiagnosisState | undefined;
  mergeDiagnosisState?(sessionId: string, patch: Partial<Omit<SessionDiagnosisState, 'updatedAt'>>, now?: number): SessionDiagnosisState;
  clearDiagnosisState?(sessionId: string): void;
  /** 隔轮历史截图原图纯内存有界 LRU 缓存（30 分钟有效、最多 20 会话×2 张、严禁落盘） */
  setRecentImages?(sessionId: string, images: string[], now?: number): void;
  getRecentImages?(sessionId: string, now?: number): string[];
  clearRecentImages?(sessionId: string): void;
  /** 会话结束时清理临时状态 */
  clearSession(sessionId: string): void;
}

/**
 * 内存版状态存储（MVP 阶段开箱即用，多实例部署时可平滑替换为 Redis 实现）。
 */
export class InMemorySessionStore implements SessionStore {
  private readonly seenMessages = new Map<string, number>();
  private readonly humanTakeoverSessions = new Set<string>();
  private readonly histories = new Map<string, ChatMessage[]>();
  private readonly clarificationCounts = new Map<string, number>();
  protected readonly diagnosisStates = new Map<string, SessionDiagnosisState>();
  protected readonly mutedSessions = new Map<string, { mutedUntil: number; muteReason?: string }>();
  protected readonly briefs = new Map<string, TaskBrief>();
  /** 纯内存有界原图缓存（严禁在子类落盘） */
  private readonly recentImages = new Map<string, { images: string[]; at: number }>();

  getTaskBrief(sessionId:string,now=Date.now()){
    const b=this.briefs.get(sessionId);
    if(!b)return;
    if(now<b.at || now-b.at>=briefTtlMs){
      this.briefs.delete(sessionId);
      return;
    }
    return structuredClone(b);
  }

  saveTaskBrief(sessionId:string,brief:TaskBrief){
    if(this.isHumanTakeover(sessionId))return;
    this.briefs.delete(sessionId);
    if(this.briefs.size>=100)this.briefs.delete(this.briefs.keys().next().value!);
    this.briefs.set(sessionId,cleanBrief(brief));
  }

  markMessageIfNew(dedupKey: string, ttlMs = 5 * 60 * 1000): boolean {
    const now = Date.now();
    this.pruneExpiredDedup(now);

    const expireAt = this.seenMessages.get(dedupKey);
    if (expireAt && expireAt > now) {
      return false; // 重复消息
    }
    this.seenMessages.set(dedupKey, now + ttlMs);
    return true;
  }

  setHumanTakeover(sessionId: string, takeover: boolean): void {
    if (takeover) {
      this.clearTask(sessionId);
      this.humanTakeoverSessions.add(sessionId);
    } else {
      this.humanTakeoverSessions.delete(sessionId);
    }
  }

  isHumanTakeover(sessionId: string): boolean {
    return this.humanTakeoverSessions.has(sessionId);
  }

  isSessionMuted(sessionId: string, now = Date.now()): boolean {
    const entry = this.mutedSessions.get(sessionId);
    if (entry) {
      if (entry.mutedUntil > now) return true;
      this.mutedSessions.delete(sessionId);
      const diag = this.diagnosisStates.get(sessionId);
      if (diag && diag.mutedUntil !== undefined && diag.mutedUntil <= now) {
        delete diag.mutedUntil;
        delete diag.muteReason;
      }
    }
    const diag = this.diagnosisStates.get(sessionId);
    if (diag && typeof diag.mutedUntil === 'number') {
      if (diag.mutedUntil > now) return true;
      delete diag.mutedUntil;
      delete diag.muteReason;
    }
    return false;
  }

  muteSession(sessionId: string, durationMs: number, reason?: string, now = Date.now()): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      this.mutedSessions.delete(sessionId);
      const diag = this.diagnosisStates.get(sessionId);
      if (diag) {
        delete diag.mutedUntil;
        delete diag.muteReason;
      }
      return;
    }
    const mutedUntil = now + Math.floor(durationMs);
    const muteReason = sanitizeMuteReason(reason);
    this.mutedSessions.set(sessionId, {
      mutedUntil,
      ...(muteReason ? { muteReason } : {}),
    });
    const diag = this.diagnosisStates.get(sessionId);
    if (diag) {
      diag.mutedUntil = mutedUntil;
      if (muteReason) diag.muteReason = muteReason;
      else delete diag.muteReason;
    }
  }

  getSessionMute(sessionId: string, now = Date.now()): { mutedUntil: number; muteReason?: string } | undefined {
    if (!this.isSessionMuted(sessionId, now)) return undefined;
    const entry = this.mutedSessions.get(sessionId);
    if (entry) return { ...entry };
    const diag = this.diagnosisStates.get(sessionId);
    if (diag && typeof diag.mutedUntil === 'number' && diag.mutedUntil > now) {
      return { mutedUntil: diag.mutedUntil, ...(diag.muteReason ? { muteReason: diag.muteReason } : {}) };
    }
    return undefined;
  }

  appendHistory(sessionId: string, message: ChatMessage, maxMessages: number): void {
    const list = this.histories.get(sessionId) ?? [];
    if (message.role==='user') {
      for (const old of list) delete old.screenshotUrls;
    }
    const cleanSpeaker = sanitizeSpeaker(message.speaker);
    const storedMessage: ChatMessage = cleanSpeaker
      ? { ...message, speaker: cleanSpeaker }
      : (() => {
          const { speaker: _dropSpeaker, ...rest } = message;
          return rest;
        })();
    list.push(storedMessage);
    if (list.length > maxMessages) {
      list.splice(0, list.length - maxMessages);
    }
    this.histories.set(sessionId, list);
  }

  getHistory(sessionId: string): ChatMessage[] {
    return [...(this.histories.get(sessionId) ?? [])];
  }

  getClarificationCount(sessionId: string): number {
    return this.clarificationCounts.get(sessionId) ?? 0;
  }

  incrementClarificationCount(sessionId: string): number {
    const next = (this.clarificationCounts.get(sessionId) ?? 0) + 1;
    this.clarificationCounts.set(sessionId, next);
    return next;
  }

  resetClarificationCount(sessionId: string): void {
    this.clarificationCounts.delete(sessionId);
  }

  getDiagnosisState(sessionId: string, now = Date.now()): SessionDiagnosisState | undefined {
    const state = this.diagnosisStates.get(sessionId);
    if (!state) return undefined;
    if (now - state.updatedAt >= taskTtlMs) {
      this.diagnosisStates.delete(sessionId);
      return undefined;
    }
    return { ...state };
  }

  mergeDiagnosisState(
    sessionId: string,
    patch: Partial<Omit<SessionDiagnosisState, 'updatedAt'>>,
    now = Date.now(),
  ): SessionDiagnosisState {
    const prev = this.getDiagnosisState(sessionId, now) ?? { updatedAt: now };
    const next = mergeDiagnosis(prev, patch, now);
    this.diagnosisStates.set(sessionId, next);
    return { ...next };
  }

  clearDiagnosisState(sessionId: string): void {
    this.diagnosisStates.delete(sessionId);
  }

  setRecentImages(sessionId: string, images: string[], now = Date.now()): void {
    const clean = images
      .filter((img): img is string => typeof img === 'string' && img.trim().length > 0)
      .slice(0, MAX_RECENT_IMAGES_PER_SESSION);
    if (!clean.length) {
      this.recentImages.delete(sessionId);
      return;
    }
    for (const [sid, entry] of this.recentImages.entries()) {
      if (now < entry.at || now - entry.at >= RECENT_IMAGE_TTL_MS) {
        this.recentImages.delete(sid);
      }
    }
    this.recentImages.delete(sessionId);
    while (this.recentImages.size >= MAX_RECENT_IMAGE_SESSIONS) {
      const oldestKey = this.recentImages.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentImages.delete(oldestKey);
    }
    this.recentImages.set(sessionId, { images: clean, at: now });
  }

  getRecentImages(sessionId: string, now = Date.now()): string[] {
    const entry = this.recentImages.get(sessionId);
    if (!entry) return [];
    if (now < entry.at || now - entry.at >= RECENT_IMAGE_TTL_MS) {
      this.recentImages.delete(sessionId);
      return [];
    }
    // LRU 刷新访问顺序
    this.recentImages.delete(sessionId);
    this.recentImages.set(sessionId, entry);
    return [...entry.images];
  }

  clearRecentImages(sessionId: string): void {
    this.recentImages.delete(sessionId);
  }

  clearSession(sessionId: string): void {
    this.humanTakeoverSessions.delete(sessionId);
    this.mutedSessions.delete(sessionId);
    this.clearTask(sessionId);
  }

  clearTask(sessionId: string): void {
    this.briefs.delete(sessionId);
    this.histories.delete(sessionId);
    this.clarificationCounts.delete(sessionId);
    this.diagnosisStates.delete(sessionId);
    this.recentImages.delete(sessionId);
  }

  /** 仅用于离线长对话超时评测：将指定会话已有历史与诊断时间戳整体平移。 */
  shiftSessionTimestampsForTest(sessionId: string, deltaMs: number): void {
    const brief=this.briefs.get(sessionId);
    if(brief)brief.at+=deltaMs;
    const list = this.histories.get(sessionId);
    if (list) {
      for (const m of list) m.timestamp += deltaMs;
    }
    const diag = this.diagnosisStates.get(sessionId);
    if (diag) {
      diag.updatedAt += deltaMs;
      if (diag.startedAt) diag.startedAt += deltaMs;
      if (typeof diag.mutedUntil === 'number') diag.mutedUntil += deltaMs;
      if (diag.visualTrail) {
        for (const v of diag.visualTrail) v.at += deltaMs;
      }
    }
    const mute = this.mutedSessions.get(sessionId);
    if (mute) {
      mute.mutedUntil += deltaMs;
    }
    const imgCache = this.recentImages.get(sessionId);
    if (imgCache) {
      imgCache.at += deltaMs;
    }
  }

  private pruneExpiredDedup(now: number): void {
    if (this.seenMessages.size < 500) return;
    for (const [key, expireAt] of this.seenMessages.entries()) {
      if (expireAt <= now) {
        this.seenMessages.delete(key);
      }
    }
  }
}

interface PersistedSessionState {
  briefs?:Record<string,TaskBrief>;
  version: 1 | 2;
  tasks?: Record<string, { state: SessionDiagnosisState; asked: boolean }>;
  savedAt: number;
  /** sessionId -> 接管时间戳（毫秒），超过 72 小时自动过期清理 */
  humanTakeover: Record<string, number>;
  /** sessionId -> 静音冷却状态（mutedUntil 过期后自动清理） */
  mutedSessions?: Record<string, { mutedUntil: number; muteReason?: string }>;
  /** 最近会话历史（最多保留 100 个会话，防止重启丢失多轮上下文） */
  histories: Record<string, ChatMessage[]>;
}

/**
 * 文件持久化版状态存储（用于单机云端 / Docker 挂载数据卷部署）：
 * - 实时同步持久化「人工接管」状态与最近会话历史，避免容器重启后 AI 误抢答正在人工跟进的客户
 * - 采用临时文件 + rename 原子落盘，零外部数据库依赖，内存开销极小
 */
export class FileBackedSessionStore extends InMemorySessionStore {
  private readonly takeoverTimestamps = new Map<string, number>();
  private readonly persistedHistories = new Map<string, ChatMessage[]>();
  private readonly takeoverTtlMs: number;
  private flushTimer?: NodeJS.Timeout;

  constructor(
    private readonly filePath: string,
    options?: { takeoverTtlMs?: number },
  ) {
    super();
    this.takeoverTtlMs = options?.takeoverTtlMs ?? 72 * 60 * 60 * 1000;
    this.loadFromDisk();
  }

  override setHumanTakeover(sessionId: string, takeover: boolean): void {
    super.setHumanTakeover(sessionId, takeover);
    if (takeover) {
      this.takeoverTimestamps.set(sessionId, Date.now());
    } else {
      this.takeoverTimestamps.delete(sessionId);
    }
    this.flushNow();
  }

  override muteSession(sessionId: string, durationMs: number, reason?: string, now = Date.now()): void {
    super.muteSession(sessionId, durationMs, reason, now);
    this.flushNow();
  }

  override mergeDiagnosisState(
    sessionId: string,
    patch: Partial<Omit<SessionDiagnosisState, 'updatedAt'>>,
    now = Date.now(),
  ): SessionDiagnosisState {
    const next = super.mergeDiagnosisState(sessionId, patch, now);
    this.scheduleFlush();
    return next;
  }

  override appendHistory(sessionId: string, message: ChatMessage, maxMessages: number): void {
    super.appendHistory(sessionId, message, maxMessages);
    this.persistedHistories.set(sessionId, super.getHistory(sessionId));
    this.scheduleFlush();
  }

  override saveTaskBrief(sessionId:string,brief:TaskBrief){
    super.saveTaskBrief(sessionId,brief);
    this.scheduleFlush();
  }

  override clearTask(sessionId: string): void {
    super.clearTask(sessionId);
    this.persistedHistories.delete(sessionId);
    this.scheduleFlush();
  }

  override clearSession(sessionId: string): void {
    super.clearSession(sessionId);
    this.takeoverTimestamps.delete(sessionId);
    this.persistedHistories.delete(sessionId);
    this.scheduleFlush();
  }

  getPersistedTakeoverIds(): string[] {
    return Array.from(this.takeoverTimestamps.keys());
  }

  flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    try {
      const now = Date.now();
      const humanTakeover: Record<string, number> = {};
      for (const [sid, ts] of this.takeoverTimestamps.entries()) {
        if (now - ts <= this.takeoverTtlMs) {
          humanTakeover[sid] = ts;
        } else {
          this.takeoverTimestamps.delete(sid);
          super.setHumanTakeover(sid, false);
        }
      }

      const mutedSessions: Record<string, { mutedUntil: number; muteReason?: string }> = Object.create(null);
      for (const [sid, mute] of this.mutedSessions.entries()) {
        if (mute.mutedUntil > now) {
          mutedSessions[sid] = {
            mutedUntil: mute.mutedUntil,
            ...(mute.muteReason ? { muteReason: mute.muteReason } : {}),
          };
        } else {
          this.mutedSessions.delete(sid);
        }
      }

      const historyEntries = Array.from(this.persistedHistories.entries())
        .map(([sid, msgs]) => ({
          sid,
          msgs: msgs.map(({ screenshotUrls: _drop, ...rest }) => rest),
          lastTs: msgs[msgs.length - 1]?.timestamp ?? 0,
        }))
        .sort((a, b) => b.lastTs - a.lastTs)
        .slice(0, 100);

      const compactDiagnosis = (state: SessionDiagnosisState): SessionDiagnosisState => {
        // 原话已有历史记录，避免另存原始 errorText 和客户原句；完整保留受控枚举、白名单槽位名、workflowId、pendingTopics 与脱敏后的开放视觉字段。
        const { lastQuestion: _lq, lastReply: _lr, errorText: _err, ...compact } = state;
        const safeTrail = sanitizeVisualTrail(compact.visualTrail, { stripErrorText: true });
        const safeDocType = compact.docType && SAFE_DOC_TYPES.has(compact.docType) ? compact.docType : undefined;
        const safeActionGoal = compact.actionGoal && SAFE_ACTION_GOALS.has(compact.actionGoal) ? compact.actionGoal : undefined;
        const safeBillStatus = compact.billStatus && SAFE_BILL_STATUSES.has(compact.billStatus) ? compact.billStatus : undefined;
        const safeConn = compact.connectionType && SAFE_CONNECTION_TYPES.has(compact.connectionType) ? compact.connectionType : undefined;
        const safeModel = sanitizePrinterModel(compact.printerModel);
        const safeAsked = sanitizeAskedSlots(compact.askedSlots);
        const safeWorkflowId = sanitizeWorkflowId(compact.workflowId);
        const safeCollectHandoffId = sanitizeWorkflowId(compact.collectHandoffId);
        const safePendingTopics = sanitizePendingTopics(compact.pendingTopics);
        const safeMuteReason = sanitizeMuteReason(compact.muteReason);
        return {
          ...compact,
          billing:cleanBillingProgress(compact.billing),
          trace:cleanTraceProgress(compact.trace),
          docType: safeDocType,
          actionGoal: safeActionGoal,
          billStatus: safeBillStatus,
          connectionType: safeConn,
          printerModel: safeModel,
          askedSlots: safeAsked,
          workflowId: safeWorkflowId,
          ...(safeCollectHandoffId ? { collectHandoffId: safeCollectHandoffId } : { collectHandoffId: undefined }),
          ...(safePendingTopics?.length ? { pendingTopics: safePendingTopics } : { pendingTopics: undefined }),
          ...(safeMuteReason ? { muteReason: safeMuteReason } : { muteReason: undefined }),
          ...(safeTrail?.length ? { visualTrail: safeTrail } : {}),
        };
      };

      const histories: Record<string, ChatMessage[]> = Object.create(null);
      const tasks: NonNullable<PersistedSessionState['tasks']> = Object.create(null);
      for (const item of historyEntries) {
        if (now - item.lastTs >= taskTtlMs || this.isHumanTakeover(item.sid)) continue;
        histories[item.sid] = item.msgs;
        const state = this.getDiagnosisState(item.sid, now);
        if (state && (state.updatedAt === item.lastTs || now - state.updatedAt < taskTtlMs)) {
          tasks[item.sid] = {
            state: compactDiagnosis(state),
            asked: this.getClarificationCount(item.sid) > 0,
          };
        }
      }
      for (const sid of this.diagnosisStates.keys()) {
        if (tasks[sid] || this.isHumanTakeover(sid)) continue;
        const state = this.getDiagnosisState(sid, now);
        if (state && now - state.updatedAt < taskTtlMs) {
          tasks[sid] = {
            state: compactDiagnosis(state),
            asked: this.getClarificationCount(sid) > 0,
          };
        }
      }

      const payload: PersistedSessionState = {
        briefs:Object.fromEntries([...this.briefs].filter(([sid])=>this.getTaskBrief(sid,now))),
        version: 2, tasks,
        savedAt: now,
        humanTakeover,
        mutedSessions,
        histories,
      };

      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // 落盘失败不阻断实时客服回复
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushNow();
    }, 800);
    this.flushTimer.unref();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSessionState>;
      const now = Date.now();
      if (parsed.humanTakeover && typeof parsed.humanTakeover === 'object') {
        for (const [sid, ts] of Object.entries(parsed.humanTakeover)) {
          if (typeof ts === 'number' && now - ts <= this.takeoverTtlMs) {
            this.takeoverTimestamps.set(sid, ts);
            super.setHumanTakeover(sid, true);
          }
        }
      }
      if (parsed.mutedSessions && typeof parsed.mutedSessions === 'object') {
        for (const [sid, mute] of Object.entries(parsed.mutedSessions)) {
          if (mute && typeof mute.mutedUntil === 'number' && mute.mutedUntil > now) {
            const muteReason = sanitizeMuteReason(mute.muteReason);
            this.mutedSessions.set(sid, {
              mutedUntil: mute.mutedUntil,
              ...(muteReason ? { muteReason } : {}),
            });
          }
        }
      }
      // 旧文件没有可靠的问题边界，只恢复接管状态与静音冷却状态。
      if (parsed.version === 2 && parsed.histories && typeof parsed.histories === 'object') {
        for(const [sid,b] of Object.entries(parsed.briefs??{})){
          if(b?.facts && Number.isFinite(b.at) && b.at<=now && now-b.at<briefTtlMs)
            super.saveTaskBrief(sid,b);
        }
        const restoredTaskSids = new Set<string>();
        const restoreDiagnosis = (sid: string, restored: SessionDiagnosisState, ts: number, clean?: ChatMessage[]) => {
          const last = clean?.at(-1);
          super.mergeDiagnosisState(
            sid,
            {
              ...restored,
              docType: restored.docType && SAFE_DOC_TYPES.has(restored.docType) ? restored.docType : undefined,
              actionGoal: restored.actionGoal && SAFE_ACTION_GOALS.has(restored.actionGoal) ? restored.actionGoal : undefined,
              billStatus: restored.billStatus && SAFE_BILL_STATUSES.has(restored.billStatus) ? restored.billStatus : undefined,
              connectionType:
                restored.connectionType && SAFE_CONNECTION_TYPES.has(restored.connectionType)
                  ? restored.connectionType
                  : undefined,
              printerModel: sanitizePrinterModel(restored.printerModel),
              askedSlots: sanitizeAskedSlots(restored.askedSlots),
              workflowId: sanitizeWorkflowId(restored.workflowId),
              collectHandoffId: sanitizeWorkflowId(restored.collectHandoffId),
              pendingTopics: sanitizePendingTopics(restored.pendingTopics),
              muteReason: sanitizeMuteReason(restored.muteReason),
              visualTrail: sanitizeVisualTrail(restored.visualTrail, { stripErrorText: false }),
              ...(last && last.role === 'assistant'
                ? {
                    lastQuestion: clean?.at(-2)?.content.slice(0, 120),
                    lastReply: last.content.slice(0, 240),
                  }
                : {}),
            },
            ts,
          );
          restoredTaskSids.add(sid);
        };
        for (const [sid, msgs] of Object.entries(parsed.histories)) {
          if (!Array.isArray(msgs)) continue;
          const clean = msgs
            .filter(
              (m): m is ChatMessage =>
                Boolean(m) &&
                (m.role === 'user' || m.role === 'assistant') &&
                typeof m.content === 'string' &&
                typeof m.timestamp === 'number',
            )
            .map((m) => {
              const speaker = sanitizeSpeaker(m.speaker);
              const { screenshotUrls: _dropUrls, speaker: _dropSpeaker, ...rest } = m;
              return speaker ? { ...rest, speaker } : rest;
            });
          const last = clean.at(-1);
          if (last && last.timestamp <= now && now-last.timestamp < taskTtlMs && !this.isHumanTakeover(sid)) {
            const task = parsed.tasks?.[sid];
            if (
              task?.state &&
              Number.isFinite(task.state.updatedAt) &&
              task.state.updatedAt <= now &&
              now - task.state.updatedAt < taskTtlMs
            ) {
              restoreDiagnosis(sid, task.state, task.state.updatedAt, clean);
              if (task.asked === true) super.incrementClarificationCount(sid);
            }
            for (const msg of clean) {
              super.appendHistory(sid, msg, 24);
            }
            this.persistedHistories.set(sid, super.getHistory(sid));
          }
        }
        if (parsed.tasks && typeof parsed.tasks === 'object') {
          for (const [sid, task] of Object.entries(parsed.tasks)) {
            if (restoredTaskSids.has(sid) || this.isHumanTakeover(sid)) continue;
            if (
              task?.state &&
              Number.isFinite(task.state.updatedAt) &&
              task.state.updatedAt <= now &&
              now - task.state.updatedAt < taskTtlMs
            ) {
              restoreDiagnosis(sid, task.state, task.state.updatedAt);
              if (task.asked === true) super.incrementClarificationCount(sid);
            }
          }
        }
      }
    } catch {
      // 状态文件损坏或不存在时安全降级为空状态
    }
  }
}
