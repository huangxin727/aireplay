export type AlertSeverity = 'warn' | 'error' | 'info';

export interface AlertEvent {
  code: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  /** 业务影响说明 */
  impact?: string;
  /** 建议排查与处理步骤 */
  action?: string;
  /** 当前系统现场快照 */
  context?: string;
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

export function formatAlertMessageText(event: AlertEvent): string {
  const tag =
    event.severity === 'error'
      ? '🚨【严重告警】'
      : event.severity === 'warn'
        ? '⚠️【异常提醒】'
        : event.code.endsWith('_recovered')
          ? '✅【故障恢复】'
          : '✅【系统通知】';
  const timeStr = new Date(event.time).toLocaleString('zh-CN', { hour12: false });
  const lines = [
    `${tag}${event.title}`,
    '────────────────────',
    `问题现象：${event.detail}`,
  ];
  if (event.impact) lines.push(`业务影响：${event.impact}`);
  if (event.action) lines.push(`建议处理：${event.action}`);
  if (event.context) lines.push(`当前现场：${event.context}`);
  lines.push(`告警编码：${event.code}`, `触发时间：${timeStr}`);
  return lines.join('\n');
}

function buildWebhookPayload(url: string, event: AlertEvent): Record<string, unknown> {
  const text = formatAlertMessageText(event);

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
 * - 支持故障恢复闭环通知与控制台一键发送测试告警
 */
export class AlertNotifier {
  private readonly lastSentByCode = new Map<string, number>();
  private readonly activeAlertCodes = new Set<string>();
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
    input: {
      code: string;
      severity: AlertSeverity;
      title: string;
      detail: string;
      impact?: string;
      action?: string;
      context?: string;
    },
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
      if (input.severity === 'error' || input.severity === 'warn') {
        this.activeAlertCodes.add(input.code);
      }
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

  /**
   * 仅当某类告警此前已成功推送过时，发送一次「故障恢复」闭环通知并清除冷却，
   * 避免日常正常启动/恢复产生噪音，同时确保后续若再次故障能第一时间告警。
   */
  async resolve(
    code: string,
    input: { title: string; detail: string; context?: string },
    options?: { now?: number },
  ): Promise<AlertDispatchResult> {
    if (!this.activeAlertCodes.has(code)) {
      return { sent: false, skippedReason: '此前未发送过对应告警，无需推送恢复通知' };
    }
    this.activeAlertCodes.delete(code);
    this.lastSentByCode.delete(code);
    return this.notify(
      {
        code: `${code}_recovered`,
        severity: 'info',
        title: input.title,
        detail: input.detail,
        context: input.context,
      },
      { bypassCooldown: true, now: options?.now },
    );
  }

  hasActiveAlert(code: string): boolean {
    return this.activeAlertCodes.has(code);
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
