import {createHash} from 'node:crypto';
import {correctedOrder, rejectsScreenshot, switchesTask} from '../ai/conversation.js';
import type { SolutionHint } from '../ai/solutionFollowUp.js';

export interface VisitorBubble {
  messageId?: string;
  staffAnchor?: string;
  priorSolution?: SolutionHint;
  text: string;
  imageUrls: string[];
  afterStaff: boolean;
}

export function imageIdentity(src: string) {
  try {
    const url = new URL(src);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:signature|expires|token|auth_key|x-oss-signature|x-oss-expires)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.href;
  } catch { return src; }
}

export function visitorTurn(messages: VisitorBubble[]) {
  const latest = messages.at(-1);
  if (!latest) return { text: '', imageUrls: [], fingerprint: '' };
  const current = messages.filter(m => m.afterStaff);
  const recent = current.length ? current : [latest];
  const parts: string[] = [];
  for (const bubble of recent) {
    const text = bubble.text.trim();
    if (!text) continue;
    // 七鱼有时把上一气泡的末行单独再渲染一次。保留原始消息指纹用于发前校验。
    if (text.length >= 4 && parts.at(-1)?.split('\n').at(-1)?.trim() === text) continue;
    parts.push(text);
  }
  const text = parts.join('\n');
  const imageUrls = recent.flatMap(m => m.imageUrls);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    current.length > 0, latest.staffAnchor,
    recent.map(m => [m.messageId, m.text, m.imageUrls.map(imageIdentity)]),
  ])).digest('hex');
  return { text, imageUrls, fingerprint };
}

export class TurnDebounce {
  private readonly pending = new Map<string, { fingerprint: string; since: number }>();
  ready(session: string, fingerprint: string, delay: number, now = Date.now()) {
    if (delay <= 0) return true;
    const prev = this.pending.get(session);
    if (!prev || prev.fingerprint !== fingerprint) {
      this.pending.set(session, { fingerprint, since: now });
      if (this.pending.size > 200) {
        for (const [k, v] of this.pending.entries()) {
          if (now - v.since > 10 * 60_000) this.pending.delete(k);
        }
      }
      return false;
    }
    return now - prev.since >= delay;
  }
  clear(session: string) {
    this.pending.delete(session);
  }
  isDue(session: string, delay: number, now = Date.now()) {
    const pending = this.pending.get(session);
    return !!pending && now - pending.since >= delay;
  }
}

export function resolveTurnImages(
  turn: {text:string; imageUrls:string[]},
  previous: import('../store/memoryStore.js').ChatMessage | undefined,
  pending: boolean,
  now = Date.now(),
) {
  if (turn.imageUrls.length || !pending || previous?.role!=='user' || now-previous.timestamp>=15*60_000
    || switchesTask(turn.text) || correctedOrder(turn.text) || rejectsScreenshot(turn.text) || /已解决/.test(turn.text)) return turn.imageUrls;
  return previous.screenshotUrls ?? [];
}
