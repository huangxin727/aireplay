import type { ChatMessage, SessionDiagnosisState } from '../store/memoryStore.js';
import { allTriedSteps, type TaskBrief } from '../store/taskBrief.js';
import type { VisionAnalysis } from './vision.js';
import { classifyResolutionFeedback } from './resolutionFeedback.js';

export type FrustrationLevel = 'low' | 'medium' | 'high';

export interface FrustrationAssessment {
  score: number;
  level: FrustrationLevel;
  signals: string[];
}

export interface FrustrationInput {
  userText: string;
  history: ChatMessage[];
  diagnosis?: SessionDiagnosisState;
  brief?: TaskBrief;
  vision?: VisionAnalysis;
  /** 可选：显式传入连续追问轮次（未传时自动从 history 中统计 assistant.clarification 次数） */
  clarificationRounds?: number;
}

const URGENT_RE = /急|着急|等着|排队|半天了|快点|赶紧|病人等|患者等|好久|折腾|崩溃|受不了/;
const SHORT_NEG_RE = /^(?:不行|没用|还是不行|一样|错的|不对|打不开|找不到|看不到|没有|算了)[！!。~～]*$/;

/**
 * 隐性受挫度纯函数评分引擎（0–100 分，40 / 70 分档）：
 * 1. 显性焦躁/催促：+25
 * 2. 连续 >=2 轮 unresolved：+30；或单次试后 unresolved（tried.length >= 1）：+15
 * 3. 多轮拉扯无收敛（clarifyCount >= 2 && tried.length >= 2 && blocker）：+20
 * 4. 视觉原地打转（连续 2 张 same_page）：+15
 * 5. 回复骤短且连续否定（前 2 轮平均 >=14 字，近 2 轮均 <=6 字且命中否定短句）：+15
 */
export function assessFrustration(input: FrustrationInput): FrustrationAssessment {
  let score = 0;
  const signals: string[] = [];
  const text = (input.userText ?? '').trim();

  // 1. 显性焦躁/催促 (+25)
  if (URGENT_RE.test(text)) {
    score += 25;
    signals.push('客户表达焦急/排队等待');
  }

  // 2 & 3. 连续未解决反馈 (+30) 或 单次试后未解决 (+15)
  const recentUserMsgs = (input.history ?? [])
    .filter((m) => m.role === 'user')
    .slice(-4)
    .map((m) => m.content.trim());
  const allRecent = [...recentUserMsgs, text];

  let consecutiveUnresolved = 0;
  for (let i = allRecent.length - 1; i >= 0; i -= 1) {
    if (classifyResolutionFeedback(allRecent[i]) === 'explicit_unresolved') {
      consecutiveUnresolved += 1;
    } else {
      break;
    }
  }
  const triedCount = input.brief ? allTriedSteps(input.brief).length : 0;
  if (consecutiveUnresolved >= 2) {
    score += 30;
    signals.push(`连续${consecutiveUnresolved}轮反馈未解决`);
  } else if (consecutiveUnresolved === 1 && triedCount >= 1) {
    score += 15;
    signals.push('按建议操作后仍未解决');
  }

  // 4. 多轮拉扯无收敛 (+20)
  const historyClarifyCount = (input.history ?? []).filter(
    (m) => m.role === 'assistant' && m.clarification,
  ).length;
  const clarifyCount = Math.max(input.clarificationRounds ?? 0, historyClarifyCount);
  const activeBlocker = input.brief?.blockerDetail?.trim() || input.brief?.blocker;
  if (clarifyCount >= 2 && triedCount >= 2 && activeBlocker) {
    score += 20;
    signals.push(`已追问${clarifyCount}轮且尝试${triedCount}步仍卡在「${activeBlocker}」`);
  }

  // 5. 视觉原地打转：连续 2 张 same_page (+15)
  const trail = input.diagnosis?.visualTrail ?? [];
  const samePageStall =
    (input.vision?.stepTransition === 'same_page' && trail.at(-1)?.stepTransition === 'same_page') ||
    (!input.vision &&
      trail.length >= 2 &&
      trail.at(-1)?.stepTransition === 'same_page' &&
      trail.at(-2)?.stepTransition === 'same_page');
  if (samePageStall) {
    score += 15;
    signals.push('连续截图停留在同一页面无进展');
  }

  // 6. 回复骤短且连续否定 (+15)
  if (allRecent.length >= 4) {
    const earlyAvg = (allRecent[0].length + allRecent[1].length) / 2;
    const lateTwoShort = allRecent
      .slice(-2)
      .every((m) => m.length > 0 && m.length <= 6 && SHORT_NEG_RE.test(m));
    if (earlyAvg >= 14 && lateTwoShort) {
      score += 15;
      signals.push('回复明显变短且连续否定');
    }
  }

  const capped = Math.min(100, score);
  const level: FrustrationLevel = capped >= 70 ? 'high' : capped >= 40 ? 'medium' : 'low';
  return { score: capped, level, signals };
}
