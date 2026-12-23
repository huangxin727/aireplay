import type { OrchestratorDecision } from '../ai/orchestrator.js';

interface PendingDecision {
  turn: string;
  created: number;
  state: 'queued' | 'running' | 'failed' | 'ready';
  run: () => Promise<OrchestratorDecision>;
  result?: OrchestratorDecision;
  elapsed?: number;
  retryAt?: number;
  failureShown?: boolean;
  attempts: number;
}

/** 只在后台准备答案。点击、填写、转接必须回到串行巡检，重新核对会话和本轮消息。 */
export class SessionDecisions {
  private readonly items = new Map<string, PendingDecision>();
  private running = 0;

  constructor(private readonly limit = 2) {}

  clear() { this.items.clear(); }
  cancel(id: string) { this.items.delete(id); }

  get(id: string, now = Date.now()) {
    const item = this.items.get(id);
    if (item && item.state !== 'failed' && now - item.created > 180_000) {
      this.cancel(id);
      return;
    }
    return item;
  }

  needsVisit(id: string, now = Date.now()) {
    const item = this.get(id, now);
    return item?.state === 'ready' || (item?.state === 'failed'
      && (!item.failureShown || now >= (item.retryAt ?? Infinity)));
  }

  hasActive(now = Date.now()) {
    for (const id of [...this.items.keys()]) {
      const item = this.get(id, now);
      if (!item) continue;
      if (item.state === 'queued' || item.state === 'running' || item.state === 'ready') return true;
      if (item.state === 'failed' && (!item.failureShown || now >= (item.retryAt ?? Infinity))) return true;
    }
    return false;
  }

  async prepare(id: string, turn: string, run: PendingDecision['run']) {
    const existing = this.get(id);
    if (existing?.turn === turn && !(existing.state === 'failed' && existing.retryAt && Date.now() >= existing.retryAt)) return existing;
    const item: PendingDecision = {
      turn, run, created: Date.now(), state:'queued',
      attempts: existing?.turn === turn ? existing.attempts + 1 : 1,
    };
    this.items.set(id,item);
    const started = this.startNext();
    // 快速命中本地知识时本轮就能完成，耗时的模型请求不占住工作台。
    if (started && item.state === 'running') {
      await Promise.race([started, new Promise(resolve => setTimeout(resolve, 120))]);
    }
    return this.items.get(id) === item ? item : undefined;
  }

  private startNext(): Promise<void> | undefined {
    if (this.running >= this.limit) return;
    for (const id of this.items.keys()) {
      const item = this.get(id);
      if (item?.state !== 'queued') continue;
      item.state = 'running';
      this.running++;
      const start = Date.now();
      return Promise.resolve().then(item.run).then(result => {
        item.result = result;
        item.state = 'ready';
      }, () => {
        item.state = 'failed';
        // 未提交前的模型请求只自动重试一次。七鱼发送绝不在后台重试。
        if (item.attempts < 2) item.retryAt = Date.now() + 3000;
      }).finally(() => {
        item.elapsed = Date.now() - start;
        this.running--;
        void this.startNext();
      });
    }
  }
}
