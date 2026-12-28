import {createHash} from 'node:crypto';
import {correctedOrder, rejectsScreenshot, switchesTask} from '../ai/conversation.js';
import type { SolutionHint } from '../ai/solutionFollowUp.js';

export interface VisitorBubble {
  messageId?: string;
  speaker?: string;
  audioUrls?: string[];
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
  const all = current.length ? current : [latest];
  const speaker = latest.speaker?.trim();
  const recent = all.filter(m=>m.speaker?.trim()===speaker);
  const mixedSpeakers = recent.length !== all.length;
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
    all.map(m => [m.messageId, m.speaker, m.text, m.imageUrls.map(imageIdentity), m.audioUrls?.map(imageIdentity)]),
  ])).digest('hex');
  return { text, imageUrls, fingerprint, speaker, mixedSpeakers };
}

export function computeEffectiveDebounceMs(
  baseMs: number,
  turn: { text: string; imageUrls: string[] },
): number {
  if (baseMs <= 0) return 0;
  const trimmed = turn.text.trim();
  // 客户只发图片还没打字时，大概率紧接着会补发第 2 张图或文字说明，默认至少等 6 秒合并
  if (!trimmed && turn.imageUrls.length > 0) {
    return Math.max(baseMs, 6000);
  }
  // 极短开场白（如“老师”“您好”“在吗”“请问”）后面通常会紧跟正文问题，适当延长合并窗口
  if (trimmed.length <= 6 && !/[？?]/.test(trimmed) && turn.imageUrls.length === 0) {
    return Math.max(baseMs, 5000);
  }
  return baseMs;
}

export class TurnDebounce {
  private readonly pending = new Map<string, { fingerprint: string; since: number; delay: number }>();
  ready(session: string, fingerprint: string, delay: number, now = Date.now()) {
    if (delay <= 0) return true;
    const prev = this.pending.get(session);
    if (!prev || prev.fingerprint !== fingerprint) {
      this.pending.set(session, { fingerprint, since: now, delay });
      if (this.pending.size > 500) {
        for (const [k, v] of this.pending.entries()) {
          if (now - v.since > 30 * 60_000) this.pending.delete(k);
        }
      }
      return false;
    }
    prev.delay = delay;
    if (now - prev.since >= delay) {
      this.pending.delete(session);
      return true;
    }
    return false;
  }
  clear(session: string) {
    this.pending.delete(session);
  }
  isDue(session: string, delay: number, now = Date.now()) {
    const pending = this.pending.get(session);
    if (!pending) return false;
    if (delay <= 0) return true;
    return now - pending.since >= (pending.delay || delay);
  }
  hasPending(now = Date.now()) {
    // 会话较多时巡检一圈可能超过 60 秒，绝不可在 60 秒就删掉已到期的防抖记录，否则下次切回会重新从 0 秒开始无限防抖
    let hasRecent = false;
    for (const [k, v] of this.pending.entries()) {
      const age = now - v.since;
      if (age > 30 * 60_000) {
        this.pending.delete(k);
      } else if (age <= 5 * 60_000) {
        hasRecent = true;
      }
    }
    return hasRecent;
  }
}

export function resolveTurnImages(
  turn: {text:string; imageUrls:string[]; speaker?:string; mixedSpeakers?:boolean},
  previous: import('../store/memoryStore.js').ChatMessage | undefined,
  pending: boolean,
  now = Date.now(),
) {
  if (turn.mixedSpeakers || turn.speaker!==previous?.speaker || turn.imageUrls.length || !pending || previous?.role!=='user' || now-previous.timestamp>=15*60_000
    || switchesTask(turn.text) || correctedOrder(turn.text) || rejectsScreenshot(turn.text) || /已解决/.test(turn.text)) return turn.imageUrls;
  return previous.screenshotUrls ?? [];
}
