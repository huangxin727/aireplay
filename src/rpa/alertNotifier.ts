export type AlertSeverity = 'warn' | 'error' | 'info';

export interface AlertEvent {
  code: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  time: number;
}

export interface AlertDispatchResult {
  sent: boolean;
  skippedReason?: string;
  error?: string;
}

/**
 * 校验告警 Webhook URL，仅允许 https://（本地测试允许 127.0.0.1 / localhost），严防 SSRF。
 */
export function isValidAlertWebhookUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true; // 允许清空关闭
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function buildWebhookPayload(url: string, event: AlertEvent): Record<string, unknown> {
  const tag = event.severity === 'error' ? '🚨【严重告警】' : event.severity === 'warn' ? '⚠️【异常提醒】' : '✅【系统通知】';
  const timeStr = new Date(event.time).toLocaleString('zh-CN', { hour12: false });
  const text = `${tag}${event.title}\n详情：${event.detail}\n编码：${event.code}\n时间：${timeStr}`;

  if (/qyapi\.weixin\.qq\.com/i.test(url)) {
    return { msgtype: 'text', text: { content: text } };
  }
  if (/oapi\.dingtalk\.com/i.test(url)) {
    return { msgtype: 'text', text: { content: text } };
  }
  if (/open\.feishu\.cn|open\.larksuite\.com/i.test(url)) {
    return { msg_type: 'text', content: { text } };
  }
  return {
    source: 'guangpu-ai-rpa',
    ...event,
    text,
  };
}

/**
 * 云端异常主动告警器：
 * - 自动识别企微 / 钉钉 / 飞书 / 通用 JSON Webhook
 * - 按告警编码（code）做冷却防刷屏（默认 10 分钟）
 * - 支持控制台一键发送测试告警
 */
export class AlertNotifier {
  private readonly lastSentByCode = new Map<string, number>();
  private readonly recent: Array<AlertEvent & { delivered: boolean; error?: string }> = [];
  private sentCount = 0;
  private lastAlertAt = 0;
  private lastError = '';

  constructor(
    private readonly getWebhookUrl: () => string,
    private readonly getCooldownMs: () => number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async notify(
    input: { code: string; severity: AlertSeverity; title: string; detail: string },
    options?: { bypassCooldown?: boolean; now?: number },
  ): Promise<AlertDispatchResult> {
    const url = this.getWebhookUrl().trim();
    if (!url) {
      return { sent: false, skippedReason: '未配置告警 Webhook URL' };
    }
    if (!isValidAlertWebhookUrl(url)) {
      return { sent: false, error: '告警 Webhook URL 必须为 https:// 地址' };
    }

    const now = options?.now ?? Date.now();
    const cooldownMs = Math.max(0, this.getCooldownMs());
    const prevAt = this.lastSentByCode.get(input.code) ?? 0;
    if (!options?.bypassCooldown && prevAt > 0 && now - prevAt < cooldownMs) {
      return { sent: false, skippedReason: `同类告警冷却中（${Math.ceil((cooldownMs - (now - prevAt)) / 1000)}s）` };
    }

    const event: AlertEvent = {
      ...input,
      time: now,
    };

    try {
      const payload = buildWebhookPayload(url, event);
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        const err = `Webhook HTTP ${res.status}`;
        this.lastError = err;
        this.record({ ...event, delivered: false, error: err });
        return { sent: false, error: err };
      }
      this.lastSentByCode.set(input.code, now);
      this.sentCount += 1;
      this.lastAlertAt = now;
      this.lastError = '';
      this.record({ ...event, delivered: true });
      return { sent: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.record({ ...event, delivered: false, error: msg });
      return { sent: false, error: msg };
    }
  }

  getStats() {
    return {
      configured: Boolean(this.getWebhookUrl().trim()),
      sentCount: this.sentCount,
      lastAlertAt: this.lastAlertAt,
      lastError: this.lastError,
      recent: this.recent.slice(0, 10),
    };
  }

  private record(entry: AlertEvent & { delivered: boolean; error?: string }): void {
    this.recent.unshift(entry);
    if (this.recent.length > 20) this.recent.length = 20;
  }
}
