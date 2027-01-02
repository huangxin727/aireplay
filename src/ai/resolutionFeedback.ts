export type ResolutionFeedbackKind =
  | 'explicit_confirmed'
  | 'ack_thanks'
  | 'explicit_unresolved'
  | 'neutral';

const EXPLICIT_UNRESOLVED_RE =
  /还是不行|还是没用|仍然不行|仍然没用|依然不行|依然没用|没解决|未解决|没有解决|还是找不到|仍然找不到|依然找不到|还是报错|依然报错|仍然报错|还是打不出来|还是打印不了|还是不显示|还是不对|还是没变化|操作了还是|试了还是|照做了还是|改了还是|试过了还是|点不了还是|还是失败|依旧不行/;

const EXPLICIT_CONFIRMED_RE =
  /^(?:嗯|哦|好[的啊嘞呀哦]?|行[的]?|可以|我|已经|这下|现在|刚刚|刚才|终于|都|谢谢[您你]?|[，,。！!~～\s])*(?:好了|搞定了|弄好了|弄完了|可以了|可以用了|解决了|已解决|改好了|打出来了|打印出来了|成功了|正常了|能用了|找到了|弄出来了|设置好了)(?:[，,。！!~～\s]|谢谢[您你]?|感谢[您你]?|多谢[您你]?|老师|好的|辛苦了?|明白[了啦]?|收到[了啦]?|懂了|好哒|啦|哈|啊|哦|了|有其他[再在]问你们?|有问题再问)*$/;

const TOPIC_SWITCH_CONFIRMED_RE =
  /^(?:嗯+|好[的啊]?|已经|我|我已经|刚才|刚刚|这下|现在)?(?:好了|搞定了|弄好了|弄完了|可以了|可以用了|解决了|已解决|改好了|打出来了|成功了|找到了)(?:[，,。！!\s~～]|谢谢|感谢|好的)*(?:另外|再问|还有|顺便|想再|想问|请问|问下|问一下|再请问|麻烦再|对了|换个问题)/;

const ACK_THANKS_RE =
  /^(?:好[的啊哦呢哒滴]?|收到[了啦哦]?|明白[了啦]?|懂了|知道了|了解[了]?|行[的了]?|嗯|[，,。！!~～\s])*(?:谢谢[您你啦哦]?|感谢[您你啦哦]?|多谢[您你]?|辛苦了?|辛苦老师|明白[了啦]?谢谢|收到谢谢|好的谢谢)(?:老师|您|你|啦|哈|啊|哦|了|好的|明白|收到|[，,。！!~～\s])*$/;

export function confirmsThenSwitches(text:string):boolean {
  return TOPIC_SWITCH_CONFIRMED_RE.test(text.trim()) && !EXPLICIT_UNRESOLVED_RE.test(text);
}

export function questionAfterConfirmation(text:string){
  if(!confirmsThenSwitches(text))return text;
  return text.trim().replace(TOPIC_SWITCH_CONFIRMED_RE,'').replace(/^(?:问一下|问下|一下|一个问题|[，,。\s])+/, '') || text;
}

/**
 * 统一客户解决反馈分类器：
 * - explicit_unresolved: 明确未解决/仍然异常（优先判定，避免“好了但还是报错”误算解决）
 * - explicit_confirmed: 明确确认已解决（含“好了，另外问...”换题附带确认）
 * - ack_thanks: 答复后的纯感谢短句（“谢谢/好的谢谢/明白了谢谢/收到谢谢”）
 * - neutral: 普通提问或过渡短语（如“我先看看”“好的”）
 */
export function classifyResolutionFeedback(text: string): ResolutionFeedbackKind {
  // “没用熟练”描述熟悉程度。只去掉末尾客套语，保留“还是没用”和后续新问题。
  const cleaned = (text ?? '').trim().replace(/[，,。\s]+(?:我)?(?:还是|还)?没用熟练(?:[。！!\s]|\[抱拳\])*$/, '');
  if (!cleaned) return 'neutral';
  if (EXPLICIT_UNRESOLVED_RE.test(cleaned)) return 'explicit_unresolved';
  // 有结果、有明确解决措辞且没有新问题。只找到入口或仅致谢不满足条件。
  if (/^(?:有(?:这笔|这条)?(?:出库)?记录|看到(?:这笔)?出库明细了?|查到了)[，,。 ]*(?:数量)?(?:也|都)?(?:对上了|一致|相符)[，,。 ]*(?:已解决|解决了)[。！!，, ]*(?:谢谢)?[。！! ]*$/.test(cleaned)) return 'explicit_confirmed';
  if (EXPLICIT_CONFIRMED_RE.test(cleaned) || TOPIC_SWITCH_CONFIRMED_RE.test(cleaned)) {
    return 'explicit_confirmed';
  }
  if (/我(?:已经|现在|刚刚)?找到了[，,。].{0,25}(?:可以|能)(?:弹出来)?(?:删除|修改|打印|操作)了[，,。 ]*(?:谢谢|感谢)(?:老师|您)?[。！!]*$/.test(cleaned) && !/怎么|为什么|不行|不能|还没找到|但是|[?？]/.test(cleaned)) return 'ack_thanks';
  if (ACK_THANKS_RE.test(cleaned)) return 'ack_thanks';
  // 仅完整的理解反馈可静默，保留“学到了，还有个问题”等新诉求。
  const acknowledgment = cleaned.replace(/\[握手\]|\[抱拳\]|🤝|[，,。！!\s]/gu, '');
  if (/^(?:好的?)?(?:这样也行)?学到了?$/.test(acknowledgment)) return 'ack_thanks';
  return 'neutral';
}
