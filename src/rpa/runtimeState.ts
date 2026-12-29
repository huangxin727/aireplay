import { ResponseMonitor } from './responseMonitor.js';
import {businessNodes, classifyBusiness} from '../domain/business.js';
import { imageIdentity } from './visitorTurn.js';
import {detectDomains} from '../ai/multiQuestion.js';
import {configurePhrases} from '../learning/phrases.js';
import {loadCorrections, prepareCorrection, reviewKey, commitReviewedCorrection, type Correction} from '../kb/corrections.js';
import {
  HandoffLearningStore,
  redactSensitiveText,
  normalizeFingerprintText,
  draftResolutionWithLlm,
  type HandoffLearningCandidate,
  type LlmPolishedDraft,
} from '../learning/handoffLearner.js';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type { AppConfig } from '../config/env.js';
import { initializePlaybooks } from '../domain/sopPlaybooks.js';

import { createEmbeddingProvider } from '../kb/embeddings.js';
import { loadKnowledgeDirectory } from '../kb/loader.js';
import { rankCandidates } from '../kb/rerank.js';
import { KnowledgeBaseRetriever, type KnowledgeHit } from '../kb/retriever.js';
import { isIncidentActive, type ActiveIncident } from '../ai/incidents.js';
import type { FrustrationAssessment, FrustrationLevel } from '../ai/frustration.js';
import { createHash, randomBytes } from 'node:crypto';
import { taskTtlMs, type SessionStore, type SessionDiagnosisState } from '../store/memoryStore.js';
import {briefText} from '../ai/taskProgress.js';
import { SqliteSessionArchive, type ArchiveStats, type TransferRecordRow } from '../store/sqliteSessionArchive.js';
import { customerFacts, switchesTask } from '../ai/conversation.js';
import { AlertNotifier, isValidAlertWebhookUrl, type AlertSeverity } from './alertNotifier.js';
import {
  ResolutionTracker,
  classifyResolutionFeedback,
  type ResolutionStatsSummary,
} from './resolutionTracker.js';

// 优先按本条消息点名的业务定位，短答才承接上轮。账本仅保留业务标签。
function resolutionTopic(text:string,workflowId?:string,state?:SessionDiagnosisState){
  const node=workflowId ? businessNodes([workflowId])[0] : classifyBusiness(text);
  const domains=detectDomains(text);
  const labels:Record<string,string>={stock:'库存管理',billing:'收费退费',print:'打印设备',clinical:'问诊处方',medicare:'医保追溯码'};
  const module=node?.domain??(domains.length===1?labels[domains[0].id]:undefined);
  const previous=state?.workflowId?businessNodes([state.workflowId])[0]:undefined;
  return {
    module:module??previous?.domain??state?.module??workflowId,
    workflowId:workflowId??node?.id??(!module?state?.workflowId:undefined),
  };
}

export type RpaRunMode = 'auto' | 'dry_run' | 'paused';
export type AgentOnlineState = 'online' | 'offline' | 'unknown';
export type HandoffUrgency = 'normal' | 'high' | 'urgent';
export type { ActiveIncident, FrustrationAssessment, FrustrationLevel };

export interface RuntimeFeatureFlags {
  enableIncidentNotice: boolean;
  enableFrustrationAutoHandoff: boolean;
  enableVideoSceneExtract: boolean;
  visionDynamicChecklist: boolean;
  videoSceneScanEnabled: boolean;
  taskProgressLlmFallback: boolean;
}

export const DEFAULT_RUNTIME_FEATURE_FLAGS: RuntimeFeatureFlags = {
  enableIncidentNotice: true,
  enableFrustrationAutoHandoff: false,
  enableVideoSceneExtract: true,
  visionDynamicChecklist: true,
  videoSceneScanEnabled: true,
  taskProgressLlmFallback: false,
};

export interface IncidentUpsertInput {
  id?: string;
  title: string;
  modules?: string[] | string;
  keywords?: string[] | string;
  customerGuidance: string;
  expiresAt: number;
}

export interface ReplyEvidence {
  workflows:string[];sources:string[];expectedImages:number;sentImages:number;
  hasVideo:boolean;source:string;
}
export interface SessionMessageEntry {
  messageId?: string;
  evidence?:ReplyEvidence;
  role: 'visitor' | 'ai' | 'staff' | 'system';
  text: string;
  time: number;
  meta?: string;
  images?: string[];
}

export type AiProcessingStage =
  | 'idle'
  | 'debouncing'
  | 'vision'
  | 'thinking'
  | 'draft_ready'
  | 'replied'
  | 'handoff'
  | 'skipped'
  | 'error';

export interface AiActivityBanner {
  sessionId?: string;
  sessionTitle?: string;
  stage: AiProcessingStage;
  detail: string;
  updatedAt: number;
}

export interface PendingDraft {
  sendError?: string;
  text: string;
  source: string;
  visitorText: string;
  rawVisitorText: string;
  diagnosis?: string;
  replyImages?: string[];
  createdAt: number;
}

export interface SessionSummary {
  sessionId: string;
  title: string;
  status: 'ai' | 'human' | 'transferred' | 'resolved';
  lastVisitorText?: string;
  lastReplyText?: string;
  lastSource?: string;
  handoffReason?: string;
  handoffSummary?: string;
  transferredTo?: string;
  transferredAt?: number;
  diagnosis?: string;
  pendingDraft?: PendingDraft;
  aiStage?: AiProcessingStage;
  aiStageDetail?: string;
  aiStageAt?: number;
  replyCount: number;
  updatedAt: number;
  messages: SessionMessageEntry[];
  adoptedToKb?: boolean;
  adoptedAt?: number;
  frustrationScore?: number;
  frustrationLevel?: FrustrationLevel;
  frustrationSignals?: string[];
  handoffUrgency?: HandoffUrgency;
}

export interface ConsoleLogEntry {
  id: number;
  time: number;
  level: 'info' | 'warn' | 'error';
  sessionId?: string;
  message: string;
}

const outcomeKeys = ['served','confirmed','firstResolved','clarificationTurns','continuedClarifications','expectedImages','sentImages'] as const;
type Outcomes = Record<typeof outcomeKeys[number],number>;
function outcomes(value?: Partial<Outcomes>): Outcomes {
  return Object.fromEntries(outcomeKeys.map(key=>[key,Math.max(0,Number(value?.[key])||0)])) as Outcomes;
}

function summarizeOutcomes(value: Outcomes) {
  const rate = (n:number,d:number)=>d>0 ? Number((100*n/d).toFixed(1)) : null;
  return {...outcomes(value),
    resolutionRate:rate(value.confirmed,value.served),
    firstResolutionRate:rate(value.firstResolved,value.served),
    continuedClarificationRate:rate(value.continuedClarifications,value.clarificationTurns),
    imageDeliveryRate:rate(value.sentImages,value.expectedImages),
  };
}

export interface DailyQualityBucket extends Outcomes {
  date: string;
  answer: number;
  clarify: number;
  handoff: number;
  transferred: number;
  totalMs: number;
  handoffReasons: Record<string, number>;
}

export interface DailyMetricsSummary {
  days: Array<ReturnType<typeof summarizeOutcomes> & {
    date: string;
    answer: number;
    clarify: number;
    handoff: number;
    transferred: number;
    total: number;
    handoffRate: number;
    avgMs: number;
  }>;
  summary7d: ReturnType<typeof summarizeOutcomes> & {
    total: number;
    answer: number;
    clarify: number;
    handoff: number;
    transferred: number;
    handoffRate: number;
    avgMs: number;
    topHandoffReasons: Array<{ category: string; count: number }>;
  };
  resolutionStats: ResolutionStatsSummary;
}

