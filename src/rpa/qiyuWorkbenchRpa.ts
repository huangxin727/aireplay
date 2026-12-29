import { createHash } from 'node:crypto';
import { VideoExtractor, readVideo } from './videoEvidence.js';
import {startsNewTask} from '../ai/conversation.js';
import { readQiyuSidebar, type SidebarRow } from './qiyuSidebar.js';
import { SessionDecisions } from './sessionDecisions.js';
import { solutionSteps } from '../ai/solutionFollowUp.js';
import {fieldUpload} from '../learning/fieldGuides.js';
import {
  computeEffectiveDebounceMs,
  imageIdentity,
  resolveTurnImages,
  TurnDebounce,
  visitorTurn,
  type VisitorBubble,
} from './visitorTurn.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, type BrowserContext, type Frame, type Locator, type Page } from 'playwright';
import { groupMessage } from '../ai/groupMention.js';
import type { FrustrationAssessment } from '../ai/frustration.js';
import type { ActiveIncident } from '../ai/incidents.js';
import {
  formatCompactHandoffNote,
  type HandoffTicket,
  type OrchestratorFeatureFlags,
  type ReplyOrchestrator,
} from '../ai/orchestrator.js';
import { transcribeAudioBuffer, type AsrTranscribeParams } from '../ai/asr.js';
import type { VisionAnalysis } from '../ai/vision.js';
import type { AppConfig } from '../config/env.js';
import type { PendingTopic, SessionStore } from '../store/memoryStore.js';
import type { RpaRuntimeController } from './runtimeState.js';
import { classifyResolutionFeedback } from './resolutionTracker.js';
import { AlertNotifier, type HandoffTicketInput } from './alertNotifier.js';
import { DEFAULT_QIYU_SELECTORS, type QiyuWorkbenchSelectors } from './selectors.js';
import { VncManager, type VncStatus } from './vncManager.js';

export const VISITOR_IMAGE_MAX_SIDE = 1600;
export const VOICE_MEDIA_PLACEHOLDER = '[客户发送了语音消息]';
export const VIDEO_MEDIA_PLACEHOLDER = '[客户发送了视频/录屏]';
export const FILE_MEDIA_PLACEHOLDER = '[客户发送了文件]';
export const ANTI_SPAM_WINDOW_MS = 60_000;
export const ANTI_SPAM_MAX_REPLIES_IN_WINDOW = 3;
export const ANTI_SPAM_MUTE_DURATION_MS = 10 * 60_000;
export const AUDIO_FETCH_TIMEOUT_MS = 8_000;
export const AUDIO_FETCH_MAX_BYTES = 5 * 1024 * 1024;

export type VisitorBubbleWithMedia = VisitorBubble & {
  audioUrls?: string[];
  speaker?: string;
};

export interface NonTextMediaFallbackDecision {
  action: 'reply' | 'handoff';
  reason: string;
  replyText: string;
  category?: string;
}

/**
 * 针对仅包含语音/视频/文件占位符（无有效文字且无图片）的访客消息进行承接判定：
 * - 连续 ≥2 条语音或 ≥2 条视频/录屏：直接触发转人工，避免静默漏接或死循环
 * - 单条纯语音/纯视频/纯文件：发送礼貌承接引导话术，请客户补充文字或截图
 * - 若消息同时包含真实文字或图片，则返回 null，交由主 AI 流程正常处理
 */
export function evaluateNonTextMediaFallback(
  cleanText: string,
  imageCount: number,
  options?: {
    turnBubbles?: Array<{ text: string; imageUrls?: string[] }>;
    recentUserTexts?: string[];
  },
): NonTextMediaFallbackDecision | null {
  if (imageCount > 0) return null;
  const placeholderRe = /\[客户发送了(?:语音消息|视频\/录屏|文件)\]/g;
  const remainingText = cleanText.replace(placeholderRe, '').trim();
  if (remainingText.length > 0) return null;

  const countInText = (text: string, token: string): number => {
    if (!text) return 0;
    let count = 0;
    let idx = text.indexOf(token);
    while (idx !== -1) {
      count += 1;
      idx = text.indexOf(token, idx + token.length);
    }
    return count;
  };

  const bubbleTexts = options?.turnBubbles?.length
    ? options.turnBubbles.map((b) => b.text)
    : [cleanText];
  let voiceCount = 0;
  let videoCount = 0;
  let fileCount = 0;
  for (const t of bubbleTexts) {
    voiceCount += countInText(t, VOICE_MEDIA_PLACEHOLDER);
    videoCount += countInText(t, VIDEO_MEDIA_PLACEHOLDER);
    fileCount += countInText(t, FILE_MEDIA_PLACEHOLDER);
  }
  if (voiceCount === 0 && videoCount === 0 && fileCount === 0) return null;

  let prevPureVoiceTurns = 0;
  let prevPureVideoTurns = 0;
  for (const prev of (options?.recentUserTexts ?? []).slice(-3)) {
    const prevClean = prev.replace(placeholderRe, '').trim();
    if (prevClean.length > 0) continue;
    if (prev.includes(VOICE_MEDIA_PLACEHOLDER)) prevPureVoiceTurns += 1;
    if (prev.includes(VIDEO_MEDIA_PLACEHOLDER)) prevPureVideoTurns += 1;
  }

  if (voiceCount >= 2 || (voiceCount >= 1 && prevPureVoiceTurns >= 1)) {
    return {
      action: 'handoff',
      reason: '客户连续发送多条语音消息，需人工听取处理',
      replyText: '老师您好，收到您发来的多条语音消息，我这边马上为您转接人工客服听取并协助处理，请稍候~',
      category: '语音消息转接',
    };
  }
  if (videoCount >= 2 || (videoCount >= 1 && prevPureVideoTurns >= 1)) {
    return {
      action: 'handoff',
      reason: '客户连续发送视频/录屏消息，需人工查看处理',
      replyText: '老师您好，收到您发来的视频/录屏，当前暂无法直接解析视频内容，我这边马上为您转接人工客服查看处理，请稍候~',
      category: '视频录屏转接',
    };
  }
  if (voiceCount >= 1) {
    return {
      action: 'reply',
      reason: '客户发送纯语音消息，触发礼貌文字/截图引导',
      replyText: '老师您好，当前暂时无法直接收听语音消息，麻烦您用文字简单说明一下遇到的问题，或者发一张页面截图给我，我马上帮您排查处理~',
    };
  }
  if (videoCount >= 1) {
    return {
      action: 'reply',
      reason: '客户发送纯视频/录屏消息，触发礼貌截图/转人工引导',
      replyText: '老师您好，当前暂时无法直接查看视频/录屏内容，方便的话可以截一张关键报错画面发我，或者用文字简单说明问题；如需人工直接查看录屏，回复“转人工”我马上为您转接~',
    };
  }
  return {
    action: 'reply',
    reason: '客户发送纯文件附件，触发礼貌文字/截图引导',
    replyText: '老师您好，收到您发送的文件，当前暂无法直接解析附件内容，麻烦用文字说明下具体问题或发送页面截图；如需人工直接处理文件，回复“转人工”我马上为您转接~',
  };
}

export interface WorkbenchRpaDeps {
  config: AppConfig;
  orchestrator: ReplyOrchestrator;
  store: SessionStore;
  runtime: RpaRuntimeController;
  selectors?: QiyuWorkbenchSelectors;
  alertNotifier?: AlertNotifier;
  transcribeAudio?: (params: AsrTranscribeParams) => Promise<string | null>;
}

/**
 * 将交接摘要/结构化字段压缩为最多 3 行、适合填入七鱼转接弹窗「转接备注/转接原因」的紧凑备注。
 * 优先调用编排层导出的 `formatCompactHandoffNote`（内置敏感信息脱敏），无结构化字段时安全压缩 `handoffSummary`。
 */
export function buildCompactTransferRemark(input: {
  ticket?: Partial<HandoffTicket>;
  handoffSummary?: string;
  handoffReason?: string;
  urgency?: 'normal' | 'high' | 'urgent';
  customerGoal?: string;
  triedSteps?: string[];
  currentBlocker?: string;
  suggestedNextAction?: string;
}): string {
  const t = input.ticket;
  const hasStructured = Boolean(
    t?.customerGoal ||
      t?.triedSteps?.length ||
      t?.currentBlocker ||
      t?.suggestedNextAction ||
      t?.category ||
      input.customerGoal ||
      input.triedSteps?.length ||
      input.currentBlocker ||
      input.suggestedNextAction,
  );
  if (hasStructured) {
    const ticketForNote: HandoffTicket = {
      category: t?.category,
      customerQuery: t?.customerQuery || input.customerGoal || input.handoffReason || '待核实',
      collectedFacts: t?.collectedFacts,
      imageSummary: t?.imageSummary,
      reason: t?.reason || input.handoffReason || '待人工跟进',
      urgency: t?.urgency ?? input.urgency,
      customerGoal: t?.customerGoal ?? input.customerGoal,
      triedSteps: t?.triedSteps ?? input.triedSteps,
      currentBlocker: t?.currentBlocker ?? input.currentBlocker,
      frustrationSignals: t?.frustrationSignals,
      suggestedNextAction: t?.suggestedNextAction ?? input.suggestedNextAction,
    };
    return formatCompactHandoffNote(ticketForNote).slice(0, 260);
  }
  const lines: string[] = [];
  if (input.handoffSummary?.trim()) {
    const rawLines = input.handoffSummary
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (rawLines.length <= 3) {
      lines.push(...rawLines);
    } else {
      const line1 = rawLines[0];
      const middle = rawLines.slice(1, -1).join(' | ');
      const last = rawLines[rawLines.length - 1];
      lines.push(line1, middle, last);
    }
  } else if (input.handoffReason?.trim()) {
    return formatCompactHandoffNote({
      customerQuery: input.handoffReason.trim(),
      reason: input.handoffReason.trim(),
      urgency: input.urgency,
    }).slice(0, 260);
  }
  return lines
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 3)
    .join('\n')
    .slice(0, 260);
}
/** 去除空白与换行符用于比对 AI 自身发出的消息（防止七鱼折叠换行导致误判为真人回复） */
function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, '');
}

/** 网易七鱼常渲染在右侧气泡区(.msg-right)的系统提示文案，不应被误判为真人客服手动回复 */
export const QIYU_SYSTEM_NOTICE_PATTERN =
  '^(?:' +
  '用户进入|访客进入|客户已进入|访客已离开|用户离开|' +
  '系统关闭|系统自动关闭|系统已自动结束会话|' +
  '会话开始|会话已结束|会话超时关闭|会话已超时|会话即将结束|' +
  '转接成功|接入成功|客服已接入|已转接给.+|已将.+转接给.+|' +
  '.{0,16}(?:长时间未回复|未回复[，,]稍后系统将自动结束|请尽快回复).*|' +
  '客服.{0,20}(?:已接入|手动结束会话|结束了会话|退出了会话|转接给.*)|' +
  '.{1,16}发起了会话|' +
  '当前会话无访客消息.*|' +
  '请对本次服务(?:进行)?评价.*|感谢您的评价.*' +
  ')$';

const QIYU_SYSTEM_NOTICE_RE = new RegExp(QIYU_SYSTEM_NOTICE_PATTERN);

export function isQiyuSystemNotice(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  return compact.length > 0 && QIYU_SYSTEM_NOTICE_RE.test(compact);
}

/** 匹配七鱼聊天顶栏的结束服务/结束会话/清除会话按钮优先级（1=结束服务/会话，2=清除会话，3=title兜底，0=不匹配） */
export function matchQiyuCloseButtonTier(rawText: string, title = ''): number {
  const compact = (rawText || '').trim().replace(/\s+/g, '');
  const t = (title || '').trim();
  if (/^(?:结束服务|结束会话|手动结束会话|关闭会话|endservice|endsession)$/i.test(compact)) return 1;
  if (/^(?:清除会话)$/.test(compact)) return 2;
  if (/结束服务|结束会话|关闭会话|清除会话|end\s*(?:service|session)/i.test(t)) return 3;
  return 0;
}

/** 匹配七鱼点击「结束服务」后弹窗里的确认结束按钮优先级（优先点「结束会话」而非「好的 / 取消」） */
export function matchQiyuCloseConfirmTier(rawText: string): number {
  const compact = (rawText || '').trim().replace(/\s+/g, '');
  if (/^(?:结束会话|直接结束|仍要结束|强制结束|确认结束|确定结束|结束服务|确认结束会话|确定结束会话|确认结束服务|确定结束服务|确认关闭|结束)$/.test(compact)) {
    return 1;
  }
  if (/^(?:确定|确认|ok)$/i.test(compact)) return 2;
  return 0;
}

