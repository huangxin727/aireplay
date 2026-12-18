import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';

export type ResolutionIssueStatus =
  | 'open'
  | 'confirmed'
  | 'silent_resolved'
  | 'unresolved'
  | 'escalated'
  | 'reopened';

export type ResolutionFeedbackKind =
  | 'explicit_confirmed'
  | 'ack_thanks'
  | 'explicit_unresolved'
  | 'neutral';

export interface ResolutionIssueRecord {
  issueId: string;
  sessionId: string;
  date: string;
  module?: string;
  workflowId?: string;
  turns: number;
  status: ResolutionIssueStatus;
  firstReplyAt: number;
  lastReplyAt: number;
  resolvedAt?: number;
  hadClarification: boolean;
  answered: boolean;
  lastWasClarify: boolean;
  reopenedCount: number;
}

export interface DailyResolutionBucket {
  date: string;
  served: number;
  confirmed: number;
  silentResolved: number;
  unresolved: number;
  escalatedAfterReply: number;
  reopened: number;
}

export interface ResolutionDayStats extends DailyResolutionBucket {
  explicitResolutionRate: number | null;
  estimatedResolutionRate: number | null;
  unresolvedRate: number | null;
}

export interface ResolutionStatsSummary {
  served: number;
  confirmed: number;
  silentResolved: number;
  unresolved: number;
  escalatedAfterReply: number;
  reopened: number;
  open: number;
  explicitResolutionRate: number | null;
  estimatedResolutionRate: number | null;
  unresolvedRate: number | null;
  days: ResolutionDayStats[];
}

export interface RecordAiReplyMeta {
  source?: string;
  module?: string;
  workflowId?: string;
  isClarify?: boolean;
  forceNewIssue?: boolean;
  isUnresolvedFeedback?: boolean;
  now?: number;
}

interface PersistedResolutionLedger {
  version: number;
  savedAt: number;
  days: DailyResolutionBucket[];
  issues: ResolutionIssueRecord[];
}

export const RESOLUTION_ISSUE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SILENT_QUIET_MS = 20 * 60 * 1000;
const MAX_DAYS_RETAINED = 30;
const MAX_ACTIVE_ISSUES = 500;

function localDateKey(now = Date.now()): string {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function calcRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  const clamped = Math.max(0, Math.min(numerator, denominator));
  return Number(((100 * clamped) / denominator).toFixed(1));
}

function sanitizeTag(raw?: string): string | undefined {
  const s = (raw ?? '').trim().slice(0, 48);
  return s || undefined;
}

const EXPLICIT_UNRESOLVED_RE =
  /还是不行|还是没用|仍然不行|仍然没用|依然不行|依然没用|没解决|未解决|没有解决|还是找不到|仍然找不到|依然找不到|还是报错|依然报错|仍然报错|还是打不出来|还是打印不了|还是不显示|还是不对|还是没变化|操作了还是|试了还是|照做了还是|改了还是|试过了还是|点不了还是|还是失败|依旧不行/;

const EXPLICIT_CONFIRMED_RE =
  /^(?:嗯+|哦+|好[的啊嘞呀哦]?|行[的]?|可以|我|我已经|已经|这下|现在|刚刚|终于|都|谢谢[您你]?|[，,。！!~～\s])*(?:好了|搞定了|弄好了|弄完了|可以了|可以用了|解决了|已解决|改好了|打出来了|打印出来了|成功了|正常了|能用了|找到了|弄出来了|设置好了)(?:[，,。！!~～\s]|谢谢[您你]?|感谢[您你]?|多谢[您你]?|老师|好的|辛苦了|啦|哈|啊|哦|了|有其他[再在]问你们?|有问题再问)*$/;

const TOPIC_SWITCH_CONFIRMED_RE =
  /^(?:嗯+|好[的啊]?|已经|我)?(?:好了|搞定了|弄好了|弄完了|可以了|可以用了|解决了|已解决|改好了|打出来了|成功了|找到了)[，,。！!\s]*(?:另外|再问|还有|顺便|想再|请问|问下|问一下|再请问|麻烦再|对了)/;

const ACK_THANKS_RE =
  /^(?:好[的啊哦呢]?|收到[了啦哦]?|明白[了啦]?|懂了|了解[了]?|行[的]?|嗯+[嗯]?|[，,。！!~～\s])*(?:谢谢[您你啦哦]?|感谢[您你啦哦]?|多谢[您你]?|辛苦了|辛苦老师|明白[了啦]?谢谢|收到谢谢|好的谢谢)(?:老师|您|你|啦|哈|啊|哦|了|好的|明白|收到|[，,。！!~～\s])*$/;