function localDateKey(now = Date.now()): string {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function classifyHandoffReason(raw?: string): string {
  const s = (raw || '').trim();
  if (!s) return '其他需人工核实';
  if (/系统Bug|500|接口|白屏/.test(s)) return '疑似系统Bug/接口异常';
  if (/权限|已审核|修改入口|单据状态/.test(s)) return '单据状态与权限核实';
  if (/医保|追溯码|码上放心/.test(s)) return '医保与追溯码业务';
  if (/知识库未检索|未找到已核对|超出知识库|复核未通过/.test(s)) return '知识库未覆盖/复核拦截';
  if (/用药|处方|退费|投诉|人工/.test(s)) return '安全红线/高危直转';
  if (/截图|未变化/.test(s)) return '截图核对/卡死升级';
  return '其他需人工核实';
}

export type HealthCheckLevel = 'ok' | 'warn' | 'error' | 'unknown';

export interface HealthIssue {
  code: string;
  level: 'warn' | 'error';
  message: string;
}

export interface HealthReport {
  status: 'ok' | 'degraded' | 'down';
  ready: boolean;
  issues: HealthIssue[];
  checks: {
    browser: { ok: boolean; status: HealthCheckLevel; detail: string };
    qiyuLogin: { ok: boolean; status: HealthCheckLevel; detail: string; captchaBlocked: boolean };
    agentOnline: { ok: boolean; status: HealthCheckLevel; detail: string };
    llm: { ok: boolean; status: HealthCheckLevel; detail: string };
    polling: {
      ok: boolean;
      status: HealthCheckLevel;
      detail: string;
      staleSec: number | null;
      pendingDrafts: number;
      humanTakeover: number;
    };
    knowledgeBase: { ok: boolean; status: HealthCheckLevel; detail: string; count: number };
  };
  mode: RpaRunMode;
  agentStatus: AgentOnlineState;
  llmAlive: boolean | null;
  kbItems: number;
  uptimeSec: number;
  alerts: ReturnType<AlertNotifier['getStats']>;
}

/**
 * RPA 与 Web 控制台共享的运行时状态控制器：
 * 支持在线切换运行模式（全自动 / 仅填草稿 / 暂停）、人工接管开关、知识库热重载与实时日志。
 */
export class RpaRuntimeController {
  readonly responses = new ResponseMonitor();
  private mode: RpaRunMode;
  private desiredAgentOnline: boolean;
  private agentStatus: AgentOnlineState = 'unknown';
  private agentStatusText = '未检测';
  private agentStatusCheckedAt = 0;
  private browserAlive: boolean | null = null;
  private browserDetail = '尚未启动';
  private qiyuLoggedIn: boolean | null = null;
  private qiyuLoginDetail = '尚未检测';
  private qiyuCaptchaBlocked = false;
  private kbLoadAttempted = false;
  private llmAlive: boolean | null = null;
  private llmStatusText = '检测中...';
  private llmCheckedAt = 0;
  private readonly alertNotifier: AlertNotifier;
  private readonly handoffLearningStore: HandoffLearningStore;
  private readonly resolutionTracker: ResolutionTracker;
  private readonly sessionArchive: SqliteSessionArchive;
  private lastResolutionSweepAt = 0;
  private kbRetriever?: KnowledgeBaseRetriever;
  private totalReplies = 0;
  private readonly dailyMetrics = new Map<string, DailyQualityBucket>();
  private metricsFlushTimer?: NodeJS.Timeout;
  private activeIncidents: ActiveIncident[] = [];
  private featureFlags: RuntimeFeatureFlags = { ...DEFAULT_RUNTIME_FEATURE_FLAGS };

  private parseBooleanFlag(value: unknown, fallback: boolean): boolean {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
    }
    return fallback;
  }

  private normalizeIncidentTags(raw: unknown): string[] {
    const items = Array.isArray(raw)
      ? raw.map((v) => String(v ?? ''))
      : typeof raw === 'string'
        ? raw.split(/[,，、;\n]+/)
        : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      const clean = item.replace(/[\r\n]/g, ' ').trim().slice(0, 40);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= 20) break;
    }
    return out;
  }

  private sanitizeIncidentEntry(raw: unknown): ActiveIncident | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
    const title = typeof obj.title === 'string' ? obj.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) : '';
    const customerGuidance =
      typeof obj.customerGuidance === 'string' ? obj.customerGuidance.trim().slice(0, 600) : '';
    const expiresAt = Number(obj.expiresAt);
    if (!id || !title || !customerGuidance || !Number.isFinite(expiresAt) || expiresAt <= 0) {
      return null;
    }
    return {
      id,
      title,
      modules: this.normalizeIncidentTags(obj.modules),
      keywords: this.normalizeIncidentTags(obj.keywords),
      customerGuidance,
      expiresAt,
    };
  }

  private loadRuntimeFeatureConfigFromDisk(): void {
    const file = (this.config.console.runtimeConfigFile ?? '').trim();
    if (!file) return;
    try {
      const resolved = path.resolve(process.cwd(), file);
      if (!fsSync.existsSync(resolved)) return;
      const parsed = JSON.parse(fsSync.readFileSync(resolved, 'utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') return;
      const videoSceneScan =
        parsed.videoSceneScanEnabled !== undefined
          ? this.parseBooleanFlag(
              parsed.videoSceneScanEnabled,
              DEFAULT_RUNTIME_FEATURE_FLAGS.videoSceneScanEnabled,
            )
          : this.parseBooleanFlag(
              parsed.enableVideoSceneExtract,
              DEFAULT_RUNTIME_FEATURE_FLAGS.enableVideoSceneExtract,
            );
      this.featureFlags = {
        enableIncidentNotice: this.parseBooleanFlag(
          parsed.enableIncidentNotice,
          DEFAULT_RUNTIME_FEATURE_FLAGS.enableIncidentNotice,
        ),
        enableFrustrationAutoHandoff: this.parseBooleanFlag(
          parsed.enableFrustrationAutoHandoff,
          DEFAULT_RUNTIME_FEATURE_FLAGS.enableFrustrationAutoHandoff,
        ),
        enableVideoSceneExtract: videoSceneScan,
        visionDynamicChecklist: this.parseBooleanFlag(
          parsed.visionDynamicChecklist,
          DEFAULT_RUNTIME_FEATURE_FLAGS.visionDynamicChecklist,
        ),
        videoSceneScanEnabled: videoSceneScan,
        taskProgressLlmFallback: this.parseBooleanFlag(
          parsed.taskProgressLlmFallback,
          DEFAULT_RUNTIME_FEATURE_FLAGS.taskProgressLlmFallback,
        ),
      };
      if (Array.isArray(parsed.activeIncidents)) {
        const sanitized: ActiveIncident[] = [];
        const seenIds = new Set<string>();
        for (const rawItem of parsed.activeIncidents) {
          const item = this.sanitizeIncidentEntry(rawItem);
          if (!item || seenIds.has(item.id)) continue;
          seenIds.add(item.id);
          sanitized.push(item);
        }
        this.activeIncidents = sanitized;
      }
    } catch {
      // 旧配置或损坏配置不阻断启动，保留安全默认值
    }
  }

  private persistRuntimeFeatureConfigSync(): boolean {
    const file = (this.config.console.runtimeConfigFile ?? '').trim();
    if (!file) return false;
    try {
      const resolved = path.resolve(process.cwd(), file);
      let existing: Record<string, unknown> = {};
      if (fsSync.existsSync(resolved)) {
        try {
          const raw = JSON.parse(fsSync.readFileSync(resolved, 'utf8'));
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            existing = raw as Record<string, unknown>;
          }
        } catch {
          existing = {};
        }
      }
      const merged: Record<string, unknown> = {
        ...existing,
        activeIncidents: this.activeIncidents,
        enableIncidentNotice: this.featureFlags.enableIncidentNotice,
        enableFrustrationAutoHandoff: this.featureFlags.enableFrustrationAutoHandoff,
        enableVideoSceneExtract: this.featureFlags.enableVideoSceneExtract,
        visionDynamicChecklist: this.featureFlags.visionDynamicChecklist,
        videoSceneScanEnabled: this.featureFlags.videoSceneScanEnabled,
        taskProgressLlmFallback: this.featureFlags.taskProgressLlmFallback,
      };
      fsSync.mkdirSync(path.dirname(resolved), { recursive: true });
      const content = JSON.stringify(merged, null, 2);
      const tmp = `${resolved}.tmp`;
      try {
        fsSync.writeFileSync(tmp, content, 'utf8');
        fsSync.renameSync(tmp, resolved);
      } catch {
        fsSync.writeFileSync(resolved, content, 'utf8');
      }
      return true;
    } catch {
      return false;
    }
  }

  getFeatureFlags(): RuntimeFeatureFlags {
    return { ...this.featureFlags };
  }

  updateFeatureFlags(patch: Partial<RuntimeFeatureFlags>): RuntimeFeatureFlags {
    const next: RuntimeFeatureFlags = { ...this.featureFlags };
    const changed: string[] = [];
    if (patch.enableIncidentNotice !== undefined) {
      const val = Boolean(patch.enableIncidentNotice);
      if (val !== next.enableIncidentNotice) changed.push(`实时故障公告=${val ? '开' : '关'}`);
      next.enableIncidentNotice = val;
    }
    if (patch.enableFrustrationAutoHandoff !== undefined) {
      const val = Boolean(patch.enableFrustrationAutoHandoff);
      if (val !== next.enableFrustrationAutoHandoff) {
        changed.push(`受挫自动转人工=${val ? '开' : '关(Shadow)'}`);
      }
      next.enableFrustrationAutoHandoff = val;
    }
    if (patch.videoSceneScanEnabled !== undefined || patch.enableVideoSceneExtract !== undefined) {
      const val = Boolean(
        patch.videoSceneScanEnabled !== undefined
          ? patch.videoSceneScanEnabled
          : patch.enableVideoSceneExtract,
      );
      if (val !== next.videoSceneScanEnabled || val !== next.enableVideoSceneExtract) {
        changed.push(`录屏场景抽帧=${val ? '开' : '关'}`);
      }
      next.videoSceneScanEnabled = val;
      next.enableVideoSceneExtract = val;
    }
    if (patch.visionDynamicChecklist !== undefined) {
      const val = Boolean(patch.visionDynamicChecklist);
      if (val !== next.visionDynamicChecklist) {
        changed.push(`视觉动态清单=${val ? '开' : '关'}`);
      }
      next.visionDynamicChecklist = val;
    }
    if (patch.taskProgressLlmFallback !== undefined) {
      const val = Boolean(patch.taskProgressLlmFallback);
      if (val !== next.taskProgressLlmFallback) {
        changed.push(`进度轻量模型补抽=${val ? '开' : '关'}`);
      }
      next.taskProgressLlmFallback = val;
    }
    this.featureFlags = next;
    const persisted = this.persistRuntimeFeatureConfigSync();
    if (changed.length > 0) {
      this.addLog('info', `功能开关已更新：${changed.join('，')}${persisted ? '（已持久化）' : ''}`);
    }
    return { ...this.featureFlags };
  }

  getActiveIncidents(now = Date.now()): ActiveIncident[] {
    return this.activeIncidents
      .filter((item) => isIncidentActive(item, now))
      .map((item) => ({
        ...item,
        modules: [...item.modules],
        keywords: [...item.keywords],
      }));
  }

  getAllIncidents(): ActiveIncident[] {
    const now = Date.now();
    return [...this.activeIncidents]
      .sort((a, b) => {
        const aActive = isIncidentActive(a, now) ? 1 : 0;
        const bActive = isIncidentActive(b, now) ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        return b.expiresAt - a.expiresAt;
      })
      .map((item) => ({
        ...item,
        modules: [...item.modules],
        keywords: [...item.keywords],
      }));
  }

  addIncident(input: IncidentUpsertInput): ActiveIncident {
    const title = String(input.title ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!title || title.length > 120) {
      throw new Error('故障公告标题不能为空且不能超过 120 字');
    }
    const customerGuidance = String(input.customerGuidance ?? '').trim();
    if (!customerGuidance || customerGuidance.length > 600) {
      throw new Error('对客指引内容不能为空且不能超过 600 字');
    }
    const expiresAt = Number(input.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
      throw new Error('公告过期时间格式不正确');
    }
    const rawId = typeof input.id === 'string' ? input.id.trim().slice(0, 64) : '';
    const id = rawId || `inc-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const entry: ActiveIncident = {
      id,
      title,
      modules: this.normalizeIncidentTags(input.modules),
      keywords: this.normalizeIncidentTags(input.keywords),
      customerGuidance,
      expiresAt,
    };
    const idx = this.activeIncidents.findIndex((i) => i.id === id);
    if (idx >= 0) {
      this.activeIncidents[idx] = entry;
    } else {
      this.activeIncidents.unshift(entry);
    }
    this.persistRuntimeFeatureConfigSync();
    this.addLog('info', `${idx >= 0 ? '已更新' : '已发布'}实时故障公告：[${entry.title}]`);
    return {
      ...entry,
      modules: [...entry.modules],
      keywords: [...entry.keywords],
    };
  }

  updateIncident(
    id: string,
    patch: Partial<Omit<IncidentUpsertInput, 'id'>>,
  ): ActiveIncident | undefined {
    const targetId = String(id ?? '').trim();
    const idx = this.activeIncidents.findIndex((i) => i.id === targetId);
    if (idx < 0) return undefined;
    const prev = this.activeIncidents[idx];
    const nextTitle =
      patch.title !== undefined ? String(patch.title).replace(/[\r\n]+/g, ' ').trim() : prev.title;
    if (!nextTitle || nextTitle.length > 120) {
      throw new Error('故障公告标题不能为空且不能超过 120 字');
    }
    const nextGuidance =
      patch.customerGuidance !== undefined
        ? String(patch.customerGuidance).trim()
        : prev.customerGuidance;
    if (!nextGuidance || nextGuidance.length > 600) {
      throw new Error('对客指引内容不能为空且不能超过 600 字');
    }
    const nextExpiresAt =
      patch.expiresAt !== undefined ? Number(patch.expiresAt) : prev.expiresAt;
    if (!Number.isFinite(nextExpiresAt) || nextExpiresAt <= 0) {
      throw new Error('公告过期时间格式不正确');
    }
    const updated: ActiveIncident = {
      id: prev.id,
      title: nextTitle,
      modules:
        patch.modules !== undefined ? this.normalizeIncidentTags(patch.modules) : [...prev.modules],
      keywords:
        patch.keywords !== undefined ? this.normalizeIncidentTags(patch.keywords) : [...prev.keywords],
      customerGuidance: nextGuidance,
      expiresAt: nextExpiresAt,
    };
    this.activeIncidents[idx] = updated;
    this.persistRuntimeFeatureConfigSync();
    this.addLog('info', `已更新实时故障公告：[${updated.title}]`);
    return {
      ...updated,
      modules: [...updated.modules],
      keywords: [...updated.keywords],
    };
  }

  removeIncident(id: string): boolean {
    const targetId = String(id ?? '').trim();
    const idx = this.activeIncidents.findIndex((i) => i.id === targetId);
    if (idx < 0) return false;
    const [removed] = this.activeIncidents.splice(idx, 1);
    this.persistRuntimeFeatureConfigSync();
    this.addLog('info', `已下线删除实时故障公告：[${removed.title}]`);
    return true;
  }

  recordFrustration(
    sessionId: string,
    title: string,
    assessment: FrustrationAssessment,
    urgency?: HandoffUrgency,
  ): void {
    const patch: Partial<Omit<SessionSummary, 'sessionId'>> = {
      title,
      frustrationScore: assessment.score,
      frustrationLevel: assessment.level,
      frustrationSignals: [...assessment.signals],
    };
    if (urgency) {
      patch.handoffUrgency = urgency;
    }
    this.upsertSession(sessionId, patch);
    if (assessment.score > 0) {
      const modeTag = this.featureFlags.enableFrustrationAutoHandoff ? '自动转人工开' : 'Shadow观察';
      const sigText = assessment.signals.length > 0 ? ` · ${assessment.signals.join('；')}` : '';
      this.addLog(
        assessment.level === 'high' ? 'warn' : 'info',
        `[受挫度/${modeTag}] [${title}] ${assessment.score}分(${assessment.level})${sigText}`,
        sessionId,
      );
    }
  }

  private ensureTodayBucket(now = Date.now()): DailyQualityBucket {
    const key = localDateKey(now);
    let b = this.dailyMetrics.get(key);
    if (!b) {
      b = { ...outcomes(), date: key, answer: 0, clarify: 0, handoff: 0, transferred: 0, totalMs: 0, handoffReasons: {} };
      this.dailyMetrics.set(key, b);
    }
    return b;
  }

  private loadMetricsFromDisk(): void {
    const file = this.config.console.metricsFile;
    if (!file) return;
    try {
      const resolved = path.resolve(process.cwd(), file);
      if (!fsSync.existsSync(resolved)) return;
      const parsed = JSON.parse(fsSync.readFileSync(resolved, 'utf8')) as { days?: DailyQualityBucket[] };
      if (!Array.isArray(parsed.days)) return;
      for (const b of parsed.days.slice(-30)) {
        if (!b || typeof b.date !== 'string') continue;
        this.dailyMetrics.set(b.date, {
          ...outcomes(b), date: b.date,
          answer: Number(b.answer) || 0,
          clarify: Number(b.clarify) || 0,
          handoff: Number(b.handoff) || 0,
          transferred: Number(b.transferred) || 0,
          totalMs: Number(b.totalMs) || 0,
          handoffReasons: b.handoffReasons && typeof b.handoffReasons === 'object' ? { ...b.handoffReasons } : {},
        });
      }
    } catch {
      // 指标文件损坏时不阻断启动
    }
  }

  flushMetricsNow(): void {
    if (this.metricsFlushTimer) {
      clearTimeout(this.metricsFlushTimer);
      this.metricsFlushTimer = undefined;
    }
    const file = this.config.console.metricsFile;
    if (!file) return;
    try {
      const resolved = path.resolve(process.cwd(), file);
      const sorted = Array.from(this.dailyMetrics.values())
        .sort((a, b) => a.date.localeCompare(b.date))
        .slice(-30);
      fsSync.mkdirSync(path.dirname(resolved), { recursive: true });
      const tmp = `${resolved}.tmp`;
      fsSync.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), days: sorted }, null, 2), 'utf8');
      fsSync.renameSync(tmp, resolved);
    } catch {
      // 落盘失败不阻断客服回复
    }
  }

  private scheduleMetricsFlush(): void {
    if (!this.config.console.metricsFile || this.metricsFlushTimer) return;
    this.metricsFlushTimer = setTimeout(() => {
      this.metricsFlushTimer = undefined;
      this.flushMetricsNow();
    }, 600);
    this.metricsFlushTimer.unref();
  }

  recordDecision(kind: 'answer' | 'clarify' | 'handoff', ms: number, handoffReason?: string) {
    const safeMs = Math.max(0, ms);
    const bucket = this.ensureTodayBucket();
    bucket[kind] += 1;
    bucket.totalMs += safeMs;
    if (kind === 'handoff') {
      const cat = classifyHandoffReason(handoffReason);
      bucket.handoffReasons[cat] = (bucket.handoffReasons[cat] ?? 0) + 1;
    }
    this.scheduleMetricsFlush();
  }

  /** 不以生成草稿、追问或静默代替客户确认。只在七鱼已确认发出后登记。 */
  private recordDelivery(sessionId:string,source:string,expectedImages:number,sentImages:number) {
    const state = this.store.getDiagnosisState?.(sessionId);
    if (!state || source.startsWith('greeting')) return;
    const bucket = this.ensureTodayBucket();
    const prior = state.outcome;
    if (!prior) bucket.served++;
    const clarified = source.startsWith('clarify');
    if (clarified) {
      bucket.clarificationTurns++;
      if (prior?.lastClarified) bucket.continuedClarifications++;
    }
    bucket.expectedImages+=expectedImages;
    bucket.sentImages+=Math.min(sentImages,expectedImages);
    this.store.mergeDiagnosisState?.(sessionId,{outcome:{
      date:prior?.date ?? bucket.date,sent:(prior?.sent??0)+1,confirmed:false,
      lastClarified:clarified,answered:!!prior?.answered || !clarified,
    }},state.updatedAt);
    this.scheduleMetricsFlush();
  }

  recordCustomerConfirmation(
    sessionId: string,
    text: string,
    forceKind?: 'explicit_confirmed' | 'ack_thanks',
  ) {
    const feedback = forceKind ?? classifyResolutionFeedback(text);
    if (feedback === 'explicit_confirmed' || feedback === 'ack_thanks') {
      this.resolutionTracker.recordConfirmed(sessionId, feedback);
    }
    // 仅“找到了”可能是找到某个页面，不能据此确认整项问题已解决（保留既有 outcomes 兼容口径）。
    if(feedback!=='explicit_confirmed'||text.includes('找到了'))return;
    const state=this.store.getDiagnosisState?.(sessionId);
    const o=state?.outcome;
    if (!o?.answered || o.confirmed || state?.pendingTopics?.some(t=>t.status==='handoff' || t.status==='clarifying')) return;
    const bucket=this.dailyMetrics.get(o.date);
    if (!bucket || bucket.confirmed>=bucket.served) return;
    bucket.confirmed++;
    if (o.sent===1) bucket.firstResolved++;
    this.store.mergeDiagnosisState?.(sessionId,{outcome:{...o,confirmed:true}},state?.updatedAt);
    this.scheduleMetricsFlush();
  }

  recordCustomerUnresolved(sessionId: string, text?: string, module?: string): void {
    if (text !== undefined && classifyResolutionFeedback(text) !== 'explicit_unresolved') return;
    const diagState = this.store.getDiagnosisState?.(sessionId);
    this.resolutionTracker.recordUnresolved(sessionId, {
      ...(module?{module}:resolutionTopic(text??'',undefined,diagState)),
    });
  }

  async flushResolutionStats(){
    await this.resolutionTracker.flush();
  }

  sweepResolutionSilent(now = Date.now(), quietMs?: number): number {
    return this.resolutionTracker.sweepSilentResolved(now, quietMs);
  }

  getResolutionStats(daysCount = 7): ResolutionStatsSummary {
    return this.resolutionTracker.getSummary(daysCount);
  }

  getDailyMetricsSummary(daysCount = 7): DailyMetricsSummary {
    const start = new Date();
    start.setDate(start.getDate()-Math.max(0,daysCount-1));
    const earliest=localDateKey(start.getTime()), latest=localDateKey();
    const sorted = Array.from(this.dailyMetrics.values())
      .filter(b=>b.date>=earliest && b.date<=latest)
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-daysCount);
    const days = sorted.map((b) => {
      const total = b.answer + b.clarify + b.handoff;
      return {
        date: b.date,
        answer: b.answer,
        clarify: b.clarify,
        handoff: b.handoff,
        transferred: b.transferred,
        total,
        ...summarizeOutcomes(b),
        handoffRate: total > 0 ? Number(((b.handoff / total) * 100).toFixed(1)) : 0,
        avgMs: total > 0 ? Math.round(b.totalMs / total) : 0,
      };
    });

    let total = 0;
    let answer = 0;
    let clarify = 0;
    let handoff = 0;
    let transferred = 0;
    let totalMs = 0;
    const reasonTotals = new Map<string, number>();
    const totals=outcomes();
    for (const b of sorted) {
      for (const k of outcomeKeys) totals[k]+=b[k];
      answer += b.answer;
      clarify += b.clarify;
      handoff += b.handoff;
      transferred += b.transferred;
      totalMs += b.totalMs;
      for (const [k, v] of Object.entries(b.handoffReasons)) {
        reasonTotals.set(k, (reasonTotals.get(k) ?? 0) + v);
      }
    }
    total = answer + clarify + handoff;
    const topHandoffReasons = Array.from(reasonTotals.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([category, count]) => ({ category, count }));

    return {
      days,
      summary7d: {
        total,
        answer,
        clarify,
        handoff,
        transferred,
        ...summarizeOutcomes(totals),
        handoffRate: total > 0 ? Number(((handoff / total) * 100).toFixed(1)) : 0,
        avgMs: total > 0 ? Math.round(totalMs / total) : 0,
        topHandoffReasons,
      },
      resolutionStats: this.resolutionTracker.getSummary(daysCount),
    };
  }
  private getTodayQuality(){
    const b=this.dailyMetrics.get(localDateKey());
    return {answer:b?.answer??0,clarify:b?.clarify??0,handoff:b?.handoff??0,totalMs:b?.totalMs??0,
      ...summarizeOutcomes(outcomes(b))};
  }
  getSettings(){return this.config;}
  private logSeq = 1;
  private readonly startedAt = Date.now();
  private readonly sessions = new Map<string, SessionSummary>();
  // DOM 初次同步可能全是旧记录。仅保留接管期间，稳定末尾之后新出现的客户反馈。
  private readonly manualProgress = new Map<string, {
    anchor?: string; at: number; facts?: SessionDiagnosisState;
    waitingSince?: number; reminded?: boolean;
  }>();
  private readonly logs: ConsoleLogEntry[] = [];
  private currentActivity: AiActivityBanner = {
    stage: 'idle',
    detail: '等待新访客消息进入...',
    updatedAt: Date.now(),
  };

  constructor(
    private readonly config: AppConfig,
    private readonly store: SessionStore,
    initialKb?: KnowledgeBaseRetriever,
  ) {
    // 若配置了 RPA_DRY_RUN=true，默认直接进入「仅填草稿（演练）」监听，绝不自动发送，同时避免重启后漏抓已在线的进线客户；
    // 若配置了非演练模式且 RPA_AUTO_ONLINE=false，则启动后保持暂停待命，等手动点「一键上线」再开启自动发送。
    this.desiredAgentOnline = config.rpa.autoOnline;
    this.mode = config.rpa.dryRun ? 'dry_run' : !config.rpa.autoOnline ? 'paused' : 'auto';
    this.kbRetriever = initialKb;
    this.kbLoadAttempted = Boolean(initialKb);
    this.alertNotifier = new AlertNotifier(
      () => this.config.console.alertWebhookUrl,
      () => this.config.console.alertCooldownMs,
    );
    const stateFile = (config.console.stateFile ?? '').trim();
    const handoffQueueFile = stateFile
      ? path.join(path.dirname(path.resolve(process.cwd(), stateFile)), 'handoff-learning-queue.json')
      : undefined;
    this.handoffLearningStore = new HandoffLearningStore(handoffQueueFile);
    const metricsFile = (config.console.metricsFile ?? '').trim();
    const ledgerBase = metricsFile || stateFile;
    const resolutionLedgerFile = ledgerBase
      ? path.join(path.dirname(path.resolve(process.cwd(), ledgerBase)), 'resolution-ledger.json')
      : undefined;
    this.resolutionTracker = new ResolutionTracker(resolutionLedgerFile, message=>this.addLog('warn',message));
    const explicitDb = (config.console.dbFile ?? '').trim();
    const resolvedDbPath =
      explicitDb ||
      (ledgerBase ? path.join(path.dirname(path.resolve(process.cwd(), ledgerBase)), 'console-records.db') : '');
    this.sessionArchive = new SqliteSessionArchive(resolvedDbPath, (msg) => this.addLog('warn', msg));
    this.restoreSessionsFromArchive();
    this.loadMetricsFromDisk();
    this.loadRuntimeFeatureConfigFromDisk();
  }

  private restoreSessionsFromArchive(): void {
    if (!this.sessionArchive.isEnabled()) return;
    const restored = this.sessionArchive.loadRestorableSessions({ limit: 300 });
    let transferredRestored = 0;
    let humanRestored = 0;
    for (const s of restored) {
      // 兼容旧档案的列表摘要，只有与已经核实的原回复完全一致才去掉回执。
      const last = s.messages.slice().reverse().find(m => m.role === 'ai' && m.evidence);
      if (last?.evidence?.expectedImages &&
          s.lastReplyText === `${last.text} [截图上传确认 ${last.evidence.sentImages}/${last.evidence.expectedImages}]`) {
        s.lastReplyText = last.text;
      }
      this.sessions.set(s.sessionId, s);
      if (s.status === 'transferred') {
        transferredRestored += 1;
        this.store.setHumanTakeover(s.sessionId, true);
      } else if (s.status === 'human') {
        humanRestored += 1;
        if (s.handoffReason && s.messages.at(-1)?.role!=='staff') this.manualProgress.set(s.sessionId,{at:Date.now(),waitingSince:Date.now()});
        this.store.setHumanTakeover(s.sessionId, true);
      }
    }
    if (restored.length > 0) {
      this.addLog(
        'info',
        `已从 SQLite 数据库恢复历史会话 ${restored.length} 条（已转接 ${transferredRestored} 条 · 待人工 ${humanRestored} 条）`,
      );
    }
  }

  getArchiveStats(): ArchiveStats {
    return this.sessionArchive.getStats();
  }

  queryTransferRecords(params?: {
    q?: string;
    adopted?: 'all' | 'pending' | 'done';
    page?: number;
    pageSize?: number;
  }): { total: number; page: number; pageSize: number; items: TransferRecordRow[]; stats: ArchiveStats } {
    return {
      ...this.sessionArchive.listTransferRecords(params),
      stats: this.sessionArchive.getStats(),
    };
  }

  markSessionAdoptedToKb(sessionId: string): void {
    const id = sessionId.trim();
    if (!id) return;
    const now = Date.now();
    const existing = this.sessions.get(id);
    if (existing) {
      existing.adoptedToKb = true;
      existing.adoptedAt = existing.adoptedAt ?? now;
      this.sessionArchive.saveSession(existing);
    }
    this.sessionArchive.markAdoptedToKb(id, now);
  }

  closeArchive(): void {
    this.sessionArchive.close();
  }

  private buildAlertContextSnapshot(): string {
    const modeLabel: Record<RpaRunMode, string> = {
      auto: '全自动发送',
      dry_run: '仅填草稿(演练)',
      paused: '已暂停监听',
    };
    const loginLabel = this.qiyuCaptchaBlocked
      ? '触发安全验证'
      : this.qiyuLoggedIn === true
        ? '已登录'
        : this.qiyuLoggedIn === false
          ? '未登录/掉线'
          : '检测中';
    const agentLabel =
      this.agentStatus === 'online'
        ? `在线(${this.agentStatusText || '在线'})`
        : this.agentStatus === 'offline'
          ? `离线(${this.agentStatusText || '已下线'})`
          : '未检测';
    const sessions = Array.from(this.sessions.values());
    const activeSessions = sessions.filter((s) => s.status !== 'transferred').length;
    const humanTakeover = sessions.filter((s) => s.status === 'human').length;
    const pendingDrafts = sessions.filter((s) => Boolean(s.pendingDraft)).length;
    return [
      `模式=${modeLabel[this.mode]}`,
      `七鱼=${loginLabel}`,
      `坐席=${agentLabel}`,
      `活跃会话=${activeSessions}`,
      pendingDrafts > 0 ? `待发草稿=${pendingDrafts}` : '',
      humanTakeover > 0 ? `待人工=${humanTakeover}` : '',
      `模型=${this.config.ai.model}`,
    ]
      .filter(Boolean)
      .join(' ｜ ');
  }

  updateBrowserStatus(alive: boolean, detail: string, options?: { graceful?: boolean }): void {
    const prev = this.browserAlive;
    this.browserAlive = alive;
    this.browserDetail = detail;
    if (alive && prev === false) {
      void this.resolveAlert('browser_down', {
        title: '云端七鱼浏览器进程已恢复运行',
        detail: `浏览器已重新拉起并恢复正常（${detail}）`,
      });
      return;
    }
    if (prev !== false && !alive) {
      if (options?.graceful) {
        // 发版重启或手动优雅停机不触发「严重告警」，避免误报刷屏
        return;
      }
      void this.emitAlert({
        code: 'browser_down',
        severity: 'error',
        title: '云端七鱼浏览器进程意外断开',
        detail,
        impact: 'RPA 无法监听七鱼工作台消息，AI 自动接待与转人工功能均已中断',
        action: '请查看控制台实时日志或登录服务器检查容器内存/日志（docker logs --tail 80 guangpu-ai-rpa），必要时重启容器恢复',
      });
    }
  }

  noteQiyuLoginPage(): void {
    if (!this.qiyuCaptchaBlocked) this.updateQiyuLoginStatus(false, '七鱼停留在登录页，请重新登录');
  }

  updateQiyuLoginStatus(loggedIn: boolean, detail: string, captchaBlocked = false): void {
    const prevLoggedIn = this.qiyuLoggedIn;
    const prevCaptcha = this.qiyuCaptchaBlocked;
    this.qiyuLoggedIn = loggedIn;
    this.qiyuLoginDetail = detail;
    this.qiyuCaptchaBlocked = captchaBlocked;
    if (loggedIn) {
      void this.resolveAlert('qiyu_captcha', {
        title: '七鱼安全验证已通过并恢复登录',
        detail: `已重新进入七鱼在线会话页（${detail}）`,
      });
      void this.resolveAlert('qiyu_logged_out', {
        title: '七鱼坐席已重新登录恢复正常',
        detail: `已重新进入七鱼在线会话页（${detail}）`,
      });
      return;
    }
    if (captchaBlocked && !prevCaptcha) {
      void this.emitAlert({
        code: 'qiyu_captcha',
        severity: 'error',
        title: '七鱼登录触发人机安全验证，需人工介入',
        detail,
        impact: '云端坐席停留在登录页，后台自动登录已暂停，暂时无法接收和回复客户消息',
        action: '请打开 AI 控制台 → 点击「登录七鱼」→「启动 noVNC 远程验证」亲自完成验证并登录，完成后关闭画布省内存并点击「上线」',
      });
    } else if (prevLoggedIn === true && !loggedIn && !captchaBlocked) {
      void this.emitAlert({
        code: 'qiyu_logged_out',
        severity: 'error',
        title: '七鱼坐席已掉线或被其他设备挤出登录页',
        detail,
        impact: '云端七鱼工作台已退回登录页，AI 暂时无法接待新进线客户',
        action: '1）若系本人在电脑临时接管请忽略；2）需云端恢复接待时，打开控制台点「登录七鱼」查看画面并重新登录上线（建议为云端配置独立七鱼子账号避免挤号）',
      });
    }
  }

  async emitAlert(
    input: {
      code: string;
      severity: AlertSeverity;
      title: string;
      detail: string;
      impact?: string;
      action?: string;
      context?: string;
    },
    bypassCooldown = false,
  ) {
    const res = await this.alertNotifier.notify(
      {
        ...input,
        context: input.context ?? this.buildAlertContextSnapshot(),
      },
      { bypassCooldown },
    );
    if (res.sent) {
      this.addLog('info', `已推送异常告警通知：${input.title}`);
    } else if (res.error) {
      this.addLog('warn', `告警 Webhook 发送失败 (${input.title}): ${res.error}`);
    }
    return res;
  }

  async resolveAlert(
    code: string,
    input: { title: string; detail: string; context?: string },
  ) {
    const res = await this.alertNotifier.resolve(code, {
      ...input,
      context: input.context ?? this.buildAlertContextSnapshot(),
    });
    if (res.sent) {
      this.addLog('info', `已推送故障恢复通知：${input.title}`);
    }
    return res;
  }

  async sendTestAlert() {
    const kbCount = this.kbRetriever?.size ?? 0;
    return this.emitAlert(
      {
        code: 'manual_test',
        severity: 'info',
        title: '光谱云诊 AI 客服告警通道测试成功',
        detail: `告警推送通道连通正常，已加载知识库 ${kbCount} 条，当前已接入七鱼异常、安全验证、模型故障、巡检停摆与恢复闭环通知`,
        action: '无需处理；后续若出现掉线、触发验证、大模型异常或巡检停摆，将按 10 分钟同类冷却自动推送具体原因与处理指引',
      },
      true,
    );
  }

  getHealthReport(now = Date.now()): HealthReport {
    const sessions = Array.from(this.sessions.values());
    const pendingDrafts = sessions.filter((s) => Boolean(s.pendingDraft)).length;
    const humanTakeover = sessions.filter((s) => s.status === 'human').length;
    const issues: HealthIssue[] = [];

    // 1. 浏览器存活
    const browserCheck: HealthReport['checks']['browser'] =
      this.browserAlive === false
        ? { ok: false, status: 'error', detail: this.browserDetail || '浏览器未运行' }
        : this.browserAlive === true
          ? { ok: true, status: 'ok', detail: this.browserDetail || '运行正常' }
          : { ok: true, status: 'unknown', detail: this.browserDetail || '尚未启动' };
    if (!browserCheck.ok) {
      issues.push({ code: 'browser_down', level: 'error', message: `浏览器异常：${browserCheck.detail}` });
    }

    // 2. 七鱼登录状态
    const qiyuLoginCheck: HealthReport['checks']['qiyuLogin'] = this.qiyuCaptchaBlocked
      ? { ok: false, status: 'error', detail: this.qiyuLoginDetail || '触发验证码，需人工登录', captchaBlocked: true }
      : this.qiyuLoggedIn === false
        ? { ok: false, status: 'error', detail: this.qiyuLoginDetail || '未登录/已掉线', captchaBlocked: false }
        : this.qiyuLoggedIn === true
          ? { ok: true, status: 'ok', detail: this.qiyuLoginDetail || '已登录会话页', captchaBlocked: false }
          : { ok: true, status: 'unknown', detail: this.qiyuLoginDetail || '尚未检测', captchaBlocked: false };
    if (!qiyuLoginCheck.ok) {
      issues.push({
        code: this.qiyuCaptchaBlocked ? 'qiyu_captcha' : 'qiyu_logged_out',
        level: 'error',
        message: `七鱼登录异常：${qiyuLoginCheck.detail}`,
      });
    }

    // 3. 坐席在线状态
    const expectOnline = this.mode === 'auto' || this.desiredAgentOnline;
    const agentCheck: HealthReport['checks']['agentOnline'] =
      this.agentStatus === 'online'
        ? { ok: true, status: 'ok', detail: this.agentStatusText || '在线' }
        : this.agentStatus === 'offline'
          ? expectOnline
            ? { ok: false, status: 'error', detail: `${this.agentStatusText || '离线'}（期望在线）` }
            : { ok: true, status: 'warn', detail: `${this.agentStatusText || '离线'}（当前为${this.mode === 'paused' ? '暂停' : '演练'}态）` }
          : { ok: true, status: 'unknown', detail: this.agentStatusText || '未检测' };
    if (!agentCheck.ok) {
      issues.push({ code: 'agent_offline', level: 'error', message: `七鱼坐席离线：${agentCheck.detail}` });
    }

    // 4. AI 模型可用性
    const llmCheck: HealthReport['checks']['llm'] =
      this.llmAlive === false
        ? { ok: false, status: 'error', detail: this.llmStatusText || '模型不可用' }
        : this.llmAlive === true
          ? { ok: true, status: 'ok', detail: this.llmStatusText || '云端/本地模型正常' }
          : { ok: true, status: 'unknown', detail: this.llmStatusText || '检测中' };
    if (!llmCheck.ok) {
      issues.push({ code: 'llm_down', level: 'error', message: `大模型不可用：${llmCheck.detail}` });
    }

    // 5. 巡检心跳与消息积压
    const staleThresholdMs = Math.max(30_000, this.config.rpa.pollIntervalMs * 10);
    const staleSec = this.lastPollAt > 0 ? Math.max(0, Math.floor((now - this.lastPollAt) / 1000)) : null;
    let pollingCheck: HealthReport['checks']['polling'];
    if (this.mode === 'paused') {
      pollingCheck = {
        ok: true,
        status: 'ok',
        detail: '已暂停监听',
        staleSec,
        pendingDrafts,
        humanTakeover,
      };
    } else if (this.lastPollAt > 0 && now - this.lastPollAt > staleThresholdMs) {
      pollingCheck = {
        ok: false,
        status: 'error',
        detail: `巡检停摆已达 ${staleSec} 秒`,
        staleSec,
        pendingDrafts,
        humanTakeover,
      };
      issues.push({ code: 'poll_stalled', level: 'error', message: `RPA 巡检心跳停摆 ${staleSec} 秒` });
      if ((staleSec ?? 0) >= 60 && this.browserAlive !== false && this.qiyuLoggedIn !== false) {
        const lastTime = new Date(this.lastPollAt).toLocaleTimeString('zh-CN', { hour12: false });
        void this.emitAlert({
          code: 'poll_stalled',
          severity: 'error',
          title: 'RPA 消息巡检心跳长时间停摆',
          detail: `巡检心跳已连续停摆 ${staleSec} 秒（上次巡检时间：${lastTime}，累计巡检 ${this.pollCount} 次）`,
          impact: '新进线客户消息可能无法被及时抓取、生成回复或自动转人工',
          action: '请打开控制台查看「实时运行日志」和「登录七鱼」实时画面确认是否卡死，必要时重启云端容器',
        });
      }
    } else if (pendingDrafts >= 5 || humanTakeover >= 5) {
      pollingCheck = {
        ok: true,
        status: 'warn',
        detail: `存在积压（待确认草稿 ${pendingDrafts} / 待人工 ${humanTakeover}）`,
        staleSec,
        pendingDrafts,
        humanTakeover,
      };
      issues.push({
        code: 'queue_backlog',
        level: 'warn',
        message: `消息存在积压：待确认草稿 ${pendingDrafts} 条，待人工接管 ${humanTakeover} 条`,
      });
    } else {
      pollingCheck = {
        ok: true,
        status: this.lastPollAt > 0 ? 'ok' : 'unknown',
        detail: this.lastPollAt > 0 ? `正常（${staleSec}s 前巡检，累计 ${this.pollCount} 次）` : '等待首次巡检',
        staleSec,
        pendingDrafts,
        humanTakeover,
      };
    }

    // 6. 知识库加载状态
    const kbCount = this.kbRetriever?.size ?? 0;
    let kbCheck: HealthReport['checks']['knowledgeBase'];
    if (!this.config.kb.enabled) {
      kbCheck = { ok: true, status: 'ok', detail: '已关闭知识库检索', count: kbCount };
    } else if (!this.kbLoadAttempted && kbCount === 0) {
      kbCheck = { ok: true, status: 'unknown', detail: '等待加载知识库', count: 0 };
    } else if (kbCount === 0 && this.config.kb.strictMode) {
      kbCheck = { ok: false, status: 'error', detail: '严格模式下知识库为空（0 条）', count: 0 };
      issues.push({ code: 'kb_empty', level: 'error', message: '严格模式下知识库为 0 条，AI 将全部转人工' });
    } else if (kbCount === 0) {
      kbCheck = { ok: true, status: 'warn', detail: '知识库为 0 条', count: 0 };
    } else {
      kbCheck = { ok: true, status: 'ok', detail: `已加载 ${kbCount} 条`, count: kbCount };
    }

    const hasHardDown = !browserCheck.ok || !llmCheck.ok || !kbCheck.ok || !pollingCheck.ok;
    const hasDegraded = !qiyuLoginCheck.ok || !agentCheck.ok || issues.some((i) => i.level === 'warn');
    const status: HealthReport['status'] = hasHardDown ? 'down' : hasDegraded ? 'degraded' : 'ok';
    const ready = !hasHardDown && qiyuLoginCheck.ok && agentCheck.ok;

    return {
      status,
      ready,
      issues,
      checks: {
        browser: browserCheck,
        qiyuLogin: qiyuLoginCheck,
        agentOnline: agentCheck,
        llm: llmCheck,
        polling: pollingCheck,
        knowledgeBase: kbCheck,
      },
      mode: this.mode,
      agentStatus: this.agentStatus,
      llmAlive: this.llmAlive,
      kbItems: kbCount,
      uptimeSec: Math.floor((now - this.startedAt) / 1000),
      alerts: this.alertNotifier.getStats(),
    };
  }

  getMode(): RpaRunMode {
    return this.mode;
  }

  setMode(mode: RpaRunMode): void {
    if (this.mode !== mode) this.responses.clear(true);
    this.mode = mode;
    const labels: Record<RpaRunMode, string> = {
      auto: '全自动发送',
      dry_run: '仅填草稿（演练）',
      paused: '已暂停监听',
    };
    this.addLog('info', `运行模式已切换为：${labels[mode]}`);
  }

  getDesiredAgentOnline(): boolean {
    return this.desiredAgentOnline;
  }

  setDesiredAgentOnline(online: boolean): void {
    this.desiredAgentOnline = online;
  }

  getAutoLogin(): boolean {
    return this.config.rpa.autoLogin;
  }

  setAutoLogin(enabled: boolean): void {
    this.config.rpa.autoLogin = enabled;
    this.addLog(
      enabled ? 'info' : 'warn',
      enabled
        ? '已开启七鱼「自动登录」：坐席掉线到登录页时将尝试自动重登'
        : '已关闭七鱼「自动登录」：现在可在自己电脑安全挤号登录，云端不会抢号',
    );
  }

  updateAgentStatus(status: AgentOnlineState, rawText?: string): void {
    const prev = this.agentStatus;
    this.agentStatus = status;
    this.agentStatusCheckedAt = Date.now();
    if (rawText) {
      this.agentStatusText = rawText;
    } else if (status === 'online') {
      this.agentStatusText = '在线';
    } else if (status === 'offline') {
      this.agentStatusText = '已下线/挂起';
    }
    if (status === 'online') {
      void this.resolveAlert('agent_offline', {
        title: '七鱼坐席已恢复在线接待',
        detail: `当前坐席状态已恢复为「${this.agentStatusText}」`,
      });
    } else if (
      prev === 'online' &&
      status === 'offline' &&
      (this.desiredAgentOnline || this.mode === 'auto') &&
      this.qiyuLoggedIn !== false
    ) {
      void this.emitAlert({
        code: 'agent_offline',
        severity: 'warn',
        title: '七鱼坐席意外变为离线/挂起状态',
        detail: `当前运行模式期望坐席保持在线，但检测到七鱼坐席状态变为「${this.agentStatusText}」`,
        impact: '七鱼将暂停向云端 AI 坐席分配新客户会话',
        action: '请打开 AI 控制台确认状态后点击「上线」恢复接待；如系人工临时排查请先切换为「暂停监听」',
      });
    }
  }

  isLlmAlive(): boolean {
    return this.llmAlive === true;
  }

  updateLlmStatus(alive: boolean, detail: string): void {
    const prev = this.llmAlive;
    this.llmAlive = alive;
    this.llmStatusText = detail;
    this.llmCheckedAt = Date.now();
    if (prev !== alive) {
      this.addLog(
        alive ? 'info' : 'error',
        alive ? `大模型服务状态恢复正常: ${detail}` : `大模型服务未启动/不可用: ${detail}`,
      );
      if (!alive) {
        void this.emitAlert({
          code: 'llm_down',
          severity: 'error',
          title: 'AI 大模型接口连续异常/不可用',
          detail,
          impact: 'AI 暂时无法生成客服回复；为避免误发兜底话术，系统已自动限制或下线坐席接待',
          action: `请检查模型服务（${this.config.ai.model}）额度、API Key 是否有效及服务器外网连通性；恢复正常后系统会自动发送恢复通知`,
        });
      } else if (prev === false) {
        void this.resolveAlert('llm_down', {
          title: 'AI 大模型接口已恢复可用',
          detail: `模型探活已恢复正常（${detail}）`,
        });
      }
    }
  }

  getKbRetriever(): KnowledgeBaseRetriever | undefined {
    return this.kbRetriever;
  }

  async warmUpVectorIndex(retriever?: KnowledgeBaseRetriever): Promise<void> {
    const target = retriever ?? this.kbRetriever;
    if (!target || !this.config.kb.vectorEnabled || target.size === 0) return;

    const embedder = createEmbeddingProvider({
      baseUrl: this.config.kb.embeddingBaseUrl,
      model: this.config.kb.embeddingModel,
      apiKey: this.config.kb.embeddingApiKey,
    });
    try {
      const stat = await target.buildVectorIndex(embedder);
      this.addLog(
        'info',
        `语义向量索引就绪 (${embedder.model}): 共 ${stat.total} 条（命中缓存 ${stat.cached} 条，新计算 ${stat.computed} 条）`,
      );
    } catch (err) {
      this.addLog(
        'warn',
        `语义向量索引初始化失败（已自动回退为 BM25 关键词检索）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async reloadKnowledgeBase(staged?:{row:Correction; commit:()=>Promise<void>}): Promise<{ count: number; dir: string }> {
    this.kbLoadAttempted = true;
    const kbDir = path.resolve(process.cwd(), this.config.kb.dir);
    let corrections=await loadCorrections(kbDir);
    if(staged)corrections=[staged.row,...corrections.filter(c=>reviewKey(c.question,c.context)!==reviewKey(staged.row.question))];
    const items = await loadKnowledgeDirectory(kbDir,corrections);
    const nextRetriever = new KnowledgeBaseRetriever(items);
    const count = await initializePlaybooks(kbDir);
    await configurePhrases(this.config,nextRetriever,corrections);
    await this.warmUpVectorIndex(nextRetriever);
    if(staged)await staged.commit();
    this.kbRetriever = nextRetriever;
    this.addLog(
      'info',
      `知识库热重载完成，共加载 ${nextRetriever.size} 条记录，外置 SOP 剧本 ${count} 条 (${kbDir})`,
    );
    return { count: nextRetriever.size, dir: kbDir };
  }

  async testKnowledgeQuery(query: string): Promise<KnowledgeHit[]> {
    if (!this.kbRetriever) return [];
    const poolSize = Math.max(20, this.config.kb.topK);
    const pool = await this.kbRetriever.searchAsync(query, poolSize, this.config.kb.minScore);
    return rankCandidates(query, pool, this.config.kb.topK);
  }

  /**
   * 控制台「一键采纳人工回复入库」：
   * 追加写入 `knowledge/人工现场补充知识库.xlsx`，并立即热重载知识库与增量计算 bge-m3 向量。
   */
  async addManualKnowledgeEntry(input: {
    module: string;
    question: string;
    answer: string;
    keywords?: string;
  }): Promise<{ ok: boolean; count: number; file: string }> {
    const mod = (input.module || '其他').trim();
    const question = (input.question || '').trim();
    const answer = (input.answer || '').trim();
    const keywords = (input.keywords || `${mod} ${question}`).trim();
    if ([mod,question,answer,keywords].some(v=>redactSensitiveText(v).includes('[已脱敏]'))) {
      throw Error('请去掉姓名、机构、账号或联系方式后再入库');
    }
    if (!question || !answer) {
      throw new Error('问题和标准回复不能为空');
    }

    const kbDir = path.resolve(process.cwd(), this.config.kb.dir);
    await fs.mkdir(kbDir, { recursive: true });
    const filePath = path.join(kbDir, '人工现场补充知识库.xlsx');

    const wb = new ExcelJS.Workbook();
    let ws: ExcelJS.Worksheet;
    try {
      await fs.access(filePath);
      await wb.xlsx.readFile(filePath);
      ws = wb.worksheets[0] ?? wb.addWorksheet('人工现场补充');
    } catch {
      ws = wb.addWorksheet('人工现场补充');
      ws.columns = [
        { header: '所属模块', key: 'module', width: 18 },
        { header: '常见现象/报错特征', key: 'question', width: 42 },
        { header: '标准回复话术', key: 'answer', width: 68 },
        { header: '关键词', key: 'keywords', width: 28 },
        { header: '录入时间', key: 'createdAt', width: 22 },
      ];
      ws.getRow(1).font = { bold: true };
    }

    const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });
    const row = ws.addRow([mod, question, answer, keywords, nowStr]);
    row.alignment = { vertical: 'top', wrapText: true };
    await wb.xlsx.writeFile(filePath);

    const reloaded = await this.reloadKnowledgeBase();
    this.addLog('info', `已采纳人工回复入库并热重载: [${mod}] ${question}`);
    return { ok: true, count: reloaded.count, file: filePath };
  }

  upsertSession(
    sessionId: string,
    patch: Partial<Omit<SessionSummary, 'sessionId'>>,
  ): SessionSummary {
    const existing = this.sessions.get(sessionId);
    const isHuman = this.store.isHumanTakeover(sessionId);
    const updated: SessionSummary = {
      sessionId,
      title: patch.title ?? existing?.title ?? sessionId,
      status:
        patch.status ??
        (existing?.status === 'transferred'
          ? 'transferred'
          : isHuman
            ? 'human'
            : existing?.status ?? 'ai'),
      lastVisitorText: patch.lastVisitorText ?? existing?.lastVisitorText,
      lastReplyText: patch.lastReplyText ?? existing?.lastReplyText,
      lastSource: patch.lastSource ?? existing?.lastSource,
      handoffReason: 'handoffReason' in patch ? patch.handoffReason : existing?.handoffReason,
      handoffSummary: 'handoffSummary' in patch ? patch.handoffSummary : existing?.handoffSummary,
      transferredTo: 'transferredTo' in patch ? patch.transferredTo : existing?.transferredTo,
      transferredAt: 'transferredAt' in patch ? patch.transferredAt : existing?.transferredAt,
      diagnosis: patch.diagnosis ?? existing?.diagnosis,
      pendingDraft: 'pendingDraft' in patch ? patch.pendingDraft : existing?.pendingDraft,
      aiStage: 'aiStage' in patch ? patch.aiStage : existing?.aiStage,
      aiStageDetail: 'aiStageDetail' in patch ? patch.aiStageDetail : existing?.aiStageDetail,
      aiStageAt: 'aiStageAt' in patch ? patch.aiStageAt : existing?.aiStageAt,
      replyCount: patch.replyCount ?? existing?.replyCount ?? 0,
      updatedAt: Date.now(),
      messages: patch.messages ?? existing?.messages ?? [],
      adoptedToKb: patch.adoptedToKb ?? existing?.adoptedToKb,
      adoptedAt: patch.adoptedAt ?? existing?.adoptedAt,
      frustrationScore: 'frustrationScore' in patch ? patch.frustrationScore : existing?.frustrationScore,
      frustrationLevel: 'frustrationLevel' in patch ? patch.frustrationLevel : existing?.frustrationLevel,
      frustrationSignals: 'frustrationSignals' in patch ? patch.frustrationSignals : existing?.frustrationSignals,
      handoffUrgency: 'handoffUrgency' in patch ? patch.handoffUrgency : existing?.handoffUrgency,
    };
    if (updated.status !== 'ai') this.responses.cancel(sessionId);
    if (!updated.pendingDraft) this.responses.discardDraft(sessionId);
    this.sessions.set(sessionId, updated);
    this.sessionArchive.saveSession(updated);
    return updated;
  }

  /**
   * 用七鱼聊天区 DOM 当前实际消息气泡同步填充会话上下文（在建立基线或人工持续发言时补齐历史气泡，不丢失系统事件）。
   */
  private observeStaffTurn(sessionId:string, messages: Pick<SessionMessageEntry,'role'|'text'>[]) {
    const snapshot = this.manualProgress.get(sessionId);
    if (!snapshot || !this.store.isHumanTakeover(sessionId)) return;
    const now = Date.now();
    const tail = messages.filter(m=>m.role !== 'system').slice(-30);
    if (!tail.length) return;
    if (tail.at(-1)?.role==='staff') snapshot.waitingSince=undefined;
    const keys = tail.map(m=>createHash('sha256').update(m.role+'|'+m.text).digest('hex'));
    const i = snapshot.anchor ? keys.indexOf(snapshot.anchor) : -1;
    if (i < 0 || keys.lastIndexOf(snapshot.anchor!) !== i || now-snapshot.at >= taskTtlMs) {
      snapshot.facts = undefined;
    } else {
      for (const message of tail.slice(i+1)) {
        if (message.role === 'staff') continue;
        snapshot.facts = undefined;
        if (message.role !== 'visitor' || switchesTask(message.text)) continue;
        const facts = customerFacts(message.text);
        if (facts.preview || (facts.orderOpened && facts.editButton)) {
          snapshot.facts = {
            ...facts, fromStaff:true, updatedAt:now,
            goal:facts.preview ? '打印预览' : '采购入库单修改',
          };
        }
      }
    }
    snapshot.at = now;
    snapshot.anchor = keys.at(-1);
  }

  syncDomTimeline(
    sessionId: string,
    title: string,
    domMessages: Array<Omit<SessionMessageEntry,'time'>>,
  ): void {
    const existing = this.upsertSession(sessionId, { title });
    this.observeStaffTurn(sessionId,domMessages);
    // 如果会话尚无任何上下文，直接导入最近 30 条真实聊天气泡
    if (existing.messages.length === 0) {
      const now = Date.now();
      const slice = domMessages.slice(-30);
      existing.messages = slice.map((m, idx) => ({
        ...m,
        time: now - (slice.length - idx) * 1000,
      }));
      existing.updatedAt = now;
      this.sessionArchive.saveSession(existing);
      if (slice.some((m) => m.role === 'staff')) {
        this.tryIngestHandoffLearning(existing);
      }
      return;
    }

    // 从后向前对齐，每个已有气泡只能匹配一次。迟到的截图放回对应回复之前。
    const tail = domMessages.slice(-30);
    const available = existing.messages.slice(-80).reverse();
    const imageKey = (images?: string[]) => JSON.stringify((images ?? []).map(imageIdentity));
    const keys = new Map(available.map(m => [m, imageKey(m.images)]));
    const caption = (text: string) => text.replace(/\s+/g,'').replace(/\[\+\d+张(?:截图|图片)\]$/, '');
    let insertAt = existing.messages.length;
    let added = false;
    let addedLearningTurn = false;
    const now = Date.now();
    for (const m of tail.reverse()) {
      const key = imageKey(m.images);
      const byId = m.messageId && available.find(p => p.role === m.role && p.messageId === m.messageId);
      const prev = byId || available.find(p =>
        p.role === m.role && !(p.messageId && m.messageId) && caption(p.text) === caption(m.text)
        && (keys.get(p) === key || !p.images?.length || !m.images?.length));
      if (prev) {
        available.splice(available.indexOf(prev), 1);
        insertAt = existing.messages.indexOf(prev);
        if (!prev.messageId && m.messageId) {
          prev.messageId = m.messageId;
          added = true;
        }
        if (m.images?.length && (m.images.length >= (prev.images?.length ?? 0))
          && m.images.some((url,i) => url !== prev.images?.[i])) {
          prev.images = m.images;
          prev.text = m.text;
          added = true;
        }
        continue;
      }
      const entry: SessionMessageEntry = { ...m, time: existing.messages[insertAt]?.time ?? now };
      existing.messages.splice(insertAt, 0, entry);
      added = true;
      if (m.role === 'staff' || m.role === 'visitor') {
        addedLearningTurn = true;
      }
    }
    if (added) {
      if (existing.messages.length > 80) {
        existing.messages.splice(0, existing.messages.length - 80);
      }
      existing.updatedAt = Date.now();
      this.sessionArchive.saveSession(existing);
    }
    if (addedLearningTurn) {
      this.tryIngestHandoffLearning(existing);
    }
  }

  appendSessionMessage(
    sessionId: string,
    title: string,
    entry: Omit<SessionMessageEntry, 'time'>,
  ): void {
    const existing = this.upsertSession(sessionId, { title });
    const progress = this.manualProgress.get(sessionId);
    if (progress && entry.role==='staff') progress.waitingSince=undefined;
    existing.messages.push({ ...entry, time: Date.now() });
    if (existing.messages.length > 80) {
      existing.messages.splice(0, existing.messages.length - 80);
    }
    existing.updatedAt = Date.now();
    this.sessionArchive.saveSession(existing);
    if (entry.role === 'staff' || entry.role === 'visitor') {
      this.tryIngestHandoffLearning(existing);
    }
  }

  private tryIngestHandoffLearning(session: SessionSummary): void {
    if (session.status !== 'human' && session.status !== 'transferred' && !session.handoffReason) {
      return;
    }
    try {
      const prevPending = this.handoffLearningStore.pendingCount();
      const candidate = this.handoffLearningStore.ingestSession(session);
      if (candidate && this.handoffLearningStore.pendingCount() > prevPending) {
        this.addLog(
          'info',
          `已捕获转人工后的客服解决经验待审核：[${candidate.suggestedModule}] ${candidate.suggestedQuestion}`,
          session.sessionId,
        );
      }
    } catch {
      // 人工经验学习入队失败不阻断客服主流程
    }
  }

  listHandoffLearnings(status?: HandoffLearningCandidate['status']): HandoffLearningCandidate[] {
    return this.handoffLearningStore.list(status);
  }

  private reviewingHandoff=false;

  async approveHandoffLearning(
    id: string,
    edited: { question: string; answer: string; updatedAt?:number },
  ): Promise<{ candidate: HandoffLearningCandidate; correction: Correction; kbCount: number }> {
    if(this.reviewingHandoff)throw Error('正在审核人工经验，请稍后重试');
    this.reviewingHandoff=true;
    try{
      const existing = this.handoffLearningStore.get(id);
      if (!existing) {
        throw new Error('未找到对应的人工经验待审记录');
      }
      if(existing.status!=='pending')throw Error('该记录已处理，请刷新待审核列表');
      if(edited.updatedAt!==undefined && edited.updatedAt!==existing.updatedAt)throw Error('待审内容已更新，请重新核对');
      if(existing.feedback==='explicit_unresolved' &&
        [existing.suggestedAnswer,existing.staffMessages.join('')].some(answer=>
          normalizeFingerprintText(edited.answer??'')===normalizeFingerprintText(answer)))
        throw Error('客户反馈未解决，请核实并改写方案后再入库');
      const correction=prepareCorrection({
        question:edited.question,answer:edited.answer,enabled:true,updatedAt:Date.now(),
      });
      let candidate!:HandoffLearningCandidate;
      const reloaded=await this.reloadKnowledgeBase({row:correction,commit:async()=>{
        candidate=await commitReviewedCorrection(this.config.kb.dir,correction,()=>
          this.handoffLearningStore.approve(id,correction,Date.now(),existing.updatedAt));
      }});
      this.addLog(
        'info',
        `人工经验已审核入库并热重载：${correction.question}（知识库共 ${reloaded.count} 条）`,
        existing.sessionId,
      );
      return { candidate, correction, kbCount: reloaded.count };
    }finally{
      this.reviewingHandoff=false;
    }
  }

  dismissHandoffLearning(id: string,updatedAt?:number): HandoffLearningCandidate {
    if(this.reviewingHandoff)throw Error('正在审核人工经验，请稍后重试');
    const candidate = this.handoffLearningStore.dismiss(id,Date.now(),updatedAt);
    this.addLog('info', `已忽略人工经验待审记录：${candidate.suggestedQuestion}`, candidate.sessionId);
    return candidate;
  }

  async polishHandoffLearning(
    id: string,
  ): Promise<{ candidate: HandoffLearningCandidate; draft: LlmPolishedDraft }> {
    const existing = this.handoffLearningStore.get(id);
    if (!existing) {
      throw new Error('未找到对应的人工经验待审记录');
    }
    if (existing.status !== 'pending') {
      throw new Error('仅支持对「待审核」状态的记录生成 AI 润色草稿');
    }
    if(existing.feedback==='explicit_unresolved')throw Error('客户反馈未解决，请人工核实并改写方案');
    const draft = await draftResolutionWithLlm(existing, this.config);
    if(this.handoffLearningStore.get(id)?.updatedAt!==existing.updatedAt)throw Error('待审内容已更新，请重新核对');
    const candidate = this.handoffLearningStore.updateDraft(id, {
      suggestedQuestion: draft.question,
      suggestedAnswer: draft.answer,
      suggestedModule: draft.module,
    });
    this.addLog(
      'info',
      `已生成人工经验 AI 润色草稿（仍需人工复核确认）：${candidate.suggestedQuestion}`,
      existing.sessionId,
    );
    return { candidate, draft };
  }

  private lastPollAt = 0;
  private pollCount = 0;
  private qiyuSidebarCount = 0;
  private qiyuSidebarDetected = 0;
  private qiyuSidebarTitles: string[] = [];
  private qiyuSidebarUpdatedAt = 0;
  private consecutiveZeroActivePolls = 0;

  updateQiyuSidebarState(count: number, titles: string[]): void {
    const previousGap = this.qiyuSidebarCount - this.qiyuSidebarDetected;
    this.qiyuSidebarCount = Math.max(0, count);
    this.qiyuSidebarDetected = titles.length;
    if (count > titles.length && count - titles.length !== previousGap) {
      this.addLog('warn', `七鱼会话中 ${count} 条，侧栏仅识别 ${titles.length} 条，将继续巡检`);
    }
    this.qiyuSidebarTitles = titles.slice(0, 30);
    this.qiyuSidebarUpdatedAt = Date.now();
  }

  /**
   * 对齐七鱼工作台左侧「会话中(N)」列表与控制台托管列表：
   * 当七鱼 DOM 明确显示「会话中(0)」连续两次时，自动把已离线/已结束的旧托管会话归档为 resolved，
   * 避免已经处理完或离开工作台的会话长期滞留在「待人工接管」。
   */
  reconcileActiveQiyuSessions(
    activeHeaderCount: number | null,
    activeTitles: string[],
    now = Date.now(),
  ): string[] {
    const reportedCount = activeHeaderCount !== null ? activeHeaderCount : activeTitles.length;
    this.updateQiyuSidebarState(reportedCount, activeTitles);
    if (activeHeaderCount === 0) {
      this.consecutiveZeroActivePolls += 1;
    } else {
      this.consecutiveZeroActivePolls = 0;
      return [];
    }
    if (this.consecutiveZeroActivePolls < 2) {
      return [];
    }
    const archivedIds: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.status !== 'human' && s.status !== 'ai') continue;
      if (now - s.updatedAt < 10_000) continue;
      this.markSessionResolved(s.sessionId, '七鱼工作台会话已结束/离线，自动归档', now);
      archivedIds.push(s.sessionId);
    }
    if (archivedIds.length > 0) {
      this.addLog(
        'info',
        `检测到七鱼「会话中(0)」，已自动归档 ${archivedIds.length} 条已结束/离线会话`,
      );
    }
    return archivedIds;
  }

  markSessionResolved(sessionId: string, reason = '人工已处理归档', now = Date.now()): boolean {
    const existing = this.sessions.get(sessionId);
    if (!existing) return false;
    if (existing.status === 'resolved') return true;
    this.manualProgress.delete(sessionId);
    this.store.clearSession(sessionId);
    this.upsertSession(sessionId, {
      status: 'resolved',
      pendingDraft: undefined,
      aiStage: 'idle',
      aiStageDetail: reason,
      aiStageAt: now,
    });
    const updated = this.sessions.get(sessionId);
    if (updated) {
      this.sessionArchive.saveSession(updated);
    }
    return true;
  }

  recordPollHeartbeat(): void {
    const now = Date.now();
    this.lastPollAt = now;
    this.pollCount += 1;
    if (this.alertNotifier.hasActiveAlert('poll_stalled')) {
      void this.resolveAlert('poll_stalled', {
        title: 'RPA 消息巡检心跳已恢复正常',
        detail: `巡检主循环已恢复运行（累计巡检 ${this.pollCount} 次）`,
      });
    }
    if (now - this.lastResolutionSweepAt >= 10_000) {
      this.lastResolutionSweepAt = now;
      this.resolutionTracker.sweepSilentResolved(now);
      for (const [id,progress] of this.manualProgress) {
        if (!progress.waitingSince || progress.reminded || now-progress.waitingSince<5*60_000) continue;
        const session=this.sessions.get(id);
        if (session?.status!=='human') continue;
        progress.reminded=true;
        this.setSessionAiStage(id,session.title,'handoff','等待人工回复已超过 5 分钟，请核对接手情况',false);
        this.addLog('warn','等待人工回复超过 5 分钟，请核对接手情况',id);
        void this.alertNotifier.notifyHandoffTicket({sessionId:id,reason:'等待人工回复超时',category:'超时待接手',customerQuery:''});
      }
    }
  }

  setSessionAiStage(
    sessionId: string,
    title: string,
    stage: AiProcessingStage,
    detail: string,
    updateBanner = true,
  ): void {
    const now = Date.now();
    if (stage === 'debouncing') this.responses.track(sessionId,'merging');
    if (stage === 'skipped' || stage === 'handoff' || stage === 'idle' || stage === 'error') this.responses.cancel(sessionId);
    this.upsertSession(sessionId, {
      title,
      aiStage: stage,
      aiStageDetail: detail,
      aiStageAt: now,
    });
    if (updateBanner) {
      this.currentActivity = {
        sessionId,
        sessionTitle: title,
        stage,
        detail,
        updatedAt: now,
      };
    }
  }

  setIdleActivity(detail = '实时巡检中，等待客户新消息...'): void {
    if (
      this.currentActivity.stage === 'debouncing' ||
      this.currentActivity.stage === 'vision' ||
      this.currentActivity.stage === 'thinking'
    ) {
      this.currentActivity = {
        stage: 'idle',
        detail,
        updatedAt: Date.now(),
      };
    }
  }

  recordPendingDraft(sessionId: string, title: string, draft: PendingDraft): void {
    const now = Date.now();
    if (this.sessions.get(sessionId)?.pendingDraft?.createdAt !== draft.createdAt) this.responses.complete(sessionId,true,now);
    else this.responses.cancel(sessionId);
    this.upsertSession(sessionId, {
      title,
      status: 'ai',
      lastVisitorText: draft.visitorText,
      lastSource: draft.source,
      diagnosis: draft.diagnosis,
      pendingDraft: draft,
      aiStage: 'draft_ready',
      aiStageDetail: '草稿已生成，等待人工确认发送',
      aiStageAt: now,
    });
    this.currentActivity = {
      sessionId,
      sessionTitle: title,
      stage: 'draft_ready',
      detail: '草稿已生成，等待人工确认发送',
      updatedAt: now,
    };
  }

  clearPendingDraft(sessionId: string): boolean {
    const existing = this.sessions.get(sessionId);
    if (!existing?.pendingDraft) return false;
    this.responses.discardDraft(sessionId);
    existing.pendingDraft = undefined;
    existing.updatedAt = Date.now();
    return true;
  }

  recordReply(
    sessionId: string,
    title: string,
    visitorText: string,
    replyText: string,
    source: string,
    diagnosis?: string,
    expectedImages=0,
    sentImages=0,
    workflows:string[]=[],
    sources:string[]=[],
  ): void {
    this.responses.complete(sessionId,false);
    this.recordDelivery(sessionId,source,expectedImages,sentImages);
    const diagState = this.store.getDiagnosisState?.(sessionId);
    this.resolutionTracker.recordAiReply(sessionId, {
      source,
      ...resolutionTopic(visitorText,workflows[0],diagState),
      forceNewIssue:switchesTask(visitorText),
      isClarify: source.startsWith('clarify'),
      isUnresolvedFeedback: classifyResolutionFeedback(visitorText) === 'explicit_unresolved',
    });
    this.totalReplies += 1;
    const prevCount = this.sessions.get(sessionId)?.replyCount ?? 0;
    const now = Date.now();
    this.upsertSession(sessionId, {
      title,
      status: 'ai',
      lastVisitorText: visitorText,
      lastReplyText: replyText,
      lastSource: source,
      handoffReason: undefined,
      handoffSummary: undefined,
      pendingDraft: undefined,
      aiStage: 'replied',
      aiStageDetail: `已回复（${source}）`,
      aiStageAt: now,
      diagnosis,
      replyCount: prevCount + 1,
    });
    this.currentActivity = {
      sessionId,
      sessionTitle: title,
      stage: 'replied',
      detail: `已回复客户（${source}）`,
      updatedAt: now,
    };
    // 正文与七鱼实际发送内容一致。上传回执只进入元数据，避免下一次巡检将回读当成新回复。
    const upload = expectedImages ? ` · 截图上传确认 ${sentImages}/${expectedImages}` : '';
    this.appendSessionMessage(sessionId, title, {
      role: 'ai',
      text: replyText,
      evidence:{workflows,sources:sources.slice(0,4),expectedImages,sentImages,source,
        hasVideo:/https:\/\/weixin\.qq\.com\/sph\//.test(replyText)},
      meta: `来源: ${source}${upload}${diagnosis ? ` | ${diagnosis}` : ''}`,
    });
  }

  setSessionTakeover(sessionId: string, takeover: boolean, reason?: string, handoffSummary?: string): void {
    const wasHuman = this.store.isHumanTakeover(sessionId);
    this.store.setHumanTakeover(sessionId, takeover);
    if (takeover && !wasHuman) {
      if (this.manualProgress.size >= 200) this.manualProgress.delete(this.manualProgress.keys().next().value!);
      this.manualProgress.set(sessionId,{at:Date.now(),waitingSince:reason && !/真人坐席手动回复/.test(reason) ? Date.now() : undefined});
    } else if (!takeover) {
      const facts = this.manualProgress.get(sessionId)?.facts;
      this.manualProgress.delete(sessionId);
      if (wasHuman && facts && Date.now()-facts.updatedAt < taskTtlMs) {
        this.store.mergeDiagnosisState?.(sessionId,facts,facts.updatedAt);
      }
    }
    const existing = this.sessions.get(sessionId);
    const updated = this.upsertSession(sessionId, {
      status: takeover ? (existing?.status === 'transferred' ? 'transferred' : 'human') : 'ai',
      handoffReason: takeover ? reason ?? existing?.handoffReason ?? '人工接管' : undefined,
      handoffSummary: takeover ? handoffSummary ?? existing?.handoffSummary : undefined,
      transferredTo: takeover ? existing?.transferredTo : undefined,
      transferredAt: takeover ? existing?.transferredAt : undefined,
      pendingDraft: takeover ? undefined : existing?.pendingDraft,
    });
    this.addLog(
      takeover ? 'warn' : 'info',
      takeover ? `会话 [${sessionId}] 已切为人工接管${reason ? `（${reason}）` : ''}` : `会话 [${sessionId}] 已恢复 AI 托管`,
      sessionId,
    );
    if (takeover && !wasHuman) {
      this.resolutionTracker.recordEscalated(sessionId);
    }
    if (takeover && updated.messages.some((m) => m.role === 'staff')) {
      this.tryIngestHandoffLearning(updated);
    }
  }

  markSessionTransferred(sessionId: string, targetGroup: string, title?: string): void {
    if (this.sessions.get(sessionId)?.status === 'transferred') return;
    this.manualProgress.delete(sessionId);
    this.store.setHumanTakeover(sessionId, true);
    const existing = this.sessions.get(sessionId);
    const now = Date.now();
    this.upsertSession(sessionId, {
      title: title ?? existing?.title ?? sessionId,
      status: 'transferred',
      transferredTo: targetGroup,
      transferredAt: now,
      handoffReason: existing?.handoffReason ?? '已转接至人工客服组',
      pendingDraft: undefined,
    });
    this.appendSessionMessage(sessionId, title ?? existing?.title ?? sessionId, {
      role: 'system',
      text: `已成功转接至人工客服组：${targetGroup}`,
    });
    const saved = this.sessions.get(sessionId);
    if (saved) {
      this.sessionArchive.recordTransfer(saved, targetGroup, now);
    }
    if(existing?.status!=='human')this.resolutionTracker.recordEscalated(sessionId, now);
    this.ensureTodayBucket(now).transferred += 1;
    this.scheduleMetricsFlush();
  }

  isSessionOrTitleHandedOff(sessionIdOrTitle: string): boolean {
    if (this.store.isHumanTakeover(sessionIdOrTitle)) return true;
    for (const s of this.sessions.values()) {
      if (s.status === 'human' && (s.sessionId === sessionIdOrTitle || s.title === sessionIdOrTitle)) {
        return true;
      }
    }
    return false;
  }

  addLog(level: ConsoleLogEntry['level'], message: string, sessionId?: string): void {
    message = redactSensitiveText(message);
    const entry: ConsoleLogEntry = {
      id: this.logSeq++,
      time: Date.now(),
      level,
      sessionId,
      message,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 120) {
      this.logs.length = 120;
    }
    const prefix = level === 'error' ? '[ERROR]' : level === 'warn' ? '[WARN]' : '[RPA]';
    console.log(`${prefix} ${message}`);
  }

  clearLogs(): void {
    this.logs.length = 0;
  }

  querySessions(params: {
    q?: string;
    status?: 'all' | 'active' | 'ai' | 'human' | 'transferred' | 'resolved';
    page?: number;
    pageSize?: number;
  }) {
    const all = Array.from(this.sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    const aiCount = all.filter((s) => s.status === 'ai').length;
    const humanCount = all.filter((s) => s.status === 'human').length;
    const transferredCount = all.filter((s) => s.status === 'transferred').length;
    const resolvedCount = all.filter((s) => s.status === 'resolved').length;
    const status = params.status ?? 'all';
    const q = (params.q ?? '').trim().toLowerCase();

    let filtered =
      status === 'all'
        ? all
        : status === 'active'
          ? all.filter((s) => s.status === 'ai' || s.status === 'human')
          : all.filter((s) => s.status === status);
    if (q) {
      filtered = filtered.filter((s) =>
        [
          s.title,
          s.sessionId,
          s.lastVisitorText,
          s.lastReplyText,
          s.handoffReason,
          s.transferredTo,
          s.diagnosis,
          ...(s.messages ?? []).map((m) => m.text),
        ]
          .filter(Boolean)
          .join('\n')
          .toLowerCase()
          .includes(q),
      );
    }

    const pageSize = Math.min(50, Math.max(1, Number(params.pageSize) || 10));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(totalPages, Math.max(1, Number(params.page) || 1));
    const items = filtered.slice((page - 1) * pageSize, page * pageSize);

    return {
      total,
      allCount: all.length,
      aiCount,
      humanCount,
      transferredCount,
      resolvedCount,
      page,
      pageSize,
      totalPages,
      items:items.map(s=>this.sessionView(s)),
    };
  }

  sessionView(session:SessionSummary){
    const memory=session.status==='ai'?this.store.getTaskBrief?.(session.sessionId):undefined;
    return {...session,responseWait:this.responses.status(session.sessionId),taskBrief:memory?briefText(memory):undefined};
  }

  getSessionDetail(sessionId: string): SessionSummary | undefined {
    return this.sessions.get(sessionId);
  }

  queryKnowledgeItems(params: {
    type?: 'all' | 'doc' | 'faq' | 'reviewed' | 'correction';
    file?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }) {
    const all = this.kbRetriever?.listItems() ?? [];
    const counts = {
      all: all.length,
      doc: all.filter((i) => i.type === 'doc').length,
      faq: all.filter((i) => i.type === 'faq').length,
      reviewed: all.filter((i) => i.type === 'reviewed').length,
      correction: all.filter((i) => i.type === 'correction').length,
    };
    const type = params.type ?? 'all';
    const file = (params.file ?? '').trim();
    const q = (params.q ?? '').trim().toLowerCase();

    let filtered = type === 'all' ? all : all.filter((i) => i.type === type);
    if (file) {
      filtered = filtered.filter((i) => i.file === file);
    }
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      filtered = filtered.filter((i) => {
        const hay = `${i.question}\n${i.source}\n${i.content}\n${i.keywords.join(' ')}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
    }

    const pageSize = Math.min(50, Math.max(1, Number(params.pageSize) || 12));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(totalPages, Math.max(1, Number(params.page) || 1));
    const items = filtered.slice((page - 1) * pageSize, page * pageSize);

    return {
      counts,
      files: this.kbRetriever?.getStats().files ?? [],
      total,
      page,
      pageSize,
      totalPages,
      items,
    };
  }

  async listKnowledgeFiles(): Promise<
    Array<{ name: string; ext: string; size: number; updatedAt: number; entries: number }>
  > {
    const kbDir = path.resolve(process.cwd(), this.config.kb.dir);
    const statsFiles = new Map((this.kbRetriever?.getStats().files ?? []).map((f) => [f.name, f.count]));
    const allowed = new Set(['.xlsx', '.csv', '.docx', '.md', '.txt']);
    let entries;
    try {
      entries = await fs.readdir(kbDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const list: Array<{ name: string; ext: string; size: number; updatedAt: number; entries: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!allowed.has(ext)) continue;
      const st = await fs.stat(path.join(kbDir, entry.name)).catch(() => null);
      if (!st) continue;
      list.push({
        name: entry.name,
        ext: ext.slice(1).toUpperCase(),
        size: st.size,
        updatedAt: st.mtimeMs,
        entries: statsFiles.get(entry.name) ?? 0,
      });
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async uploadKnowledgeFile(input: {
    filename: string;
    contentBase64: string;
  }): Promise<{ ok: boolean; filename: string; size: number; count: number }> {
    const rawName = (input.filename || '').trim();
    const safeName = path.basename(rawName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    if (!safeName || safeName.startsWith('.') || safeName.startsWith('~$') || safeName.includes('..')) {
      throw new Error('文件名不合法');
    }
    const ext = path.extname(safeName).toLowerCase();
    const allowed = new Set(['.xlsx', '.csv', '.docx', '.md', '.txt']);
    if (!allowed.has(ext)) {
      throw new Error('仅支持上传 .docx / .xlsx / .csv / .md / .txt 格式的知识库文件');
    }
    const base64 = (input.contentBase64 || '').replace(/^data:[^;]+;base64,/, '');
    if (!base64) throw new Error('文件内容为空');
    const buf = Buffer.from(base64, 'base64');
    if (!buf.length) throw new Error('文件内容为空');
    if (buf.length > 20 * 1024 * 1024) throw new Error('单个文件大小不能超过 20 MB');

    const kbDir = path.resolve(process.cwd(), this.config.kb.dir);
    await fs.mkdir(kbDir, { recursive: true });
    const target = path.resolve(kbDir, safeName);
    if (!target.startsWith(kbDir + path.sep)) {
      throw new Error('禁止写入知识库目录以外的路径');
    }
    await fs.writeFile(target, buf);
    this.addLog('info', `已上传知识库文件：${safeName} (${(buf.length / 1024).toFixed(1)} KB)，开始热重载...`);
    const reloaded = await this.reloadKnowledgeBase();
    return { ok: true, filename: safeName, size: buf.length, count: reloaded.count };
  }

  getDeploymentInfo() {
    const isCloudLlm = !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(
      this.config.ai.baseUrl,
    );
    const isCloudMode = Boolean(
      this.config.console.runtimeConfigFile || this.config.console.allowRemote,
    );
    return {
      isCloudLlm,
      isCloudMode,
      authEnabled: Boolean(this.config.console.authPassword),
      authUsername: this.config.console.authUsername || 'admin',
      configTarget: this.config.console.runtimeConfigFile || '.env',
    };
  }

  getPublicConfig() {
    return {
      mode: this.mode,
      deployment: this.getDeploymentInfo(),
      ai: {
        mode: this.config.ai.mode,
        model: this.config.ai.model,
        verifyModel: this.config.ai.verifyModel ?? '',
        baseUrl: this.config.ai.baseUrl,
        timeoutMs: this.config.ai.timeoutMs,
        systemPrompt: this.config.ai.systemPrompt,
        inlineVerify: Boolean(this.config.ai.inlineVerify),
      },
      vision: {
        enabled: this.config.vision.enabled,
        model: this.config.vision.model,
        timeoutMs: this.config.vision.timeoutMs,
      },
      kb: {
        enabled: this.config.kb.enabled,
        dir: this.config.kb.dir,
        topK: this.config.kb.topK,
        minScore: this.config.kb.minScore,
        directFaqThreshold: this.config.kb.directFaqThreshold,
        strictMode: this.config.kb.strictMode,
        maxReplyImages: this.config.kb.maxReplyImages,
        vectorEnabled: this.config.kb.vectorEnabled,
        embeddingModel: this.config.kb.embeddingModel,
      },
      rpa: {
        dryRun: this.config.rpa.dryRun,
        sendHandoffMessage: this.config.rpa.sendHandoffMessage,
        autoTransfer: this.config.rpa.autoTransfer,
        transferTarget: this.config.rpa.transferTarget,
        pollIntervalMs: this.config.rpa.pollIntervalMs,
        autoOnline: this.config.rpa.autoOnline,
        autoLogin: this.config.rpa.autoLogin,
      },
      session: {
        debounceMs: this.config.session.debounceMs,
        maxHistoryMessages: this.config.session.maxHistoryMessages,
        handoffReplyText: this.config.session.handoffReplyText,
        fallbackReplyText: this.config.session.fallbackReplyText,
      },
      alerts: {
        webhookUrl: this.config.console.alertWebhookUrl,
        cooldownMs: this.config.console.alertCooldownMs,
        ...this.alertNotifier.getStats(),
      },
      featureFlags: this.getFeatureFlags(),
      activeIncidents: this.getAllIncidents(),
    };
  }

  async updateRuntimeConfig(patch: {
    mode?: RpaRunMode;
    ai?: { model?: string; verifyModel?: string; systemPrompt?: string };
    vision?: { model?: string };
    kb?: {
      topK?: number;
      minScore?: number;
      directFaqThreshold?: number;
      strictMode?: boolean;
      maxReplyImages?: number;
    };
    rpa?: {
      sendHandoffMessage?: boolean;
      autoTransfer?: boolean;
      transferTarget?: string;
      autoLogin?: boolean;
    };
    session?: {
      debounceMs?: number;
      handoffReplyText?: string;
      fallbackReplyText?: string;
    };
    alerts?: {
      webhookUrl?: string;
    };
    featureFlags?: Partial<RuntimeFeatureFlags>;
    persistEnv?: boolean;
  }): Promise<{
    ok: boolean;
    persisted: boolean;
    persistedTarget?: string;
    config: ReturnType<RpaRuntimeController['getPublicConfig']>;
  }> {
    const envUpdates: Record<string, string> = {};

    if (patch.mode && (patch.mode === 'auto' || patch.mode === 'dry_run' || patch.mode === 'paused')) {
      if (patch.mode !== this.mode) this.setMode(patch.mode);
    }

    if (patch.ai?.model !== undefined) {
      const m = String(patch.ai.model).replace(/[\r\n\s]/g, '').trim();
      if (!m || m.length > 80) throw new Error('主力回复模型名称不合法');
      this.config.ai.model = m;
      envUpdates.LLM_MODEL = m;
    }

    if (patch.ai?.verifyModel !== undefined) {
      const vm = String(patch.ai.verifyModel).replace(/[\r\n\s]/g, '').trim();
      if (vm.length > 80) throw new Error('质检复核模型名称不合法');
      this.config.ai.verifyModel = vm || undefined;
      envUpdates.LLM_VERIFY_MODEL = vm;
    }

    if (patch.vision?.model !== undefined) {
      const vis = String(patch.vision.model).replace(/[\r\n\s]/g, '').trim();
      if (!vis || vis.length > 80) throw new Error('视觉看图模型名称不合法');
      this.config.vision.model = vis;
      envUpdates.VISION_MODEL = vis;
    }

    if (patch.ai?.systemPrompt !== undefined) {
      const prompt = String(patch.ai.systemPrompt).replace(/\r?\n/g, ' ').trim();
      if (prompt.length >= 10 && prompt.length <= 2000) {
        this.config.ai.systemPrompt = prompt;
        envUpdates.LLM_SYSTEM_PROMPT = prompt;
      } else {
        throw new Error('系统提示词长度需在 10 到 2000 字之间');
      }
    }

    if (patch.kb) {
      if (patch.kb.topK !== undefined) {
        const v = Math.round(Number(patch.kb.topK));
        if (!Number.isFinite(v) || v < 1 || v > 10) throw new Error('Top-K 检索数量需在 1~10 之间');
        this.config.kb.topK = v;
        envUpdates.KB_TOP_K = String(v);
      }
      if (patch.kb.minScore !== undefined) {
        const v = Number(patch.kb.minScore);
        if (!Number.isFinite(v) || v < 0.1 || v > 0.99) throw new Error('最低命中阈值需在 0.10~0.99 之间');
        this.config.kb.minScore = Number(v.toFixed(2));
        envUpdates.KB_MIN_SCORE = String(this.config.kb.minScore);
      }
      if (patch.kb.directFaqThreshold !== undefined) {
        const v = Number(patch.kb.directFaqThreshold);
        if (!Number.isFinite(v) || v < 0.5 || v > 1) throw new Error('FAQ 直出阈值需在 0.50~1.00 之间');
        this.config.kb.directFaqThreshold = Number(v.toFixed(2));
        envUpdates.KB_DIRECT_FAQ_THRESHOLD = String(this.config.kb.directFaqThreshold);
      }
      if (patch.kb.strictMode !== undefined) {
        this.config.kb.strictMode = Boolean(patch.kb.strictMode);
        envUpdates.KB_STRICT_MODE = String(this.config.kb.strictMode);
      }
      if (patch.kb.maxReplyImages !== undefined) {
        const v = Math.round(Number(patch.kb.maxReplyImages));
        if (!Number.isFinite(v) || v < 0 || v > 5) throw new Error('最多附带截图数需在 0~5 之间');
        this.config.kb.maxReplyImages = v;
        envUpdates.KB_MAX_REPLY_IMAGES = String(v);
      }
    }

    if (patch.rpa) {
      if (patch.rpa.sendHandoffMessage !== undefined) {
        this.config.rpa.sendHandoffMessage = Boolean(patch.rpa.sendHandoffMessage);
        envUpdates.RPA_SEND_HANDOFF_MESSAGE = String(this.config.rpa.sendHandoffMessage);
      }
      if (patch.rpa.autoTransfer !== undefined) {
        this.config.rpa.autoTransfer = Boolean(patch.rpa.autoTransfer);
        envUpdates.RPA_AUTO_TRANSFER = String(this.config.rpa.autoTransfer);
      }
      if (patch.rpa.transferTarget !== undefined) {
        const t = String(patch.rpa.transferTarget).replace(/\r?\n/g, '').trim();
        if (t) {
          this.config.rpa.transferTarget = t;
          envUpdates.RPA_TRANSFER_TARGET = t;
        }
      }
      if (patch.rpa.autoLogin !== undefined) {
        this.config.rpa.autoLogin = Boolean(patch.rpa.autoLogin);
        envUpdates.RPA_AUTO_LOGIN = String(this.config.rpa.autoLogin);
      }
    }

    if (patch.session) {
      if (patch.session.debounceMs !== undefined) {
        const v = Math.round(Number(patch.session.debounceMs));
        if (!Number.isFinite(v) || v < 0 || v > 15000) throw new Error('防抖合并窗口需在 0~15000 ms 之间');
        this.config.session.debounceMs = v;
        envUpdates.DEBOUNCE_MS = String(v);
      }
      if (patch.session.handoffReplyText !== undefined) {
        const t = String(patch.session.handoffReplyText).replace(/\r?\n/g, ' ').trim();
        if (t.length > 300) throw new Error('转接安抚话术不能超过 300 字');
        if (t) {
          this.config.session.handoffReplyText = t;
          envUpdates.HANDOFF_REPLY_TEXT = t;
        }
      }
      if (patch.session.fallbackReplyText !== undefined) {
        const t = String(patch.session.fallbackReplyText).replace(/\r?\n/g, ' ').trim();
        if (t.length > 300) throw new Error('兜底回复话术不能超过 300 字');
        if (t) {
          this.config.session.fallbackReplyText = t;
          envUpdates.FALLBACK_REPLY_TEXT = t;
        }
      }
    }

    if (patch.alerts?.webhookUrl !== undefined) {
      const url = String(patch.alerts.webhookUrl).replace(/[\r\n\s]/g, '').trim();
      if (!isValidAlertWebhookUrl(url)) {
        throw new Error('告警 Webhook 地址仅支持 https://（或本机 http://127.0.0.1 测试）');
      }
      this.config.console.alertWebhookUrl = url;
      envUpdates.ALERT_WEBHOOK_URL = url;
    }

    if (patch.featureFlags) {
      this.updateFeatureFlags(patch.featureFlags);
    }

    let persisted = false;
    let persistedTarget = '.env';
    if (patch.persistEnv && Object.keys(envUpdates).length > 0) {
      if (this.config.console.runtimeConfigFile) {
        const cfgPath = path.resolve(process.cwd(), this.config.console.runtimeConfigFile);
        const existingJson = await fs
          .readFile(cfgPath, 'utf8')
          .then((t) => JSON.parse(t) as Record<string, unknown>)
          .catch(() => ({} as Record<string, unknown>));
        const merged: Record<string, unknown> = {
          ...existingJson,
          ...envUpdates,
          activeIncidents: this.activeIncidents,
          enableIncidentNotice: this.featureFlags.enableIncidentNotice,
          enableFrustrationAutoHandoff: this.featureFlags.enableFrustrationAutoHandoff,
          enableVideoSceneExtract: this.featureFlags.enableVideoSceneExtract,
          visionDynamicChecklist: this.featureFlags.visionDynamicChecklist,
          videoSceneScanEnabled: this.featureFlags.videoSceneScanEnabled,
          taskProgressLlmFallback: this.featureFlags.taskProgressLlmFallback,
        };
        await fs.mkdir(path.dirname(cfgPath), { recursive: true });
        await fs.writeFile(cfgPath, JSON.stringify(merged, null, 2), 'utf8');
        persisted = true;
        persistedTarget = this.config.console.runtimeConfigFile;
      } else {
        const envPath = path.resolve(process.cwd(), '.env');
        const existing = await fs.readFile(envPath, 'utf8').catch(() => '');
        const lines = existing ? existing.split(/\r?\n/) : [];
        const remaining = new Set(Object.keys(envUpdates));
        const updated = lines.map((line) => {
          const m = line.match(/^([A-Z0-9_]+)=/);
          if (m && remaining.has(m[1])) {
            remaining.delete(m[1]);
            return `${m[1]}=${envUpdates[m[1]]}`;
          }
          return line;
        });
        for (const k of remaining) {
          updated.push(`${k}=${envUpdates[k]}`);
        }
        await fs.writeFile(envPath, updated.join('\n'), 'utf8');
        persisted = true;
      }
    }

    this.addLog(
      'info',
      `机器人配置已更新（回复=${this.config.ai.model}, 质检=${this.config.ai.verifyModel || this.config.ai.model}, 看图=${this.config.vision.model}, TopK=${this.config.kb.topK}, 阈值=${this.config.kb.minScore}${persisted ? `，已写入 ${persistedTarget}` : ''}）`,
    );

    return { ok: true, persisted, persistedTarget: persisted ? persistedTarget : undefined, config: this.getPublicConfig() };
  }

  getSnapshot() {
    const sessions = Array.from(this.sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    const humanCount = sessions.filter((s) => s.status === 'human').length;
    const transferredCount = sessions.filter((s) => s.status === 'transferred').length;
    const resolvedCount = sessions.filter((s) => s.status === 'resolved').length;
    const activeCount = sessions.filter((s) => s.status === 'ai' || s.status === 'human').length;
    return {
      startedAt: this.startedAt,
      deployment: this.getDeploymentInfo(),
      mode: this.mode,
      desiredAgentOnline: this.desiredAgentOnline,
      autoLogin: this.config.rpa.autoLogin,
      agentStatus: this.agentStatus,
      agentStatusText: this.agentStatusText,
      agentStatusCheckedAt: this.agentStatusCheckedAt,
      llmAlive: this.llmAlive,
      llmStatusText: this.llmStatusText,
      llmCheckedAt: this.llmCheckedAt,
      aiMode: this.config.ai.mode,
      llmModel: this.config.ai.model,
      kbEnabled: this.config.kb.enabled,
      kbItemsCount: this.kbRetriever?.size ?? 0,
      kbBreakdown: this.kbRetriever?.getStats() ?? {
        docs: 0,
        faqs: 0,
        reviewedCases: 0,
        corrections: 0,
        manualChapters: 0,
        files: [],
      },
      kbStrictMode: this.config.kb.strictMode,
      totalReplies: this.totalReplies,
      quality: this.getTodayQuality(),
      dailyMetrics: this.getDailyMetricsSummary(7),
      resolutionStats: this.getResolutionStats(7),
      activeSessionsCount: activeCount,
      humanTakeoverCount: humanCount,
      transferredCount,
      resolvedCount,
      handoffLearningPendingCount: this.handoffLearningStore.pendingCount(),
      responsePerformance: this.responses.snapshot(),
      currentActivity: this.currentActivity,
      lastPollAt: this.lastPollAt,
      pollCount: this.pollCount,
      pollIntervalMs: this.config.rpa.pollIntervalMs,
      qiyuSidebarCount: this.qiyuSidebarCount,
      qiyuSidebarDetected: this.qiyuSidebarDetected,
      qiyuSidebarTitles: [...this.qiyuSidebarTitles],
      qiyuSidebarUpdatedAt: this.qiyuSidebarUpdatedAt,
      health: this.getHealthReport(),
      featureFlags: this.getFeatureFlags(),
      activeIncidents: this.getAllIncidents(),
      activeIncidentCount: this.getActiveIncidents().length,
      sessions:sessions.map(s=>this.sessionView(s)),
      logs: this.logs.slice(0, 60),
    };
  }
}
