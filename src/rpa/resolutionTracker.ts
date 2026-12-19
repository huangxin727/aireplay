import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';

export type ResolutionIssueStatus =
  | 'open'
  | 'confirmed'
  | 'thanked'
  | 'silent_resolved'
  | 'unresolved'
  | 'escalated'
  | 'reopened';

export {classifyResolutionFeedback, type ResolutionFeedbackKind} from '../ai/resolutionFeedback.js';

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
  lastEventAt?: number;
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
  thanked: number;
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
  thanked: number;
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
      r.status === 'confirmed' || r.status === 'thanked' ||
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

  private dirty = false;
  private timer?: NodeJS.Timeout;
  private writing?: Promise<void>;
  private failures = 0;

  constructor(filePath?: string, private readonly warn?: (message:string)=>void) {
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
        thanked: 0,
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
            thanked: Math.max(0, Number(b.thanked) || 0),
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
            lastEventAt: typeof item.lastEventAt==='number' ? item.lastEventAt : undefined,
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
    this.pruneIssues(now);
    if (!this.filePath) return;
    this.dirty = true;
    if (!this.timer && !this.writing) this.scheduleFlush(250);
  }

  private scheduleFlush(delay:number){
    this.timer=setTimeout(()=>{ void this.flush() },delay);
    this.timer.unref();
  }

  // 串行保存内存快照。失败时保留最新状态并重试，不向回复和转接流程抛出存储异常。
  async flush():Promise<void>{
    if (this.timer) clearTimeout(this.timer);
    this.timer=undefined;
    if (this.writing) return this.writing;
    if (!this.filePath || !this.dirty) return;
    const file=this.filePath;
    this.writing=(async()=>{
      while(this.dirty){
        this.dirty=false;
        const tmp=file+'.'+randomUUID()+'.tmp';
        try {
          const payload:PersistedResolutionLedger={
            version:1,savedAt:Date.now(),
            days:Array.from(this.days.values()).sort((a,b)=>a.date.localeCompare(b.date)).slice(-MAX_DAYS_RETAINED),
            issues:Array.from(this.issues.values()),
          };
          const data=JSON.stringify(payload);
          await fsSync.promises.mkdir(path.dirname(file),{recursive:true});
          await fsSync.promises.writeFile(tmp,data,{flag:'wx'});
          await fsSync.promises.rename(tmp,file);
          this.failures=0;
        } catch {
          this.dirty=true;
          await fsSync.promises.unlink(tmp).catch(()=>{});
          if (++this.failures===1) this.warn?.('解决率统计暂时无法保存，已保留内存记录，将自动重试。请检查磁盘空间及写入权限。');
          this.scheduleFlush(Math.min(60000,1000*2**Math.min(6,this.failures-1)));
          break;
        }
      }
    })().finally(()=>{this.writing=undefined});
    return this.writing;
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
      if (!best || (issue.lastEventAt??issue.lastReplyAt) >= (best.lastEventAt??best.lastReplyAt)) {
        best = issue;
      }
    }
    return best;
  }

  // 工作台可能在同一毫秒收到答复和转接通知，按事件先后顺序稳定消除时间并列。
  private touch(issue:ResolutionIssueRecord,now:number){
    issue.lastEventAt=now;
    this.issues.delete(issue.issueId);
    this.issues.set(issue.issueId,issue);
  }

  private matchesModuleOrWorkflow(
    issue: ResolutionIssueRecord,
    module?: string,
    workflowId?: string,
  ): boolean {
    if (workflowId && issue.workflowId) return issue.workflowId === workflowId;
    if (module && issue.module) return issue.module === module;
    return !module && !workflowId || !issue.workflowId && !issue.module;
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
      // 同模块可能同时有多个操作。先按业务范围筛选，再定位最近一次互动。
      const active=this.findLatestIssue(sessionId,now,i=>this.matchesModuleOrWorkflow(i,mod,wf));
      if(active && meta.isUnresolvedFeedback) this.markUnresolved(active,now);
      if(active && (active.status==='open'||active.status==='reopened'||active.status==='unresolved')){
        active.turns++;
        active.lastReplyAt=now;
        this.touch(active,now);
        active.hadClarification ||= isClarify;
        active.answered ||= !isClarify;
        active.lastWasClarify=isClarify;
        active.module ??= mod;
        active.workflowId ??= wf;
        this.persistToDisk(now);
        return {...active};
      }
    }

    // 新建问题记录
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
    const issue=this.findLatestIssue(sessionId,now);
    if(!issue || !issue.answered || issue.status==='confirmed'||issue.status==='escalated')return false;
    const bucket=this.ensureBucket(issue.date);
    // 致谢结束对话，但不能抵消明确的未解决反馈，也不能充当成功确认。
    if(kind==='ack_thanks' && issue.status!=='open' && issue.status!=='silent_resolved')return false;
    if(issue.status==='silent_resolved')bucket.silentResolved=Math.max(0,bucket.silentResolved-1);
    if(issue.status==='thanked')bucket.thanked=Math.max(0,bucket.thanked-1);
    if(issue.status==='unresolved'||issue.status==='reopened')bucket.unresolved=Math.max(0,bucket.unresolved-1);
    issue.status=kind==='ack_thanks'?'thanked':'confirmed';
    bucket[issue.status]++;
    issue.resolvedAt=issue.lastEventAt=now;
    this.persistToDisk(now);
    return true;
  }

  private markUnresolved(issue:ResolutionIssueRecord,now:number){
    if(issue.status==='escalated')return null;
    const bucket=this.ensureBucket(issue.date);
    if(issue.status==='confirmed'||issue.status==='silent_resolved'||issue.status==='thanked'){
      const key=issue.status==='silent_resolved'?'silentResolved':issue.status;
      bucket[key]=Math.max(0,bucket[key]-1);
      if(issue.status!=='thanked'){
        bucket.reopened++;
        issue.reopenedCount++;
        issue.status='reopened';
      } else issue.status='unresolved';
      bucket.unresolved++;
    }else if(issue.status==='open'){
      bucket.unresolved++;
      issue.status='unresolved';
    }
    issue.resolvedAt=undefined;
    this.touch(issue,now);
    return issue;
  }

  recordUnresolved(sessionId:string,opts?:{module?:string;workflowId?:string;now?:number}):ResolutionIssueRecord|null{
    const now=opts?.now??Date.now();
    const issue=this.findLatestIssue(sessionId,now,i=>this.matchesModuleOrWorkflow(i,opts?.module,opts?.workflowId));
    if(!issue || !this.markUnresolved(issue,now))return null;
    this.persistToDisk(now);
    return {...issue};
  }

  /**
   * 登记 AI 回复后客户追问最终转人工或真人坐席手动插话接管（escalatedAfterReply）。
   * 独立于 memoryStore.clearTask 生命周期，避免转人工时丢失负向解决归因。
   */
  recordEscalated(sessionId: string, now = Date.now()): ResolutionIssueRecord | null {
    // 重复的接管、转接通知只能作用于同一个问题，不能向前寻找另一条未结记录。
    const issue=this.findLatestIssue(sessionId,now);
    if(!issue || !['open','unresolved','reopened'].includes(issue.status))return null;
    issue.lastEventAt=now;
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
    let thanked = 0;
    let silentResolved = 0;
    let unresolved = 0;
    let escalatedAfterReply = 0;
    let reopened = 0;

    const days: ResolutionDayStats[] = sortedBuckets.map((b) => {
      served += b.served;
      confirmed += b.confirmed;
      thanked += b.thanked;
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
      thanked,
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