/**
 * 统一客户解决反馈分类器：
 * - explicit_unresolved: 明确未解决/仍然异常（优先判定，避免“好了但还是报错”误算解决）
 * - explicit_confirmed: 明确确认已解决（含“好了，另外问...”换题附带确认）
 * - ack_thanks: 答复后的纯感谢短句（“谢谢/好的谢谢/明白了谢谢/收到谢谢”）
 * - neutral: 普通提问或过渡短语（如“我先看看”“好的”）
 */
export function classifyResolutionFeedback(text: string): ResolutionFeedbackKind {
  const cleaned = (text ?? '').trim();
  if (!cleaned) return 'neutral';
  if (EXPLICIT_UNRESOLVED_RE.test(cleaned)) return 'explicit_unresolved';
  if (EXPLICIT_CONFIRMED_RE.test(cleaned) || TOPIC_SWITCH_CONFIRMED_RE.test(cleaned)) {
    return 'explicit_confirmed';
  }
  if (ACK_THANKS_RE.test(cleaned)) return 'ack_thanks';
  return 'neutral';
}

function isValidBucket(x: unknown): x is DailyResolutionBucket {
  if (!x || typeof x !== 'object') return false;
  const b = x as Record<string, unknown>;
  return typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date);
}

function isValidIssue(x: unknown): x is ResolutionIssueRecord {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.issueId === 'string' &&
    typeof r.sessionId === 'string' &&
    typeof r.date === 'string' &&
    typeof r.turns === 'number' &&
    typeof r.firstReplyAt === 'number' &&
    typeof r.lastReplyAt === 'number' &&
    typeof r.hadClarification === 'boolean' &&
    typeof r.answered === 'boolean' &&
    (r.status === 'open' ||
      r.status === 'confirmed' ||
      r.status === 'silent_resolved' ||
      r.status === 'unresolved' ||
      r.status === 'escalated' ||
      r.status === 'reopened')
  );
}

/**
 * 24 小时生命周期的轻量脱敏客户问题解决率账本：
 * - 严格区分：显式确认解决 (confirmed) / 静默疑似解决 (silent_resolved) / 明确未解决 (unresolved) / 回复后升级转人工 (escalated) / 重开 (reopened)
 * - 绝不存储客户原话、客服原文或任何 PII，仅落盘结构化脱敏状态与日统计聚合
 * - 原子写盘（tmp + rename），跨重启完整保留近 30 天日统计与近 24 小时活跃条目
 */
export class ResolutionTracker {
  private readonly days = new Map<string, DailyResolutionBucket>();
  private readonly issues = new Map<string, ResolutionIssueRecord>();
  private readonly filePath?: string;

  constructor(filePath?: string) {
    const trimmed = (filePath ?? '').trim();
    this.filePath = trimmed ? path.resolve(trimmed) : undefined;
    this.loadFromDisk();
  }

  getFilePath(): string | undefined {
    return this.filePath;
  }

