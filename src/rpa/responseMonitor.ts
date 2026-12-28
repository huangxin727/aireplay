type Phase = 'reading' | 'merging' | 'queued' | 'running' | 'ready' | 'retrying' | 'delivering';
type Waiting = { since: number; phase: Phase };

/** 仅保存本进程的计时信息，不存访客消息。每个会话的一轮只计一次。 */
export class ResponseMonitor {
  private readonly waiting = new Map<string,Waiting>();
  private readonly samples: number[] = [];
  private pendingRows = new Map<string,number>();
  private unidentified: number[] = [];
  private readonly drafts = new Map<string,number>();

  clear(resetSamples = false) {
    this.waiting.clear();
    this.pendingRows.clear();
    this.unidentified = [];
    if (resetSamples) this.samples.length = 0;
  }

  observeRows(known: Map<string,number>, unidentified: number[]) {
    this.pendingRows = known;
    this.unidentified = unidentified;
  }

  track(id: string, phase: Phase, since = Date.now()) {
    since = Math.min(since, this.pendingRows.get(id) ?? since);
    this.pendingRows.delete(id);
    const entry = this.waiting.get(id);
    if (entry) entry.phase = phase;
    else this.waiting.set(id,{since,phase});
  }

  transition(id: string, phase: Phase) {
    const entry = this.waiting.get(id);
    if (entry) entry.phase = phase;
  }

  cancel(id: string) { this.waiting.delete(id); this.pendingRows.delete(id); }
  discardDraft(id: string) { this.drafts.delete(id); }

  complete(id: string, draft: boolean, now = Date.now()) {
    this.pendingRows.delete(id);
    const entry = this.waiting.get(id);
    if (entry) {
      this.samples.push(Math.max(0,now-entry.since));
      if (this.samples.length>100) this.samples.shift();
      this.waiting.delete(id);
    }
    if (draft) this.drafts.set(id, now);
    else this.drafts.delete(id);
  }

  status(id: string, now = Date.now()) {
    const entry = this.waiting.get(id);
    if (entry) return {phase:entry.phase,waitMs:Math.max(0,now-entry.since)};
    const pending = this.pendingRows.get(id);
    if (pending !== undefined) return {phase:'reading',waitMs:Math.max(0,now-pending)};
    const draft = this.drafts.get(id);
    if (draft !== undefined) return {phase:'confirming',waitMs:Math.max(0,now-draft)};
  }

  snapshot(now = Date.now()) {
    const counts: Record<Phase,number> = {reading:0,merging:0,queued:0,running:0,ready:0,retrying:0,delivering:0};
    let overdue = 0, longestWaitMs = 0;
    for (const {phase,since} of this.waiting.values()) {
      counts[phase]++;
      longestWaitMs = Math.max(longestWaitMs,now-since);
      if (now-since>=30000) overdue++;
    }
    const unseen = [...this.unidentified];
    for (const [id,since] of this.pendingRows) if (!this.waiting.has(id)) unseen.push(since);
    counts.reading += unseen.length;
    for (const since of unseen) {
      if (now-since>=30000) overdue++;
      longestWaitMs = Math.max(longestWaitMs,now-since);
    }
    let confirming = 0, overdueDrafts = 0;
    for (const [id,since] of this.drafts) {
      if (this.waiting.has(id) || this.pendingRows.has(id)) continue;
      confirming++;
      if (now-since>=30000) overdueDrafts++;
    }
    const samples = this.samples.length;
    return {...counts, overdue, longestWaitMs, confirming, overdueDrafts, samples,
      averageMs: samples ? Math.round(this.samples.reduce((sum,v)=>sum+v,0)/samples) : null,
      maxMs: samples ? Math.max(...this.samples) : null};
  }
}
