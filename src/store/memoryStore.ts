import fs from 'node:fs';
import path from 'node:path';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  /** 仅作为一次追问的本地引用，不拼接进模型上下文。 */
  screenshotUrls?: string[];
  hadImage?: boolean;
}

export const taskTtlMs = 15 * 60_000;

export interface VisualEvidence {
  turn: number;
  page?: string;
  module?: string;
  terminal?: string;
  state?: string;
  focus?: string;
  errorText?: string;
  visibleActions?: string[];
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

export interface SessionDiagnosisState {
  startedAt?: number;
  /** 仅记录七鱼已确认发送的问题，按首次发送日期归属。 */
  outcome?: { date:string; sent:number; confirmed:boolean; lastClarified:boolean; answered:boolean };
  turn?: number;
  /** 仅保留业务词，不在滚动窗口外保存客户原话。 */
  goal?: string;
  account?: '店员' | '管理员' | '医生';
  orderOpened?: boolean;
  orderStatus?: '已完成' | '已审核' | '未审核' | '已入库';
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
  updatedAt: number;
}

export function mergeDiagnosis(
  prev: SessionDiagnosisState | undefined,
  patch: Partial<Omit<SessionDiagnosisState, 'updatedAt'>>,
  now = Date.now(),
): SessionDiagnosisState {
  return { ...prev, ...patch, updatedAt: now };
}

export interface SessionStore {
  clearTask(sessionId: string): void;
  /** 判断消息是否已处理过；若未处理则标记为已处理并返回 false */
  markMessageIfNew(dedupKey: string, ttlMs?: number): boolean;
  /** 标记某会话已由人工接管，AI 静默 */
  setHumanTakeover(sessionId: string, takeover: boolean): void;
  isHumanTakeover(sessionId: string): boolean;
  /** 会话历史上下文 */
  appendHistory(sessionId: string, message: ChatMessage, maxMessages: number): void;
  getHistory(sessionId: string): ChatMessage[];
  /** 模糊提问追问次数（最多追问 1 轮，防止死循环） */
  getClarificationCount?(sessionId: string): number;
  incrementClarificationCount?(sessionId: string): number;
  resetClarificationCount?(sessionId: string): void;
  /** 会话级结构化诊断槽位（15 分钟有效，用于多轮排障记忆已确认事实） */
  getDiagnosisState?(sessionId: string, now?: number): SessionDiagnosisState | undefined;
  mergeDiagnosisState?(sessionId: string, patch: Partial<Omit<SessionDiagnosisState, 'updatedAt'>>, now?: number): SessionDiagnosisState;
  clearDiagnosisState?(sessionId: string): void;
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
  private readonly diagnosisStates = new Map<string, SessionDiagnosisState>();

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

  appendHistory(sessionId: string, message: ChatMessage, maxMessages: number): void {
    const list = this.histories.get(sessionId) ?? [];
    if (message.role==='user') {
      for (const old of list) delete old.screenshotUrls;
    }
    list.push(message);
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

  clearSession(sessionId: string): void {
    this.humanTakeoverSessions.delete(sessionId);
    this.clearTask(sessionId);
  }

  clearTask(sessionId: string): void {
    this.histories.delete(sessionId);
    this.clarificationCounts.delete(sessionId);
    this.diagnosisStates.delete(sessionId);
  }

  /** 仅用于离线长对话超时评测：将指定会话已有历史与诊断时间戳整体平移。 */
  shiftSessionTimestampsForTest(sessionId: string, deltaMs: number): void {
    const list = this.histories.get(sessionId);
    if (list) {
      for (const m of list) m.timestamp += deltaMs;
    }
    const diag = this.diagnosisStates.get(sessionId);
    if (diag) {
      diag.updatedAt += deltaMs;
      if (diag.startedAt) diag.startedAt += deltaMs;
      if (diag.visualTrail) {
        for (const v of diag.visualTrail) v.at += deltaMs;
      }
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
  version: 1 | 2;
  tasks?: Record<string, { state: SessionDiagnosisState; asked: boolean }>;
  savedAt: number;
  /** sessionId -> 接管时间戳（毫秒），超过 72 小时自动过期清理 */
  humanTakeover: Record<string, number>;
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

  override appendHistory(sessionId: string, message: ChatMessage, maxMessages: number): void {
    super.appendHistory(sessionId, message, maxMessages);
    this.persistedHistories.set(sessionId, super.getHistory(sessionId));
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

      const historyEntries = Array.from(this.persistedHistories.entries())
        .map(([sid, msgs]) => ({
          sid,
          msgs: msgs.map(({ screenshotUrls: _drop, ...rest }) => rest),
          lastTs: msgs[msgs.length - 1]?.timestamp ?? 0,
        }))
        .sort((a, b) => b.lastTs - a.lastTs)
        .slice(0, 100);

      const histories: Record<string, ChatMessage[]> = Object.create(null);
      const tasks: NonNullable<PersistedSessionState['tasks']> = Object.create(null);
      for (const item of historyEntries) {
        if (now - item.lastTs >= taskTtlMs || this.isHumanTakeover(item.sid)) continue;
        histories[item.sid] = item.msgs;
        const state = this.getDiagnosisState(item.sid, now);
        if (state && state.updatedAt === item.lastTs) {
          // 原话已有历史记录，避免另存错误提示、截图报错和客户原句。
          const {lastQuestion, lastReply, errorText, pendingTopics, ...compact} = state;
          const safeTrail = compact.visualTrail?.map(({ errorText: _dropErr, ...v }) => v);
          tasks[item.sid] = {
            state: { ...compact, ...(safeTrail?.length ? { visualTrail: safeTrail } : {}) },
            asked: this.getClarificationCount(item.sid) > 0,
          };
        }
      }

      const payload: PersistedSessionState = {
        version: 2, tasks,
        savedAt: now,
        humanTakeover,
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
      // 旧文件没有可靠的问题边界，只恢复接管状态。
      if (parsed.version === 2 && parsed.histories && typeof parsed.histories === 'object') {
        for (const [sid, msgs] of Object.entries(parsed.histories)) {
          if (!Array.isArray(msgs)) continue;
          const clean = msgs.filter(
            (m): m is ChatMessage =>
              Boolean(m) &&
              (m.role === 'user' || m.role === 'assistant') &&
              typeof m.content === 'string' &&
              typeof m.timestamp === 'number',
          );
          const last = clean.at(-1);
          if (last && last.timestamp <= now && now-last.timestamp < taskTtlMs && !this.isHumanTakeover(sid)) {
            const task = parsed.tasks?.[sid];
            if (task?.state?.updatedAt === last.timestamp && last.role === 'assistant') {
              super.mergeDiagnosisState(sid, {
                ...task.state,
                lastQuestion:clean.at(-2)?.content.slice(0,120),
                lastReply:last.content.slice(0,240),
              }, last.timestamp);
              if (task.asked === true) super.incrementClarificationCount(sid);
            }
            for (const msg of clean) {
              super.appendHistory(sid, msg, 24);
            }
            this.persistedHistories.set(sid, super.getHistory(sid));
          }
        }
      }
    } catch {
      // 状态文件损坏或不存在时安全降级为空状态
    }
  }
}