  private ensureBucket(date: string): DailyResolutionBucket {
    let b = this.days.get(date);
    if (!b) {
      b = {
        date,
        served: 0,
        confirmed: 0,
        silentResolved: 0,
        unresolved: 0,
        escalatedAfterReply: 0,
        reopened: 0,
      };
      this.days.set(date, b);
    }
    return b;
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fsSync.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fsSync.readFileSync(this.filePath, 'utf8')) as Partial<PersistedResolutionLedger>;
      if (Array.isArray(parsed.days)) {
        for (const b of parsed.days.slice(-MAX_DAYS_RETAINED)) {
          if (!isValidBucket(b)) continue;
          this.days.set(b.date, {
            date: b.date,
            served: Math.max(0, Number(b.served) || 0),
            confirmed: Math.max(0, Number(b.confirmed) || 0),
            silentResolved: Math.max(0, Number(b.silentResolved) || 0),
            unresolved: Math.max(0, Number(b.unresolved) || 0),
            escalatedAfterReply: Math.max(0, Number(b.escalatedAfterReply) || 0),
            reopened: Math.max(0, Number(b.reopened) || 0),
          });
        }
      }
      if (Array.isArray(parsed.issues)) {
        const cutoff = Date.now() - RESOLUTION_ISSUE_TTL_MS;
        for (const item of parsed.issues.slice(-MAX_ACTIVE_ISSUES)) {
          if (!isValidIssue(item)) continue;
          if (item.lastReplyAt < cutoff) continue;
          this.issues.set(item.issueId, {
            issueId: item.issueId,
            sessionId: item.sessionId,
            date: item.date,
            module: sanitizeTag(item.module),
            workflowId: sanitizeTag(item.workflowId),
            turns: Math.max(1, Number(item.turns) || 1),
            status: item.status,
            firstReplyAt: item.firstReplyAt,
            lastReplyAt: item.lastReplyAt,
            resolvedAt: typeof item.resolvedAt === 'number' ? item.resolvedAt : undefined,
            hadClarification: Boolean(item.hadClarification),
            answered: Boolean(item.answered),
            lastWasClarify: Boolean((item as Partial<ResolutionIssueRecord>).lastWasClarify),
            reopenedCount: Math.max(0, Number(item.reopenedCount) || 0),
          });
        }
      }
    } catch {
      // 账本文件损坏时不阻断启动
    }
  }

  private pruneIssues(now: number): void {
    const cutoff = now - RESOLUTION_ISSUE_TTL_MS;
    for (const [id, issue] of this.issues.entries()) {
      if (issue.lastReplyAt < cutoff) {
        this.issues.delete(id);
      }
    }
    if (this.issues.size > MAX_ACTIVE_ISSUES) {
      const sorted = Array.from(this.issues.values()).sort((a, b) => a.lastReplyAt - b.lastReplyAt);
      for (const victim of sorted.slice(0, this.issues.size - MAX_ACTIVE_ISSUES)) {
        this.issues.delete(victim.issueId);
      }
    }
  }

  private persistToDisk(now = Date.now()): void {
    if (!this.filePath) return;
    this.pruneIssues(now);
    const dir = path.dirname(this.filePath);
    fsSync.mkdirSync(dir, { recursive: true });
    const sortedDays = Array.from(this.days.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-MAX_DAYS_RETAINED);
    const activeIssues = Array.from(this.issues.values()).sort((a, b) => a.lastReplyAt - b.lastReplyAt);
    const payload: PersistedResolutionLedger = {
      version: 1,
      savedAt: now,
      days: sortedDays,
      issues: activeIssues,
    };
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fsSync.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', flag: 'wx' });
      fsSync.renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        if (fsSync.existsSync(tmp)) fsSync.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  private findLatestIssue(
    sessionId: string,
    now: number,
    predicate?: (issue: ResolutionIssueRecord) => boolean,
  ): ResolutionIssueRecord | undefined {
    const cutoff = now - RESOLUTION_ISSUE_TTL_MS;
    let best: ResolutionIssueRecord | undefined;
    for (const issue of this.issues.values()) {
      if (issue.sessionId !== sessionId) continue;
      if (issue.lastReplyAt < cutoff) continue;
      if (predicate && !predicate(issue)) continue;
      if (!best || issue.lastReplyAt >= best.lastReplyAt) {
        best = issue;
      }
    }
    return best;
  }

  private matchesModuleOrWorkflow(
    issue: ResolutionIssueRecord,
    module?: string,
    workflowId?: string,
  ): boolean {
    if (module && issue.module) return issue.module === module;
    if (workflowId && issue.workflowId) return issue.workflowId === workflowId;
    return true;
  }

  /**
   * 登记一次真实发出的 AI 回复（跳过寒暄）：
   * - 同会话已有活跃未闭环问题时，只累加轮次不重复增加 served
   * - 若 24h 内同模块问题已确认/静默解决且本次因客户反馈未解决再次回复，则标记 reopened 并回退确认数
   */
  recordAiReply(sessionId: string, meta: RecordAiReplyMeta = {}): ResolutionIssueRecord | null {
    const source = (meta.source ?? '').trim();
    if (source.startsWith('greeting')) return null;

    const now = meta.now ?? Date.now();
    const isClarify = meta.isClarify ?? source.startsWith('clarify');
    const mod = sanitizeTag(meta.module);
    const wf = sanitizeTag(meta.workflowId);

    if (!meta.forceNewIssue) {
      // 1. 若存在当前未闭环问题（open / unresolved / reopened），继续归属同一问题
      const active = this.findLatestIssue(
        sessionId,
        now,
        (i) => i.status === 'open' || i.status === 'unresolved' || i.status === 'reopened',
      );
      if (active && this.matchesModuleOrWorkflow(active, mod, wf)) {
        active.turns += 1;
        active.lastReplyAt = now;
        active.hadClarification = active.hadClarification || isClarify;
        active.answered = active.answered || !isClarify;
        active.lastWasClarify = isClarify;
        if (mod && !active.module) active.module = mod;
        if (wf && !active.workflowId) active.workflowId = wf;
        this.persistToDisk(now);
        return { ...active };
      }

      // 2. 若 24h 内该会话同模块曾标记 confirmed / silent_resolved，且本次为未解决反馈引发的新回复 -> 标记 reopened 并回退确认数
      if (meta.isUnresolvedFeedback) {
        const resolved = this.findLatestIssue(
          sessionId,
          now,
          (i) =>
            (i.status === 'confirmed' || i.status === 'silent_resolved') &&
            this.matchesModuleOrWorkflow(i, mod, wf),
        );
        if (resolved) {
          const bucket = this.ensureBucket(resolved.date);
          if (resolved.status === 'confirmed') {
            bucket.confirmed = Math.max(0, bucket.confirmed - 1);
          } else if (resolved.status === 'silent_resolved') {
            bucket.silentResolved = Math.max(0, bucket.silentResolved - 1);
          }
          bucket.reopened += 1;
          bucket.unresolved += 1;
          resolved.status = 'reopened';
          resolved.reopenedCount += 1;
          resolved.resolvedAt = undefined;
          resolved.turns += 1;
          resolved.lastReplyAt = now;
          resolved.hadClarification = resolved.hadClarification || isClarify;
          resolved.answered = resolved.answered || !isClarify;
          resolved.lastWasClarify = isClarify;
          this.persistToDisk(now);
          return { ...resolved };
        }
      }
    }

    // 3. 新建问题记录
    const date = localDateKey(now);
    const bucket = this.ensureBucket(date);
    bucket.served += 1;
    const issue: ResolutionIssueRecord = {
      issueId: `iss-${randomUUID().slice(0, 12)}`,
      sessionId,
      date,
      module: mod,
      workflowId: wf,
      turns: 1,
      status: 'open',
      firstReplyAt: now,
      lastReplyAt: now,
      hadClarification: isClarify,
      answered: !isClarify,
      lastWasClarify: isClarify,
      reopenedCount: 0,
    };
    this.issues.set(issue.issueId, issue);
    this.persistToDisk(now);
    return { ...issue };
  }

  /**
   * 登记客户显式确认解决或答复后感谢。
   * 仅当 AI 已给出过实质答复（answered === true）时生效，绝不把纯追问态误算已解决。
   */
  recordConfirmed(
    sessionId: string,
    kind: 'explicit_confirmed' | 'ack_thanks' = 'explicit_confirmed',
    now = Date.now(),
  ): boolean {
    if (kind !== 'explicit_confirmed' && kind !== 'ack_thanks') return false;
    const issue = this.findLatestIssue(
      sessionId,
      now,
      (i) => i.status === 'open' || i.status === 'unresolved' || i.status === 'reopened' || i.status === 'silent_resolved',
    );
    if (!issue || !issue.answered) return false;

    const bucket = this.ensureBucket(issue.date);
    if (issue.status === 'silent_resolved') {
      bucket.silentResolved = Math.max(0, bucket.silentResolved - 1);
    } else if (issue.status === 'unresolved' || issue.status === 'reopened') {
      bucket.unresolved = Math.max(0, bucket.unresolved - 1);
    }
    bucket.confirmed += 1;
    issue.status = 'confirmed';
    issue.resolvedAt = now;
    this.persistToDisk(now);
    return true;
  }

  /**
   * 登记客户显式反馈未解决（“还是不行/没解决/还是找不到”）：
   * - 对 open 问题转为 unresolved
   * - 对 24h 内已确认或静默解决的同模块问题，标记 reopened 并回退原确认/静默解决计数
   */
  recordUnresolved(
    sessionId: string,
    opts?: { module?: string; workflowId?: string; now?: number },
  ): ResolutionIssueRecord | null {
    const now = opts?.now ?? Date.now();
    const mod = sanitizeTag(opts?.module);
    const wf = sanitizeTag(opts?.workflowId);

    const openIssue = this.findLatestIssue(sessionId, now, (i) => i.status === 'open');
    if (openIssue) {
      const bucket = this.ensureBucket(openIssue.date);
      openIssue.status = 'unresolved';
      openIssue.resolvedAt = undefined;
      bucket.unresolved += 1;
      this.persistToDisk(now);
      return { ...openIssue };
    }

    const resolvedIssue = this.findLatestIssue(
      sessionId,
      now,
      (i) =>
        (i.status === 'confirmed' || i.status === 'silent_resolved') &&
        this.matchesModuleOrWorkflow(i, mod, wf),
    );
    if (resolvedIssue) {
      const bucket = this.ensureBucket(resolvedIssue.date);
      if (resolvedIssue.status === 'confirmed') {
        bucket.confirmed = Math.max(0, bucket.confirmed - 1);
      } else if (resolvedIssue.status === 'silent_resolved') {
        bucket.silentResolved = Math.max(0, bucket.silentResolved - 1);
      }
      resolvedIssue.status = 'reopened';
      resolvedIssue.reopenedCount += 1;
      resolvedIssue.resolvedAt = undefined;
      bucket.reopened += 1;
      bucket.unresolved += 1;
      this.persistToDisk(now);
      return { ...resolvedIssue };
    }

    return null;
  }

  /**
   * 登记 AI 回复后客户追问最终转人工或真人坐席手动插话接管（escalatedAfterReply）。
   * 独立于 memoryStore.clearTask 生命周期，避免转人工时丢失负向解决归因。
   */
  recordEscalated(sessionId: string, now = Date.now()): ResolutionIssueRecord | null {
    const issue = this.findLatestIssue(
      sessionId,
      now,
      (i) => i.status === 'open' || i.status === 'unresolved' || i.status === 'reopened',
    );
    if (!issue) return null;

    const bucket = this.ensureBucket(issue.date);
    if (issue.status === 'unresolved' || issue.status === 'reopened') {
      bucket.unresolved = Math.max(0, bucket.unresolved - 1);
    }
    issue.status = 'escalated';
    issue.resolvedAt = now;
    bucket.escalatedAfterReply += 1;
    this.persistToDisk(now);
    return { ...issue };
  }

  /**
   * 巡检静默归因：
   * 将 AI 已给出实质答复（answered && !lastWasClarify）且静默超过 quietMs（默认 20 分钟）
   * 仍无后续追问、未转人工的 open 问题，归入独立的 `silent_resolved` 桶（绝不混入 `confirmed`）。
   */
  sweepSilentResolved(now = Date.now(), quietMs = DEFAULT_SILENT_QUIET_MS): number {
    let swept = 0;
    for (const issue of this.issues.values()) {
      if (issue.status !== 'open') continue;
      if (!issue.answered || issue.lastWasClarify) continue;
      if (now - issue.lastReplyAt < quietMs) continue;
      issue.status = 'silent_resolved';
      issue.resolvedAt = now;
      this.ensureBucket(issue.date).silentResolved += 1;
      swept += 1;
    }
    if (swept > 0) {
      this.persistToDisk(now);
    }
    return swept;
  }

  getActiveIssue(sessionId: string, now = Date.now()): ResolutionIssueRecord | undefined {
    const found = this.findLatestIssue(sessionId, now);
    return found ? { ...found } : undefined;
  }

  getSummary(daysCount = 7, now = Date.now()): ResolutionStatsSummary {
    const start = new Date(now);
    start.setDate(start.getDate() - Math.max(0, daysCount - 1));
    const earliest = localDateKey(start.getTime());
    const latest = localDateKey(now);

    const sortedBuckets = Array.from(this.days.values())
      .filter((b) => b.date >= earliest && b.date <= latest)
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-daysCount);

    let served = 0;
    let confirmed = 0;
    let silentResolved = 0;
    let unresolved = 0;
    let escalatedAfterReply = 0;
    let reopened = 0;

    const days: ResolutionDayStats[] = sortedBuckets.map((b) => {
      served += b.served;
      confirmed += b.confirmed;
      silentResolved += b.silentResolved;
      unresolved += b.unresolved;
      escalatedAfterReply += b.escalatedAfterReply;
      reopened += b.reopened;
      return {
        ...b,
        explicitResolutionRate: calcRate(b.confirmed, b.served),
        estimatedResolutionRate: calcRate(b.confirmed + b.silentResolved, b.served),
        unresolvedRate: calcRate(b.unresolved + b.escalatedAfterReply, b.served),
      };
    });

    const cutoff = now - RESOLUTION_ISSUE_TTL_MS;
    let open = 0;
    for (const issue of this.issues.values()) {
      if (issue.status === 'open' && issue.lastReplyAt >= cutoff && issue.date >= earliest && issue.date <= latest) {
        open += 1;
      }
    }

    return {
      served,
      confirmed,
      silentResolved,
      unresolved,
      escalatedAfterReply,
      reopened,
      open,
      explicitResolutionRate: calcRate(confirmed, served),
      estimatedResolutionRate: calcRate(confirmed + silentResolved, served),
      unresolvedRate: calcRate(unresolved + escalatedAfterReply, served),
      days,
    };
  }
}