/** 判定聊天气泡内的 <img> 是否为真实客户/客服发送的图片，排除头像、企微角标、表情、SVG 图标 */
export function isChatContentImageCandidate(info: {
  src: string;
  className?: string;
  inIgnoredContainer?: boolean;
  insideBubble?: boolean;
  renderedWidth: number;
  renderedHeight: number;
  naturalWidth: number;
  naturalHeight: number;
}): boolean {
  const src = (info.src || '').trim();
  if (!src) return false;
  if (info.inIgnoredContainer) return false;
  if (/(?:avatar|emoji|face|icon|badge|logo|channel|wecom|wxwork)/i.test(info.className || '')) return false;
  if (/^data:image\/svg|\.(?:svg|ico)(?:$|[?#])|\/(?:emoji|face|icons?|avatar|badge)\//i.test(src)) return false;
  const rw = info.renderedWidth || 0;
  const rh = info.renderedHeight || 0;
  if (rw > 0 || rh > 0) {
    return rw >= 44 && rh >= 44 && Math.max(rw, rh) >= 60;
  }
  return Boolean(info.insideBubble) && (info.naturalWidth || 0) >= 80 && (info.naturalHeight || 0) >= 80;
}

/**
 * 网易七鱼网页客服工作台 Playwright 自动化控制器（支持多会话轮询 + 并发防串线锁 + 控制台联动）
 */
export class QiyuWorkbenchRpa {
  private context?: BrowserContext;
  private running = false;
  private processingLock = false;
  private waitingForDraft = 0;
  private hasBacklog = false;
  private readonly selectors: QiyuWorkbenchSelectors;
  private attachedChatUrl?: string;
  private attachedChatAt = 0;
  /** 是否曾观察到工作台处于“右侧无打开会话”的空闲态（此时新自动弹出的会话必为新进线客户，绝不当历史基线跳过） */
  private hadNoActiveChat = false;
  private diagnosedOnce = false;

  /** 记录每个会话最后一次由 AI 看到的访客消息指纹，防止重复回复 */
  private readonly debounce = new TurnDebounce();
  private readonly video = new VideoExtractor();
  // 语音发完紧接着补文字/截图时复用已启动的转写，不缓存媒体字节。
  private readonly speech = new Map<string,Promise<string | undefined>>();
  private readonly decisions = new SessionDecisions(4,75_000,8,(id,state)=>{
    this.deps.runtime?.responses?.transition(id,state==='failed'?'retrying':state);
  });
  private readonly previewTimes = new Map<string,{snapshot:string;since:number}>();
  private readonly lastVisitorFingerprint = new Map<string, string>();
  /** 记录每个会话建立基线的时间戳（用于过滤刚进会话前 5 秒七鱼分批加载的历史消息） */
  private readonly sessionBaselineAt = new Map<string, number>();
  /** 记录每个会话最后一次已知的坐席消息数，用于判断真人是否手动发了新消息 */
  private readonly lastStaffMessageCount = new Map<string, number>();
  /** 记录 AI 在每个会话中自己发出去的消息文本集合，避免把 AI 自己的延迟渲染气泡误判为真人接管 */
  private readonly aiSentTexts = new Map<string, Set<string>>();
  /** 60 秒短时防重发幂等锁（sessionId::normalizedText -> sentAt），防止重复点击或重试导致双发 */
  private readonly recentSentReplies = new Map<string, number>();
  /** 单会话/单群防刷屏频率窗口（sessionId -> 最近 60 秒内自动发送时间戳列表） */
  private readonly recentAutoReplyTimestamps = new Map<string, number[]>();
  /** 仅记录实际打开核对过的会话。扫描到另一行变化并不代表已读取。 */
  private readonly sidebarRowSnapshots = new Map<string, {snapshot:string; checkedAt:number; sessionId:string}>();
  private readonly sidebarAttempts = new Map<string, number>();
  /** 记录已成功转接移出当前工作台的会话 ID（避免转接后残留标题屏蔽该客户后续新会话） */
  private readonly transferredSessionIds = new Set<string>();
  /** 缓存每个会话最近一次结构化交接单字段，便于后续手动/自动转接弹窗与告警透传 */
  private readonly lastHandoffTickets = new Map<string, Partial<HandoffTicketInput>>();
  /** 演练模式下暂存每条待确认草稿的上下文元数据，供控制台一键发送后补记多轮上下文 */
  private readonly pendingDraftMeta = new Map<
    string,
    {
      vision?: VisionAnalysis;
      fingerprint: string;
      reopened?: boolean;
      submitted?: boolean;
      carry: boolean;
      rawImageUrls: string[];
      workflowIds?: string[];
      sources?: string[];
      pendingTopics?: PendingTopic[];
      askedSlot?: string;
      progressPatch?: import('../ai/taskProgress.js').TaskProgressPatch;
      collectHandoffId?: string;
      speaker?: string;
    }
  >();
  /** 自动登录冷却与次数控制（防止出现验证码时反复点击） */
  private lastAutoLoginAt = 0;
  private autoLoginAttempts = 0;
  private navigatedToChatAfterLogin = false;
  private lastMissingCredWarnAt = 0;
  private autoLoginPausedWarned = false;
  /** 自动切换「在线」状态冷却与确认标记 */
  private lastOnlineCheckAt = 0;
  private lastStatusPollAt = 0;
  private lastLlmHealthCheckAt = 0;
  private consecutiveLlmFailures = 0;
  private onlineConfirmed = false;
  private readonly initialHeadless: boolean;
  private readonly vncManager: VncManager;
  private readonly alertNotifier: AlertNotifier;
  private readonly transcribeAudio: (params: AsrTranscribeParams) => Promise<string | null>;
  private relaunching = false;
  private vncManualSessionActive = false;

  constructor(private readonly deps: WorkbenchRpaDeps) {
    this.selectors = deps.selectors ?? DEFAULT_QIYU_SELECTORS;
    this.initialHeadless = deps.config?.rpa?.headless ?? true;
    this.transcribeAudio = deps.transcribeAudio ?? transcribeAudioBuffer;
    this.alertNotifier =
      deps.alertNotifier ??
      new AlertNotifier(
        () => this.deps.config?.console?.alertWebhookUrl ?? '',
        () => this.deps.config?.console?.alertCooldownMs ?? 600_000,
      );
    this.vncManager = new VncManager({
      onLog: (level, message) => this.deps.runtime?.addLog(level, message),
      onAutoTimeout: async () => {
        await this.stopVncLoginSession();
      },
    });
  }

  private recordAutoReplyTimestamp(sessionId: string, now = Date.now()): number {
    const cutoff = now - ANTI_SPAM_WINDOW_MS;
    const prev = (this.recentAutoReplyTimestamps.get(sessionId) ?? []).filter((ts) => ts > cutoff);
    prev.push(now);
    this.recentAutoReplyTimestamps.set(sessionId, prev);
    if (this.recentAutoReplyTimestamps.size > 500) {
      for (const [sid, list] of this.recentAutoReplyTimestamps.entries()) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length > 0) this.recentAutoReplyTimestamps.set(sid, fresh);
        else this.recentAutoReplyTimestamps.delete(sid);
      }
    }
    return prev.length;
  }

  private isAntiSpamTriggered(sessionId: string, now = Date.now(), allowance = 0): boolean {
    const list = this.recentAutoReplyTimestamps.get(sessionId);
    if (!list?.length) return false;
    const cutoff = now - ANTI_SPAM_WINDOW_MS;
    const fresh = list.filter((ts) => ts > cutoff);
    if (fresh.length === 0) {
      this.recentAutoReplyTimestamps.delete(sessionId);
      return false;
    }
    this.recentAutoReplyTimestamps.set(sessionId, fresh);
    return fresh.length >= ANTI_SPAM_MAX_REPLIES_IN_WINDOW + allowance;
  }

  private async tryAutoTransfer(page:Page, frame:Frame, id:string, title:string) {
    if (!this.deps.config.rpa.autoTransfer || this.deps.runtime.getMode()!=='auto') return;
    try {
      if (await this.readActiveSessionId(page,frame)!==id) throw Error('当前会话已变化');
      const result=await this.transferSessionToGroup(frame,id,title);
      if (result && !result.ok) throw Error(result.error || '转接未确认');
    } catch {
      this.deps.runtime.setSessionAiStage(id,title,'error','待人工接手，自动转接未确认，请在七鱼核对',true);
      this.deps.runtime.addLog('warn','自动转接未确认，已保留人工待办',id);
    }
  }

  private async sendHandoffNotice(frame:Frame, input:Locator, id:string, message:string, fingerprint:string) {
    try {
      const sent=await this.fillAndOptionallySend(frame,input,id,message,true,false,fingerprint);
      if (sent) await frame.waitForTimeout?.(450);
    } catch {
      this.deps.runtime.addLog('warn','交接提示未确认发送，继续通知人工处理',id);
    }
  }

  private dispatchHandoffTicket(ticket: HandoffTicketInput): void {
    void this.alertNotifier
      .notifyHandoffTicket(ticket)
      .then((sent) => {
        if (sent) {
          this.deps.runtime?.addLog(
            'info',
            `已推送《AI客服预诊断交接单》至客服内部群 [${ticket.visitorName || ticket.sessionId}]`,
            ticket.sessionId,
          );
        }
      })
      .catch((err) => {
        this.deps.runtime?.addLog(
          'warn',
          `推送转人工交接单失败（已忽略不阻塞主流程）: ${err instanceof Error ? err.message : String(err)}`,
          ticket.sessionId,
        );
      });
  }

  async start(): Promise<void> {
    await this.launchBrowserContext(this.deps.config.rpa.headless);

    const startModeLabel: Record<string, string> = {
      auto: '全自动发送',
      dry_run: '仅填草稿（演练）',
      paused: '已暂停监听',
    };
    this.deps.runtime.addLog('info', `已打开工作台地址: ${this.deps.config.rpa.workbenchUrl}`);
    this.deps.runtime.addLog(
      'info',
      `当前模式: ${startModeLabel[this.deps.runtime.getMode()] ?? this.deps.runtime.getMode()}`,
    );

    this.running = true;
    await this.pollLoop();
  }

  private async launchBrowserContext(headless: boolean, display?: string): Promise<void> {
    const { rpa } = this.deps.config;
    const profileDir = path.resolve(process.cwd(), rpa.userDataDir);

    // 清理可能残留的 Chromium 锁文件（热切换无头/有头模式时避免无法复用登录态目录）
    for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      await fs.unlink(path.join(profileDir, lockName)).catch(() => {});
    }

    // 确保持久化配置中的 Chromium 首选语言始终为简体中文（避免旧 profile 残留 en-US 导致七鱼显示英文界面）
    try {
      const prefsPath = path.join(profileDir, 'Default', 'Preferences');
      const rawPrefs = await fs.readFile(prefsPath, 'utf8');
      const prefs = JSON.parse(rawPrefs) as Record<string, unknown>;
      const intl =
        prefs.intl && typeof prefs.intl === 'object' ? (prefs.intl as Record<string, unknown>) : {};
      if (intl.accept_languages !== 'zh-CN,zh' || intl.selected_languages !== 'zh-CN,zh') {
        prefs.intl = {
          ...intl,
          accept_languages: 'zh-CN,zh',
          selected_languages: 'zh-CN,zh',
        };
        await fs.writeFile(prefsPath, JSON.stringify(prefs), 'utf8');
      }
    } catch {
      // 首次启动尚无 Preferences 文件时忽略
    }

    if (display) {
      process.env.DISPLAY = display;
    }

    this.deps.config.rpa.headless = headless;
    this.deps.runtime.addLog(
      'info',
      `正在启动浏览器 (channel=${rpa.browserChannel || 'chromium'}, headless=${headless}, lowMem=${rpa.lowMemory}, profile=${profileDir})...`,
    );

    const args = ['--no-proxy-server', '--lang=zh-CN'];
    if (!headless) {
      args.push('--start-maximized');
      if (process.platform === 'linux') {
        args.push(`--window-size=${rpa.viewportWidth},${rpa.viewportHeight}`, '--window-position=0,0');
      }
    } else {
      args.push(`--window-size=${rpa.viewportWidth},${rpa.viewportHeight}`);
    }
    if (process.platform === 'linux' || rpa.lowMemory) {
      args.push(
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--no-first-run',
        '--mute-audio',
        '--renderer-process-limit=2',
      );
    }

    const launchOptions: Parameters<typeof chromium.launchPersistentContext>[1] = {
      headless,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      extraHTTPHeaders: {
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      viewport: headless ? { width: rpa.viewportWidth, height: rpa.viewportHeight } : null,
      // 强制直连七鱼，不走本机系统代理（避免国内七鱼页面/图片走代理变慢或 ERR_EMPTY_RESPONSE）
      args,
    };
    if (rpa.browserChannel) {
      launchOptions.channel = rpa.browserChannel;
    }

    try {
      this.context = await chromium.launchPersistentContext(profileDir, launchOptions);
    } catch (err) {
      if (rpa.browserChannel) {
        this.deps.runtime.addLog(
          'warn',
          `使用本机浏览器 ${rpa.browserChannel} 启动失败，尝试回退到 Playwright 内置 Chromium...`,
        );
        delete launchOptions.channel;
        this.context = await chromium.launchPersistentContext(profileDir, launchOptions);
      } else {
        throw err;
      }
    }

    // 强制覆盖页面内 navigator.language / navigator.languages 为 zh-CN
    await this.context.addInitScript(() => {
      try {
        Object.defineProperty(navigator, 'language', { get: () => 'zh-CN', configurable: true });
        Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh'], configurable: true });
      } catch {
        // 忽略只读环境异常
      }
    });

    this.deps.runtime.updateBrowserStatus(
      true,
      headless ? '运行中 (无头)' : this.vncManualSessionActive ? '运行中 (远程验证画布)' : '运行中 (有头)',
    );
    const activeContext = this.context;
    activeContext.on('close', () => {
      if (this.running && !this.relaunching && this.context === activeContext) {
        this.deps.runtime.updateBrowserStatus(false, '浏览器实例已关闭或意外断开');
      }
    });

    const firstPage = this.context.pages()[0] ?? (await this.context.newPage());
    let gotoErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await firstPage.goto(rpa.workbenchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        gotoErr = undefined;
        break;
      } catch (err) {
        gotoErr = err;
        this.deps.runtime.addLog(
          'warn',
          `打开工作台失败 (第 ${attempt}/3 次): ${err instanceof Error ? err.message : String(err)}，1.5 秒后自动重试...`,
        );
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (gotoErr) {
      throw gotoErr;
    }
  }

  private async relaunchBrowser(headless: boolean, display?: string): Promise<void> {
    this.relaunching = true;
    try {
      if (this.context) {
        await this.context.close().catch(() => {});
        this.context = undefined;
        await new Promise((r) => setTimeout(r, 400));
      }
      this.attachedChatUrl = undefined;
      this.attachedChatAt = 0;
      this.sidebarAttempts.clear();
      this.sidebarRowSnapshots.clear();
      this.previewTimes.clear();
      this.speech.clear();
      await this.launchBrowserContext(headless, display);
      this.deps.runtime.recordPollHeartbeat();
    } finally {
      this.relaunching = false;
    }
  }

  async stop(): Promise<void> {
    this.decisions.clear();
    this.deps.runtime.responses?.clear();
    this.running = false;
    this.vncManualSessionActive = false;
    this.deps.runtime.updateBrowserStatus(false, '服务正常停止/重启中', { graceful: true });
    if (this.context) {
      await this.context.close();
      this.context = undefined;
    }
    await this.vncManager.stop().catch(() => {});
  }

  private resolveWorkbenchPage(): Page | undefined {
    if (!this.context) return undefined;
    const pages = this.context.pages().filter((p) => !p.isClosed());
    if (pages.length === 0) return undefined;

    // 优先匹配已进入 /chat 的七鱼工作台标签页
    const chatPage = pages.find((p) => {
      try {
        const u = new URL(p.url());
        if (!/^https?:$/i.test(u.protocol)) return false;
        const pn = u.pathname.toLowerCase();
        return pn.includes('/chat') && !pn.includes('/login');
      } catch {
        return false;
      }
    });
    if (chatPage) return chatPage;

    // 其次匹配任意七鱼或 HTTP(S) 页面，跳过 chrome://settings 等浏览器内置页避免卡死巡检
    const qiyuPage = pages.find((p) => {
      try {
        const u = new URL(p.url());
        return /^https?:$/i.test(u.protocol) && /qiyukf\.com/i.test(u.hostname);
      } catch {
        return false;
      }
    });
    if (qiyuPage) return qiyuPage;

    const httpPage = [...pages].reverse().find((p) => {
      try {
        return /^https?:$/i.test(new URL(p.url()).protocol);
      } catch {
        return false;
      }
    });
    return httpPage;
  }

  private async resolveChatFrame(page: Page): Promise<{ frame: Frame; input: Locator } | null> {
    for (const frame of page.frames()) {
      const input = await this.findFirstVisible(frame, this.selectors.replyInput);
      if (input) {
        return { frame, input };
      }
    }
    return null;
  }

  private async pollLoop(): Promise<void> {
    const interval = Math.max(500, this.deps.config.rpa.pollIntervalMs);

    while (this.running) {
      if (this.relaunching || !this.context) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }

      const pages = this.context.pages().filter((p) => !p.isClosed());
      if (pages.length === 0) {
        if (this.relaunching) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        this.deps.runtime.addLog('warn', '检测到浏览器标签页已关闭或异常退出，3 秒后自动重建七鱼工作台页面...');
        await new Promise((r) => setTimeout(r, 3000));
        if (!this.running) break;
        if (this.relaunching || !this.context) continue;
        try {
          const recovered = await this.context.newPage();
          await recovered.goto(this.deps.config.rpa.workbenchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          this.deps.runtime.addLog('info', '已自动重建七鱼工作台标签页');
        } catch (err) {
          this.deps.runtime.addLog('error', `自动重建工作台页面失败: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      const page = this.resolveWorkbenchPage();
      // 1. 独立健康检查：本地 Ollama 每 3 秒探活，云端 API 每 60 秒探活（避免高频请求触发限流）；
      //    云端接口需连续失败 3 次才判定不可用并保护性下线，防止偶发网络抖动误踢坐席
      const isLocalOllama = /127\.0\.0\.1:11434|localhost:11434/i.test(this.deps.config.ai.baseUrl);
      const healthIntervalMs = isLocalOllama ? 3000 : 60_000;
      if (!this.processingLock && (this.lastLlmHealthCheckAt === 0 || Date.now() - this.lastLlmHealthCheckAt >= healthIntervalMs)) {
        this.lastLlmHealthCheckAt = Date.now();
        const llmOk = await this.checkLlmHealth();
        if (llmOk) {
          this.consecutiveLlmFailures = 0;
        } else {
          this.consecutiveLlmFailures += 1;
          const failureThreshold = isLocalOllama ? 1 : 3;
          if (this.consecutiveLlmFailures >= failureThreshold && page) {
            await this.pollAgentStatusReadOnly(page).catch(() => {});
            if (this.deps.runtime.getSnapshot().agentStatus === 'online') {
              this.deps.runtime.addLog(
                'error',
                `大模型接口连续 ${this.consecutiveLlmFailures} 次探测失败，为防止误发兜底话术，正在自动将七鱼坐席切换为下线/挂起...`,
              );
              await this.setAgentOnlineState(false);
            } else if (this.deps.runtime.getDesiredAgentOnline()) {
              this.deps.runtime.setDesiredAgentOnline(false);
            }
          }
        }
      }

      // 2. 独立只读轮询 + 自动登录：即使处于暂停/待命状态，也自动完成登录进入 /chat 并每 5 秒同步坐席状态
      if (page && !this.processingLock) {
        let pn = '';
        try {
          pn = new URL(page.url()).pathname.toLowerCase();
        } catch {
          pn = page.url().toLowerCase();
        }
        const isChat = pn.includes('/chat') && !pn.includes('/login');
        if (isChat && this.vncManualSessionActive) {
          this.vncManualSessionActive = false;
          this.resetAutoLoginCooldown();
        }
        if (!isChat && this.deps.config.rpa.autoLogin && !this.vncManualSessionActive) {
          this.processingLock = true;
          try {
            await this.tryAutoLoginAndEnterChat(page);
          } finally {
            this.processingLock = false;
          }
        }
      }

      if (page && !this.processingLock && Date.now() - this.lastStatusPollAt >= 3000) {
        this.lastStatusPollAt = Date.now();
        await this.pollAgentStatusReadOnly(page).catch(() => {});
      }

      if (this.deps.runtime.getMode() === 'paused') this.decisions.clear();
      this.hasBacklog = false;
      if (this.deps.runtime.getMode() !== 'paused' && !this.processingLock && !this.waitingForDraft) {
        if (page) {
          this.processingLock = true;
          try {
            this.deps.runtime.recordPollHeartbeat();
            await this.scanOnce(page);
          } catch (err) {
            this.deps.runtime.addLog(
              'error',
              `本轮巡检异常: ${err instanceof Error ? err.message : String(err)}`,
            );
          } finally {
            this.processingLock = false;
          }
        }
      }

      await new Promise((r) => setTimeout(r, this.nextPollDelay(interval)));
    }
  }

  /**
   * 检测到停留在登录页且浏览器已自动填好账号密码（或已配置/手动传入账密）时，自动点击「登录」按钮；
   * 若已登录但停留在首页/后台页，自动跳转进入 /chat 在线会话页。
   * 注意：若检测到图形/滑块验证码弹窗，会立即停止点击并提示人工验证。
   */
  private async tryAutoLoginAndEnterChat(
    page: Page,
    options?: {
      force?: boolean;
      username?: string;
      password?: string;
      waitForResult?: boolean;
    },
  ): Promise<{
    ok: boolean;
    status: 'already_chat' | 'submitted' | 'navigated' | 'captcha' | 'missing_credentials' | 'cooldown' | 'error';
    detail: string;
    captchaBlocked?: boolean;
  }> {
    const force = Boolean(options?.force);
    const waitForResult = Boolean(options?.waitForResult);
    const url = page.url();
    const now = Date.now();
    const isLoginUrl = isQiyuLoginUrl(url);

    if (isQiyuChatUrl(url) && !isLoginUrl) {
      return { ok: true, status: 'already_chat', detail: '已在七鱼在线会话页' };
    }

    // 跨所有 frame 查找登录表单（兼容网易七鱼旧版 u-btn <a>/<div> 按钮以及 iframe 登录框）
    let targetFrame: Frame | null = null;
    let pwdInput: Locator | null = null;
    for (const f of page.frames()) {
      const p = f.locator('input[type="password"]').first();
      if ((await p.count().catch(() => 0)) > 0 && (await p.isVisible().catch(() => false))) {
        targetFrame = f;
        pwdInput = p;
        break;
      }
    }

    if (isLoginUrl || (targetFrame && pwdInput)) {
      if (!force) {
        if (this.autoLoginAttempts >= 3) {
          if (!this.autoLoginPausedWarned) {
            this.autoLoginPausedWarned = true;
            this.deps.runtime.addLog(
              'warn',
              '七鱼自动登录连续 3 次未成功已暂停重试；请点击「登录七鱼」查看当前登录画面或重新输入账号密码',
            );
          }
          return {
            ok: false,
            status: 'cooldown',
            detail: '自动登录连续 3 次未成功已暂停，请点击「登录七鱼」重新登录或查看登录画面',
          };
        }
        if (now - this.lastAutoLoginAt < 12000) {
          return { ok: false, status: 'cooldown', detail: '自动登录冷却中，稍后重试' };
        }
      }

      const workFrame = targetFrame ?? page.mainFrame();

      // 跨主文档和登录 iframe 检查是否正弹出验证码/滑块验证，不干扰人工操作
      const readLoginPageText = async (): Promise<string> => {
        const parts: string[] = [];
        for (const f of [workFrame, page.mainFrame()]) {
          const txt = await f
            .evaluate(() => (document.body?.innerText || '').slice(0, 1500))
            .catch(() => '');
          if (txt && !parts.includes(txt)) parts.push(txt);
        }
        return parts.join('\n');
      };

      const preText = await readLoginPageText();
      if (detectLoginCaptchaText(preText)) {
        this.lastAutoLoginAt = now;
        const msg = '登录页出现图形/滑块或短信安全验证，请查看登录画面或通过 VNC 人工完成验证';
        this.deps.runtime.updateQiyuLoginStatus(false, msg, true);
        this.deps.runtime.addLog('warn', msg);
        return { ok: false, status: 'captcha', detail: msg, captchaBlocked: true };
      }

      // 给浏览器自动填充账号密码留 1.2 秒时间（仅首轮自动尝试且未手动传入账密时）
      if (!force && this.autoLoginAttempts === 0 && !options?.username && !options?.password) {
        await page.waitForTimeout(1200);
      }

      // 定位可见的账号输入框（避开隐藏 input 或搜索框）
      let userInput: Locator | null = null;
      const userCandidates = workFrame.locator(
        'input[type="text"], input[type="email"], input[type="tel"], input:not([type])',
      );
      const userCount = await userCandidates.count().catch(() => 0);
      for (let i = 0; i < Math.min(userCount, 12); i += 1) {
        const cand = userCandidates.nth(i);
        const visible = await cand.isVisible().catch(() => false);
        if (!visible) continue;
        const disabled = await cand.isDisabled().catch(() => false);
        if (disabled) continue;
        userInput = cand;
        const meta = await cand
          .evaluate((el) => {
            const inp = el as HTMLInputElement;
            return `${inp.name || ''} ${inp.id || ''} ${inp.placeholder || ''}`.toLowerCase();
          })
          .catch(() => '');
        if (/account|user|phone|mobile|email|login|账号|手机|邮箱|用户/.test(meta)) {
          break;
        }
      }

      // 优先使用本次手动传入的账密；其次使用配置中的账密填补空框
      const explicitUser = (options?.username ?? '').trim();
      const explicitPwd = options?.password ?? '';
      const cfgUser = this.deps.config.rpa.loginUsername;
      const cfgPwd = this.deps.config.rpa.loginPassword;

      if (pwdInput) {
        if (explicitUser && userInput) {
          await userInput.fill(explicitUser).catch(() => {});
        } else if (cfgUser && userInput) {
          const curU = await userInput.inputValue().catch(() => '');
          if (!curU.trim()) {
            await userInput.fill(cfgUser).catch(() => {});
          }
        }

        if (explicitPwd) {
          await pwdInput.fill(explicitPwd).catch(() => {});
          await page.waitForTimeout(250);
        } else if (cfgPwd) {
          const curP = await pwdInput.inputValue().catch(() => '');
          if (!curP) {
            await pwdInput.fill(cfgPwd).catch(() => {});
            await page.waitForTimeout(250);
          }
        }
      }

      // 检查账号密码是否为空：若为空且未配置账密，绝不空点 3 次锁死，直接给出明确提示！
      const currentPwd = pwdInput ? await pwdInput.inputValue().catch(() => '') : '';
      const currentUser = userInput ? await userInput.inputValue().catch(() => '') : '';
      if (pwdInput && (!currentPwd || (userInput && !currentUser.trim()))) {
        const missingFields =
          userInput && !currentUser.trim() && !currentPwd
            ? '账号和密码'
            : !currentPwd
              ? '密码'
              : '账号';
        const msg = `停留在七鱼登录页：${missingFields}为空（无头模式不会自动填密码，请点击「登录七鱼」输入账密或配置 RPA_LOGIN_USERNAME/RPA_LOGIN_PASSWORD）`;
        this.deps.runtime.updateQiyuLoginStatus(false, msg, false);
        if (force || now - this.lastMissingCredWarnAt >= 60_000) {
          this.lastMissingCredWarnAt = now;
          this.deps.runtime.addLog('warn', msg);
        }
        return { ok: false, status: 'missing_credentials', detail: msg };
      }

      // 若页面存在未勾选的用户协议/隐私政策复选框，自动勾选
      await workFrame
        .evaluate(() => {
          const boxes = Array.from(document.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
          for (const box of boxes) {
            if (box.checked || box.disabled) continue;
            const labelText = (box.closest('label')?.innerText || box.parentElement?.innerText || '').trim();
            if (/同意|协议|隐私|条款|agree|terms|privacy/i.test(labelText)) {
              box.click();
            }
          }
        })
        .catch(() => {});

      // 兼容 <button> / <a> / <div> / <input type="submit"> 以及中英文“登录/立即登录/Sign in/Login”按钮
      const btnBox = await workFrame
        .evaluate(() => {
          const candidates = Array.from(
            document.querySelectorAll('button, a, div, span, input[type="submit"], input[type="button"]'),
          );
          let best: { x: number; y: number; area: number; tag: string; label: string } | null = null;
          for (const el of candidates) {
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
            const r = el.getBoundingClientRect();
            if (r.width < 60 || r.height < 26 || r.width > 540 || r.height > 84) continue;
            const rawText =
              el.tagName === 'INPUT'
                ? (el as HTMLInputElement).value
                : ((el as HTMLElement).innerText || el.textContent || '');
            const compact = rawText.replace(/\s+/g, '');
            const lower = compact.toLowerCase();
            const matched =
              compact === '登录' ||
              compact === '立即登录' ||
              compact === '账号登录' ||
              compact === '登錄' ||
              lower === 'login' ||
              lower === 'signin';
            if (!matched) continue;
            const area = r.width * r.height;
            if (!best || area < best.area) {
              best = {
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
                area,
                tag: el.tagName.toLowerCase(),
                label: compact,
              };
            }
          }
          return best;
        })
        .catch(() => null);

      this.lastAutoLoginAt = Date.now();
      this.autoLoginAttempts += 1;

      if (btnBox) {
        let clickX = btnBox.x;
        let clickY = btnBox.y;
        let clicked = false;
        if (workFrame !== page.mainFrame()) {
          const frameEl = await workFrame.frameElement().catch(() => null);
          const frameBox = frameEl ? await frameEl.boundingBox().catch(() => null) : null;
          if (frameBox) {
            clickX = Math.round(frameBox.x + btnBox.x);
            clickY = Math.round(frameBox.y + btnBox.y);
            await page.mouse.click(clickX, clickY);
            clicked = true;
          } else {
            // iframe 偏移获取失败时直接在 frame 内触发元素点击
            clicked = await workFrame
              .evaluate(({ x, y }: { x: number; y: number }) => {
                const target = document.elementFromPoint(x, y) as HTMLElement | null;
                if (target) {
                  target.click();
                  return true;
                }
                return false;
              }, { x: btnBox.x, y: btnBox.y })
              .catch(() => false);
          }
        } else {
          await page.mouse.click(clickX, clickY);
          clicked = true;
        }
        if (clicked) {
          this.deps.runtime.addLog(
            'info',
            `检测到七鱼登录页，已点击「${btnBox.label}」按钮 (<${btnBox.tag}>, 第 ${this.autoLoginAttempts} 次)`,
          );
        }
      } else if (pwdInput) {
        // 兜底：聚焦密码框直接回车提交
        await pwdInput.press('Enter').catch(() => {});
        this.deps.runtime.addLog(
          'info',
          `检测到七鱼登录页，已通过回车提交登录（第 ${this.autoLoginAttempts} 次）`,
        );
      } else {
        const msg = '当前停留在七鱼登录页，但未找到密码输入框或登录按钮（可能为扫码登录页，请点「登录七鱼」查看画面）';
        this.deps.runtime.updateQiyuLoginStatus(false, msg, false);
        this.deps.runtime.addLog('warn', msg);
        return { ok: false, status: 'error', detail: msg };
      }

      if (!waitForResult) {
        return { ok: true, status: 'submitted', detail: '已提交七鱼登录，等待页面跳转' };
      }

      // 手动登录或点「上线」触发时，等待最多 7.5 秒确认跳转结果与页面错误提示
      for (let i = 0; i < 15; i += 1) {
        await page.waitForTimeout(500);
        const curUrl = page.url();
        if (isQiyuChatUrl(curUrl) && !isQiyuLoginUrl(curUrl)) {
          this.deps.runtime.updateQiyuLoginStatus(true, '已登录七鱼会话页', false);
          this.resetAutoLoginCooldown();
          return { ok: true, status: 'navigated', detail: '已登录并进入七鱼在线会话页' };
        }
        if (curUrl.includes('qiyukf.com') && !isQiyuLoginUrl(curUrl)) {
          try {
            const origin = new URL(curUrl).origin;
            const chatUrl = `${origin}/chat/`;
            this.deps.runtime.addLog('info', `登录成功，正在自动进入在线会话页: ${chatUrl}`);
            await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
            if (isQiyuChatUrl(page.url()) && !isQiyuLoginUrl(page.url())) {
              this.deps.runtime.updateQiyuLoginStatus(true, '已登录七鱼会话页', false);
              this.resetAutoLoginCooldown();
              return { ok: true, status: 'navigated', detail: '已登录并进入七鱼在线会话页' };
            }
          } catch {
            // 继续检查
          }
        }
      }

      const afterText = await readLoginPageText();
      if (detectLoginCaptchaText(afterText)) {
        const msg = '提交登录后触发图形/滑块或短信安全验证，请查看登录画面或通过 VNC 人工验证';
        this.deps.runtime.updateQiyuLoginStatus(false, msg, true);
        this.deps.runtime.addLog('warn', msg);
        return { ok: false, status: 'captcha', detail: msg, captchaBlocked: true };
      }

      const pageErr = extractLoginErrorText(afterText);
      const errDetail = pageErr
        ? `登录未通过：${pageErr}`
        : '已提交登录但仍停留在登录页（可能触发验证码、需切换账号密码页签或账密有误，请点击「刷新画面」查看）';
      this.deps.runtime.updateQiyuLoginStatus(false, errDetail, false);
      this.deps.runtime.addLog('warn', errDetail);
      return { ok: false, status: 'error', detail: errDetail };
    }

    // 已登录但当前页不是 /chat（例如停留在七鱼管理后台首页），尝试自动进入 /chat
    if (url.includes('qiyukf.com') && (!this.navigatedToChatAfterLogin || force)) {
      this.navigatedToChatAfterLogin = true;
      try {
        const origin = new URL(url).origin;
        const chatUrl = `${origin}/chat/`;
        this.deps.runtime.addLog('info', `检测到已完成登录，正在自动进入在线会话页: ${chatUrl}`);
        await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
        if (isQiyuChatUrl(page.url()) && !isQiyuLoginUrl(page.url())) {
          this.deps.runtime.updateQiyuLoginStatus(true, '已登录七鱼会话页', false);
          this.resetAutoLoginCooldown();
          return { ok: true, status: 'navigated', detail: '已自动跳转进入七鱼会话页' };
        }
      } catch {
        // 忽略跳转异常，等待下次巡检
      }
    }

    return { ok: false, status: 'error', detail: `当前不在七鱼会话页 (${url})` };
  }

  /**
   * 供 Web 控制台「启动 AI 服务」按钮调用：
   * 检测本地 Ollama 是否运行；未运行时以独立后台进程启动 `ollama serve`，
   * 等待就绪后自动预热 bge-m3 向量索引并刷新状态。
   */
  async startLocalLlmService(): Promise<{ ok: boolean; message: string }> {
    const alreadyOk = await this.checkLlmHealth();
    if (alreadyOk) {
      return { ok: true, message: 'AI 模型服务已在运行中' };
    }

    const base = this.deps.config.ai.baseUrl;
    const isLocalOllama = /127\.0\.0\.1:11434|localhost:11434/i.test(base);
    if (!isLocalOllama) {
      return { ok: false, message: '当前为云端模型配置，无需本地启动 Ollama' };
    }

    const localAppData = process.env.LOCALAPPDATA || '';
    const ollamaExe = process.env.OLLAMA_EXE || (localAppData
      ? path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe')
      : 'ollama');

    try {
      this.deps.runtime.addLog('info', `正在从控制台手动启动本地 Ollama 服务 (${ollamaExe})...`);
      const child = spawn(ollamaExe, ['serve'], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          OLLAMA_MODELS: process.env.OLLAMA_MODELS || 'D:\\ollama-models',
        },
      });
      await new Promise<void>((resolve,reject)=>{
        child.once('error',reject);
        child.once('spawn',resolve);
      });
      child.unref();
    } catch (err) {
      const msg = `启动 Ollama 失败: ${err instanceof Error ? err.message : String(err)}`;
      this.deps.runtime.addLog('error', msg);
      return { ok: false, message: msg };
    }

    // 轮询等待 Ollama 就绪（最多 10 秒）
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 800));
      if (await this.checkLlmHealth()) {
        this.deps.runtime.addLog('info', '本地 Ollama 服务已启动就绪，正在同步预热语义向量索引...');
        void this.deps.runtime.warmUpVectorIndex();
        return { ok: true, message: 'AI 模型服务启动成功，现在可以点击「一键上线」' };
      }
    }

    return { ok: false, message: '已发送启动指令但服务仍在初始化中，请 5 秒后查看状态' };
  }

  /**
   * 探测大模型服务（本地 Ollama 或云端 OpenAI 兼容接口）是否已启动且可用。
   */
  private async checkLlmHealth(): Promise<boolean> {
    if (this.deps.config.ai.mode === 'echo') {
      this.deps.runtime.updateLlmStatus(true, '测试回显模式 (echo)');
      return true;
    }

    const base = this.deps.config.ai.baseUrl.replace(/\/+$/, '');
    const model = this.deps.config.ai.model;
    const isLocalOllama = /127\.0\.0\.1:11434|localhost:11434/i.test(base);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), isLocalOllama ? 3000 : 8000);

    try {
      if (isLocalOllama) {
        const root = base.replace(/\/v1$/i, '');
        const res = await fetch(`${root}/api/tags`, { signal: controller.signal });
        if (!res.ok) {
          this.deps.runtime.updateLlmStatus(false, `Ollama HTTP ${res.status}`);
          return false;
        }
        const data = (await res.json()) as { models?: Array<{ name?: string }> };
        const names = (data.models ?? []).map((m) => m.name || '');
        const hasModel = names.some((n) => n === model || n.startsWith(`${model}:`));
        if (!hasModel) {
          this.deps.runtime.updateLlmStatus(false, `Ollama 已启动但缺少模型 ${model}`);
          return false;
        }
        this.deps.runtime.updateLlmStatus(true, `已启动 (${model})`);
        return true;
      }

      // 云端 OpenAI 兼容 API：检查 /models 可达性（部分云厂商不支持 /models 或对高频探测返回 401/404/429，只要服务端 < 500 即视为可达）
      const res = await fetch(`${base}/models`, {
        headers: this.deps.config.ai.apiKey ? { Authorization: `Bearer ${this.deps.config.ai.apiKey}` } : {},
        signal: controller.signal,
      });
      if (res.status < 500) {
        this.deps.runtime.updateLlmStatus(true, `云端接口可用 (${model})`);
        return true;
      }
      this.deps.runtime.updateLlmStatus(false, `云端服务异常 HTTP ${res.status}`);
      return false;
    } catch {
      this.deps.runtime.updateLlmStatus(false, isLocalOllama ? 'Ollama 未启动 (11434 不可达)' : '模型接口连接失败');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 独立只读轮询：每 5 秒检测七鱼页面顶部栏当前真实坐席状态并同步到控制台（不点击页面，不干扰人工操作）。
   */
  private async pollAgentStatusReadOnly(page: Page): Promise<void> {
    let pathname = '';
    try {
      pathname = new URL(page.url()).pathname.toLowerCase();
    } catch {
      pathname = page.url().toLowerCase();
    }

    if (pathname.includes('/login')) {
      this.deps.runtime.noteQiyuLoginPage();
      this.deps.runtime.updateAgentStatus('offline', '未登录(登录页)');
      return;
    }
    if (!pathname.includes('/chat')) {
      this.deps.runtime.updateAgentStatus('unknown', '不在会话页');
      return;
    }
    this.deps.runtime.updateQiyuLoginStatus(true,'已登录七鱼会话页');

    const detected = await page
      .mainFrame()
      .evaluate(() => {
        const allWords = [
          '在线', '空闲', '挂起', '离线', '小休', '忙碌', '离开', '隐身',
          'Online', 'Idle', 'Hang up', 'Offline', 'Busy', 'Away', 'Break',
        ];
        const nodes = Array.from(document.querySelectorAll('div, span, button, a, li'));
        let best: { text: string; area: number } | null = null;
        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.top > 100 || r.width > 180 || r.height > 56) {
            continue;
          }
          const t = ((el as HTMLElement).innerText || '').trim();
          if (!t || t.length > 16) continue;
          if (!allWords.some((w) => t === w || t.startsWith(w))) continue;
          const area = r.width * r.height;
          if (!best || area < best.area) {
            best = { text: t, area };
          }
        }
        return best?.text ?? '';
      })
      .catch(() => '');

    if (!detected) {
      this.deps.runtime.updateAgentStatus('unknown', '未检测到状态');
      return;
    }

    const isOnline = /^(在线|空闲|Online|Idle)$/i.test(detected);
    this.deps.runtime.updateAgentStatus(isOnline ? 'online' : 'offline', detected);
  }

  /**
   * 进入 /chat 工作台后，自动检测左上角/顶部栏客服状态；
   * 若当前为「离线 / 小休 / 忙碌 / 挂起」，自动展开下拉菜单并切换为「在线」。
   */
  private async ensureOnlineStatus(page: Page): Promise<void> {
    const now = Date.now();
    // 已确认在线后每 6 秒快速复查一次；未确认/刚重新登录时每 3 秒检测一次
    const cooldown = this.onlineConfirmed ? 6000 : 3000;
    if (now - this.lastOnlineCheckAt < cooldown) {
      return;
    }
    this.lastOnlineCheckAt = now;

    const frame = page.mainFrame();
    const statusInfo = await frame
      .evaluate(() => {
        const offlineWords = ['离线', '小休', '忙碌', '挂起', '离开', '隐身'];
        const nodes = Array.from(document.querySelectorAll('div, span, button, a, li'));

        let onlineFound = false;
        let offlineTarget: { text: string; x: number; y: number; area: number } | null = null;

        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          // 坐席状态开关位于工作台顶部导航栏（如右上角「挂起 v」「离线 v」「在线 v」），不限制左右位置
          if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.top > 100) continue;
          if (r.width > 180 || r.height > 56) continue;

          const text = ((el as HTMLElement).innerText || '').trim();
          if (!text || text.length > 10) continue;

          if (text === '在线' || text === '空闲') {
            onlineFound = true;
          }
          if (offlineWords.some((w) => text === w || text.startsWith(w))) {
            // 优先选最内层、面积最小的可见节点
            if (!offlineTarget || r.width * r.height < offlineTarget.area) {
              offlineTarget = {
                text,
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
                area: r.width * r.height,
              };
            }
          }
        }

        return { onlineFound, offlineTarget };
      })
      .catch(() => ({ onlineFound: false, offlineTarget: null }));

    if (statusInfo.onlineFound && !statusInfo.offlineTarget) {
      this.deps.runtime.updateAgentStatus('online', '在线');
      if (!this.onlineConfirmed) {
        this.onlineConfirmed = true;
        this.deps.runtime.addLog('info', '当前坐席状态已为「在线」，开始监听新会话');
      }
      return;
    }

    if (!statusInfo.offlineTarget) {
      return;
    }
    this.deps.runtime.updateAgentStatus('offline', statusInfo.offlineTarget.text);

    try {
      this.onlineConfirmed = false;
      const anchor = { x: statusInfo.offlineTarget.x, y: statusInfo.offlineTarget.y };

      const findOnlineOption = async () =>
        frame
          .evaluate((pos: { x: number; y: number }) => {
            const nodes = Array.from(document.querySelectorAll('div, span, li, a, p, button'));
            let best: { x: number; y: number; area: number; tag: string; cls: string } | null = null;
            for (const el of nodes) {
              const style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.width > 200 || r.height > 56) continue;
              if (r.top < pos.y + 6 || r.top > pos.y + 220) continue;
              if (Math.abs(r.left + r.width / 2 - pos.x) > 140) continue;
              const text = ((el as HTMLElement).innerText || '').replace(/\s+/g, '');
              if (text !== '在线') continue;
              const area = r.width * r.height;
              if (!best || area < best.area) {
                best = {
                  x: Math.round(r.left + r.width / 2),
                  y: Math.round(r.top + r.height / 2),
                  area,
                  tag: el.tagName.toLowerCase(),
                  cls: String(el.className || '').slice(0, 60),
                };
              }
            }
            return best;
          }, anchor)
          .catch(() => null);

      // 1. 先悬停打开（兼容七鱼 hover 触发的状态菜单，避免先 hover 打开再 click 又把菜单点关了）
      await page.mouse.move(anchor.x, anchor.y);
      await page.waitForTimeout(450);
      let onlineBox = await findOnlineOption();

      // 2. 如果悬停没弹出，再点击一次打开菜单
      if (!onlineBox) {
        await page.mouse.click(anchor.x, anchor.y);
        await page.waitForTimeout(450);
        onlineBox = await findOnlineOption();
      }

      if (!onlineBox) {
        await page.keyboard.press('Escape').catch(() => {});
        this.deps.runtime.addLog(
          'warn',
          `展开状态「${statusInfo.offlineTarget.text}」后未找到可见的「在线」菜单项`,
        );
        return;
      }

      // 3. 平滑移动鼠标到「在线」项再点击（防止 hover 菜单中途收起）
      await page.mouse.move(onlineBox.x, onlineBox.y, { steps: 6 });
      await page.waitForTimeout(150);
      await page.mouse.click(onlineBox.x, onlineBox.y);
      await page.waitForTimeout(700);

      // 4. 校验顶部栏是否真的切成了「在线」
      const verifiedOnline = await frame
        .evaluate(() => {
          const nodes = Array.from(document.querySelectorAll('div, span, button, a, li'));
          for (const el of nodes) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.top > 100 || r.width > 180) continue;
            const text = ((el as HTMLElement).innerText || '').trim();
            if (text === '在线' || text === '空闲') return true;
          }
          return false;
        })
        .catch(() => false);

      if (verifiedOnline) {
        this.onlineConfirmed = true;
        this.deps.runtime.updateAgentStatus('online', '在线');
        this.deps.runtime.addLog(
          'info',
          `检测到坐席处于「${statusInfo.offlineTarget.text}」状态，已成功切换为「在线」模式`,
        );
      } else {
        this.deps.runtime.addLog(
          'warn',
          `已点击「在线」(${onlineBox.tag}.${onlineBox.cls} @ ${onlineBox.x},${onlineBox.y})，但顶部状态尚未变更为「在线」，稍后自动重试`,
        );
      }
    } catch (err) {
      this.deps.runtime.addLog(
        'warn',
        `自动切换「在线」状态失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async runDomDiagnostic(page: Page, frame: Frame): Promise<void> {
    if (this.diagnosedOnce) return;
    this.diagnosedOnce = true;

    const counts = {
      isMainFrame: frame === page.mainFrame(),
      sessionItems: await this.countFirstMatch(frame, this.selectors.sessionItems),
      visitorMessages: await this.countFirstMatch(frame, this.selectors.visitorMessages),
      staffMessages: await this.countFirstMatch(frame, this.selectors.staffMessages),
      replyInput: await this.countFirstMatch(frame, this.selectors.replyInput),
      sendButton: await this.countFirstMatch(frame, this.selectors.sendButton),
    };

    this.deps.runtime.addLog('info', `工作台 DOM 匹配诊断: ${JSON.stringify(counts)}`);
  }

  private async scanOnce(page: Page): Promise<void> {
    const url = page.url();
    let pathname = '';
    try {
      pathname = new URL(url).pathname.toLowerCase();
    } catch {
      pathname = url.toLowerCase();
    }

    const isLoginPage = pathname.includes('/login');
    const isChatPage = !isLoginPage && pathname.includes('/chat');

    if (!isChatPage) {
      this.decisions.clear();
      this.deps.runtime.responses?.clear();
      // 离开 /chat（如退出登录）时立即重置在线状态与绑定标记，重新登录后无需等待冷却直接切在线
      this.attachedChatUrl = undefined;
      this.onlineConfirmed = false;
      this.lastOnlineCheckAt = 0;
      this.deps.runtime.updateQiyuLoginStatus(
        false,
        isLoginPage ? '停留在七鱼登录页（已掉线或未登录）' : `不在会话页 (${pathname || '/'})`,
        false,
      );
      if (this.deps.config.rpa.autoLogin) {
        await this.tryAutoLoginAndEnterChat(page);
      }
      return;
    }

    // 成功进入 /chat 后重置登录重试计数并标记七鱼登录健康
    this.deps.runtime.updateQiyuLoginStatus(true, '已登录七鱼会话页', false);
    this.autoLoginAttempts = 0;
    this.lastAutoLoginAt = 0;
    this.navigatedToChatAfterLogin = false;

    let chatPageBase = url;
    try {
      const parsed = new URL(url);
      chatPageBase = `${parsed.origin}${parsed.pathname}`;
    } catch {
      // ignore invalid url
    }

    if (this.attachedChatUrl !== chatPageBase) {
      this.decisions.clear();
      this.deps.runtime.responses?.clear();
      this.attachedChatUrl = chatPageBase;
      this.attachedChatAt = Date.now();
      this.hadNoActiveChat = false;
      this.sidebarAttempts.clear();
      this.sidebarRowSnapshots.clear();
      this.onlineConfirmed = false;
      this.lastOnlineCheckAt = 0;
      this.deps.runtime.addLog('info', `已绑定在线会话页: ${chatPageBase}`);
    }

    if (this.deps.runtime.getDesiredAgentOnline() && this.deps.runtime.isLlmAlive()) {
      await this.ensureOnlineStatus(page);
    }

    const chat = await this.resolveChatFrame(page);
    // 以读取气泡之前的侧栏为准，避免把读取期间刚到的预览也标成已处理。
    const sidebarFrame = chat?.frame ?? page.mainFrame();
    const sidebar = await this.scanSidebar(page, sidebarFrame);
    this.deps.runtime.reconcileActiveQiyuSessions(sidebar.activeHeaderCount, sidebar.rows.map(row => row.title));
    const observedAt = Date.now();
    const keys = new Set<string>();
    for (const row of sidebar.rows) {
      keys.add(row.key);
      const prev = this.sidebarRowSnapshots.get(row.key);
      if (prev?.snapshot === row.snapshot) continue;
      if (this.previewTimes.get(row.key)?.snapshot !== row.snapshot) {
        this.previewTimes.set(row.key,{snapshot:row.snapshot,since:observedAt});
      }
    }
    for (const [key,preview] of this.previewTimes) {
      if (!keys.has(key) && (sidebar.activeHeaderCount===sidebar.rows.length || observedAt-preview.since>60000)) {
        this.previewTimes.delete(key);
      }
    }
    let inspected = false;
    if (chat) {
      const { frame, input: inputLocator } = chat;
      await this.runDomDiagnostic(page, frame);

      // 防抖按会话独立计时。客户连发期间仍可读取其他会话，到期后再回到原会话。
      const handledCurrent = await this.processActiveSession(page, frame, inputLocator, false, sidebar.rows);
      inspected = handledCurrent !== undefined;
      if (handledCurrent) {
        const activeId = await this.readActiveSessionId(page, frame);
        if (this.deps.runtime.getSessionDetail(activeId)?.aiStage !== 'debouncing') {
          this.hasBacklog = sidebar.rows.length > 1;
          return;
        }
      }
    }

    // 2. 当前无打开会话（例如刚转接完右侧聊天区为空）或当前会话无事可做时，巡检左侧会话列表
    const noActiveChat = !chat;
    if (noActiveChat) {
      this.hadNoActiveChat = true;
    }
    const switchedFromUnread = await this.clickNextUnreadSession(page, sidebarFrame, noActiveChat, sidebar, inspected);
    if (switchedFromUnread) {
      // 点击左侧新会话后，重新等待右侧聊天输入框渲染出来（空窗期切入时尤为关键）
      let freshChat = await this.resolveChatFrame(page);
      for (let i = 0; i < 10 && !freshChat; i += 1) {
        await page.waitForTimeout(200);
        freshChat = await this.resolveChatFrame(page);
      }
      if (freshChat && await this.readActiveSessionId(page, freshChat.frame) === switchedFromUnread.opened) {
        await this.runDomDiagnostic(page, freshChat.frame);
        const handled = await this.processActiveSession(page, freshChat.frame, freshChat.input, true, sidebar.rows, switchedFromUnread.row);
        const {row, opened} = switchedFromUnread;
        if (handled !== undefined && await this.readActiveSessionId(page, freshChat.frame) === opened) {
          this.sidebarRowSnapshots.set(row.key, {snapshot:row.snapshot, checkedAt:Date.now(), sessionId:opened});
          this.previewTimes.delete(row.key);
        }
      }
    }
  }

  private nextPollDelay(interval: number) {
    if (this.deps.runtime.getMode() === 'paused' || this.waitingForDraft) return interval;
    if (this.hasBacklog) return Math.min(interval, 55);
    if (this.decisions.hasActive() || this.debounce.hasPending()) return Math.min(interval, 150);
    return interval;
  }

  private canApplyDecision(sessionId: string, decisionKey: string, fingerprint: string): boolean {
    const mode = this.deps.runtime.getMode();
    return mode !== 'paused' && decisionKey === mode + ':' + fingerprint
      && this.deps.runtime.getSessionDetail(sessionId)?.status === 'ai'
      && !this.deps.store.isHumanTakeover(sessionId) && !this.deps.store.isSessionMuted?.(sessionId);
  }

  /** undefined 表示尚未读到本轮气泡，不能消费未读预览。 */
  private async processActiveSession(
    page: Page,
    frame: Frame,
    inputLocator: Locator,
    switchedFromUnread: boolean,
    rows: SidebarRow[] = [],
    openedRow?: SidebarRow,
  ): Promise<boolean | undefined> {
    const sessionId = await this.readActiveSessionId(page, frame);
    if (!sessionId || sessionId === 'active-session') return;
    if (!sessionId.startsWith('session-') && rows.filter(row => row.title === sessionId).length > 1) return;
    const sessionTitle = await this.readActiveSessionTitle(frame, sessionId);

    if (await this.hasTransferNotice(frame, sessionId)) {
      this.archiveExternalTransferredSession(sessionId, sessionTitle);
      return;
    }

    // 读取当前会话的访客消息（含文本和图片截图）与真实客服消息（自动过滤七鱼系统提示）
    const visitorMsgs = await this.readVisitorMessages(frame);
    // 归档后的旧气泡不能重新触发推理。先取归档时的末条消息，再同步新气泡。
    const archived = this.deps.runtime.getSessionDetail(sessionId);
    if (archived?.status === 'resolved') {
      this.decisions.cancel(sessionId);
      this.debounce.clear(sessionId);
      this.pendingDraftMeta.delete(sessionId);
      const previousVisitor = archived.messages.filter(m => m.role === 'visitor').at(-1);
      const latest = visitorMsgs.at(-1);
      if (!latest || await this.readActiveSessionId(page, frame) !== sessionId) return;
      const current = visitorTurn(visitorMsgs).fingerprint;
      const baseline = this.lastVisitorFingerprint.get(sessionId);
      const newTurn = previousVisitor?.messageId && latest.messageId
        ? !archived.messages.some(m => m.role === 'visitor' && m.messageId === latest.messageId)
        : !!baseline && baseline !== current;
      if (!newTurn || !await this.isLastMessageFromVisitor(frame)) {
        this.lastVisitorFingerprint.set(sessionId, current);
        return false;
      }
      this.deps.runtime.upsertSession(sessionId, { status: 'ai' });
    }
    // 会话记录按页面气泡顺序同步；AI 合并的本轮文本和借用的上一轮截图只用于推理。
    const synced = await this.syncSessionTimelineFromDom(frame, sessionId, sessionTitle);
    if (synced === 'switched' || visitorMsgs.length === 0) return;

    const staffMsgs = (await this.readMessageTexts(frame, this.selectors.staffMessages)).filter(
      (txt) => !isQiyuSystemNotice(txt),
    );
    const latestMsg = visitorMsgs[visitorMsgs.length - 1];
    const turn = visitorTurn(visitorMsgs);
    const { fingerprint } = turn;
    const lastFp = this.lastVisitorFingerprint.get(sessionId);
    const decisionKey = this.deps.runtime.getMode() + ':' + fingerprint;
    const previousDecision = this.decisions.get(sessionId);
    if (previousDecision && (previousDecision.turn !== decisionKey || this.deps.store.isHumanTakeover(sessionId))) {
      this.decisions.cancel(sessionId);
    }

    // 首次见到该会话：
    // - 仅在刚绑定在线会话页的前 15 秒内、且该会话末尾【已有客服/AI 回复】时，才作为启动前历史基线跳过（避免误回旧消息）
    // - 若部署重启期间正好有新客户进线且尚未被任何客服回复（聊天末尾仍是访客消息），立即放行进入防重与回复流程，避免漏检
    const isStartupHistoricalSession =
      !this.hadNoActiveChat &&
      this.attachedChatAt > 0 &&
      Date.now() - this.attachedChatAt < 15_000;
    if (lastFp === undefined && !previousDecision && !switchedFromUnread && isStartupHistoricalSession) {
      const lastIsVisitorAtStartup = await this.isLastMessageFromVisitor(frame);
      if (!lastIsVisitorAtStartup) {
        this.lastVisitorFingerprint.set(sessionId, fingerprint);
        this.sessionBaselineAt.set(sessionId, Date.now());
        this.lastStaffMessageCount.set(sessionId, staffMsgs.length);
        this.deps.runtime.upsertSession(sessionId, {
          title: sessionTitle,
          lastVisitorText: latestMsg.text || (latestMsg.imageUrls.length > 0 ? '[图片截图]' : ''),
          aiStage: 'skipped',
          aiStageDetail: '未处理：启动前已回复的历史基线，等待客户发下一条新消息',
          aiStageAt: Date.now(),
        });
        this.deps.runtime.addLog(
          'info',
          `已建立会话 [${sessionTitle} / ${sessionId}] 基线（访客 ${visitorMsgs.length} 条，客服 ${staffMsgs.length} 条）`,
          sessionId,
        );
        return false;
      }
      this.deps.runtime.addLog(
        'info',
        `重启后检测到未回复会话 [${sessionTitle} / ${sessionId}]（末尾为访客消息），直接进入处理流程`,
        sessionId,
      );
    }

    // 检测真人坐席是否在该会话手动发了新消息：
    // 1. 建基线 5 秒内忽略（七鱼刚切会话时会分批异步加载历史聊天记录）
    // 2. 只有当最新一条气泡本身是右侧客服气泡、且正文不是 AI 发的，才判定为真人手动回复
    if (lastFp !== undefined) {
      const baselineAgeMs = Date.now() - (this.sessionBaselineAt.get(sessionId) ?? 0);
      const prevStaffCount = this.lastStaffMessageCount.get(sessionId) ?? staffMsgs.length;
      if (baselineAgeMs > 5000 && staffMsgs.length > prevStaffCount) {
        const lastIsVisitor = await this.isLastMessageFromVisitor(frame);
        if (!lastIsVisitor) {
          const latestStaffMsg = staffMsgs[staffMsgs.length - 1] ?? '';
          const sentByAi = this.aiSentTexts.get(sessionId);
          if (latestStaffMsg && !sentByAi?.has(normalizeForCompare(latestStaffMsg))) {
            if (!synced?.staff) this.deps.runtime.appendSessionMessage(sessionId, sessionTitle, {
              role: 'staff',
              text: latestStaffMsg,
              meta: '人工手动回复（可一键采纳入库）',
            });
            if (!this.deps.store.isHumanTakeover(sessionId)) {
              this.deps.runtime.setSessionTakeover(sessionId, true, '检测到真人坐席手动回复');
            }
          }
        }
      }
    }
    this.lastStaffMessageCount.set(sessionId, staffMsgs.length);
    if (!this.sessionBaselineAt.has(sessionId)) {
      this.sessionBaselineAt.set(sessionId, Date.now());
    }

    if (lastFp === fingerprint) {
      // 切回会话时历史气泡可能分批挂载，短暂触发防抖。完整原消息恢复后
      // 复用同一版本，避免一直停在“防抖合并中”或覆盖客服已编辑的文字。
      const meta = this.pendingDraftMeta.get(sessionId);
      if (meta && !meta.submitted && meta.fingerprint === fingerprint
        && ['debouncing','vision','thinking'].includes(this.deps.runtime.getSessionDetail(sessionId)?.aiStage ?? '')
        && await this.isLastMessageFromVisitor(frame)
        && await this.readActiveSessionId(page, frame) === sessionId) {
        const session = this.deps.runtime.getSessionDetail(sessionId);
        if (session?.pendingDraft && session.status === 'ai' && !this.deps.store.isHumanTakeover(sessionId)) {
          this.debounce.clear(sessionId);
          this.deps.runtime.recordPendingDraft(sessionId, sessionTitle, {...session.pendingDraft, sendError:undefined});
          this.deps.runtime.addLog('info', '已重新核对本轮消息，恢复原草稿等待确认', sessionId);
        }
      }
      return false;
    }

    // 铁律防重复回复：无论是否刚切入，只要聊天区最后一条有效气泡本身就是右侧客服/AI 发的，
    // 说明客户并没有发新消息（通常是七鱼延迟加载了上方历史记录导致 visitorMsgs.length 变化），
    // 仅同步最新指纹，绝不重复回复！
    const lastBubbleIsVisitor = await this.isLastMessageFromVisitor(frame);
    if (!lastBubbleIsVisitor) {
      this.decisions.cancel(sessionId);
      this.lastVisitorFingerprint.set(sessionId, fingerprint);
      this.deps.runtime.upsertSession(sessionId, {
        title: sessionTitle,
        lastVisitorText: latestMsg.text || (latestMsg.imageUrls.length > 0 ? '[图片截图]' : ''),
      });
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'skipped',
        `未处理：聊天末尾已是客服消息`,
        false,
      );
      this.deps.runtime.addLog(
        'info',
        `跳过会话 [${sessionTitle}]：聊天区最后一条已是客服消息`,
        sessionId,
      );
      return false;
    }

    if (this.deps.store.isHumanTakeover(sessionId)) {
      this.lastVisitorFingerprint.set(sessionId, fingerprint);
      this.deps.runtime.upsertSession(sessionId, {
        title: sessionTitle,
        lastVisitorText: latestMsg.text || (latestMsg.imageUrls.length > 0 ? '[图片截图]' : ''),
      });
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'skipped',
        '未处理：该会话已处于人工接管/已转接状态（如需 AI 恢复处理请点「恢复 AI」）',
        false,
      );
      return false;
    }

    if (this.deps.store.isSessionMuted?.(sessionId)) {
      this.decisions.cancel(sessionId);
      this.lastVisitorFingerprint.set(sessionId, fingerprint);
      this.deps.runtime.upsertSession(sessionId, {
        title: sessionTitle,
        lastVisitorText: latestMsg.text || (latestMsg.imageUrls.length > 0 ? '[图片截图]' : ''),
      });
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'skipped',
        '未处理：该会话处于静音/防打扰冷却期内',
        false,
      );
      this.deps.runtime.addLog(
        'info',
        `跳过会话 [${sessionTitle}]：处于静音/防打扰冷却期内`,
        sessionId,
      );
      return false;
    }

    // 单会话/单群防刷屏频率冷却：60 秒内连续自动回复 ≥3 次后主动静默退让并静音 10 分钟
    const isProgress = /^(?:已发药|未发药|已审核|未审核|已入库|未入库|一致|不一致|找到了|设置好了|已上传|没上传|已绑定|没绑定|已解决|解决了|谢谢|还是不行|已采集|未采集)[了。！!，,\s]*$/.test(turn.text.trim());
    const continuingCheck = /^(?:供应商|已经|已|还没|没有|没|提示|规格|厂家|两边|都|是的|确认|药房|入库|出库|收费|在库|转人工|需要协助)/.test(turn.text.trim())
      && Boolean(this.deps.store.getClarificationCount?.(sessionId));
    const history = this.deps.store.getHistory(sessionId);
    const sameSpeaker = turn.speaker===history.at(-2)?.speaker;
    // 同一客户按步骤补充时，最多再允许两次回复。明确结束语仍交给编排器静默处理。
    const allowance = sameSpeaker && (isProgress || continuingCheck || /^(扫码枪|有线|蓝牙|无线)$/.test(turn.text.trim())) ? 2 : 0;
    const closing = /^(?:已解决|解决了|谢谢|好的谢谢)[。！!\s]*$/.test(turn.text.trim());
    if (!turn.mixedSpeakers && !closing && this.isAntiSpamTriggered(sessionId,Date.now(),allowance)) {
      this.decisions.cancel(sessionId);
      this.lastVisitorFingerprint.set(sessionId, fingerprint);
      const reason = '60秒内高频连发防刷屏退让';
      this.deps.store.muteSession?.(sessionId, ANTI_SPAM_MUTE_DURATION_MS, reason);
      this.deps.runtime.upsertSession(sessionId, {
        title: sessionTitle,
        lastVisitorText: latestMsg.text || (latestMsg.imageUrls.length > 0 ? '[图片截图]' : ''),
      });
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'handoff',
        '防刷屏退让：60秒内已连续自动回复≥3次，静默转人工并开启10分钟冷却',
        true,
      );
      this.deps.runtime.appendSessionMessage(sessionId, sessionTitle, {
        role: 'system',
        text: `触发单会话防刷屏保护：60秒内已连续自动回复≥${ANTI_SPAM_MAX_REPLIES_IN_WINDOW}次，静默退让并冷却10分钟`,
      });
      this.deps.runtime.setSessionTakeover(
        sessionId,
        true,
        reason,
        '单会话60秒内高频连发≥3次，AI已自动静默退让防刷屏并开启10分钟冷却',
      );
      this.deps.runtime.addLog(
        'warn',
        `触发单会话防刷屏保护 [${sessionTitle}]：60秒内已连续自动回复 ≥${ANTI_SPAM_MAX_REPLIES_IN_WINDOW} 次，静默退让并静音 10 分钟`,
        sessionId,
      );
      this.dispatchHandoffTicket({
        sessionId,
        visitorName: sessionTitle,
        category: '单群防刷屏退让',
        customerQuery: latestMsg.text || '（见会话记录）',
        reason,
        handoffSummary: '60秒内高频连发≥3次，AI自动静默退让并开启10分钟冷却，建议人工跟进',
      });
      await this.tryAutoTransfer(page,frame,sessionId,sessionTitle);
      return false;
    }

    const work = this.decisions.get(sessionId);
    if (work && (work.state === 'running' || work.state === 'queued')) return false;
    if (work?.state === 'failed' && !this.decisions.needsVisit(sessionId)) return false;
    const effectiveDebounceMs = computeEffectiveDebounceMs(this.deps.config.session.debounceMs, turn);
    const row = openedRow ?? rows.find(r=>r.sessionId===sessionId || (!r.sessionId && r.isActive));
    const preview = row && this.previewTimes.get(row.key);
    const now = Date.now();
    const matches = row?.hasUnread && preview && !turn.imageUrls.length && turn.text.length>=4
      && !turn.text.includes('\n') && preview.snapshot.includes(turn.text.trim());
    const seen = matches ? preview.since : now;
    if (!work) this.deps.runtime.responses?.track(sessionId,'merging',row?.hasUnread && preview ? preview.since : now);
    // 预览只用于折抵合并等待；所有推理输入和发送判断都取自打开后的原始气泡。
    if (!work && !this.debounce.ready(sessionId, fingerprint, effectiveDebounceMs, now, seen)) {
      // 保留已处理的指纹，合并完成前不把新消息记成已回复。
      this.lastVisitorFingerprint.set(sessionId, lastFp ?? '');
      const mergedPreviewText = groupMessage(turn.text).text || turn.text;
      const mergedDisplay =
        mergedPreviewText && turn.imageUrls.length > 0
          ? `${mergedPreviewText} [+${turn.imageUrls.length}张图片]`
          : mergedPreviewText || (turn.imageUrls.length > 0 ? `[发送了 ${turn.imageUrls.length} 张图片]` : '');
      const burstCount = visitorMsgs.filter((m) => m.afterStaff).length || 1;
      this.deps.runtime.upsertSession(sessionId, {
        title: sessionTitle,
        lastVisitorText: mergedDisplay || latestMsg.text || (latestMsg.imageUrls.length > 0 ? '[图片截图]' : ''),
      });
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'debouncing',
        `已收到 ${burstCount} 条消息${turn.imageUrls.length ? `（含 ${turn.imageUrls.length} 张图）` : ''}，等待客户发完合并 (${(effectiveDebounceMs / 1000).toFixed(1)}s)...`,
        true,
      );
      return true;
    }
    if (turn.mixedSpeakers) {
      // 不能只处理最后一位，也不能把不同人的图片与文字合并提交。整组留给同事逐条接续。
      const reason = '同一轮有多位发言人，请按七鱼原始消息分别跟进';
      this.lastVisitorFingerprint.set(sessionId,fingerprint);
      this.decisions.cancel(sessionId);
      this.pendingDraftMeta.delete(sessionId);
      this.deps.runtime.setSessionTakeover(sessionId,true,reason,reason);
      this.deps.runtime.setSessionAiStage(sessionId,sessionTitle,'handoff',reason,true);
      this.dispatchHandoffTicket({sessionId,category:'群聊多位客户待跟进',reason,customerQuery:reason});
      await this.tryAutoTransfer(page,frame,sessionId,sessionTitle);
      return true;
    }
    const combinedText = turn.text;
    const mention = groupMessage(combinedText);
    // 单独 @ 是催问。保留原消息以区分空白输入，昵称不参与知识库检索。
    const cleanText = mention.ping && !turn.imageUrls.length ? combinedText : mention.text;
    const diagnosis = this.deps.store.getDiagnosisState?.(sessionId);
    const evidence = diagnosis?.visualTrail?.at(-1);
    // 已识别页面的旧图不能作为本轮新截图再次判断“连续两次报错”。
    const pending = !mention.ping && sameSpeaker && !latestMsg.priorSolution?.reopened && Boolean(this.deps.store.getClarificationCount?.(sessionId)) &&
      !startsNewTask(history, cleanText) && !diagnosis?.pendingTopics?.length &&
      !evidence?.page && !evidence?.errorText;
    const rawImageUrls = resolveTurnImages(turn, history.at(-2), pending && !cleanText.includes(VIDEO_MEDIA_PLACEHOLDER));
    let displayVisitorText =
      cleanText && rawImageUrls.length > 0
        ? `${cleanText} [+${rawImageUrls.length}张截图]`
        : cleanText || `[发送了 ${rawImageUrls.length} 张截图]`;

    this.deps.runtime.upsertSession(sessionId, {
      title: sessionTitle,
      lastVisitorText: displayVisitorText,
    });
    if (!work && !synced?.visitor) this.deps.runtime.appendSessionMessage(sessionId, sessionTitle, {
      role: 'visitor',
      text: cleanText || `[发送了 ${turn.imageUrls.length} 张图片]`,
      images: turn.imageUrls.length > 0 ? turn.imageUrls : undefined,
    });
    if (!work) this.deps.runtime.addLog(
      'info',
      `收到访客消息（文字 ${cleanText.length} 字，图片 ${turn.imageUrls.length} 张）`,
      sessionId,
    );

    if (!cleanText && rawImageUrls.length === 0) {
      this.lastVisitorFingerprint.set(sessionId, fingerprint);
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'skipped',
        '未处理：客户消息仅包含表情/空白，无有效文字或截图',
        false,
      );
      return false;
    }

    const currentBubbles = visitorMsgs.filter(m=>m.afterStaff);
    const turnBubbles = currentBubbles.length ? currentBubbles : [latestMsg];
    const latestSpeaker = turn.speaker;
    const audioUrls = this.deps.config.asr?.enabled
      ? [...new Set(turnBubbles.flatMap(b=>b.audioUrls ?? []))].slice(-2) : [];
    const videoUrl = turnBubbles.flatMap(b=>b.videoUrls ?? []).at(-1);
    const useVideo = !!videoUrl && (this.deps.config.vision.enabled || this.deps.config.asr?.enabled);
    const visionImages = rawImageUrls.slice(useVideo ? -1 : -2);
    const needsVision = this.deps.config.vision.enabled && (visionImages.length>0 || !!videoUrl);
    const media = needsVision || useVideo ? true : audioUrls.length ? 'voice' : false;
    const collecting = sameSpeaker && !!diagnosis?.collectHandoffId && cleanText.includes(FILE_MEDIA_PLACEHOLDER);
    if (!work || work.state === 'failed') {
      const tasks = [audioUrls.length && '语音转写', useVideo && '提取录屏画面和声音',
        visionImages.length && needsVision && '截图识别'].filter(Boolean);
      this.deps.runtime.setSessionAiStage(sessionId,sessionTitle,needsVision?'vision':'thinking',
        tasks.length ? tasks.join('、') : '正在检索知识库并核验回复');
    }

    // 抓取、转写、视频解码和推理都随同一个会话任务运行。巡检切回时复用结果。
    const job = await this.decisions.prepare(sessionId,decisionKey,async()=>{
      const owner = this.decisions.get(sessionId);
      const valid = () => !!owner && owner.state==='running' && this.decisions.get(sessionId)===owner
        && this.canApplyDecision(sessionId,decisionKey,fingerprint);
      if (!valid()) return {action:'silent',reason:'会话状态已变化'};
      const target = typeof frame.isDetached==='function' && frame.isDetached() ? page.mainFrame() : frame;
      const [voice, images, clip] = await Promise.all([
        audioUrls.length ? this.transcribeTurnVoiceUrls(target,audioUrls,sessionId,turnBubbles,valid) : [],
        needsVision && visionImages.length ? this.fetchImagesAsDataUrls(target,visionImages) : [],
        useVideo && videoUrl ? this.analyzeClip(target,videoUrl,needsVision?Math.max(0,3-visionImages.length):0,valid) : undefined,
      ]);
      if (!valid()) return {action:'silent',reason:'媒体处理期间会话状态发生变化'};
      let text = cleanText;
      if (voice.length > 0) {
        const original = text.replaceAll(VOICE_MEDIA_PLACEHOLDER,'').trim();
        const partial=voice.length < turnBubbles.filter(b=>b.text.includes(VOICE_MEDIA_PLACEHOLDER)).length;
        const spoken = voice.join('；');
        // 仅用同一轮其他语音中明确的处方、药品和模板语境纠正同音词，保留原始转写。
        const transcript = /处方/.test(spoken) && /药/.test(spoken) && /模板/.test(spoken)
          ? spoken.replace(/厨房(?=(?:这个|那个)?(?:怎么|咋)开|模板)/g,'处方') : spoken;
        text = [original,'[客户语音转文字]: '+transcript,partial?'[部分语音未转写]':''].filter(Boolean).join('\n');
      }
      const frames = clip?.frames ?? [];
      if (frames.length || clip?.speech) {
        text = text.replaceAll(VIDEO_MEDIA_PLACEHOLDER,'').trim();
        // 客户已明确描述问题时，录屏里的长段背景谈话不应盖过正文或进入客户历史。
        const speech = clip?.speech?.trim();
        const background = frames.length && text.length >= 4 && speech && speech.length >= 16 &&
          /作业|上课|体育课|家长|电视|男人|女人|孩子|老婆|老公|点赞|关注主播|直播间/.test(speech) &&
          !/[?？0-9]|金额|余额|钱|账|费|收款|结算|价格|数量|退货|批号|缺货|盘点|供应商|模板|撤销|作废|不对|问题|如何|不了|权限|密码|售后|投诉|帮忙|能否|别动|不要|别点|暂停/.test(speech) &&
          !/药|医|收费|退费|付款|支付|库存|[出入]库|采购|订单|单据|挂号|患者|病历|处方|打印|扫码|追溯|码上|发货|检验|化验|报错|系统|页面|提示|按钮|操作|点击|保存|修改|删除|显示|输入|下载|上传|登录|设置|电脑|手机|怎么|失败|人工|客服|远程/.test(speech);
        if (speech && !background) text += (text?'\n':'')+'[录屏语音'+(clip?.partial?'前60秒':'')+'转文字]: '+speech;
        if (frames.length) text += (text?'\n':'')+'[客户录屏抽帧，'+
          (images.length?'最后一张为录屏画面':'按时间顺序')+'，只依据可见内容判断]';
      }
      const fallback = collecting ? null : evaluateNonTextMediaFallback(text,rawImageUrls.length+frames.length,{
        turnBubbles,
        recentUserTexts:history.filter(m=>m.role==='user' && m.speaker===latestSpeaker).map(m=>m.content),
      });
      if (fallback?.action==='handoff') return {
        action:'handoff',hits:[],replyText:fallback.replyText,reason:fallback.reason,handoffSummary:fallback.reason,
        handoffTicket:{category:fallback.category,customerQuery:text,reason:fallback.reason},
      };
      if (fallback) return {action:'reply',source:'clarify',replyText:fallback.replyText,hits:[]};
      const activeIncidents = this.deps.runtime.getActiveIncidents?.();
      const runtimeFlags = this.deps.runtime.getFeatureFlags?.();
      const featureFlags: OrchestratorFeatureFlags | undefined = runtimeFlags
        ? {
            enableIncidentNotice: runtimeFlags.enableIncidentNotice,
            enableFrustrationAutoHandoff: runtimeFlags.enableFrustrationAutoHandoff,
            visionDynamicChecklist: runtimeFlags.visionDynamicChecklist,
            taskProgressLlmFallback: runtimeFlags.taskProgressLlmFallback,
          }
        : undefined;
      const result=await this.deps.orchestrator.decide({
        sessionId,uid:sessionId,userText:text,speaker:latestSpeaker,
        priorSolution:!turn.speaker && sameSpeaker ? latestMsg.priorSolution : undefined,
        images:needsVision ? [...images,...frames] : undefined,
        expectedImages:visionImages.length+frames.length,
        recordingOnly:frames.length>0 && !rawImageUrls.length,
        deferState:true,
        ...(activeIncidents ? { activeIncidents } : {}),
        ...(featureFlags ? { featureFlags } : {}),
      });
      return {...result,mediaText:text};
    }, media, rows.length>1 ? 22 : 120);
    if (!job?.result) {
      if (job?.state === 'failed') {
        job.failureShown = true;
        // 重试耗尽后清理过期的旧草稿，避免旧草稿残留且点击发送一直报过期
        const staleMeta = this.pendingDraftMeta.get(sessionId);
        if (!job.retryAt && staleMeta && staleMeta.fingerprint !== fingerprint) {
          this.pendingDraftMeta.delete(sessionId);
          this.deps.runtime.clearPendingDraft(sessionId);
        }
        this.deps.runtime.setSessionAiStage(sessionId, sessionTitle, job.retryAt ? 'thinking' : 'error',
          job.retryAt ? '模型请求失败，等待重试' : '模型重试失败，请人工核对消息');
        if (job.retryAt) this.deps.runtime.responses?.transition(sessionId,'retrying');
      }
      return false;
    }
    const decision = job.result;
    const effectiveCleanText = decision.mediaText ?? cleanText;
    this.decisions.cancel(sessionId);

    const hasUniqueUrlId = /^session-\d+$/.test(sessionId);
    const latestTurnAfterDecide = visitorTurn(await this.readVisitorMessages(frame));
    const stillCurrent = await this.readActiveSessionId(page, frame) === sessionId
      && (hasUniqueUrlId || await this.readActiveSessionTitle(frame, sessionId) === sessionTitle)
      && await this.isLastMessageFromVisitor(frame)
      && latestTurnAfterDecide.fingerprint === fingerprint;
    // DOM 读取期间可能已被客服归档、接管或暂停。最后一次异步操作后再核对。
    if (!this.canApplyDecision(sessionId, decisionKey, fingerprint)) {
      this.deps.runtime.responses?.cancel(sessionId);
      return false;
    }
    if (!stillCurrent) {
      this.lastVisitorFingerprint.set(sessionId, lastFp ?? '');
      const hasAppendedMsg = latestTurnAfterDecide.fingerprint !== fingerprint && Boolean(latestTurnAfterDecide.fingerprint);
      if (hasAppendedMsg) {
        const nextDelay = computeEffectiveDebounceMs(this.deps.config.session.debounceMs, latestTurnAfterDecide);
        this.debounce.ready(sessionId, latestTurnAfterDecide.fingerprint, nextDelay);
      }
      const reasonDetail = hasAppendedMsg
        ? '客户刚追加了新消息，正在合并后重新生成回复...'
        : '会话或接管状态已变化，已取消旧回复';
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        hasAppendedMsg ? 'debouncing' : 'skipped',
        reasonDetail,
        true,
      );
      this.deps.runtime.addLog('warn', `${reasonDetail} [${sessionTitle}]`, sessionId);
      return true;
    }

    if (effectiveCleanText !== cleanText) {
      displayVisitorText = effectiveCleanText + (rawImageUrls.length ? ' [+'+rawImageUrls.length+'张截图]' : '');
      this.deps.runtime.upsertSession(sessionId,{lastVisitorText:displayVisitorText});
    }
    this.lastVisitorFingerprint.set(sessionId, fingerprint);
    const extDecision = decision as typeof decision & {
      silentHandoff?: boolean;
      sendHandoffReply?: boolean;
      muteDurationMs?: number;
      frustration?: FrustrationAssessment;
      matchedIncidents?: ActiveIncident[];
      handoffTicket?: {
        category?: string;
        customerQuery?: string;
        collectedFacts?: string[];
        imageSummary?: string;
        reason?: string;
        urgency?: 'normal' | 'high' | 'urgent';
        customerGoal?: string;
        triedSteps?: string[];
        currentBlocker?: string;
        frustrationSignals?: string[];
        suggestedNextAction?: string;
      };
    };
    if (extDecision.frustration) {
      const handoffUrgency =
        extDecision.handoffTicket?.urgency ??
        (extDecision.frustration.level === 'high' ? 'urgent' : undefined);
      this.deps.runtime.recordFrustration?.(
        sessionId,
        sessionTitle,
        extDecision.frustration,
        decision.action === 'handoff' ? handoffUrgency : undefined,
      );
    } else if (decision.action === 'handoff' && extDecision.handoffTicket?.urgency) {
      this.deps.runtime.upsertSession(sessionId, {
        handoffUrgency: extDecision.handoffTicket.urgency,
      });
    }
    if (typeof extDecision.muteDurationMs === 'number' && extDecision.muteDurationMs > 0) {
      const muteReason =
        decision.action === 'handoff' || decision.action === 'silent' ? decision.reason : 'AI静音冷却';
      this.deps.store.muteSession?.(sessionId, extDecision.muteDurationMs, muteReason);
      this.deps.runtime.addLog(
        'info',
        `已为会话 [${sessionTitle}] 设置静音/防打扰冷却 (${Math.max(1, Math.round(extDecision.muteDurationMs / 60_000))} 分钟): ${muteReason}`,
        sessionId,
      );
    }
    if (decision.action === 'silent') {
      if(decision.resolved){
        const silentMeta = decision as { resolved?: boolean; feedbackKind?: string };
        const forceKind =
          silentMeta.feedbackKind === 'thanks'
            ? 'ack_thanks'
            : silentMeta.feedbackKind === 'explicit_confirmed'
              ? 'explicit_confirmed'
              : undefined;
        this.deps.runtime.recordCustomerConfirmation(sessionId,cleanText,forceKind);
        if (forceKind!=='ack_thanks') this.deps.store.clearTask(sessionId);
      }
      this.deps.runtime.clearPendingDraft(sessionId);
      this.pendingDraftMeta.delete(sessionId);
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'skipped',
        `已静默跳过：${decision.reason}`,
        true,
      );
      this.deps.runtime.addLog('info', `会话 [${sessionTitle}] 静默跳过: ${decision.reason}`, sessionId);
      return false;
    }

    if ((decision as { prevResolved?: boolean }).prevResolved) {
      this.deps.runtime.recordCustomerConfirmation(sessionId, cleanText, 'explicit_confirmed');
    } else if (classifyResolutionFeedback(cleanText) === 'explicit_unresolved') {
      this.deps.runtime.recordCustomerUnresolved(sessionId, cleanText);
    }

    this.deps.runtime.recordDecision(
      decision.action === 'handoff' ? 'handoff' : decision.source === 'clarify' ? 'clarify' : 'answer',
      job.elapsed ?? 0,
      decision.action === 'handoff' ? decision.reason : undefined,
    );
    const diagnosisText = decision.vision
      ? `视觉诊断[${decision.vision.page || decision.vision.module} / ${decision.vision.terminal || '终端未知'} | ${decision.vision.issueType === 'system_bug' ? '疑似系统Bug' : decision.vision.issueType === 'user_operation' ? '操作问题' : '待确认'}]: ${decision.vision.summary}`
      : undefined;

    if (decision.action === 'handoff') {
      const isSilentHandoff = Boolean(extDecision.silentHandoff);
      const shouldSendHandoffMsg =
        !isSilentHandoff &&
        (Boolean(this.deps.config.rpa.sendHandoffMessage) || extDecision.sendHandoffReply === true) &&
        Boolean(decision.replyText?.trim());
      if (diagnosisText) {
        this.deps.runtime.upsertSession(sessionId, { diagnosis: diagnosisText });
      }
      this.deps.runtime.setSessionAiStage(
        sessionId,
        sessionTitle,
        'handoff',
        `${isSilentHandoff ? '已静默转人工' : '已触发转人工'}：${decision.reason}`,
        true,
      );
      this.deps.runtime.appendSessionMessage(sessionId, sessionTitle, {
        role: 'system',
        text: `${isSilentHandoff ? '触发 0 延迟静默转人工' : '触发转人工'}：${decision.reason}`,
        meta: diagnosisText,
      });
      this.deps.runtime.setSessionTakeover(sessionId, true, decision.reason, decision.handoffSummary);

      if (shouldSendHandoffMsg) {
        await this.sendHandoffNotice(frame,inputLocator,sessionId,decision.replyText,fingerprint);
      }

      const collectedFacts: string[] = [];
      if (extDecision.handoffTicket?.collectedFacts?.length) {
        collectedFacts.push(...extDecision.handoffTicket.collectedFacts);
      } else if (sameSpeaker && diagnosis) {
        if (diagnosis.module) collectedFacts.push(`模块:${diagnosis.module}`);
        if (diagnosis.terminal) collectedFacts.push(`终端:${diagnosis.terminal}`);
        if (diagnosis.workflowId) collectedFacts.push(`流程:${diagnosis.workflowId}`);
        if (diagnosis.errorText) collectedFacts.push(`报错:${diagnosis.errorText}`);
      }
      const ticketPayload: HandoffTicketInput = {
        sessionId,
        visitorName: sessionTitle,
        category: extDecision.handoffTicket?.category || (sameSpeaker ? diagnosis?.module : undefined),
        customerQuery: extDecision.handoffTicket?.customerQuery || effectiveCleanText,
        collectedFacts: collectedFacts.length > 0 ? collectedFacts : undefined,
        imageSummary: extDecision.handoffTicket?.imageSummary || decision.vision?.summary,
        reason: extDecision.handoffTicket?.reason || decision.reason,
        handoffSummary: decision.handoffSummary,
        urgency:
          extDecision.handoffTicket?.urgency ??
          (extDecision.frustration?.level === 'high' ? 'urgent' : undefined),
        customerGoal: extDecision.handoffTicket?.customerGoal,
        triedSteps: extDecision.handoffTicket?.triedSteps,
        currentBlocker: extDecision.handoffTicket?.currentBlocker,
        frustrationSignals:
          extDecision.handoffTicket?.frustrationSignals ??
          (extDecision.frustration?.signals?.length ? extDecision.frustration.signals : undefined),
        suggestedNextAction: extDecision.handoffTicket?.suggestedNextAction,
      };
      if (this.lastHandoffTickets.size >= 200) {
        const oldest = this.lastHandoffTickets.keys().next().value;
        if (oldest !== undefined) this.lastHandoffTickets.delete(oldest);
      }
      this.lastHandoffTickets.set(sessionId, ticketPayload);
      this.dispatchHandoffTicket(ticketPayload);

      await this.tryAutoTransfer(page,frame,sessionId,sessionTitle);
      return true;
    }

    this.deps.runtime.addLog(
      'info',
      `准备回复（来源 ${decision.source}，命中 ${decision.hits.length} 条）`,
      sessionId,
    );
    const carry = decision.source==='clarify' && decision.vision?.issueType==='user_operation'
      && !decision.vision.conflict && rawImageUrls.length>0;
    let submitted = false;
    let sent = false;
    let draftWarning: string | undefined;
    const draftMode = this.deps.runtime.getMode() === 'dry_run';
    this.deps.runtime.responses?.transition(sessionId,'delivering');
    try {
      sent = await this.fillAndOptionallySend(frame, inputLocator, sessionId, decision.replyText,
        false, false, fingerprint, undefined, () => {submitted = true;});
    } catch (err) {
      if (!submitted && draftMode && this.deps.runtime.getMode() === 'dry_run'
        && !this.deps.store.isHumanTakeover(sessionId)) {
        // 七鱼输入框渲染失败时仍保留控制台草稿，人工确认时重新定位并校验。
        draftWarning = '七鱼输入框未能填入，草稿已保留。确认时将重新核对客户和消息';
      } else {
        this.deps.runtime.setSessionAiStage(sessionId, sessionTitle, 'error', submitted
          ? '已尝试发送但结果未确认，请在七鱼核对，未自动重发' : '未提交，请核对会话和最新消息');
        throw err;
      }
    }
    if(!sent){
      if (!submitted && draftMode && this.deps.runtime.getMode() === 'dry_run') {
        // 填写输入框也要等待浏览器，期间客户可能追加图片或客服已经接管。
        if (await this.readActiveSessionId(page, frame) !== sessionId
          || !await this.isLastMessageFromVisitor(frame)
          || visitorTurn(await this.readVisitorMessages(frame)).fingerprint !== fingerprint
          || !this.canApplyDecision(sessionId, decisionKey, fingerprint)) {
          this.deps.runtime.responses?.cancel(sessionId);
          return false;
        }
        this.deps.runtime.recordPendingDraft(sessionId, sessionTitle, {
          text: decision.replyText,
          sendError: draftWarning,
          source: decision.source,
          visitorText: displayVisitorText,
          rawVisitorText: effectiveCleanText,
          diagnosis: diagnosisText,
          replyImages: decision.replyImages,
          createdAt: Date.now(),
        });
        this.pendingDraftMeta.set(sessionId, {
          fingerprint,
          reopened: latestMsg.priorSolution?.reopened,
          vision: decision.vision,
          carry,
          rawImageUrls,
          workflowIds: decision.workflowIds,
          sources:decision.hits.map(h=>h.item.source),
          askedSlot: decision.askedSlot,
          progressPatch: decision.progressPatch,
          pendingTopics: decision.pendingTopics,
          collectHandoffId: decision.collectHandoffId,
          speaker: latestSpeaker,
        });
      } else if (submitted) {
        this.deps.runtime.setSessionAiStage(sessionId, sessionTitle, 'error', '七鱼未确认发送结果，请人工核对，未自动重发');
      } else {
        this.deps.runtime.responses?.cancel(sessionId);
      }
      return true;
    }
    this.recordAutoReplyTimestamp(sessionId);
    this.pendingDraftMeta.delete(sessionId);
    if (latestMsg.priorSolution?.reopened) this.deps.store.clearTask(sessionId);
    this.deps.orchestrator.recordExchange(
      sessionId,
      effectiveCleanText,
      decision.replyText,
      carry ? rawImageUrls : undefined,
      rawImageUrls.length > 0,
      decision.vision,
      {
        workflowIds: decision.workflowIds,
        clarification: decision.source === 'clarify',
        askedSlot: decision.askedSlot,
        progressPatch: decision.progressPatch,
        pendingTopics: decision.pendingTopics,
        collectHandoffId: decision.collectHandoffId,
        speaker: latestSpeaker,
      },
    );
    const imageCount=decision.replyImages?.length?await this.sendImageFiles(frame,sessionId,decision.replyImages):0;
    this.deps.runtime.recordReply(
      sessionId,
      sessionTitle,
      displayVisitorText,
      decision.replyText,
      decision.source,
      diagnosisText,
      decision.replyImages?.length ?? 0, imageCount,
      decision.workflowIds,decision.hits.map(h=>h.item.source),
    );
    return true;
  }

  private async fillAndOptionallySend(
    frame: Frame,
    inputLocator: Locator,
    sessionId: string,
    text: string,
    handoff=false,
    forceSend=false,
    expectedTurn?: string,
    currentDraft?: () => boolean,
    onSubmit?: () => void,
  ): Promise<boolean> {
    // 七鱼富文本编辑器需要浏览器真实的输入事件，仅修改 textContent 会出现有字却无法发送。
    const preparingDraft = !forceSend && this.deps.runtime.getMode() === 'dry_run';
    if (expectedTurn && await this.readActiveSessionId(frame.page(), frame) !== sessionId) {
      throw Error('七鱼当前会话已切换，未填入草稿，请重新核对');
    }
    await inputLocator.click({timeout:3000});
    if (await this.readActiveSessionId(frame.page(), frame) !== sessionId) throw Error('填写时会话已切换，未提交');
    await inputLocator.fill(text,{timeout:3000});

    if (preparingDraft || (!forceSend && this.deps.runtime.getMode() === 'dry_run')) {
      this.deps.runtime.addLog('info', `[演练模式] 已填入输入框并推送至控制台待确认发送`, sessionId);
      return false;
    }

    const sendBtn = await this.findFirstVisible(frame, this.selectors.sendButton);
    if (forceSend) {
      // 等待编辑器提交状态更新。此处只检查可点击，不提交，随后重新核对客户消息。
      if (sendBtn) await sendBtn.click({trial:true,timeout:2500}).catch(()=>{
        throw Error('七鱼发送按钮不可用，未提交。请检查坐席是否在线、会话是否已结束或有弹窗遮挡');
      });
      const value=await inputLocator.evaluate(el=>el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
        ? el.value : (el as HTMLElement).innerText);
      if (normalizeForCompare(value)!==normalizeForCompare(text)) {
        throw Error('七鱼输入框内容与确认的草稿不一致，未提交，请重新核对');
      }
    }
    const before = await this.readMessageTexts(frame, this.selectors.staffMessages);
    if (expectedTurn && (!await this.isLastMessageFromVisitor(frame)
      || visitorTurn(await this.readVisitorMessages(frame)).fingerprint !== expectedTurn
      || (currentDraft && !currentDraft()))) {
      throw new Error('客户消息或草稿已变化，已取消旧回复');
    }
    if (
      (await this.readActiveSessionId(frame.page(), frame)) !== sessionId ||
      (!forceSend && this.deps.runtime.getMode() !== 'auto') ||
      (!handoff && this.deps.store.isHumanTakeover(sessionId)) ||
      (!forceSend && !handoff && (this.deps.store.isSessionMuted?.(sessionId) ||
        this.deps.runtime.getSessionDetail(sessionId)?.status !== 'ai'))
    ) {
      throw new Error('发送前会话或模式改变，已取消发送');
    }
    const expected = normalizeForCompare(text);
    const dedupKey = `${sessionId}::${expected}`;
    const lastSentAt = this.recentSentReplies.get(dedupKey);
    if (!handoff && lastSentAt && Date.now() - lastSentAt < 60_000) {
      this.deps.runtime.addLog('warn', `已拦截 60 秒内重复回复，避免双发 -> [${sessionId}]`, sessionId);
      if(forceSend)throw Error('本会话最近 60 秒已发送相同内容，已拦截重复发送');
      return false;
    }
    onSubmit?.();
    if (sendBtn) {
      await sendBtn.click({timeout:2000});
      this.deps.runtime.addLog('info', `已点击发送 -> [${sessionId}]`, sessionId);
    } else {
      await inputLocator.press('Enter',{timeout:2000});
      this.deps.runtime.addLog('info', `已按 Enter 提交回复 -> [${sessionId}]`, sessionId);
    }
    // 单击发送后检查当前会话的新消息气泡。未确认时不自动重发。
    for(let i=0;i<(forceSend?40:15);i++){
      await frame.waitForTimeout(!forceSend && i===0 ? 35 : 150);
      if(await this.readActiveSessionId(frame.page(),frame)!==sessionId)break;
      const after=await this.readMessageTexts(frame,this.selectors.staffMessages);
      if(!after.length||normalizeForCompare(after.at(-1)!)!==expected)continue;
      if(after.length<=before.length&&normalizeForCompare(before.at(-1)??'')===expected)continue;
      if(forceSend){
        const state=await this.countRightMsgBubbles(frame);
        if(state.failed)throw Error('七鱼标记本条消息发送失败，请在七鱼会话中核对或重试');
        if(state.hasUploading || !state.total)continue;
        if(await this.readActiveSessionId(frame.page(),frame)!==sessionId)break;
      }
      const sentSet=this.aiSentTexts.get(sessionId)??new Set<string>();
      sentSet.add(expected);
      this.aiSentTexts.set(sessionId,sentSet);
      this.recentSentReplies.set(dedupKey, Date.now());
      if (this.recentSentReplies.size > 200) {
        const cutoff = Date.now() - 120_000;
        for (const [k, ts] of this.recentSentReplies.entries()) {
          if (ts < cutoff) this.recentSentReplies.delete(k);
        }
      }
      return true;
    }
    this.deps.runtime.addLog('warn','未确认新回复气泡，已停止附图，请人工核对',sessionId);
    return false;
  }

  /**
   * 首次发送某张大图 PNG 时，利用浏览器原生 Canvas 压缩为轻量 JPG（最大宽度 1280px，质量 0.82）
   * 并缓存为 `.fast.jpg`，体积可缩小 5~8 倍，大幅提升上传与企微送达速度。
   */
  private async prepareFastImage(frame: Frame, imgPath: string): Promise<string> {
    const ext = path.extname(imgPath).toLowerCase();
    if (ext !== '.png') return imgPath;

    const stat = await fs.stat(imgPath).catch(() => null);
    if (!stat || stat.size < 80 * 1024) return imgPath;

    const fastPath = imgPath.replace(/\.png$/i, '.fast.jpg');
    const cached = await fs.stat(fastPath).catch(() => null);
    if (cached && cached.size > 0) return fastPath;

    try {
      const rawBuf = await fs.readFile(imgPath);
      const dataUrl = `data:image/png;base64,${rawBuf.toString('base64')}`;
      const compressedBase64 = await frame.evaluate(async (srcUrl: string) => {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('Image load failed'));
          img.src = srcUrl;
        });

        const maxW = 1280;
        const scale = img.naturalWidth > maxW ? maxW / img.naturalWidth : 1;
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return '';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const jpegUrl = canvas.toDataURL('image/jpeg', 0.82);
        return jpegUrl.split(',')[1] || '';
      }, dataUrl);

      if (compressedBase64) {
        await fs.writeFile(fastPath, Buffer.from(compressedBase64, 'base64'));
        return fastPath;
      }
    } catch {
      // 压缩失败则无缝回退原图
    }
    return imgPath;
  }

  /**
   * 统计右侧客服消息气泡总数（含文字和图片），用于严格等待上一张图发出后再发下一张。
   */
  private async countRightMsgBubbles(frame: Frame) {
    return frame.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('.msg.msg-right'));
      const last = nodes[nodes.length - 1];
      const hasUploading = last
        ? Boolean(
            last.querySelector(
              '[class*="loading"], [class*="uploading"], [class*="progress"], .ant-spin, .ant-progress',
            ),
          )
        : false;
      const failed=Boolean(last?.matches('.send-failed, .msg-failed, [data-status="failed"]')
        || last?.querySelector('.send-failed, .msg-failed, [data-status="failed"], [title="发送失败"], [aria-label="发送失败"]'));
      return { total: nodes.length, hasUploading, failed };
    });
  }

  /**
   * 通过七鱼工作台聊天区的图片上传控件（<input type="file">）自动发送操作手册截图：
   * - 自动压缩大图加速上传
   * - 严格串行等待上一张图片气泡发出并完成上传后再发下一张，确保 100% 按顺序到达客户端
   */
  private async sendImageFiles(
    frame: Frame,
    sessionId: string,
    imagePaths: string[],
    forceSend = false,
  ): Promise<number> {
    let confirmed=0;
    const canUpload = async () => (forceSend || this.deps.runtime.getMode() === 'auto')
      && !this.deps.store.isHumanTakeover(sessionId)
      && await this.readActiveSessionId(frame.page(),frame) === sessionId;
    if (!forceSend && this.deps.runtime.getMode() !== 'auto') {
      this.deps.runtime.addLog(
        'info',
        `[演练模式] 将附带发送 ${imagePaths.length} 张手册截图（演练模式不实际发送）`,
        sessionId,
      );
      return confirmed;
    }

    const fileInput = frame
      .locator('input[type="file"][accept*="image"], input[type="file"]')
      .first();

    if ((await fileInput.count()) === 0) {
      this.deps.runtime.addLog('warn', `未在工作台找到图片上传控件 input[type="file"]，跳过发送截图`, sessionId);
      return confirmed;
    }

    for (let idx = 0; idx < imagePaths.length; idx += 1) {
      const imgPath = imagePaths[idx];
      try {
        const before = await this.countRightMsgBubbles(frame);

        // 先清空 input 值，确保连续上传时必定触发 change 事件
        if (!await canUpload()) return confirmed;
        await fileInput.setInputFiles([]);
        const upload=await fieldUpload(this.deps.config.kb.dir,imgPath) ?? await this.prepareFastImage(frame,imgPath);
        if (!await canUpload()) return confirmed;
        await fileInput.setInputFiles(upload);

        // 若七鱼弹出图片预览/发送确认弹窗，自动点击确认发送按钮
        await frame.waitForTimeout(250);
        const confirmBtn = frame
          .locator('.ant-modal-content button.ant-btn-primary, .ant-modal-content button:has-text("发送"), .ant-modal-content button:has-text("确定")')
          .last();
        if ((await confirmBtn.count()) > 0 && (await confirmBtn.isVisible().catch(() => false))) {
          if (!await canUpload()) return confirmed;
          await confirmBtn.click({timeout:2000});
        }

        // 严格等待当前这张图出现在右侧气泡且上传状态结束（最多 8 秒），确保顺序不乱
        let uploaded=false;
        for (let step = 0; step < 50; step += 1) {
          await frame.waitForTimeout(160);
          if(!await canUpload())return confirmed;
          const cur = await this.countRightMsgBubbles(frame);
          if (cur.total > before.total && cur.failed) throw Error('七鱼提示图片发送失败');
          if (cur.total > before.total && !cur.hasUploading) {
            uploaded=true;
            break;
          }
        }
        if(!uploaded)throw Error("未确认图片上传完成");
        confirmed++;
        // 给企微消息通道 250ms 顺序缓冲，避免多图在微信侧乱序
        await frame.waitForTimeout(250);

        const staffMsgs = await this.readMessageTexts(frame, this.selectors.staffMessages);
        this.lastStaffMessageCount.set(sessionId, staffMsgs.length);

        this.deps.runtime.addLog(
          'info',
          `已按序发送操作截图 (${idx + 1}/${imagePaths.length}) -> [${sessionId}] (${typeof upload==='string'?path.basename(upload):upload.name})`,
          sessionId,
        );
      } catch (err) {
        this.deps.runtime.addLog(
          'warn',
          `发送手册截图失败 (${path.basename(imgPath)}): ${err instanceof Error ? err.message : String(err)}`,
          sessionId,
        );
      }
    }
    return confirmed;
  }

  /**
   * 探测七鱼转接弹窗内是否存在「转接备注 / 转接原因」textarea 或 input，
   * 若存在且可编辑则填入 3 行压缩交接摘要；未找到或填入异常时静默兼容原逻辑。
   */
  private async fillTransferRemarkIfPresent(
    modal: Locator,
    sessionId: string,
    note: string,
  ): Promise<boolean> {
    const cleanNote = note.trim();
    if (!cleanNote) return false;
    try {
      const candidates: Locator[] = [
        modal
          .locator(
            'textarea[placeholder*="备注"], textarea[placeholder*="原因"], textarea[placeholder*="说明"], textarea[placeholder*="留言"], textarea[aria-label*="备注"], textarea[aria-label*="原因"], textarea[name*="remark" i], textarea[name*="reason" i], textarea[name*="note" i]',
          )
          .first(),
        modal.locator('textarea').first(),
        modal
          .locator(
            'input[placeholder*="备注"], input[placeholder*="原因"], input[placeholder*="说明"], input[placeholder*="留言"], input[aria-label*="备注"], input[aria-label*="原因"], input[name*="remark" i], input[name*="reason" i], input[name*="note" i]',
          )
          .first(),
      ];

      for (const candidate of candidates) {
        if ((await candidate.count().catch(() => 0)) === 0) continue;
        if (!(await candidate.isVisible().catch(() => false))) continue;
        const isEditable = await candidate.isEditable().catch(() => true);
        if (!isEditable) continue;
        const meta = await candidate
          .evaluate((el) => {
            const placeholder = el.getAttribute('placeholder') || '';
            const aria = el.getAttribute('aria-label') || '';
            const name = el.getAttribute('name') || '';
            return `${placeholder} ${aria} ${name}`;
          })
          .catch(() => '');
        if (/搜索|查找|search/i.test(meta)) continue;
        await candidate.fill(cleanNote, { timeout: 1500 });
        this.deps.runtime.addLog('info', '已在七鱼转接弹窗自动填入 3 行交接备注', sessionId);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * 自动点击七鱼工作台右上角「会话转接」，选择目标客服组（如 光谱云诊/客服组）并确认转接。
   */
  private async transferSessionToGroup(
    frame: Frame,
    sessionId: string,
    sessionTitle: string,
    forceTransfer = false,
  ): Promise<{ ok: boolean; error?: string }> {
    const targetConfig = this.deps.config.rpa.transferTarget;
    if (!forceTransfer && this.deps.runtime.getMode() === 'dry_run') {
      this.deps.runtime.addLog(
        'info',
        `[演练模式] 会话 [${sessionTitle}] 已触发转人工，跳过自动转接至「${targetConfig}」（可在控制台手动点「转接客服组」执行）`,
        sessionId,
      );
      return { ok: false, error: '演练模式已跳过自动转接' };
    }

    let submitted = false;
    const detailForTicket = this.deps.runtime.getSessionDetail(sessionId);
    const cachedTicket = this.lastHandoffTickets.get(sessionId);
    this.dispatchHandoffTicket({
      sessionId,
      visitorName: sessionTitle,
      category: cachedTicket?.category,
      customerQuery: cachedTicket?.customerQuery || detailForTicket?.lastVisitorText || '（见会话记录）',
      collectedFacts: cachedTicket?.collectedFacts,
      imageSummary: cachedTicket?.imageSummary || detailForTicket?.diagnosis,
      reason: cachedTicket?.reason || detailForTicket?.handoffReason || `转接至客服组「${targetConfig}」`,
      handoffSummary: cachedTicket?.handoffSummary || detailForTicket?.handoffSummary,
      urgency: cachedTicket?.urgency || detailForTicket?.handoffUrgency,
      customerGoal: cachedTicket?.customerGoal,
      triedSteps: cachedTicket?.triedSteps,
      currentBlocker: cachedTicket?.currentBlocker,
      frustrationSignals: cachedTicket?.frustrationSignals || detailForTicket?.frustrationSignals,
      suggestedNextAction: cachedTicket?.suggestedNextAction,
    });
    try {
      // 1. 精准定位「会话转接 / 转接」按钮（遍历叶子节点按最小面积优先，避免 has-text 命中外层大 div 容器；不限制顶部/底部高度以兼容顶栏和输入工具栏）
      const framesToSearch = Array.from(new Set([frame, frame.page().mainFrame()]));
      let hitBtn: { x: number; y: number; label: string; tier: number } | null = null;
      let transferFrame: Frame = frame;

      type TransferHit = { x: number; y: number; label: string; tier: number; area: number };
      const findTransferCoords = async (f: Frame): Promise<TransferHit | null> =>
        f
          .evaluate(() => {
            const nodes = Array.from(
              document.querySelectorAll('button, a, span, div, li, i, svg, [title], [aria-label]'),
            );
            let best: { x: number; y: number; label: string; tier: number; area: number } | null = null;

            for (const el of nodes) {
              const rawText = ((el as HTMLElement).innerText || '').trim().replace(/\s+/g, '');
              const title = (
                el.getAttribute('title') ||
                el.getAttribute('aria-label') ||
                el.getAttribute('data-original-title') ||
                ''
              ).trim();
              const cls = typeof el.className === 'string' ? el.className : '';

              // 在浏览器内直接筛选，避免开发模式编译器给内嵌函数注入 Node 运行时辅助代码。
              const tier = /^(会话转接|转接会话|transfer)$/i.test(rawText) ? 1 :
                /转接|transfer/i.test(title) ? 2 : rawText === '转接' ? 3 :
                /transfer/i.test(cls) && rawText.length <= 10 ? 4 : 0;
              if (!tier) continue;
              const label = tier === 2 ? title : rawText || cls.slice(0,24);
              if (el.closest('.msg, .msg-bubble, [class*="msg-list"], [class*="message-list"]')) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 12 || r.height < 12 || r.width > 200 || r.height > 72) continue;
              if (r.left < 180 || r.top < 0 || r.bottom > window.innerHeight) continue;
              const style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
              const area = r.width * r.height;
              if (!best || tier < best.tier || (tier === best.tier && area < best.area)) {
                best = {
                  x: Math.round(r.left + r.width / 2),
                  y: Math.round(r.top + r.height / 2),
                  label,
                  tier,
                  area,
                };
              }
            }
            return best as TransferHit | null;
          })
          .catch(() => null);

      for (const f of framesToSearch) {
        const hit = await findTransferCoords(f);
        if (hit) {
          hitBtn = hit;
          transferFrame = f;
          break;
        }
      }

      if (!hitBtn) {
        const controlsDump = await frame
          .evaluate(() => {
            const nodes = Array.from(document.querySelectorAll('button, a, span, i, [title], [aria-label]'));
            const seen = new Set<string>();
            const out: string[] = [];
            for (const el of nodes) {
              if (el.closest('.msg, .msg-bubble, [class*="msg-list"], [class*="message-list"]')) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 12 || r.height < 12 || r.width > 180 || r.height > 64 || r.left < 180) continue;
              const inToolbar = r.top < 240 || r.top > window.innerHeight - 280;
              if (!inToolbar) continue;
              const txt = ((el as HTMLElement).innerText || '').trim().replace(/\s+/g, ' ').slice(0, 16);
              const title = el.getAttribute('title') || el.getAttribute('aria-label') || '';
              if (!txt && !title) continue;
              const label = `${txt || '(icon)'}${title ? `[${title}]` : ''}@${Math.round(r.left)},${Math.round(r.top)}`;
              if (!seen.has(label)) {
                seen.add(label);
                out.push(label);
                if (out.length >= 20) break;
              }
            }
            return out;
          })
          .catch(() => []);
        const err = `未找到「会话转接」按钮，无法转接会话 [${sessionTitle}]`;
        this.deps.runtime.addLog('warn', `${err}（工作台可见按钮: ${JSON.stringify(controlsDump)}）`, sessionId);
        return { ok: false, error: err };
      }

      this.deps.runtime.addLog(
        'info',
        `已定位转接按钮「${hitBtn.label}」(${hitBtn.x}, ${hitBtn.y})，正在打开转接弹窗...`,
        sessionId,
      );
      await transferFrame.page().mouse.click(hitBtn.x, hitBtn.y);
      await transferFrame.waitForTimeout(550);

      // 2. 定位弹出的转接弹窗/抽屉
      let modal = transferFrame.locator('.ant-modal-content, .ant-drawer-content, [role="dialog"]').last();
      if ((await modal.count()) === 0 || !(await modal.isVisible().catch(() => false))) {
        modal = frame.page().mainFrame().locator('.ant-modal-content, .ant-drawer-content, [role="dialog"]').last();
      }
      if ((await modal.count()) === 0 || !(await modal.isVisible().catch(() => false))) {
        const err = '点击「会话转接」后未检测到转接弹窗';
        this.deps.runtime.addLog('warn', err, sessionId);
        return { ok: false, error: err };
      }

      // 3. 若弹窗内有「按客服组 / 客服组 / 技能组」Tab，优先点击切到客服组视图
      const groupTab = modal.locator('[role="tab"]:has-text("客服组"), [role="tab"]:has-text("技能组"), .ant-tabs-tab:has-text("组")').first();
      if ((await groupTab.count()) > 0 && (await groupTab.isVisible().catch(() => false))) {
        await groupTab.click();
        await frame.waitForTimeout(350);
      }

      // 4. 按层级/关键词依次匹配目标（例如 "光谱云诊/客服组" -> 先找完整匹配，再按片段依次点击展开/选中）
      const targetParts = targetConfig
        .split(/[\/,，>]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const candidates = [targetConfig, ...targetParts];
      let matchedName: string | null = null;

      // 若有搜索框，尝试填入最后一个精确组名辅助过滤
      const searchInput = modal.locator('input[type="text"], input.ant-input, input[placeholder*="搜索"]').first();
      if ((await searchInput.count()) > 0 && (await searchInput.isVisible().catch(() => false))) {
        const keyword = targetParts[0] || targetConfig;
        await searchInput.fill(keyword);
        await frame.waitForTimeout(350);
      }

      // 依次尝试匹配完整名称，或按父级 -> 子级点击
      const exactOption = modal.locator(`text="${targetConfig}"`).first();
      if ((await exactOption.count()) > 0 && (await exactOption.isVisible().catch(() => false))) {
        await exactOption.click();
        matchedName = targetConfig;
      } else {
        for (const part of targetParts) {
          const opt = modal.locator(`:text("${part}")`).first();
          if ((await opt.count()) > 0 && (await opt.isVisible().catch(() => false))) {
            await opt.click();
            await frame.waitForTimeout(300);
            matchedName = part;
          }
        }
      }

      // 如果按第一个词搜索没搜到，清空搜索框再按备选词搜一次
      if (!matchedName && (await searchInput.count()) > 0 && targetParts.length > 1) {
        await searchInput.fill(targetParts[targetParts.length - 1]);
        await frame.waitForTimeout(350);
        for (const cand of candidates) {
          const opt = modal.locator(`:text("${cand}")`).first();
          if ((await opt.count()) > 0 && (await opt.isVisible().catch(() => false))) {
            await opt.click();
            await frame.waitForTimeout(300);
            matchedName = cand;
            break;
          }
        }
      }

      if (!matchedName) {
        const modalTexts = await modal
          .evaluate((el) => (el as HTMLElement).innerText.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 25))
          .catch(() => []);
        this.deps.runtime.addLog(
          'warn',
          `转接弹窗中未找到目标「${targetConfig}」，当前弹窗可选内容: ${JSON.stringify(modalTexts)}`,
          sessionId,
        );
        // 关闭弹窗以免遮挡后续操作
        await frame.page().keyboard.press('Escape').catch(() => {});
        return { ok: false, error: `转接弹窗中未找到目标客服组「${targetConfig}」` };
      }

      // 4.5 探测转接弹窗内是否存在「转接备注 / 转接原因」输入框，若存在则自动填入压缩后的 3 行交接摘要
      const transferRemark = buildCompactTransferRemark({
        ticket: cachedTicket,
        handoffSummary: cachedTicket?.handoffSummary || detailForTicket?.handoffSummary,
        handoffReason: cachedTicket?.reason || detailForTicket?.handoffReason,
        urgency: cachedTicket?.urgency || detailForTicket?.handoffUrgency,
        customerGoal: cachedTicket?.customerGoal,
        triedSteps: cachedTicket?.triedSteps,
        currentBlocker: cachedTicket?.currentBlocker,
        suggestedNextAction: cachedTicket?.suggestedNextAction,
      });
      if (transferRemark) {
        await this.fillTransferRemarkIfPresent(modal, sessionId, transferRemark);
      }

      // 5. 点击弹窗内的确认/转接主按钮
      const confirmBtn = modal
        .locator('button.ant-btn-primary, button:has-text("确定"), button:has-text("确认"), button:has-text("转接")')
        .last();
      if ((await confirmBtn.count()) > 0 && (await confirmBtn.isVisible().catch(() => false))) {
        const toastFrames = Array.from(new Set([transferFrame, frame.page().mainFrame()]));
        const toastVisible = async () => (await Promise.all(toastFrames.map(f=>this.hasTransferToast(f)))).some(Boolean);
        const staleToast = await toastVisible();
        if (sessionId === 'active-session' || await this.readActiveSessionId(frame.page(),frame) !== sessionId)
          return {ok:false,error:'当前会话已变化或无法确认，已取消转接'};
        if (await this.hasTransferNotice(frame,sessionId)) {
          this.archiveExternalTransferredSession(sessionId,sessionTitle);
          return {ok:true};
        }
        await confirmBtn.click();
        submitted = true;
        let confirmed = false;
        for(let i=0;i<15;i++){
          await frame.page().waitForTimeout(200);
          if (await this.hasTransferNotice(frame,sessionId) ||
              (!staleToast && await toastVisible() && await this.readActiveSessionId(frame.page(),frame)===sessionId)) {
            confirmed = true;
            break;
          }
        }
        if (!confirmed) {
          const error = '已提交转接，但未收到七鱼成功提示。请在七鱼核实，暂勿重复转接。';
          this.deps.runtime.setSessionTakeover(sessionId,true,error);
          this.deps.runtime.addLog('warn',error,sessionId);
          return {ok:false,error};
        }
        this.archiveExternalTransferredSession(sessionId,sessionTitle,matchedName);
        this.deps.runtime.addLog(
          'info',
          `已将滞留/未命中会话 [${sessionTitle}] 转接至「${matchedName}」`,
          sessionId,
        );
        return { ok: true };
      } else {
        const err = `已选中转接目标「${matchedName}」，但未找到确认按钮`;
        this.deps.runtime.addLog('warn', err, sessionId);
        return { ok: false, error: err };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (submitted) {
        const error='已提交转接，七鱼回执读取失败，请在七鱼核实转接状态。';
        this.deps.runtime.setSessionTakeover(sessionId,true,error);
        this.deps.runtime.addLog('warn',error,sessionId);
        return {ok:false,error};
      }
      this.deps.runtime.addLog('error', `转接会话 [${sessionTitle}] 失败: ${msg}`, sessionId);
      return { ok: false, error: msg };
    }
  }

  /**
   * 供 Web 控制台「一键上线 / 一键下线」调用：
   * - online=true：启用自动保持在线、立即将七鱼坐席切为「在线」，并恢复 AI 监听（若原为暂停）
   * - online=false：关闭自动上线防止抢回、立即将七鱼坐席切为「挂起/离线」，并暂停 AI 监听
   */
  async setAgentOnlineState(
    online: boolean,
  ): Promise<{ ok: boolean; statusText: string; needLogin?: boolean; captchaBlocked?: boolean }> {
    if (online) {
      // 上线前强制做一次大模型健康检查：模型未启动则严禁上线！
      const llmOk = await this.checkLlmHealth();
      if (!llmOk) {
        this.deps.runtime.setDesiredAgentOnline(false);
        this.deps.runtime.addLog('error', '拦截「一键上线」：检测到模型服务未启动，请先启动模型服务后再上线！');
        return { ok: false, statusText: '模型未启动，禁止上线' };
      }
    }

    this.deps.runtime.setDesiredAgentOnline(online);
    this.onlineConfirmed = false;
    this.lastOnlineCheckAt = 0;

    if (online) {
      if (this.deps.runtime.getMode() === 'paused') {
        this.deps.runtime.setMode(this.deps.config.rpa.dryRun ? 'dry_run' : 'auto');
      }
    } else {
      if (this.deps.runtime.getMode() !== 'paused') {
        this.deps.runtime.setMode('paused');
      }
    }

    const page = this.resolveWorkbenchPage();
    if (!page) {
      this.deps.runtime.addLog('warn', `控制台请求${online ? '一键上线' : '一键下线'}，但未检测到已打开的工作台页面`);
      return { ok: false, statusText: '未打开工作台' };
    }

    // 等待正在执行的巡检释放锁（最多 6 秒；超时绝不强占锁）
    for (let i = 0; i < 30 && this.processingLock; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.processingLock) {
      return { ok: false, statusText: '工作台正忙，请 3 秒后重试' };
    }

    this.processingLock = true;
    try {
      // 若当前未在 /chat（如停留在七鱼登录页），点「上线」时自动重置重试并尝试登录进入 /chat
      const curUrl = page.url();
      if (!isQiyuChatUrl(curUrl) || isQiyuLoginUrl(curUrl)) {
        if (!online) {
          this.deps.runtime.updateAgentStatus('offline', '未登录(登录页)');
          return { ok: true, statusText: '当前未登录七鱼（已保持下线）' };
        }
        this.resetAutoLoginCooldown();
        const loginRes = await this.tryAutoLoginAndEnterChat(page, { force: true, waitForResult: true });
        if (!loginRes.ok || !isQiyuChatUrl(page.url()) || isQiyuLoginUrl(page.url())) {
          return {
            ok: false,
            statusText: loginRes.detail,
            needLogin: true,
            captchaBlocked: loginRes.captchaBlocked,
          };
        }
        // 刚进入 /chat，等待顶部状态栏加载完成
        await page.waitForTimeout(1800);
      }

      const frame = page.mainFrame();
      const findTopStatusBtn = () =>
        frame
          .evaluate(() => {
            const allWords = [
              '在线', '空闲', '挂起', '离线', '小休', '忙碌', '离开', '隐身',
              'Online', 'Idle', 'Hang up', 'Offline', 'Busy', 'Away', 'Break',
            ];
            const nodes = Array.from(document.querySelectorAll('div, span, button, a, li'));
            let best: { text: string; x: number; y: number; area: number } | null = null;
            for (const el of nodes) {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.top > 100 || r.width > 180 || r.height > 56) {
                continue;
              }
              const text = ((el as HTMLElement).innerText || '').trim();
              if (!text || text.length > 16) continue;
              if (!allWords.some((w) => text === w || text.startsWith(w))) continue;
              const area = r.width * r.height;
              if (!best || area < best.area) {
                best = {
                  text,
                  x: Math.round(r.left + r.width / 2),
                  y: Math.round(r.top + r.height / 2),
                  area,
                };
              }
            }
            return best;
          })
          .catch(() => null);

      let statusBtn = await findTopStatusBtn();
      for (let retry = 0; !statusBtn && retry < 4; retry += 1) {
        await page.waitForTimeout(600);
        statusBtn = await findTopStatusBtn();
      }

      if (!statusBtn) {
        const stillLogin = isQiyuLoginUrl(page.url());
        if (stillLogin) {
          return {
            ok: false,
            statusText: '当前仍停留在七鱼登录页，请先点击「登录七鱼」完成登录',
            needLogin: true,
          };
        }
        this.deps.runtime.addLog('warn', `未在顶部导航栏找到坐席状态按钮，无法执行${online ? '上线' : '下线'}`);
        return { ok: false, statusText: '未找到状态按钮（请稍等页面加载完成或查看七鱼画面）' };
      }

      const alreadyTarget = online
        ? /^(在线|空闲|Online|Idle)$/i.test(statusBtn.text)
        : !/^(在线|空闲|Online|Idle)$/i.test(statusBtn.text);

      if (alreadyTarget) {
        this.deps.runtime.updateAgentStatus(online ? 'online' : 'offline', statusBtn.text);
        if (online) this.onlineConfirmed = true;
        this.deps.runtime.addLog('info', `当前坐席已处于「${statusBtn.text}」状态，无需重复切换`);
        return { ok: true, statusText: statusBtn.text };
      }

      const anchor = { x: statusBtn.x, y: statusBtn.y };
      const targetLabels = online ? ['在线', 'Online'] : ['挂起', '离线', '小休', 'Hang up', 'Offline'];

      const findMenuOption = async (labels: string[], refPos: { x: number; y: number }, allowSide = false) =>
        frame
          .evaluate(
            ({ pos, wanted, side }: { pos: { x: number; y: number }; wanted: string[]; side: boolean }) => {
              const nodes = Array.from(document.querySelectorAll('div, span, li, a, p, button'));
              let best: { text: string; x: number; y: number; area: number; priority: number } | null = null;
              for (const el of nodes) {
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0 || r.width > 220 || r.height > 56) continue;
                if (side) {
                  if (r.top < pos.y - 60 || r.top > pos.y + 220) continue;
                  if (Math.abs(r.left + r.width / 2 - pos.x) > 320) continue;
                } else {
                  if (r.top < pos.y + 6 || r.top > pos.y + 220) continue;
                  if (Math.abs(r.left + r.width / 2 - pos.x) > 150) continue;
                }
                const compact = ((el as HTMLElement).innerText || '').replace(/\s+/g, '');
                const pIdx = wanted.findIndex((w) => compact === w || compact.startsWith(w));
                if (pIdx < 0) continue;
                const area = r.width * r.height;
                if (!best || pIdx < best.priority || (pIdx === best.priority && area < best.area)) {
                  best = {
                    text: compact,
                    x: Math.round(r.left + r.width / 2),
                    y: Math.round(r.top + r.height / 2),
                    area,
                    priority: pIdx,
                  };
                }
              }
              return best;
            },
            { pos: refPos, wanted: labels, side: allowSide },
          )
          .catch(() => null);

      // 1. 先 hover 展开，未展开再 click
      await page.mouse.move(anchor.x, anchor.y);
      await page.waitForTimeout(450);
      let opt = await findMenuOption(targetLabels, anchor, false);
      if (!opt) {
        await page.mouse.click(anchor.x, anchor.y);
        await page.waitForTimeout(450);
        opt = await findMenuOption(targetLabels, anchor, false);
      }

      if (!opt) {
        await page.keyboard.press('Escape').catch(() => {});
        this.deps.runtime.addLog('warn', `展开状态菜单后未找到「${targetLabels.join('/')}」选项`);
        return { ok: false, statusText: statusBtn.text };
      }

      // 2. 平滑移动到目标选项
      await page.mouse.move(opt.x, opt.y, { steps: 6 });
      await page.waitForTimeout(250);

      // 若下线时选的是「挂起」，七鱼可能展开二级子菜单（如「不接待 / 挂起-不接待 / 被动接待」），优先点「不接待」
      if (!online && opt.text.startsWith('挂起')) {
        const subOpt = await findMenuOption(['不接待', '挂起-不接待', '离线'], { x: opt.x, y: opt.y }, true);
        if (subOpt && (Math.abs(subOpt.x - opt.x) > 30 || Math.abs(subOpt.y - opt.y) > 10)) {
          await page.mouse.move(subOpt.x, subOpt.y, { steps: 5 });
          await page.waitForTimeout(120);
          await page.mouse.click(subOpt.x, subOpt.y);
        } else {
          await page.mouse.click(opt.x, opt.y);
        }
      } else {
        await page.mouse.click(opt.x, opt.y);
      }

      await page.waitForTimeout(700);

      // 3. 复核顶部栏最新状态文字
      const afterText = await frame
        .evaluate(() => {
          const allWords = [
            '在线', '空闲', '挂起', '离线', '小休', '忙碌', '离开', '隐身',
            'Online', 'Idle', 'Hang up', 'Offline', 'Busy', 'Away', 'Break',
          ];
          const nodes = Array.from(document.querySelectorAll('div, span, button, a, li'));
          for (const el of nodes) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.top > 100 || r.width > 180) continue;
            const t = ((el as HTMLElement).innerText || '').trim();
            if (t && t.length <= 16 && allWords.some((w) => t === w || t.startsWith(w))) return t;
          }
          return '';
        })
        .catch(() => '');

      const switchedOk = online
        ? /^(在线|空闲|Online|Idle)$/i.test(afterText)
        : Boolean(afterText) && !/^(在线|空闲|Online|Idle)$/i.test(afterText);

      if (switchedOk) {
        this.deps.runtime.updateAgentStatus(online ? 'online' : 'offline', afterText);
        if (online) this.onlineConfirmed = true;
        this.deps.runtime.addLog(
          'info',
          `控制台已执行${online ? '「一键上线」' : '「一键下线」'}，当前七鱼状态：${afterText}`,
        );
        return { ok: true, statusText: afterText };
      }

      this.deps.runtime.addLog(
        'warn',
        `已尝试执行${online ? '一键上线' : '一键下线'}，但当前顶部状态仍显示「${afterText || '未知'}」`,
      );
      return { ok: false, statusText: afterText || '未知' };
    } finally {
      this.processingLock = false;
    }
  }

  /**
   * 重新开启自动登录时重置冷却计数，便于立即恢复登录。
   */
  resetAutoLoginCooldown(): void {
    this.autoLoginAttempts = 0;
    this.lastAutoLoginAt = 0;
    this.navigatedToChatAfterLogin = false;
    this.autoLoginPausedWarned = false;
    this.lastMissingCredWarnAt = 0;
  }

  /**
   * 供控制台「登录七鱼」弹窗调用：
   * 直接向云端浏览器填入账号密码提交登录（绝不将密码写入日志或返回给前端），
   * 登录成功后可顺带自动将坐席切换为「在线」。
   */
  async loginQiyuWithCredentials(input: {
    username?: string;
    password?: string;
    rememberInMemory?: boolean;
    autoOnline?: boolean;
  }): Promise<{
    ok: boolean;
    status: string;
    detail: string;
    agentStatusText?: string;
    captchaBlocked?: boolean;
  }> {
    const page = this.resolveWorkbenchPage();
    if (!page) {
      return { ok: false, status: 'error', detail: '未检测到运行中的七鱼浏览器页面' };
    }

    const username = (input.username ?? '').trim();
    const password = input.password ?? '';
    if (input.rememberInMemory && username && password) {
      this.deps.config.rpa.loginUsername = username;
      this.deps.config.rpa.loginPassword = password;
      if (!this.deps.config.rpa.autoLogin) {
        this.deps.runtime.setAutoLogin(true);
      }
      this.deps.runtime.addLog('info', '已在本次运行内存中记住七鱼坐席账密并开启自动登录（不会写入明文日志）');
    }

    for (let i = 0; i < 30 && this.processingLock; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.processingLock) {
      return { ok: false, status: 'busy', detail: '工作台正忙，请 3 秒后重试' };
    }

    let loginRes: Awaited<ReturnType<QiyuWorkbenchRpa['tryAutoLoginAndEnterChat']>>;
    this.processingLock = true;
    try {
      this.resetAutoLoginCooldown();
      // 若当前不在七鱼域名，先打开工作台地址（会自动重定向至登录页或会话页）
      if (!page.url().includes('qiyukf.com')) {
        await page
          .goto(this.deps.config.rpa.workbenchUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })
          .catch(() => {});
      }
      loginRes = await this.tryAutoLoginAndEnterChat(page, {
        force: true,
        username: username || undefined,
        password: password || undefined,
        waitForResult: true,
      });
    } finally {
      this.processingLock = false;
    }

    if (!loginRes.ok) {
      return {
        ok: false,
        status: loginRes.status,
        detail: loginRes.detail,
        captchaBlocked: loginRes.captchaBlocked,
      };
    }

    if (input.autoOnline !== false) {
      const onlineRes = await this.setAgentOnlineState(true);
      return {
        ok: true,
        status: loginRes.status,
        detail: onlineRes.ok
          ? `登录成功，坐席已上线（${onlineRes.statusText}）`
          : `登录已进入会话页，但切换在线未确认：${onlineRes.statusText}`,
        agentStatusText: onlineRes.statusText,
      };
    }

    return {
      ok: true,
      status: loginRes.status,
      detail: loginRes.detail,
    };
  }

  /**
   * 查询云端 noVNC 远程验证画布运行状态。
   */
  async getVncSessionStatus(): Promise<VncStatus> {
    return this.vncManager.getStatus();
  }

  /**
   * 控制台一键启动 noVNC 远程验证画布：
   * 按需拉起容器内 Xvfb + x11vnc + noVNC，并将 Playwright 浏览器热切换为可见桌面模式，
   * 让人工直接在已鉴权的控制台画布中亲自完成易盾安全验证或扫码登录。
   */
  async startVncLoginSession(): Promise<{
    ok: boolean;
    status: VncStatus;
    detail?: string;
    error?: string;
  }> {
    const started = await this.vncManager.start();
    if (!started.ok) {
      return { ok: false, status: started.status, error: started.error ?? '启动远程验证画布失败' };
    }

    for (let i = 0; i < 30 && this.processingLock; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.processingLock) {
      return { ok: false, status: started.status, error: '工作台正忙，请 3 秒后重试' };
    }

    this.processingLock = true;
    try {
      this.vncManualSessionActive = true;
      const needSwitchHeaded =
        this.deps.config.rpa.headless || process.env.DISPLAY !== this.vncManager.getDisplay() || !this.context;
      if (needSwitchHeaded) {
        this.deps.runtime.addLog('info', '正在将云端七鱼浏览器切换为可视化模式以供 noVNC 人工验证...');
        await this.relaunchBrowser(false, this.vncManager.getDisplay());
      } else {
        this.deps.runtime.updateBrowserStatus(true, '运行中 (远程验证画布)');
      }
      const status = await this.vncManager.getStatus();
      return {
        ok: true,
        status,
        detail: 'noVNC 远程验证画布已就绪，请直接在下方画布中完成安全验证并登录',
      };
    } catch (err) {
      this.vncManualSessionActive = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.runtime.addLog('error', `切换可视化浏览器失败: ${msg}`);
      // 尽力恢复原无头浏览器，避免服务不可用
      if (!this.context) {
        await this.relaunchBrowser(this.initialHeadless).catch(() => {});
      }
      return { ok: false, status: await this.vncManager.getStatus(), error: `切换可视化浏览器失败: ${msg}` };
    } finally {
      this.processingLock = false;
    }
  }

  /**
   * 人工验证完成后关闭 noVNC 画布：
   * 保留 .rpa-profile 中刚刚登录成功的 Cookie，自动热切回无头低内存模式并回收 Xvfb/x11vnc/websockify 内存。
   */
  async stopVncLoginSession(): Promise<{
    ok: boolean;
    status: VncStatus;
    detail?: string;
    error?: string;
  }> {
    for (let i = 0; i < 30 && this.processingLock; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.processingLock) {
      return { ok: false, status: await this.vncManager.getStatus(), error: '工作台正忙，请 3 秒后重试' };
    }

    this.processingLock = true;
    try {
      this.vncManualSessionActive = false;
      this.resetAutoLoginCooldown();
      const beforeStatus = await this.vncManager.getStatus();
      if (this.initialHeadless && !beforeStatus.external) {
        this.deps.runtime.addLog('info', '正在将云端七鱼浏览器切回无头低内存模式（保留登录态 Cookie）...');
        await this.relaunchBrowser(true);
      } else {
        this.deps.runtime.updateBrowserStatus(true, this.deps.config.rpa.headless ? '运行中 (无头)' : '运行中 (有头)');
      }
      const stopped = await this.vncManager.stop();
      return {
        ok: true,
        status: stopped.status,
        detail: stopped.status.external
          ? '已退出控制台画布视图（当前容器由 ENABLE_VNC_LOGIN=true 启动，如需彻底关闭请改为 false 重启）'
          : '已关闭远程验证画布并切回低内存无头模式，七鱼登录态已保留',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.runtime.addLog('error', `关闭远程验证画布异常: ${msg}`);
      return { ok: false, status: await this.vncManager.getStatus(), error: msg };
    } finally {
      this.processingLock = false;
    }
  }

  /**
   * 抓取当前云端七鱼浏览器实时画面（仅返回给已鉴权的控制台前端用于排错/查看登录态与二维码）。
   */
  async captureWorkbenchScreenshot(): Promise<{
    ok: boolean;
    dataUrl?: string;
    url?: string;
    isLoginPage?: boolean;
    hasCaptcha?: boolean;
    pageError?: string;
    error?: string;
  }> {
    const page = this.resolveWorkbenchPage();
    if (!page) {
      return { ok: false, error: '未检测到运行中的七鱼浏览器页面' };
    }
    try {
      const buf = await page.screenshot({ type: 'jpeg', quality: 72, fullPage: false, timeout: 8000 });
      const url = page.url();
      let bodyText = '';
      for (const f of page.frames()) {
        const t = await f.evaluate(() => (document.body?.innerText || '').slice(0, 1200)).catch(() => '');
        if (t) bodyText += `\n${t}`;
      }
      return {
        ok: true,
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
        url,
        isLoginPage: isQiyuLoginUrl(url),
        hasCaptcha: detectLoginCaptchaText(bodyText),
        pageError: extractLoginErrorText(bodyText) ?? '',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 紧急让出账号：关闭自动登录、暂停监听、清除七鱼登录态 Cookie 并跳回登录页，
   * 方便人工在自己电脑上直接登录或挤号应对紧急情况，云端不会抢号顶下线。
   */
  async logoutQiyuAgent(): Promise<{ ok: boolean; statusText: string }> {
    this.deps.runtime.setAutoLogin(false);
    this.deps.runtime.setDesiredAgentOnline(false);
    this.onlineConfirmed = false;
    this.lastOnlineCheckAt = 0;
    if (this.deps.runtime.getMode() !== 'paused') {
      this.deps.runtime.setMode('paused');
    }

    if (!this.context) {
      this.deps.runtime.updateAgentStatus('offline', '已退出七鱼(自动登录已关)');
      return { ok: true, statusText: '已关闭自动登录并暂停监听' };
    }

    for (let i = 0; i < 20 && this.processingLock; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }

    this.processingLock = true;
    try {
      const page = this.resolveWorkbenchPage();
      let loginUrl = 'https://ysb08.qiyukf.com/login';
      try {
        const origin = new URL(this.deps.config.rpa.workbenchUrl).origin;
        loginUrl = `${origin}/login`;
      } catch {
        // 使用默认企业七鱼登录地址
      }

      if (page) {
        // 清理前端会话缓存并优先尝试调用七鱼登出/回到登录页
        await page
          .evaluate(() => {
            try {
              sessionStorage.clear();
            } catch {
              // ignore
            }
          })
          .catch(() => {});
      }

      // 清理浏览器上下文中的七鱼登录态 Cookie（保留已保存的表单记忆，不删除整个 profile 目录）
      await this.context.clearCookies().catch(() => {});

      if (page) {
        await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      }

      this.attachedChatUrl = undefined;
      this.attachedChatAt = 0;
      this.hadNoActiveChat = false;
      this.sidebarAttempts.clear();
      this.sidebarRowSnapshots.clear();
      this.deps.runtime.updateAgentStatus('offline', '已退出七鱼(自动登录已关)');
      this.deps.runtime.addLog(
        'warn',
        '已主动退出云端七鱼登录并关闭自动登录：现在可在自己电脑安全登录接管，处理完后再重新开启自动登录即可',
      );
      return { ok: true, statusText: '已退出七鱼并关闭自动登录' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.runtime.addLog('error', `退出七鱼登录异常: ${msg}`);
      return { ok: false, statusText: msg };
    } finally {
      this.processingLock = false;
    }
  }

  /**
   * 供 Web 控制台手动触发（即使在演练模式或暂停模式下也会真实执行转接）：
   * 自动在左侧栏切到目标会话，然后转接给目标客服组。
   */
  async triggerTransferCurrentSession(
    sessionId: string,
  ): Promise<{ ok: boolean; alreadyGone?: boolean; message?: string; error?: string }> {
    const page = this.resolveWorkbenchPage();
    if (!page) {
      return { ok: false, error: '未检测到七鱼工作台页面，请先登录七鱼' };
    }
    const url = page.url().toLowerCase();
    if (url.includes('/login') || !url.includes('/chat')) {
      return { ok: false, error: '七鱼坐席当前未登录或不在会话页，请先重新登录七鱼' };
    }

    for (let i = 0; i < 30 && this.processingLock; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.processingLock) {
      return { ok: false, error: '工作台正忙（正在处理当前消息），请 3 秒后重试' };
    }

    this.processingLock = true;
    try {
      let chat = await this.resolveChatFrame(page);
      const savedTitle = this.deps.runtime.getSessionDetail(sessionId)?.title ?? sessionId;
      const switched = await this.activateSessionInSidebar(
        page,
        chat?.frame ?? page.mainFrame(),
        sessionId,
        savedTitle,
      );
      if (!switched) {
        const error = '未能定位目标会话，无法确认是否已转接或结束。请核对七鱼会话列表后重试。';
        this.deps.runtime.addLog('warn',error,sessionId);
        return { ok:false, error };
      }
      // 切换后原来的 iframe 可能已经被替换。
      chat = await this.resolveChatFrame(page);
      for (let i = 0; i < 8 && !chat; i += 1) {
        chat = await this.resolveChatFrame(page);
        if (!chat) await page.waitForTimeout(200);
      }
      if (!chat) {
        return { ok: false, error: '切入会话后未检测到聊天窗口，请确认七鱼处于在线会话页' };
      }
      const title = await this.readActiveSessionTitle(chat.frame, savedTitle);
      if (await this.hasTransferNotice(chat.frame, sessionId)) {
        this.archiveExternalTransferredSession(sessionId,title);
        return {ok:true,alreadyGone:true,message:'七鱼已明确提示转接成功，已归入「已转接」'};
      }
      return await this.transferSessionToGroup(chat.frame, sessionId, title, true);
    } finally {
      this.processingLock = false;
    }
  }

  /**
   * 控制台手动点击「结束会话」：
   * 切到目标会话后点击七鱼聊天顶栏的「结束服务 / 结束会话」（若会话已离线/已转接则点击「清除会话」），
   * 自动确认二次弹窗并把该会话在控制台归档为「已结束/已处理」。
   */
  async triggerCloseCurrentSession(
    sessionId: string,
  ): Promise<{ ok: boolean; alreadyGone?: boolean; message?: string; error?: string }> {
    const page = this.resolveWorkbenchPage();
    if (!page) {
      return { ok: false, error: '未检测到七鱼工作台页面，请先登录七鱼' };
    }
    const url = page.url().toLowerCase();
    if (url.includes('/login') || !url.includes('/chat')) {
      return { ok: false, error: '七鱼坐席当前未登录或不在会话页，请先重新登录七鱼' };
    }

    for (let i = 0; i < 30 && this.processingLock; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.processingLock) {
      return { ok: false, error: '工作台正忙（正在处理当前消息），请 3 秒后重试' };
    }

    const clickFramePoint = async (targetFrame: Frame, x: number, y: number) => {
      let clickX = x;
      let clickY = y;
      if (targetFrame !== page.mainFrame()) {
        const frameEl = await targetFrame.frameElement().catch(() => null);
        const frameBox = frameEl ? await frameEl.boundingBox().catch(() => null) : null;
        if (frameBox) {
          clickX = Math.round(frameBox.x + x);
          clickY = Math.round(frameBox.y + y);
        }
      }
      await page.mouse.click(clickX, clickY);
    };

    const clickCloseConfirmIfPresent = async (frames: Frame[]): Promise<boolean> => {
      for (const f of frames) {
        const confirmCoord = await f
          .evaluate(() => {
            const modalRoots = Array.from(
              document.querySelectorAll(
                '.ant-modal, .ant-popover, .ant-popconfirm, .m-modal, .u-modal, [role="dialog"], [role="tooltip"], [class*="modal"], [class*="confirm"], [class*="popover"]',
              ),
            ).filter((root) => {
              const st = window.getComputedStyle(root);
              const r = root.getBoundingClientRect();
              return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0 && r.width > 60 && r.height > 40;
            });
            for (const root of modalRoots) {
              const candidates: Array<{ x: number; y: number; tier: number; area: number }> = [];
              for (const b of Array.from(root.querySelectorAll('button, a, span'))) {
                const t = ((b as HTMLElement).innerText || '').trim().replace(/\s+/g, '');
                const tier =
                  /^(?:结束会话|直接结束|仍要结束|强制结束|确认结束|确定结束|结束服务|确认结束会话|确定结束会话|确认结束服务|确定结束服务|确认关闭|结束)$/.test(t)
                    ? 1
                    : /^(?:确定|确认|ok)$/i.test(t)
                      ? 2
                      : 0;
                if (!tier) continue;
                const r = b.getBoundingClientRect();
                const st = window.getComputedStyle(b);
                if (r.width < 20 || r.height < 16 || st.display === 'none' || st.visibility === 'hidden') continue;
                candidates.push({
                  x: Math.round(r.left + r.width / 2),
                  y: Math.round(r.top + r.height / 2),
                  tier,
                  area: r.width * r.height,
                });
              }
              if (candidates.length > 0) {
                candidates.sort((a, b) => a.tier - b.tier || a.area - b.area);
                return { x: candidates[0].x, y: candidates[0].y };
              }
            }
            return null;
          })
          .catch(() => null);
        if (confirmCoord) {
          await clickFramePoint(f, confirmCoord.x, confirmCoord.y);
          await page.waitForTimeout(450);
          return true;
        }
      }
      return false;
    };

    this.processingLock = true;
    try {
      let chat = await this.resolveChatFrame(page);
      const savedTitle = this.deps.runtime.getSessionDetail(sessionId)?.title ?? sessionId;
      const switched = await this.activateSessionInSidebar(
        page,
        chat?.frame ?? page.mainFrame(),
        sessionId,
        savedTitle,
      );
      if (!switched) {
        this.cleanupClosedSessionCaches(sessionId, savedTitle);
        this.deps.runtime.markSessionResolved(sessionId, '该会话已不在七鱼会话中列表，已自动归档结束');
        this.deps.runtime.addLog('info', `会话 [${savedTitle}] 已不在七鱼进行中列表，控制台已归档为已结束`, sessionId);
        return { ok: true, alreadyGone: true, message: '该会话在七鱼中已结束/离线，控制台已同步归档' };
      }

      chat = await this.resolveChatFrame(page);
      for (let i = 0; i < 8 && !chat; i += 1) {
        chat = await this.resolveChatFrame(page);
        if (!chat) await page.waitForTimeout(200);
      }

      const framesToSearch = Array.from(new Set([chat?.frame, page.mainFrame()].filter(Boolean) as Frame[]));
      type CloseHit = { x: number; y: number; label: string; tier: number; area: number };
      let hitBtn: CloseHit | null = null;
      let hitFrame: Frame = chat?.frame ?? page.mainFrame();

      for (const f of framesToSearch) {
        const found = await f
          .evaluate(() => {
            const nodes = Array.from(
              document.querySelectorAll('button, a, span, div, li, i, [title], [aria-label]'),
            );
            let best: { x: number; y: number; label: string; tier: number; area: number } | null = null;
            for (const el of nodes) {
              if (el.closest('.msg, .msg-bubble, [class*="msg-list"], [class*="message-list"]')) continue;
              const rawText = ((el as HTMLElement).innerText || '').trim().replace(/\s+/g, '');
              const title = (
                el.getAttribute('title') ||
                el.getAttribute('aria-label') ||
                el.getAttribute('data-original-title') ||
                ''
              ).trim();
              const tier =
                /^(?:结束服务|结束会话|手动结束会话|关闭会话|endservice|endsession)$/i.test(rawText)
                  ? 1
                  : /^(?:清除会话)$/.test(rawText)
                    ? 2
                    : /结束服务|结束会话|关闭会话|清除会话|end\s*(?:service|session)/i.test(title)
                      ? 3
                      : 0;
              if (!tier) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 12 || r.height < 12 || r.width > 200 || r.height > 72) continue;
              if (r.left < 180 || r.top < 0 || r.bottom > window.innerHeight) continue;
              const style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || '1') === 0) {
                continue;
              }
              const area = r.width * r.height;
              const label = tier === 3 ? title : rawText;
              if (!best || tier < best.tier || (tier === best.tier && area < best.area)) {
                best = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label, tier, area };
              }
            }
            return best;
          })
          .catch(() => null);
        if (found && (!hitBtn || found.tier < hitBtn.tier || (found.tier === hitBtn.tier && found.area < hitBtn.area))) {
          hitBtn = found;
          hitFrame = f;
        }
      }

      if (!hitBtn) {
        const err = '未在七鱼聊天顶栏找到「结束服务 / 结束会话」按钮，请通过实时画面核对';
        this.deps.runtime.addLog('warn', `结束会话 [${savedTitle}] 失败：${err}`, sessionId);
        return { ok: false, error: err };
      }

      await clickFramePoint(hitFrame, hitBtn.x, hitBtn.y);
      await page.waitForTimeout(450);

      // 若七鱼弹出二次确认对话框或温馨提示弹窗（如“当前会话尚未选择咨询分类，请填写 [结束会话] [好的]”），自动点击「结束会话 / 确定」
      const confirmFrames = Array.from(new Set([hitFrame, page.mainFrame()]));
      for (let step = 0; step < 2; step += 1) {
        const confirmed = await clickCloseConfirmIfPresent(confirmFrames);
        if (!confirmed && step === 0) {
          await page.waitForTimeout(350);
          const retryConfirmed = await clickCloseConfirmIfPresent(confirmFrames);
          if (!retryConfirmed) break;
        } else if (!confirmed) {
          break;
        }
      }

      this.cleanupClosedSessionCaches(sessionId, savedTitle);
      this.deps.runtime.markSessionResolved(sessionId, `已在七鱼工作台点击「${hitBtn.label}」结束会话`);
      this.deps.runtime.addLog('info', `已手动结束会话 [${savedTitle}]（七鱼按钮：${hitBtn.label}）`, sessionId);
      return { ok: true, message: `已在七鱼工作台执行「${hitBtn.label}」并归档` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.runtime.addLog('warn', `结束会话 [${sessionId}] 异常: ${msg}`, sessionId);
      return { ok: false, error: msg };
    } finally {
      this.processingLock = false;
    }
  }

  private cleanupClosedSessionCaches(sessionId: string, sessionTitle: string): void {
    this.lastVisitorFingerprint.delete(sessionId);
    this.lastStaffMessageCount.delete(sessionId);
    this.sessionBaselineAt.delete(sessionId);
    this.forgetSidebarSession(sessionId);
    this.pendingDraftMeta.delete(sessionId);
    this.debounce.clear(sessionId);
  }

  /** 仅接受目标会话末尾的系统通知。客户及坐席自己输入的同名文本不作凭证。 */
  private async hasTransferNotice(frame: Frame, sessionId: string): Promise<boolean> {
    if (!sessionId || sessionId === 'active-session') return false;
    const confirmed = await frame.evaluate(() => {
      const last = Array.from(document.querySelectorAll('.msg, .msg-system, .msg-notice'))
        .filter(el=>el.getClientRects().length).at(-1);
      if (!last || last.closest('.msg-left, .msg-right, .msg-bubble')) return false;
      return /^(转接成功|已转接给.+)$/.test((last as HTMLElement).innerText.trim());
    }).catch(()=>false);
    return confirmed && await this.readActiveSessionId(frame.page(),frame) === sessionId;
  }

  private async hasTransferToast(frame: Frame) {
    return frame.evaluate(() =>
      Array.from(document.querySelectorAll('.ant-message-success, .ant-notification-notice-success, [role="alert"], [role="status"]'))
        .some(el => !el.closest('.msg, .msg-bubble') && el.getClientRects().length &&
          /^(?:会话已?转接成功|转接成功|已成功转接给.+)[！!。]?$/.test((el as HTMLElement).innerText.trim()))
    ).catch(()=>false);
  }

  private archiveExternalTransferredSession(sessionId: string, sessionTitle: string, group = '七鱼已确认转接'): void {
    this.transferredSessionIds.add(sessionId);
    this.lastVisitorFingerprint.delete(sessionId);
    this.lastStaffMessageCount.delete(sessionId);
    this.sessionBaselineAt.delete(sessionId);
    this.forgetSidebarSession(sessionId);
    this.pendingDraftMeta.delete(sessionId);
    this.deps.runtime.markSessionTransferred(sessionId, group, sessionTitle);
  }

  private forgetSidebarSession(sessionId: string) {
    this.decisions.cancel(sessionId);
    for (const [key, entry] of this.sidebarRowSnapshots) {
      if (entry.sessionId === sessionId) {
        this.sidebarRowSnapshots.delete(key);
        this.sidebarAttempts.delete(key);
      }
    }
  }

  private async scanSidebar(page: Page, frame: Frame) {
    if (frame !== page.mainFrame() && !frame.isDetached()) {
      const local = await readQiyuSidebar(frame).catch(() => null);
      if (local && (local.rows.length || local.activeHeaderCount !== null)) return {frame, ...local};
    }
    const main = page.mainFrame();
    return {frame: main, ...await readQiyuSidebar(main)};
  }

  private async openSidebarRow(page: Page, sidebar: Frame, chat: Frame, row: SidebarRow, expectedId?: string) {
    const before = await this.readActiveSessionId(page, chat);
    // URL 可能已经变了，聊天窗口仍保留上一位客户的气泡。只在浏览器内比较，不记录内容。
    const tail = await chat.evaluateHandle(() => {
      const el = Array.from(document.querySelectorAll('.msg-left,.msg-right')).at(-1);
      return el ? {el, html:el.innerHTML} : null;
    });
    try {
      const result = await readQiyuSidebar(sidebar, row.key).catch(() => null);
      if (!result?.clicked) return;
      for (let i = 0; i < 20; i++) {
        await page.waitForTimeout(i < 4 ? 35 : 120);
        if (isQiyuLoginUrl(page.url())) return;
        const active = await this.readActiveSessionId(page, chat);
        if (active === 'active-session' || (expectedId ? active !== expectedId :
          active === before && !row.isActive && active !== row.title)) continue;
        if (active !== before && await tail.evaluate(old => !!old && old.el.isConnected
          && old.el.getClientRects().length > 0 && old.el.innerHTML === old.html).catch(() => false)) continue;
        if (active !== before && !chat.isDetached() && i < 18 &&
            !await chat.locator('.msg-left,.msg-right').count()) continue;
        // 旧气泡已消失且新消息列表连续两次读数稳定才进入处理，慢页面继续等待。
        const stable = await chat.evaluate(async () => {
          const nodes = document.querySelectorAll('.msg-left,.msg-right');
          const last = nodes[nodes.length-1];
          if (!last) return false;
          const text = last.textContent;
          await new Promise(resolve=>setTimeout(resolve,55));
          const after = document.querySelectorAll('.msg-left,.msg-right');
          return after.length===nodes.length && after[after.length-1]===last && last.textContent===text;
        }).catch(()=>false);
        if (!stable && i < 18) continue;
        if (await this.readActiveSessionId(page, chat) === active) return active;
      }
    } finally {
      await tail.dispose().catch(() => {});
    }
  }

  /** 按当前行身份定位，标题仅用于没有会话编号的行。禁止按旧坐标或依次点击无关客户。 */
  private async activateSessionInSidebar(
    page: Page,
    frame: Frame,
    sessionId: string,
    sessionTitle: string,
  ): Promise<boolean> {
    if (sessionId === 'active-session') return false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await page.waitForTimeout(180);
      if (isQiyuLoginUrl(page.url())) return false;
      if (await this.readActiveSessionId(page, frame) === sessionId) return attempt === 0;
      const scan = await this.scanSidebar(page, frame).catch(() => null);
      if (!scan) return false;
      let targets = scan.rows.filter(row => row.sessionId === sessionId);
      if (!targets.length) targets = scan.rows.filter(row =>
        !row.sessionId && this.sidebarRowSnapshots.get(row.key)?.sessionId === sessionId);
      if (!targets.length) targets = scan.rows.filter(row =>
        !row.sessionId && row.title.trim() === sessionTitle.trim());
      if (targets.length !== 1) continue;
      if (await this.openSidebarRow(page, scan.frame, frame, targets[0], sessionId) === sessionId) return true;
    }
    return false;
  }

  /**
   * 控制台半自动确认发送：把演练模式生成的草稿（可经人工微调）真正发送到七鱼对应客户会话。
   */
  async sendPendingDraft(
    sessionId: string,
    overrideText?: string,
    createdAt?: number,
  ): Promise<{ ok: boolean; sentText?: string; imageCount?: number; error?: string; warning?: string }> {
    const session = this.deps.runtime.getSessionDetail(sessionId);
    const draft = session?.pendingDraft;
    const meta = this.pendingDraftMeta.get(sessionId);
    const stale = {ok:false,error:'草稿版本已更新或撤回，请核对当前草稿后再发送'};
    const offline = {ok:false,error:'云端七鱼未登录，未提交。请先恢复云端登录，若已在本机接管请直接在七鱼回复'};
    const uncertain = {ok:false,error:'已尝试提交，但未确认七鱼发送结果。请先查看七鱼会话，已阻止重复提交这份草稿'};
    if (meta?.submitted) return uncertain;
    if (isQiyuLoginUrl(this.resolveWorkbenchPage()?.url?.() ?? '')) return offline;
    if (!draft || draft.createdAt !== createdAt) return stale;
    if (!meta) return {ok:false,error:'缺少原草稿对应的消息记录，未提交。请先在七鱼核对本轮对话'};
    const takeover = {ok:false,error:'该会话当前处于人工接管状态，请先恢复 AI 托管或在七鱼发送'};
    if (this.deps.store.isHumanTakeover(sessionId)) return takeover;
    if (session?.aiStage && ['debouncing','vision','thinking'].includes(session.aiStage)) {
      return {ok:false,error:'正在处理客户的新消息，请等最新草稿生成后再确认'};
    }
    const finalText = (overrideText !== undefined ? overrideText : draft?.text ?? '').trim();
    if (!finalText) {
      return { ok: false, error: '没有可发送的草稿内容' };
    }
    if (!session) {
      return { ok: false, error: '未找到对应会话记录' };
    }

    this.waitingForDraft++;
    try {
      for (let i = 0; i < 30 && this.processingLock; i += 1) {
        await new Promise((r) => setTimeout(r, 200));
      }
    } finally {
      this.waitingForDraft--;
    }
    if (this.processingLock) {
      return { ok: false, error: '工作台正忙（正在处理当前消息），请 3 秒后重试' };
    }

    this.processingLock = true;
    let textConfirmed=false;
    let imageCount=0;
    try {
      const currentDraft = () => {
        const current = this.deps.runtime.getSessionDetail(sessionId);
        return this.pendingDraftMeta.get(sessionId) === meta && current?.pendingDraft?.createdAt === createdAt
          && !['debouncing','vision','thinking'].includes(current?.aiStage ?? '');
      };
      if (meta.submitted) return uncertain;
      const page = this.resolveWorkbenchPage();
      if (!page || isQiyuLoginUrl(page.url?.() ?? '')) return offline;
      if (!currentDraft()) return stale;
      const previous = await this.resolveChatFrame(page);
      const switched = await this.activateSessionInSidebar(
        page,
        previous?.frame ?? page.mainFrame(),
        sessionId,
        session.title,
      );
      if (!switched) {
        if (isQiyuLoginUrl(page.url?.() ?? '')) return offline;
        return {
          ok: false,
          error: `未能切到会话 [${session.title}]，可能已结束或被转接，已取消发送以防串线`,
        };
      }
      // 切换时地址栏可能先更新，编辑器和本轮图片稍后才挂载。只在完全匹配原草稿时放行。
      let chat=null;
      let matched = false;
      let correctSession = false;
      let lastIsVisitor = false;
      let hasVisitorTurn = false;
      for(let attempt=0;attempt<12;attempt++){
        if(attempt)await new Promise(resolve=>setTimeout(resolve,180));
        if (isQiyuLoginUrl(page.url?.() ?? '')) return offline;
        if (this.deps.store.isHumanTakeover(sessionId)) return takeover;
        if (!currentDraft()) return stale;
        chat=await this.resolveChatFrame(page);
        if(!chat)continue;
        correctSession = await this.readActiveSessionId(page,chat.frame) === sessionId
          && (/^session-\d+$/.test(sessionId) || await this.readActiveSessionTitle(chat.frame,sessionId)===session.title);
        if (!correctSession) continue;
        lastIsVisitor = await this.isLastMessageFromVisitor(chat.frame);
        if (!lastIsVisitor) continue;
        const turn = visitorTurn(await this.readVisitorMessages(chat.frame));
        hasVisitorTurn = !!turn.fingerprint;
        if (hasVisitorTurn && turn.fingerprint === meta.fingerprint) {
          matched = true;
          break;
        }
      }
      if (!chat) return {ok:false,error:'未检测到七鱼聊天输入框，请核对会话是否已结束或转接'};
      if (!correctSession) return {ok:false,error:'未能核实七鱼当前会话，已取消发送以防串线'};
      if (!lastIsVisitor) return {ok:false,error:'七鱼会话末尾已是客服消息，请核对是否已有回复，未重复发送'};
      if (!hasVisitorTurn) return {ok:false,error:'已定位会话，但七鱼尚未加载客户消息，未提交。请等待消息显示后再确认'};
      if (!matched) return {ok:false,error:'七鱼最新消息与原草稿不一致，原草稿可能已过期。请核对是否有新消息、图片或人工回复'};
      const sent = await this.fillAndOptionallySend(
        chat.frame,
        chat.input,
        sessionId,
        finalText,
        false,
        true,
        meta.fingerprint,
        currentDraft,
        ()=>{meta.submitted=true},
      );
      if (!sent) return uncertain;
      textConfirmed=true;
      this.pendingDraftMeta.delete(sessionId);
      this.deps.runtime.clearPendingDraft(sessionId);

      imageCount = draft?.replyImages?.length
        ? await this.sendImageFiles(chat.frame, sessionId, draft.replyImages, true)
        : 0;

      if (meta.reopened) this.deps.store.clearTask(sessionId);
      this.deps.orchestrator.recordExchange(
        sessionId,
        draft.rawVisitorText ?? session.lastVisitorText ?? '',
        finalText,
        meta?.carry ? meta.rawImageUrls : undefined,
        Boolean(meta?.rawImageUrls.length),
        meta?.vision,
        {
          workflowIds: draft.text===finalText ? meta.workflowIds : undefined,
          clarification: draft.source === 'clarify',
          askedSlot: draft.text===finalText ? meta.askedSlot : undefined,
          progressPatch: draft.text===finalText ? meta.progressPatch : undefined,
          pendingTopics: meta.pendingTopics,
          collectHandoffId: meta.collectHandoffId,
          speaker: meta.speaker,
        },
      );

      this.deps.runtime.recordReply(
        sessionId,
        session.title,
        draft?.visitorText || session.lastVisitorText || '',
        finalText,
        draft ? `${draft.source} · 人工确认发送` : '控制台手动发送',
        draft?.diagnosis ?? session.diagnosis,
        draft.replyImages?.length ?? 0, imageCount,
        draft?.text===finalText?meta?.workflowIds:[],draft?.text===finalText?meta?.sources:[],
      );
      this.deps.runtime.addLog(
        'info',
        `[人工确认发送] 已向 [${session.title}] 发送回复${imageCount ? `（附带 ${imageCount} 张截图）` : ''}`,
        sessionId,
      );
      const expected=draft.replyImages?.length??0;
      const warning=imageCount<expected ? `七鱼已确认文字，截图只确认了 ${imageCount}/${expected} 张。请核对后补发缺少的图片，勿重复发送文字` : undefined;
      return { ok: true, sentText: finalText, imageCount, warning };
    } catch (err) {
      if(textConfirmed){
        this.deps.runtime.addLog('warn','七鱼已确认文字，后续处理异常，请核对附件和会话记录，勿重复发送',sessionId);
        return {ok:true,sentText:finalText,imageCount,warning:'七鱼已确认文字，请核对附件和会话记录，勿重复发送'};
      }
      const msg = err instanceof Error ? err.message : String(err);
      if(meta.submitted)return msg.startsWith('七鱼标记')?{ok:false,error:msg}:uncertain;
      return {ok:false,error:/^[\u4e00-\u9fff]/.test(msg)?msg:'七鱼工作台操作失败，未提交。请检查会话是否可用、输入框和发送按钮是否可操作'};
    } finally {
      this.processingLock = false;
    }
  }

  /**
   * 诊断辅助：返回左侧会话栏（x < 24%）的真实 DOM 候选，方便精准排查多会话切换。
   */
  async inspectSidebarDom(): Promise<unknown> {
    const page = this.resolveWorkbenchPage();
    if (!page) return { error: 'no workbench page' };
    const chat = await this.resolveChatFrame(page);
    if (!chat) return { error: 'no chat frame' };

    return chat.frame.evaluate(() => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const rows = Array.from(document.querySelectorAll('li, div')).filter((el) => {
        if (el.closest('.msg, .msg-bubble, [class*="msg-list"], [class*="message-list"]')) return false;
        const r = el.getBoundingClientRect();
        if (r.left < w * 0.025 || r.right > w * 0.38 || r.top < 40 || r.bottom > h * 0.96) {
          return false;
        }
        return r.width >= 110 && r.width <= 360 && r.height >= 40 && r.height <= 104;
      });

      return rows.slice(0, 20).map((el) => ({
        tag: el.tagName.toLowerCase(),
        cls: String(el.className || '').trim(),
        text: ((el as HTMLElement).innerText || '').trim().replace(/\s+/g, ' | ').slice(0, 80),
        rect: {
          x: Math.round(el.getBoundingClientRect().left),
          y: Math.round(el.getBoundingClientRect().top),
          w: Math.round(el.getBoundingClientRect().width),
          h: Math.round(el.getBoundingClientRect().height),
        },
      }));
    });
  }

  /** 只消费实际打开的行，保留这一轮中其他客户的未读和预览变化。 */
  private async clickNextUnreadSession(page: Page, frame: Frame, noActiveChat = false,
    initial?: Awaited<ReturnType<QiyuWorkbenchRpa['scanSidebar']>>, inspected = true) {
    const scan = initial ?? await this.scanSidebar(page, frame);
    const {rows, activeHeaderCount} = scan;
    if (!initial) this.deps.runtime.reconcileActiveQiyuSessions(activeHeaderCount, rows.map(row => row.title));
    // 仅在列表读全时按缺席清理。无编号行变更预览时保留同名任务，待打开核对。
    const complete = activeHeaderCount === rows.length;
    const liveIds = new Set(rows.map(row => row.sessionId).filter(Boolean));
    const anonymousTitles = new Set(rows.filter(row => !row.sessionId).map(row => row.title));
    for (const id of this.decisions.ids()) {
      const session = this.deps.runtime.getSessionDetail(id);
      if (session?.status !== 'ai' || this.deps.store.isHumanTakeover(id) || this.deps.store.isSessionMuted?.(id)
        || (complete && !liveIds.has(id) && !anonymousTitles.has(session.title))) {
        this.decisions.cancel(id);
        this.deps.runtime.responses?.cancel(id);
        this.debounce.clear(id);
      }
    }
    if (complete) {
      const live = new Set(rows.map(row => row.key));
      for (const key of this.sidebarRowSnapshots.keys()) {
        if (live.has(key)) continue;
        this.sidebarRowSnapshots.delete(key);
      }
      for (const key of this.sidebarAttempts.keys()) if (!live.has(key)) this.sidebarAttempts.delete(key);
    }
    if (!rows.length) {
      this.deps.runtime.responses?.observeRows(new Map(),[]);
      return false;
    }

    const activeId = noActiveChat ? '' : await this.readActiveSessionId(page, frame);
    const activeTitle = this.deps.runtime.getSessionDetail(activeId)?.title;
    const titleCounts = new Map<string, number>();
    for (const row of rows) titleCounts.set(row.title, (titleCounts.get(row.title) ?? 0) + 1);
    const selected = rows.filter(row => row.isActive && !row.sessionId);
    const named = rows.filter(row => !row.sessionId && row.title === activeTitle);
    const current = !activeId ? undefined : rows.find(row => row.sessionId === activeId)
      ?? (selected.length === 1 ? selected[0] : undefined)
      ?? (named.length === 1 ? named[0] : undefined)
      ?? rows.find(row => !row.sessionId && this.sidebarRowSnapshots.get(row.key)?.sessionId === activeId);
    const now = Date.now();
    const overdue = new Set(this.decisions.readyOverdueIds(8_000, now));
    const inFlightJobs = this.decisions.activeCount();
    const saturated = inFlightJobs >= this.decisions.concurrency * 2;
    const pending = [];
    const unread = new Map<string,number>();
    const unidentified: number[] = [];
    for (const row of rows) {
      if (row === current) {
        if (inspected) {
          this.sidebarRowSnapshots.set(row.key, {snapshot:row.snapshot, checkedAt:now, sessionId:activeId});
          this.previewTimes.delete(row.key);
        } else {
          this.sidebarRowSnapshots.delete(row.key);
          this.sidebarAttempts.set(row.key, now);
        }
        continue;
      }
      const prev = this.sidebarRowSnapshots.get(row.key);
      // 只使用侧栏编号和实际打开后核对过的编号，避免每次切换生成整份控制台快照。
      const id = row.sessionId || prev?.sessionId;
      const session = id ? this.deps.runtime.getSessionDetail(id) : undefined;
      if (id && session?.status === 'human' && !this.transferredSessionIds.has(id)) {
        continue;
      }
      if (id && this.deps.store.isSessionMuted?.(id)) continue;
      const preview = this.previewTimes.get(row.key);
      if (row.hasUnread && preview) {
        if (id) unread.set(id,preview.since);
        else unidentified.push(preview.since);
      }
      const attempt = this.sidebarAttempts.get(row.key) ?? 0;
      if (attempt && now - attempt < 3000) continue;
      const changed = !prev || prev.snapshot !== row.snapshot;
      const readyDecision = Boolean(id && this.decisions.needsVisit(id, now));
      const dueDebounce = Boolean(
        id &&
          !readyDecision &&
          session?.aiStage === 'debouncing' &&
          this.debounce.isDue(id, this.deps.config.session.debounceMs, now),
      );
      const due = readyDecision || dueDebounce;
      if (!changed && !due && id && this.decisions.get(id) && now-prev.checkedAt < 15000) continue;
      const waitingSince = this.previewTimes.get(row.key)?.since ?? prev?.checkedAt ?? now;
      const aged = (changed || dueDebounce) && now - waitingSince >= 8000;
      // 优先级：等待复核超过 8 秒(6) > 已完成推理待落盘/发送(5) > 防抖已到期发起推理(4) > 新进/未读变化会话(3) > 背压下排队(2/1) > 周期巡检(0)
      // 彻底解决演练模式多会话下一直开新会话导致已算完草稿和到期防抖会话被无限饿死的问题
      if (noActiveChat || changed || due || now - prev.checkedAt >= (row.hasUnread ? 8000 : 30000)) {
        const priority = readyDecision
          ? (id && overdue.has(id) ? 6 : 5)
          : aged ? 5
          : dueDebounce && !saturated
            ? 4
            : (!prev || (changed && row.hasUnread)) && !saturated
              ? 3
              : dueDebounce
                ? 2
                : changed
                  ? 1
                  : 0;
        pending.push({
          row,
          attempt,
          priority,
          checkedAt: waitingSince,
        });
      }
    }
    this.deps.runtime.responses?.observeRows(unread,unidentified);
    pending.sort((a,b) => b.priority - a.priority
      || Number(!!a.attempt) - Number(!!b.attempt) || a.checkedAt - b.checkedAt
      || Number(b.row.hasUnread) - Number(a.row.hasUnread) || a.attempt - b.attempt);
    const target = pending[0]?.row;
    this.hasBacklog = pending.length > 1 || !!target && !!this.decisions.activeCount();
    if (!target || this.waitingForDraft) return false;
    this.sidebarAttempts.set(target.key, now);
    const opened = await this.openSidebarRow(page, scan.frame, frame, target, target.sessionId);
    if (!opened) return false;
    // 名称重复时，必须等聊天页给出真实编号，不能用昵称共享消息和草稿。
    if (!target.sessionId && (titleCounts.get(target.title) ?? 0) > 1 && opened === target.title) return false;
    this.sidebarAttempts.delete(target.key);
    if (!target.sessionId) {
      const since = this.previewTimes.get(target.key)?.since;
      const index = since === undefined ? -1 : unidentified.indexOf(since);
      if (index>=0) unidentified.splice(index,1);
    }
    this.deps.runtime.addLog('info', '已切换会话核对最新消息', opened);
    return {row:target, opened};
  }

  /**
   * 供控制台 `/api/img` 代理调用：通过 Playwright 浏览器上下文携带七鱼 Cookie 拉取聊天气泡图片，确保控制台 100% 正常显示。
   */
  async fetchRawImageBuffer(url: string): Promise<{ body: Buffer; contentType: string } | null> {
    if (!this.context || !/^https?:\/\//i.test(url)) return null;
    try {
      const resp = await this.context.request.get(url, { timeout: 10000 });
      if (!resp.ok()) return null;
      const body = await resp.body();
      const contentType = (resp.headers()['content-type'] || 'image/png').split(';')[0].trim();
      return { body, contentType };
    } catch {
      return null;
    }
  }

  /**
   * 按真实 DOM 顺序读取当前聊天区全部可见气泡（左侧访客 + 右侧人工/AI），同步到控制台「会话上下文」。
   */
  private async syncSessionTimelineFromDom(
    frame: Frame,
    sessionId: string,
    sessionTitle: string,
  ): Promise<{visitor:boolean; staff:boolean} | 'switched' | undefined> {
    const rawBubbles = await frame
      .evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('.msg-left, .msg-right'));
        return nodes
          .slice(-30)
          .map((el) => {
            const isLeft = el.classList.contains('msg-left');
            const bubbleEl = el.querySelector('.msg-bubble') as HTMLElement | null;
            const bubble = bubbleEl ?? (el as HTMLElement);
            const clone = bubble.cloneNode(true) as HTMLElement;
            clone.querySelectorAll('.time, .msg-footer, .msg-time').forEach((n) => n.remove());
            if (!bubbleEl) {
              clone
                .querySelectorAll('.msg-name, [class*="nick" i], [class*="sender" i], [class*="author" i], [class*="user-name" i], [class*="username" i], [class*="member-name" i]')
                .forEach((n) => {
                  if (n !== clone) n.remove();
                });
            }
            const text = (clone.innerText || clone.textContent || '').trim();
            let speaker: string | undefined;
            if (isLeft) {
              const msgContainer = (el.closest('.msg, .msg-left') ?? el) as HTMLElement;
              const parentEl = msgContainer.parentElement;
              const speakerScope =
                parentEl && parentEl.querySelectorAll('.msg-left, .msg-right').length === 1
                  ? parentEl
                  : msgContainer;
              const nameNodes = Array.from(
                speakerScope.querySelectorAll(
                  '.msg-name, [class*="nick" i], [class*="sender" i], [class*="author" i], [class*="user-name" i], [class*="username" i], [class*="member-name" i], [class*="name" i]',
                ),
              );
              for (const node of nameNodes) {
                if (bubbleEl && (bubbleEl.contains(node) || node.contains(bubbleEl))) continue;
                if (node.closest('.time, .msg-time, .msg-footer')) continue;
                const nameClone = node.cloneNode(true) as HTMLElement;
                nameClone.querySelectorAll('.time, .msg-time, .msg-footer').forEach((n) => n.remove());
                const cand = (nameClone.innerText || nameClone.textContent || '')
                  .replace(/\s+/g, ' ')
                  .replace(/[:：]+$/, '')
                  .trim();
                if (!cand || cand.length > 24) continue;
                if (/^(?:\d{1,2}:\d{2}(?::\d{2})?|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}(?:.*)?)$/.test(cand)) continue;
                if (/^(?:访客|客户|用户|我|系统|客服|系统消息|未知|匿名|游客|群成员)$/.test(cand)) continue;
                if (cand === text) continue;
                speaker = cand;
                break;
              }
            }
            const identity = bubble.closest<HTMLElement>('[data-msg-id],[data-message-id],[data-msgid]')?.dataset;
            const messageId = identity?.msgId || identity?.messageId || identity?.msgid;
            // 仅在消息气泡内部抓图，并按真实渲染尺寸过滤掉头像、企微角标(14px 高清 icon)、小表情和 SVG 图标
            const imgs = Array.from(bubble.querySelectorAll('img'))
              .filter((img) => {
                // 仅在气泡/消息节点内部向上检查容器类名，避免误命中外层页面布局容器（如 channel/header）
                const ignoredRe = /(?:avatar|head|portrait|emoji|face|icon|badge|logo|wecom|wxwork|msg-footer|msg-time|msg-name|video|screen-record)/i;
                for (let cur: Element | null = img; cur && cur !== bubble; cur = cur.parentElement) {
                  const c = typeof cur.className === 'string' ? cur.className : '';
                  if (c && ignoredRe.test(c)) return false;
                }
                if (img.closest('video,[class*="video" i],[class*="screen-record" i]')) return false;
                const src = (img.src || img.currentSrc || '').trim();
                if (!src || /^data:image\/svg|\.(?:svg|ico)(?:$|[?#])|\/(?:emoji|face|icons?|avatar|badge)\//i.test(src)) {
                  return false;
                }
                const r = img.getBoundingClientRect();
                if (r.width > 0 || r.height > 0) {
                  return r.width >= 44 && r.height >= 44 && Math.max(r.width, r.height) >= 60;
                }
                return Boolean(bubbleEl) && (img.naturalWidth || 0) >= 80 && (img.naturalHeight || 0) >= 80;
              })
              .map((img) => img.src || img.currentSrc)
              .filter(Boolean);
            const mediaTags: string[] = [];
            if (bubble.querySelector('video, [data-video-url], [data-video-src], [class*="video" i], [class*="screen-record" i], a[href$=".mp4" i], a[href$=".mov" i], a[href$=".webm" i]')) {
              mediaTags.push('[客户发送了视频/录屏]');
            }
            if (bubble.querySelector('audio, [data-audio-url], [data-voice-url], [class*="voice" i], [class*="audio" i]')) {
              mediaTags.push('[客户发送了语音消息]');
            }
            if (bubble.querySelector('[class*="file-msg" i], [class*="msg-file" i], [class*="file-card" i], [class*="file-box" i], [class*="file-item" i], [class*="attachment" i], a[download], a[href$=".pdf" i], a[href$=".doc" i], a[href$=".docx" i], a[href$=".xls" i], a[href$=".xlsx" i], a[href$=".csv" i], a[href$=".zip" i], a[href$=".rar" i], a[href$=".txt" i], a[href$=".ppt" i], a[href$=".pptx" i]')) {
              mediaTags.push('[客户发送了文件]');
            }
            const combinedText = [text, ...mediaTags.filter((tag) => !text.includes(tag))].filter(Boolean).join('\n');
            const display =
              combinedText && imgs.length > 0 ? `${combinedText} [+${imgs.length}张图片]` : combinedText || (imgs.length > 0 ? `[发送了 ${imgs.length} 张图片]` : '');
            return { isLeft, text: display, images: imgs, messageId, ...(speaker ? { speaker } : {}) };
          })
          .filter((item) => item.text.length > 0);
      })
      .catch(() => []);

    if (await this.readActiveSessionId(frame.page(), frame) !== sessionId) return 'switched';
    if (rawBubbles.length === 0) return;

    const sentByAi = this.aiSentTexts.get(sessionId);
    // 重启后内存发送集合为空。用同一会话已归档的七鱼编号识别原来的 AI 气泡。
    const history = this.deps.runtime.getSessionDetail(sessionId)?.messages ?? [];
    const archivedAiIds = new Set(history.filter(m => m.role === 'ai' && m.messageId).map(m => m.messageId));
    const mapped = rawBubbles.map((b, index) => {
      const images = b.images.length > 0 ? b.images : undefined;
      if (b.isLeft) {
        return {
          role: 'visitor' as const,
          text: b.text,
          images,
          messageId: b.messageId,
          ...(b.speaker ? { meta: `发言人：${b.speaker}` } : {}),
        };
      }
      if (!images && isQiyuSystemNotice(b.text)) {
        return { role: 'system' as const, text: b.text, meta: '七鱼系统提示', messageId:b.messageId };
      }
      const textKey = normalizeForCompare(b.text);
      // 消息编号尚未加载时，另核对紧邻的客户气泡，不能跨轮把同文的真人回复标成 AI。
      const previous = rawBubbles[index - 1];
      const knownAi = (b.messageId && archivedAiIds.has(b.messageId)) || sentByAi?.has(textKey);
      const sameTurn = !knownAi && previous?.isLeft && history.some((m, i) => {
        if (!m.evidence || m.role !== 'ai' || (m.messageId && b.messageId) || normalizeForCompare(m.text) !== textKey) return false;
        const visitor = history[i - 1];
        return visitor?.role === 'visitor' && (visitor.messageId && previous.messageId
          ? visitor.messageId === previous.messageId
          : normalizeForCompare(visitor.text) === normalizeForCompare(previous.text));
      });
      const isAi = knownAi || sameTurn;
      return {
        role: isAi ? ('ai' as const) : ('staff' as const),
        text: b.text,
        messageId:b.messageId,
        meta: isAi ? 'AI 回复' : '人工客服',
        images,
      };
    });

    this.deps.runtime.syncDomTimeline(sessionId, sessionTitle, mapped);
    return {visitor:mapped.some(m => m.role === 'visitor'), staff:mapped.some(m => m.role === 'staff')};
  }

  private async isLastMessageFromVisitor(frame: Frame): Promise<boolean> {
    return frame.evaluate((noticePattern: string) => {
      const allMsgs = Array.from(document.querySelectorAll('.msg-left, .msg-right'));
      if (allMsgs.length === 0) return true;
      // 忽略七鱼渲染在右侧的系统事件提示（如“用户进入 / 用户长时间未回复，稍后系统将自动结束会话 / 手动结束会话”等）
      const sysNoticeRe = new RegExp(noticePattern);
      for (let i = allMsgs.length - 1; i >= 0; i -= 1) {
        const el = allMsgs[i];
        if (el.classList.contains('msg-left')) return true;
        const bubble = (el.querySelector('.msg-bubble') ?? el).cloneNode(true) as HTMLElement;
        bubble.querySelectorAll('.time, .msg-footer, .msg-time').forEach((n) => n.remove());
        const txt = (bubble.innerText || bubble.textContent || '').trim().replace(/\s+/g, '');
        if (txt && sysNoticeRe.test(txt)) continue;
        return false;
      }
      return true;
    }, QIYU_SYSTEM_NOTICE_PATTERN);
  }

  private async readActiveSessionId(page: Page, frame: Frame): Promise<string> {
    try {
      const idParam = new URL(page.url()).searchParams.get('id');
      if (idParam) return `session-${idParam}`;
    } catch {
      // ignore invalid url
    }
    const titleEl = await this.findFirstVisible(frame, this.selectors.activeSessionTitle);
    if (titleEl) {
      const text = (await titleEl.textContent().catch(() => ''))?.trim();
      if (text) return text;
    }
    return 'active-session';
  }

  private async readActiveSessionTitle(frame: Frame, fallback: string): Promise<string> {
    const uiTabTitleRe =
      /^(?:会话中|当前会话|排队中|已离线|已结束|全部会话|历史会话|未读|全部|搜索|在线|挂起|离线|会话转接|小休|忙碌|全部清除|New|当前会话时长.*|等待时长.*|排队时长.*|\d{1,2}:\d{2}(?::\d{2})?)(\s*[\(（]\d+[\)）])?$/i;

    const titleEl = await this.findFirstVisible(frame, this.selectors.activeSessionTitle);
    if (titleEl) {
      const text = (await titleEl.textContent().catch(() => ''))?.trim();
      if (text && !uiTabTitleRe.test(text)) return text;
    }
    // 以聊天消息区/输入框的真实左边界为基准，只抓聊天窗口顶部的客户名称，绝不误抓左侧「会话中(2)」或「当前会话时长 / New」标签
    const topTitle = await frame
      .evaluate(() => {
        const w = window.innerWidth;
        const uiRe =
          /^(?:会话中|当前会话|排队中|已离线|已结束|全部会话|历史会话|未读|全部|搜索|在线|挂起|离线|会话转接|小休|忙碌|全部清除|New|当前会话时长.*|等待时长.*|排队时长.*|\d{1,2}:\d{2}(?::\d{2})?)(\s*[\(（]\d+[\)）])?$/i;
        const chatAnchor =
          document.querySelector('.msg-list, [class*="msg-list"], [class*="message-list"]') ||
          document.querySelector('[contenteditable="true"], textarea');
        const anchorRect = chatAnchor ? chatAnchor.getBoundingClientRect() : null;
        const minLeft = anchorRect && anchorRect.left > 180 ? anchorRect.left - 24 : w * 0.28;
        const maxLeft = anchorRect && anchorRect.left > 180 ? anchorRect.left + 420 : w * 0.62;

        const candidates = Array.from(document.querySelectorAll('div, span, h1, h2, h3, p')).filter((el) => {
          if (el.closest('.msg, .msg-bubble, [class*="msg-list"], [class*="message-list"]')) return false;
          const r = el.getBoundingClientRect();
          if (r.left < minLeft || r.left > maxLeft || r.top < 40 || r.top > 130) return false;
          if (r.height < 14 || r.height > 38 || r.width < 24 || r.width > 420) return false;
          if (el.children.length > 0) return false;
          const txt = ((el as HTMLElement).innerText || '').trim();
          return txt.length >= 2 && !uiRe.test(txt);
        });
        candidates.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        const first = candidates[0];
        return first ? ((first as HTMLElement).innerText || '').trim().slice(0, 32) : '';
      })
      .catch(() => '');
    return topTitle || fallback;
  }

  /**
   * 读取所有访客消息气泡，同时提取文字内容、截图 <img> URL 及语音音频流 URL（自动过滤小表情和头像）。
   */
  private async readVisitorMessages(
    frame: Frame,
  ): Promise<VisitorBubbleWithMedia[]> {
    for (const sel of this.selectors.visitorMessages) {
      const loc = frame.locator(sel);
      const count = await loc.count();
      if (count === 0) continue;

      const {items, prior, reopened, priorUpload} = await loc.evaluateAll((els, noticePattern: string) => {
        const sysNoticeRe = new RegExp(noticePattern);
        const right = Array.from(document.querySelectorAll('.msg-right')).reverse();
        // Read the staff block in the same snapshot as the visitor turn. A system
        // notice can separate sessions, but is never an answer or a proposed step.
        let lastStaff: Element | undefined;
        let lastStaffText: string | undefined;
        let boundary: Element | undefined;
        let precedingVisitor: Element | undefined;
        const prior: string[] = [];
        for (const el of right) {
          const bubble = (el.querySelector('.msg-bubble') ?? el).cloneNode(true) as HTMLElement;
          bubble.querySelectorAll('.time, .msg-footer, .msg-time').forEach((n) => n.remove());
          const txt = (bubble.textContent || '').replace(/\s+/g, '');
          if (sysNoticeRe.test(txt)) {
            if (/^(?:系统.*关闭|系统已自动结束会话|会话已结束|会话超时关闭|客服.*结束会话)/.test(txt)) {
              if (lastStaff || boundary) break;
              boundary ??= el;
            }
            continue;
          }
          const staffRoot = el.querySelector('.msg-bubble') ?? el;
          const hasBubbleImg = Array.from(staffRoot.querySelectorAll('img')).some((img) => {
            const ignoredRe = /(?:avatar|head|portrait|emoji|face|icon|badge|logo|wecom|wxwork|msg-footer|msg-time|msg-name)/i;
            for (let cur: Element | null = img; cur && cur !== staffRoot; cur = cur.parentElement) {
              const c = typeof cur.className === 'string' ? cur.className : '';
              if (c && ignoredRe.test(c)) return false;
            }
            const r = img.getBoundingClientRect();
            return r.width > 0 || r.height > 0
              ? r.width >= 44 && r.height >= 44 && Math.max(r.width, r.height) >= 60
              : (img.naturalWidth || 0) >= 80 && (img.naturalHeight || 0) >= 80;
          });
          if (!txt && !hasBubbleImg) continue;
          if (!lastStaff) {
            lastStaff = el;
            lastStaffText = txt.slice(-200);
            precedingVisitor = [...els].reverse().find(v => v.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
          }
          if (precedingVisitor && (el.compareDocumentPosition(precedingVisitor) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
          if (txt) prior.unshift(txt.slice(0, 400));
          if (prior.length === 4) break;
        }
        const selector = '[data-msg-id],[data-message-id],[data-msgid]';
        const staff = lastStaff?.closest<HTMLElement>(selector)?.dataset;
        const staffAnchor = staff?.msgId || staff?.messageId || staff?.msgid || lastStaffText;
        const anchor = boundary ?? lastStaff;
        const items = els
          .map((el) => {
            const bubbleEl = (el.classList.contains('msg-bubble') ? el : el.querySelector('.msg-bubble')) as HTMLElement | null;
            const imgRoot = bubbleEl ?? el;
            const imgs = Array.from(imgRoot.querySelectorAll('img'))
              .filter((img) => {
                if (img.closest('video,[class*="video" i],[class*="screen-record" i]')) return false;
                const ignoredRe = /(?:avatar|head|portrait|emoji|face|icon|badge|logo|wecom|wxwork|msg-footer|msg-time|msg-name)/i;
                for (let cur: Element | null = img; cur && cur !== imgRoot; cur = cur.parentElement) {
                  const c = typeof cur.className === 'string' ? cur.className : '';
                  if (c && ignoredRe.test(c)) return false;
                }
                const src = (img.src || img.currentSrc || '').trim();
                if (!src || /^data:image\/svg|\.(?:svg|ico)(?:$|[?#])|\/(?:emoji|face|icons?|avatar|badge)\//i.test(src)) {
                  return false;
                }
                const r = img.getBoundingClientRect();
                if (r.width > 0 || r.height > 0) {
                  return r.width >= 44 && r.height >= 44 && Math.max(r.width, r.height) >= 60;
                }
                return Boolean(bubbleEl) && (img.naturalWidth || 0) >= 80 && (img.naturalHeight || 0) >= 80;
              })
              .map((img) => img.src || img.currentSrc)
              .filter(Boolean);

            const cloneRoot = bubbleEl ?? (el as HTMLElement);
            const clone = cloneRoot.cloneNode(true) as HTMLElement;
            clone.querySelectorAll('.time, .msg-footer, .msg-time').forEach((n) => n.remove());
            if (!bubbleEl) {
              clone
                .querySelectorAll('.msg-name, [class*="nick" i], [class*="sender" i], [class*="author" i], [class*="user-name" i], [class*="username" i], [class*="member-name" i]')
                .forEach((n) => {
                  if (n !== clone) n.remove();
                });
            }
            const rawText = (clone.innerText || clone.textContent || '').trim();
            let speaker: string | undefined;
            const msgContainer = (el.closest('.msg, .msg-left') ?? el) as HTMLElement;
            const parentEl = msgContainer.parentElement;
            const speakerScope =
              parentEl && parentEl.querySelectorAll('.msg-left, .msg-right').length === 1
                ? parentEl
                : msgContainer;
            const nameNodes = Array.from(
              speakerScope.querySelectorAll(
                '.msg-name, [class*="nick" i], [class*="sender" i], [class*="author" i], [class*="user-name" i], [class*="username" i], [class*="member-name" i], [class*="name" i]',
              ),
            );
            for (const node of nameNodes) {
              if (bubbleEl && (bubbleEl.contains(node) || node.contains(bubbleEl))) continue;
              if (node.closest('.time, .msg-time, .msg-footer')) continue;
              const nameClone = node.cloneNode(true) as HTMLElement;
              nameClone.querySelectorAll('.time, .msg-time, .msg-footer').forEach((n) => n.remove());
              const cand = (nameClone.innerText || nameClone.textContent || '')
                .replace(/\s+/g, ' ')
                .replace(/[:：]+$/, '')
                .trim();
              if (!cand || cand.length > 24) continue;
              if (/^(?:\d{1,2}:\d{2}(?::\d{2})?|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}(?:.*)?)$/.test(cand)) continue;
              if (/^(?:访客|客户|用户|我|系统|客服|系统消息|未知|匿名|游客|群成员)$/.test(cand)) continue;
              if (cand === rawText) continue;
              speaker = cand;
              break;
            }
            const mediaTags: string[] = [];
            const videoUrls = new Set<string>();
            const candidates = [imgRoot, ...imgRoot.querySelectorAll('video,video source,[data-video-url],[data-video-src],[class*="video" i],[class*="screen-record" i],a[href]')];
            for (const element of candidates) {
              const link=element.getAttribute('href');
              const embedded=element.matches('video,video source,[class*="video" i],[class*="screen-record" i]');
              const raw=element.getAttribute('data-video-url') || element.getAttribute('data-video-src')
                || (embedded && (element.getAttribute('data-url') || element.getAttribute('data-src') || element.getAttribute('src')))
                || (element instanceof HTMLVideoElement && element.currentSrc)
                || (link && /\.(?:mp4|mov|webm|m4v|avi)(?:$|[?#])/i.test(link) && link);
              if (!raw) continue;
              try {
                const url=new URL(raw,document.baseURI);
                if (/^(?:https:\/\/|blob:|data:video\/)/i.test(url.href)) videoUrls.add(url.href);
              } catch { /* 未挂载的媒体流保留占位符 */ }
            }
            const hasVideo = videoUrls.size>0 ||
              imgRoot.matches('video, [class*="video" i], [class*="screen-record" i]') ||
              Boolean(
                imgRoot.querySelector('video, [class*="video" i], [class*="screen-record" i], a[href$=".mp4" i], a[href$=".mov" i], a[href$=".webm" i]'),
              );
            const hasVoice = imgRoot.matches('[data-audio-url],[data-voice-url]') || !!imgRoot.querySelector('[data-audio-url],[data-voice-url]') ||
              imgRoot.matches('audio, [class*="voice" i], [class*="audio" i]') ||
              Boolean(
                imgRoot.querySelector('audio, [class*="voice" i], [class*="audio" i]'),
              );
            const audioUrlSet = new Set<string>();
            if (hasVoice) {
              const rawAudioUrls: Array<string | null | undefined> = [
                imgRoot instanceof HTMLAudioElement ? imgRoot.currentSrc || imgRoot.getAttribute('src') : undefined,
                imgRoot.getAttribute('data-audio-url'),
                imgRoot.getAttribute('data-voice-url'),
                imgRoot.matches('[class*="voice" i],[class*="audio" i]') ? imgRoot.getAttribute('data-url') : null,
              ];
              for (const audioEl of Array.from(imgRoot.querySelectorAll('audio'))) {
                rawAudioUrls.push((audioEl as HTMLAudioElement).currentSrc || audioEl.getAttribute('src'));
              }
              for (const srcEl of Array.from(imgRoot.querySelectorAll('audio source[src]'))) {
                rawAudioUrls.push(srcEl.getAttribute('src'));
              }
              for (const dataEl of Array.from(imgRoot.querySelectorAll('[data-audio-url], [data-voice-url], [data-url], [data-src]'))) {
                rawAudioUrls.push(
                  dataEl.getAttribute('data-audio-url'),
                  dataEl.getAttribute('data-voice-url'),
                  dataEl.matches('[class*="audio" i],[class*="voice" i]') ? dataEl.getAttribute('data-url') : null,
                );
                const ds = dataEl.getAttribute('data-src');
                if (ds && /\.(?:mp3|wav|ogg|m4a|amr|webm|aac|silk)(?:$|[?#])|audio|voice/i.test(ds)) {
                  rawAudioUrls.push(ds);
                }
              }
              for (const rawUrl of rawAudioUrls) {
                const candidate = (rawUrl || '').trim();
                if (candidate && /^(?:https?:\/\/|blob:|data:audio\/)/i.test(candidate)) {
                  audioUrlSet.add(candidate);
                }
              }
            }
            const audioUrls = Array.from(audioUrlSet);
            const hasFile =
              imgRoot.matches('[class*="file-msg" i], [class*="msg-file" i], [class*="file-card" i], [class*="file-box" i], [class*="file-item" i], [class*="attachment" i]') ||
              Boolean(
                imgRoot.querySelector('[class*="file-msg" i], [class*="msg-file" i], [class*="file-card" i], [class*="file-box" i], [class*="file-item" i], [class*="attachment" i], a[download], a[href$=".pdf" i], a[href$=".doc" i], a[href$=".docx" i], a[href$=".xls" i], a[href$=".xlsx" i], a[href$=".csv" i], a[href$=".zip" i], a[href$=".rar" i], a[href$=".txt" i], a[href$=".ppt" i], a[href$=".pptx" i]'),
              );
            if (hasVideo) mediaTags.push('[客户发送了视频/录屏]');
            if (hasVoice) mediaTags.push('[客户发送了语音消息]');
            if (hasFile) mediaTags.push('[客户发送了文件]');
            // 媒体控件显示的时长、播放按钮和附件地址不属于客户输入。
            const caption = hasVideo || hasVoice
              ? rawText.split('\n').filter(part=>! /^(?:播放|点击播放|播放语音|\d{1,3}[:：]\d{2}|\d{1,3}\s*(?:秒|s|["″’])|https?:\/\/\S+\.(?:mp4|mov|webm|amr|mp3)(?:[?#]\S*)?)$/i.test(part.trim())).join('\n').trim()
              : rawText;
            const text = [caption, ...mediaTags.filter(tag=>!caption.includes(tag))].filter(Boolean).join('\n');
            const afterStaff = !anchor || Boolean(anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
            const item = el.closest<HTMLElement>(selector)?.dataset;
            const messageId = item?.msgId || item?.messageId || item?.msgid;
            return {
              text,
              imageUrls: imgs,
              ...(audioUrls.length > 0 ? { audioUrls } : {}),
              ...(videoUrls.size ? {videoUrls:[...videoUrls]} : {}),
              ...(speaker ? { speaker } : {}),
              afterStaff,
              messageId,
              staffAnchor,
            };
          })
          .filter((item) => item.text.length > 0 || item.imageUrls.length > 0);
        // 重新进入时，上一轮如果只回答频率，仅提取紧邻问题中的业务名用于确认。
        // 不把上一会话的客户原文、身份或操作频率交给模型。
        const priorUpload=!!boundary && !!precedingVisitor && !!lastStaff &&
          /^(?:是的|好的|老师|[，,。])*(?:每|一)个?月(?:点|传|操作|上传)?一次(?:就可以了?|即可|就好|呢|哦|啦|[，,。！!~])*$/u.test(prior.join('')) &&
          /盘存上传/.test(precedingVisitor.textContent??'') &&
          !/不是|别的|另外|换个|不是说/.test(precedingVisitor.textContent??'');
        return {items:boundary ? items.filter(item => item.afterStaff) : items, prior, reopened: Boolean(boundary), priorUpload};
      }, QIYU_SYSTEM_NOTICE_PATTERN);
      if (items.length > 0) {
        const latest: VisitorBubble = items[items.length - 1];
        if (latest.afterStaff && (prior.length || reopened)) {
          const steps=solutionSteps(prior.join('\n'));
          latest.priorSolution = {steps:!steps.length&&priorUpload?['盘存上传']:steps, reopened};
        }
        return items;
      }
    }
    return [];
  }

  /**
   * 安全抓取语音气泡音频字节（超时 8s、上限 5MB）并调用云端 ASR 转写；
   * 任意抓取/格式/网络失败均安全降级返回空数组，不阻断主流程。
   */
  private async fetchAudioBuffer(
    frame: Frame,
    url: string,
  ): Promise<{ buffer: Buffer; mimeType?: string } | null> {
    try {
      if (url.startsWith('data:audio/')) {
        if (url.length>AUDIO_FETCH_MAX_BYTES*4/3+128) return null;
        const match = /^data:(audio\/[a-z0-9.+-]+);base64,(.+)$/i.exec(url);
        if (!match) return null;
        const buf = Buffer.from(match[2], 'base64');
        if (buf.byteLength === 0 || buf.byteLength > AUDIO_FETCH_MAX_BYTES) return null;
        return { buffer: buf, mimeType: match[1].toLowerCase() };
      }

      if (url.startsWith('blob:')) {
        const res = await frame
          .evaluate(
            async ({ blobUrl, timeoutMs, maxBytes }: { blobUrl: string; timeoutMs: number; maxBytes: number }) => {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), timeoutMs);
              try {
                const resp = await fetch(blobUrl, { signal: controller.signal });
                if (!resp.ok) return null;
                const ab = await resp.arrayBuffer();
                if (ab.byteLength === 0 || ab.byteLength > maxBytes) return null;
                const bytes = new Uint8Array(ab);
                let bin = '';
                const chunk = 0x8000;
                for (let i = 0; i < bytes.length; i += chunk) {
                  bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
                }
                return {
                  base64: btoa(bin),
                  mimeType: (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || undefined,
                };
              } finally {
                clearTimeout(timer);
              }
            },
            { blobUrl: url, timeoutMs: AUDIO_FETCH_TIMEOUT_MS, maxBytes: AUDIO_FETCH_MAX_BYTES },
          )
          .catch(() => null);
        if (!res?.base64) return null;
        const buf = Buffer.from(res.base64, 'base64');
        if (buf.byteLength === 0 || buf.byteLength > AUDIO_FETCH_MAX_BYTES) return null;
        return { buffer: buf, mimeType: res.mimeType };
      }

      if (/^https?:\/\//i.test(url)) {
        const reqCtx = frame.page?.()?.context?.()?.request;
        if (!reqCtx) return null;
        const resp = await reqCtx.get(url, { timeout: AUDIO_FETCH_TIMEOUT_MS });
        try {
          if (!resp.ok()) return null;
          const lenHeader = Number(resp.headers()['content-length'] || '0');
          if (Number.isFinite(lenHeader) && lenHeader > AUDIO_FETCH_MAX_BYTES) return null;
          const buf = await resp.body();
          if (buf.byteLength === 0 || buf.byteLength > AUDIO_FETCH_MAX_BYTES) return null;
          const mimeType = (resp.headers()['content-type'] || '').split(';')[0].trim().toLowerCase() || undefined;
          return { buffer: buf, mimeType };
        } finally { await resp.dispose?.(); }
      }
      return null;
    } catch {
      return null;
    }
  }

  private async analyzeClip(frame:Frame,url:string,count:number,valid:()=>boolean) {
    try {
      const bytes=await readVideo(frame,url);
      if (!bytes || !valid()) return;
      const flags = this.deps.runtime.getFeatureFlags?.();
      const videoSceneScanEnabled = flags?.videoSceneScanEnabled ?? flags?.enableVideoSceneExtract ?? true;
      const clip=await this.video.extract(bytes,count,!!this.deps.config.asr?.enabled,valid,{
        videoSceneScanEnabled,
        enableSceneExtract: videoSceneScanEnabled,
      });
      const speech=clip.audio && valid() ? await this.transcribeAudio({
        audioBuffer:clip.audio,mimeType:'audio/wav',config:this.deps.config.asr,
      }).catch(()=>null) : null;
      if (!clip.frames.length && !speech) this.deps.runtime.addLog('warn','录屏未提取到可用画面或声音，将使用其他消息');
      else if (clip.audio && !speech && valid()) this.deps.runtime.addLog('warn','录屏音轨未得到有效转写，本次仅依据画面和其他消息判断');
      return {frames:clip.frames,partial:clip.partial,speech};
    } catch {
      this.deps.runtime.addLog('warn','录屏读取失败，将使用本轮文字和截图或引导补充');
      return;
    }
  }

  private async transcribeTurnVoiceUrls(frame:Frame,audioUrls:string[],sessionId:string,bubbles:VisitorBubble[],valid:()=>boolean) {
    const results = await Promise.all(audioUrls.map(async audioUrl=>{
      try {
        const bubble=bubbles.find(b=>b.audioUrls?.includes(audioUrl));
        const key=createHash('sha256').update(JSON.stringify([
          sessionId,bubble?.speaker,bubble?.messageId,imageIdentity(audioUrl),
        ])).digest('hex');
        const cached=this.speech.get(key);
        if (cached) return await cached;
        const fetched = await this.fetchAudioBuffer(frame,audioUrl);
        if (!fetched?.buffer.length || !valid()) return;
        const task=this.transcribeAudio({audioBuffer:fetched.buffer,mimeType:fetched.mimeType,config:this.deps.config.asr})
          .then(text=>text?.trim() || undefined);
        if (this.speech.size>=64) this.speech.delete(this.speech.keys().next().value!);
        this.speech.set(key,task);
        const expire=()=>{if(this.speech.get(key)===task)this.speech.delete(key);};
        setTimeout(expire,45000).unref();
        const result=await task.catch(()=>undefined);
        if(!result)expire();
        return result;
      } catch {
        this.deps.runtime.addLog('warn','语音读取或转写失败，将使用其他消息',sessionId);
      }
    }));
    return results.filter((s):s is string=>!!s);
  }

  /**
   * 抓取访客截图并统一标准化为 <=1600px 的标准 JPEG Base64 Data URL：
   * 1. 用 Playwright context.request.get 绕过浏览器 CORS 跨域限制（解决 res.qiyukf.net Failed to fetch）
   * 2. 通过浏览器 Canvas 统一转码为标准 JPEG 并限制最长边 <= 1600px：
   *    - 保留弹窗报错、字段名与按钮细节清晰度，同时防止超大原图爆内存
   *    - 彻底解决 WebP/GIF 企微表情包报 `400 invalid image input`
   */
  private async fetchImagesAsDataUrls(frame: Frame, urls: string[]): Promise<string[]> {
    const results = await Promise.all(urls.map(async url=>{
      try {
        let rawDataUrl = url;
        if (url.length>16*1024*1024) throw Error('图片过大');
        if (!url.startsWith('data:image/') && !url.startsWith('blob:')) {
          const resp = await frame.page().context().request.get(url, { timeout: 10000 });
          try {
            if (!resp.ok()) {
              throw new Error(`HTTP ${resp.status()}`);
            }
            const buf = await resp.body();
            if(buf.length>12*1024*1024) throw Error('图片过大');
            const contentType = (resp.headers()['content-type'] || 'image/png').split(';')[0].trim().toLowerCase();
            if (!contentType.startsWith('image/')) {
              throw new Error(`非图片响应: ${contentType}`);
            }
            rawDataUrl = `data:${contentType};base64,${buf.toString('base64')}`;
          } finally { await resp.dispose?.(); }
        }

        // 在页面 Canvas 中统一转为 <=1600px 的标准 JPEG（兼容 PNG/WebP/GIF，兼顾清晰度与内存控制）
        const normalizedJpeg = await frame.evaluate(async ({ srcUrl, maxSide }: { srcUrl: string; maxSide: number }) => {
          const img = new Image();
          await new Promise<void>((resolve, reject) => {
            const timer=setTimeout(()=>reject(Error('解码超时')),5000);
            img.onload = () => {clearTimeout(timer);resolve();};
            img.onerror = () => {clearTimeout(timer);reject(new Error('图片解码失败'));};
            img.src = srcUrl;
          });
          const longest = Math.max(img.naturalWidth || 1, img.naturalHeight || 1);
          const scale = longest > maxSide ? maxSide / longest : 1;
          const w = Math.max(1, Math.round(img.naturalWidth * scale));
          const h = Math.max(1, Math.round(img.naturalHeight * scale));

          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) return '';
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          return canvas.toDataURL('image/jpeg', 0.82);
        }, { srcUrl: rawDataUrl, maxSide: VISITOR_IMAGE_MAX_SIDE });

        if (normalizedJpeg.startsWith('data:image/jpeg;base64,')) {
          return normalizedJpeg;
        }
      } catch (err) {
        this.deps.runtime.addLog(
          'warn',
          `抓取或转码访客图片失败，无法完整读取本轮截图`,
        );
      }
    }));
    return results.filter((s):s is string=>!!s);
  }

  private async readMessageTexts(frame: Frame, selectors: string[]): Promise<string[]> {
    for (const sel of selectors) {
      const loc = frame.locator(sel);
      const count = await loc.count();
      if (count === 0) continue;

      const texts = await loc.evaluateAll((els) =>
        els
          .map((el) => {
            const clone = el.cloneNode(true) as HTMLElement;
            clone.querySelectorAll('.time, .msg-footer, .msg-time').forEach((n) => n.remove());
            return (clone.innerText || clone.textContent || '').trim();
          })
          .filter(Boolean),
      );
      if (texts.length > 0) return texts;
    }
    return [];
  }

  private async countFirstMatch(frame: Frame, selectors: string[]): Promise<number> {
    for (const sel of selectors) {
      const count = await frame.locator(sel).count().catch(() => 0);
      if (count > 0) return count;
    }
    return 0;
  }

  private async findFirstVisible(frame: Frame, selectors: string[]): Promise<Locator | null> {
    for (const sel of selectors) {
      const loc = frame.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        return loc;
      }
    }
    return null;
  }
}

export function isQiyuLoginUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().includes('/login');
  } catch {
    return /\/login/i.test(url);
  }
}

export function isQiyuChatUrl(url: string): boolean {
  try {
    const pn = new URL(url).pathname.toLowerCase();
    return pn.includes('/chat') && !pn.includes('/login');
  } catch {
    const low = url.toLowerCase();
    return low.includes('/chat') && !low.includes('/login');
  }
}

export function isLoginButtonLabel(rawText: string): boolean {
  const compact = rawText.replace(/\s+/g, '');
  const lower = compact.toLowerCase();
  return (
    compact === '登录' ||
    compact === '立即登录' ||
    compact === '账号登录' ||
    compact === '登錄' ||
    lower === 'login' ||
    lower === 'signin'
  );
}

export function detectLoginCaptchaText(bodyText: string): boolean {
  return /拖动滑块|滑动验证|拼图验证|图形验证码|安全验证|滑块验证|人机验证|行为验证|短信验证码|手机验证|向右滑动|点击完成验证|点击进行验证|点此进行验证|点此完成验证|网易易盾/.test(
    bodyText,
  );
}

export function extractLoginErrorText(bodyText: string): string | null {
  const lines = bodyText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 4 && line.length <= 80);
  const errorRe =
    /账号或密码错误|用户名或密码错误|密码错误|账号不存在|请输入账号|请输入密码|请输入正确的|已锁定|已冻结|操作频繁|登录失败|验证失败|请先勾选|请勾选|请同意|invalid\s+password|incorrect/i;
  for (const line of lines) {
    if (errorRe.test(line)) return line;
  }
  return null;
}
