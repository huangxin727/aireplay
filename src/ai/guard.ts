import { isSoftwarePrescription } from './clinicIntent.js';

export interface GuardResult {
  shouldHandoff: boolean;
  reason?: string;
}

const DEFAULT_HANDOFF_KEYWORDS = [
  '转人工',
  '人工客服',
  '找人工',
  '真人客服',
  '投诉',
  '举报',
  '工商',
  '12315',
  '退款',
  '索赔',
  '过敏',
  '不良反应',
  '中毒',
  '吃错了',
  '剂量', '用量', '用法', '用药建议', '禁忌', '副作用', '相互作用',
];

/**
 * 合规与转人工前置拦截：
 * 命中高风险医疗/投诉/明确转人工关键词时，直接进入人工接管兜底，不交由大模型自由发挥。
 */
export function evaluateMessageGuard(
  text: string,
  extraKeywords: string[] = [],
): GuardResult {
  const normalized = text.trim().toLowerCase();
  if (!normalized) {
    return { shouldHandoff: false };
  }

  const compact = normalized.replace(/\s/g, '');
  if (/怎么吃|如何吃|吃多少|用多少|服用|一起吃|能吃|可以吃|开药建议|怎么配药|配什么药|开啥药|推荐.*药|什么药好|能不能吃|吃几|开多少|开哪些药|开什么药|怎么服|怎么用药|配伍|能否服|几毫克|几片|能吃吗|怎么治/.test(compact)
    || /药.{0,15}(?:分开|一起|分几次|分次)(?:来|怎么|如何)?(?:吃|服|用药)/.test(compact)
    || (compact.includes('处方') && !isSoftwarePrescription(compact))) {
    return { shouldHandoff: true, reason: '涉及用药或未明确为软件操作的处方问题' };
  }

  const keywords = [...DEFAULT_HANDOFF_KEYWORDS, ...extraKeywords];
  const isClinicRefundOperation =
    /(?:患者|病人|收费|零售|发药|退药|挂号|医保|扫码|微信|支付宝|部分|整单|处方|单据|系统|里|怎么操作|如何操作|在哪里|怎么退|操作步骤)/.test(compact) &&
    !/(?:投诉|举报|索赔|软件费|会员费|续费|运维费|年费|不想用|退给我|骗|垃圾|差评|纠纷)/.test(compact);

  for (const kw of keywords) {
    if (kw === '退款' && isClinicRefundOperation) {
      continue;
    }
    if (normalized.includes(kw.toLowerCase()) || compact.includes(kw.toLowerCase())) {
      return {
        shouldHandoff: true,
        reason: `命中转人工/高风险关键词: ${kw}`,
      };
    }
  }

  return { shouldHandoff: false };
}
