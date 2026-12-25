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

export interface HandoffTicketInput {
  sessionId: string;
  visitorName?: string;
  category?: string;
  customerQuery: string;
  collectedFacts?: string[];
  imageSummary?: string;
  reason: string;
  handoffSummary?: string;
}

export const HANDOFF_TICKET_DEDUP_MS = 60_000;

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

export function formatHandoffTicketMarkdown(ticket: HandoffTicketInput, now = Date.now()): string {
  const timeStr = new Date(now).toLocaleString('zh-CN', { hour12: false });
  const visitorLabel = ticket.visitorName?.trim()
    ? `${ticket.visitorName.trim()}（${ticket.sessionId}）`
    : ticket.sessionId;
  const lines = [
    '### 📋 《AI客服预诊断交接单》',
    `- **客户/会话**：${visitorLabel}`,
  ];
  if (ticket.category?.trim()) {
    lines.push(`- **业务分类**：${ticket.category.trim()}`);
  }
  lines.push(`- **转人工原因**：${ticket.reason.trim() || '需人工介入核实'}`);
  lines.push(`- **客户原问**：${ticket.customerQuery.trim() || '（无文字内容）'}`);
  const facts = (ticket.collectedFacts ?? []).map((f) => f.trim()).filter(Boolean);
  if (facts.length > 0) {
    lines.push(`- **已收集事实**：${facts.join('；')}`);
  }
  if (ticket.imageSummary?.trim()) {
    lines.push(`- **截图预诊断**：${ticket.imageSummary.trim()}`);
  }
  if (ticket.handoffSummary?.trim()) {
    lines.push(`- **AI预诊断摘要**：${ticket.handoffSummary.trim()}`);
  }
  lines.push(`- **触发时间**：${timeStr}`);
  return lines.join('\n');
}

function buildHandoffTicketPayload(
  url: string,
  ticket: HandoffTicketInput,
  now: number,
): Record<string, unknown> {
  const markdown = formatHandoffTicketMarkdown(ticket, now);
  if (/qyapi\.weixin\.qq\.com/i.test(url)) {
    return {
      msgtype: 'markdown',
      markdown: { content: markdown },
    };
  }
  if (/oapi\.dingtalk\.com/i.test(url)) {
    return {
      msgtype: 'markdown',
      markdown: {
        title: 'AI客服预诊断交接单',
        text: markdown,
      },
    };
  }
  if (/open\.feishu\.cn|open\.larksuite\.com/i.test(url)) {
    return {
      msg_type: 'text',
      content: { text: markdown },
    };
  }
  return {
    source: 'guangpu-ai-rpa',
    type: 'handoff_ticket',
    time: now,
    ticket,
    markdown,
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
  private readonly lastHandoffSentBySession = new Map<string, number>();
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

  /**
   * 推送结构化《AI客服预诊断交接单》至企微/钉钉/飞书内部客服群：
   * - 独立使用按 sessionId 的短去重（默认 60 秒），不受 10 分钟全局告警冷却影响
   * - 未配置或非法 Webhook URL 时安全返回 false 不抛错
   */
  async notifyHandoffTicket(
    ticket: HandoffTicketInput,
    options?: { now?: number; dedupWindowMs?: number },
  ): Promise<boolean> {
    const url = this.getWebhookUrl().trim();
    if (!url || !isValidAlertWebhookUrl(url)) {
      return false;
    }

    const now = options?.now ?? Date.now();
    const dedupMs = Math.max(0, options?.dedupWindowMs ?? HANDOFF_TICKET_DEDUP_MS);
    const sid = (ticket.sessionId || '').trim() || 'unknown-session';
    const prevAt = this.lastHandoffSentBySession.get(sid) ?? 0;
    if (dedupMs > 0 && prevAt > 0 && now - prevAt < dedupMs) {
      return false;
    }

    const event: AlertEvent = {
      code: `handoff_ticket:${sid}`,
      severity: 'info',
      title: `AI客服预诊断交接单 [${ticket.visitorName?.trim() || sid}]`,
      detail: ticket.reason || '需人工介入',
      context: ticket.handoffSummary || ticket.customerQuery,
      time: now,
    };

    try {
      const payload = buildHandoffTicketPayload(url, ticket, now);
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        const err = `Handoff Webhook HTTP ${res.status}`;
        this.lastError = err;
        this.record({ ...event, delivered: false, error: err });
        return false;
      }
      this.lastHandoffSentBySession.set(sid, now);
      if (this.lastHandoffSentBySession.size > 500) {
        for (const [k, ts] of this.lastHandoffSentBySession.entries()) {
          if (now - ts >= Math.max(dedupMs, HANDOFF_TICKET_DEDUP_MS)) {
            this.lastHandoffSentBySession.delete(k);
          }
        }
      }
      this.sentCount += 1;
      this.lastAlertAt = now;
      this.lastError = '';
      this.record({ ...event, delivered: true });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.record({ ...event, delivered: false, error: msg });
      return false;
    }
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
