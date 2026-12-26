export interface BufferedMessage {
  uid: string;
  sessionId: string;
  text: string;
}

type FlushHandler = (batch: {
  uid: string;
  sessionId: string;
  combinedText: string;
  count: number;
  mixedSpeakers?: boolean;
}) => Promise<void> | void;

interface PendingBucket {
  uid: string;
  messages: string[];
  mixedSpeakers?: boolean;
  timer: NodeJS.Timeout;
}

/**
 * 按 sessionId 对连续短消息做防抖合并（例如用户在 2~3 秒内连发 3 条消息），
 * 窗口到期后合并成一次请求交给大模型，提升回复连贯性并节省 Token。
 */
export class SessionMessageDebouncer {
  private readonly buckets = new Map<string, PendingBucket>();

  constructor(
    private readonly windowMs: number,
    private readonly onFlush: FlushHandler,
  ) {}

  enqueue(item: BufferedMessage): void {
    if (this.windowMs <= 0) {
      void this.onFlush({
        uid: item.uid,
        sessionId: item.sessionId,
        combinedText: item.text,
        count: 1,
      });
      return;
    }

    const existing = this.buckets.get(item.sessionId);
    if (existing) {
      clearTimeout(existing.timer);
      if (existing.uid !== item.uid) existing.mixedSpeakers = true;
      // 群聊同一窗口多人发言时只通知人工核对，不拼接跨人的问题和资料。
      existing.messages.push(existing.mixedSpeakers ? '' : item.text);
      existing.timer = this.schedule(item.sessionId);
      return;
    }

    this.buckets.set(item.sessionId, {
      uid: item.uid,
      messages: [item.text],
      timer: this.schedule(item.sessionId),
    });
  }

  cancel(sessionId: string): void {
    const bucket = this.buckets.get(sessionId);
    if (bucket) {
      clearTimeout(bucket.timer);
      this.buckets.delete(sessionId);
    }
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }

  private schedule(sessionId: string): NodeJS.Timeout {
    return setTimeout(() => {
      const bucket = this.buckets.get(sessionId);
      if (!bucket) return;
      this.buckets.delete(sessionId);

      const combinedText = bucket.mixedSpeakers ? '' : bucket.messages.join('\n');
      void this.onFlush({
        uid: bucket.uid,
        sessionId,
        combinedText,
        count: bucket.messages.length,
        ...(bucket.mixedSpeakers ? {mixedSpeakers:true} : {}),
      });
    }, this.windowMs);
  }
}
