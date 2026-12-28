import type { OrchestratorDecision } from '../ai/orchestrator.js';

type PreparedDecision = OrchestratorDecision & { mediaText?: string };

interface PendingDecision {
  turn: string;
  media: boolean | 'voice';
  readyAt?: number;
  state: 'queued' | 'running' | 'failed' | 'ready';
  run: () => Promise<PreparedDecision>;
  result?: PreparedDecision;
  elapsed?: number;
  retryAt?: number;
  failureShown?: boolean;
  attempts: number;
}

/** 只在后台准备答案。点击、填写、转接必须回到串行巡检，重新核对会话和本轮消息。 */
export class SessionDecisions {
  private readonly items = new Map<string, PendingDecision>();
  private running = 0;

  private visionRunning = 0;
  private voiceRunning = 0;
  private capacity: number;
  private successes = 0;
  private cooldownUntil = 0;

  constructor(private readonly limit = 4, private readonly taskTimeoutMs = 75_000,
    private readonly ceiling = limit,
    private readonly notify?: (id:string, state:PendingDecision['state']) => void) {
    this.capacity = limit;
  }

  get concurrency() { return this.capacity; }

  private completed(ok: boolean, elapsed: number) {
    if (this.ceiling <= this.limit) return;
    if (!ok || elapsed >= 15_000) {
      this.capacity = this.limit;
      this.successes = 0;
      this.cooldownUntil = Date.now() + 30_000;
    } else if (Date.now() >= this.cooldownUntil &&
      (this.running >= this.capacity || (this.visionRunning >= this.capacity - 1 && this.hasQueuedVision())) &&
      ++this.successes >= 3) {
      this.capacity = Math.min(this.ceiling, this.capacity + 2);
      this.successes = 0;
    }
  }

  private hasQueuedVision() {
    for (const job of this.items.values()) if (job.state === 'queued' && job.media === true) return true;
    return false;
  }

  clear() { this.items.clear(); }
  cancel(id: string) { this.items.delete(id); }

  // 只有真正开始执行才计入模型超时。排队和等待工作台回切期间保留任务，
  // 由巡检在会话结束、消息更新或结果消费后显式取消。
  get(id: string) { return this.items.get(id); }
  ids() { return this.items.keys(); }

  /** 等待过久的结果优先回到聊天区复核，不能直接用旧快照生成草稿或转人工。 */
  readyOverdueIds(minWaitMs: number, now = Date.now()): string[] {
    const ids: string[] = [];
    for (const [id, item] of this.items) {
      if (item.state === 'ready' && item.result && item.readyAt !== undefined && now - item.readyAt >= minWaitMs) {
        ids.push(id);
      }
    }
    return ids;
  }

  /** 当前正在排队或执行中的后台决策任务数，用于多会话背压调度 */
  activeCount(): number {
    let count = 0;
    for (const item of this.items.values()) {
      if (item.state === 'queued' || item.state === 'running') {
        count += 1;
      }
    }
    return count;
  }

  needsVisit(id: string, now = Date.now()) {
    const item = this.get(id);
    return item?.state === 'ready' || (item?.state === 'failed'
      && (!item.failureShown || now >= (item.retryAt ?? Infinity)));
  }

  hasActive(now = Date.now()) {
    for (const item of this.items.values()) {
      if (item.state === 'queued' || item.state === 'running' || item.state === 'ready') return true;
      if (item.state === 'failed' && (!item.failureShown || now >= (item.retryAt ?? Infinity))) return true;
    }
    return false;
  }

  async prepare(id: string, turn: string, run: PendingDecision['run'], media: boolean | 'voice' = false, fastWaitMs = 120) {
    const existing = this.get(id);
    if (existing?.turn === turn && !(existing.state === 'failed' && existing.retryAt && Date.now() >= existing.retryAt)) return existing;
    const item: PendingDecision = {
      turn, run, media, state:'queued',
      attempts: existing?.turn === turn ? existing.attempts + 1 : 1,
    };
    this.items.set(id,item);
    this.notify?.(id,'queued');
    const started = this.startNext();
    // 快速命中本地知识时本轮就能完成，耗时的模型请求不占住工作台。
    if (started && item.state === 'running') {
      await Promise.race([started, new Promise(resolve => setTimeout(resolve, fastWaitMs))]);
    }
    return this.items.get(id) === item ? item : undefined;
  }

  private startNext(): Promise<void> | undefined {
    if (this.running >= this.ceiling) return;
    for (const id of this.items.keys()) {
      const item = this.get(id);
      if (item?.state !== 'queued') continue;
      // 纯语音不占看图名额。最多额外两路，慢请求或限流后回到共享上限。
      const voice = item.media === 'voice';
      if (voice && this.voiceRunning >= 2) continue;
      const extra = Date.now() >= this.cooldownUntil ? this.voiceRunning + Number(voice) : 0;
      const limit = Math.min(this.ceiling, this.capacity + extra);
      if (this.running >= limit) continue;
      if (item.media && this.voiceRunning + this.visionRunning >= Math.max(1, limit - 1)) continue;
      if (item.media === true && this.visionRunning >= Math.max(1, Math.min(4, this.capacity - 1))) continue;
      if (item.media === true) this.visionRunning++;
      if (voice) this.voiceRunning++;
      item.state = 'running';
      this.notify?.(id,'running');
      this.running++;
      const start = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const guardedRun =
        this.taskTimeoutMs > 0
          ? Promise.race([
              Promise.resolve().then(item.run),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('后台决策超时')), this.taskTimeoutMs);
              }),
            ])
          : Promise.resolve().then(item.run);
      return guardedRun.then(result => {
        item.result = result;
        item.readyAt = Date.now();
        item.state = 'ready';
      }, () => {
        item.state = 'failed';
        // 未提交前的模型请求只自动重试一次。七鱼发送绝不在后台重试。
        if (item.attempts < 2) item.retryAt = Date.now() + 3000;
      }).finally(() => {
        if (timer) clearTimeout(timer);
        item.elapsed = Date.now() - start;
        if (this.items.get(id) === item) {
          this.completed(item.state === 'ready', item.elapsed);
          this.notify?.(id,item.state);
        }
        if (item.media === true) this.visionRunning--;
        if (voice) this.voiceRunning--;
        this.running = Math.max(0, this.running - 1);
        while (this.running < this.ceiling) {
          if (!this.startNext()) break;
        }
      });
    }
  }
}
