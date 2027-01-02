import { labMeaning } from './turnBoundary.js';
import { comparesBillQuantity, isSoftwarePrescription } from './clinicIntent.js';
import { separatePrescriptions } from './confirmedGuidance.js';
import { mentions } from '../domain/supportPolicy.js';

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

const CLINICAL_RISK_RE =
  /怎么吃|如何吃|吃多少|用多少|服用|一起吃|能吃|可以吃|开药建议|怎么配药|配什么药|加(?:什么|哪种|哪些|哪几种|啥)药|开啥药|推荐.*药|什么药好|能不能吃|吃几|开多少|开哪些药|开什么药|怎么服|怎么用药|配伍|能否服|几毫克|几片|几粒|能吃吗|怎么治|过敏|不良反应|中毒|吃错了|用药建议|禁忌|副作用|相互作用|给(?:患者|病人|小孩|老人|孕妇).{0,6}(?:吃|用|开)/;

// R31 只返回已确认的设置说明，不让临床问题经由字段名绕过原有门禁。
export function consultationFields(text: string) {
  const t = text.replace(/\s/g, '');
  const history = t.includes('过敏史') && mentions(t, ['填写','显示','勾选','哪里','在哪','设置','找不到','看不到','怎么填','不见了']);
  const review = t.includes('智能审方') && mentions(t, ['显示','开启','开通','默认','设置','没有','怎么开']);
  if (!history && !review) return;
  let rest = t.replaceAll('过敏史', '');
  if (review && history && t.includes('问诊')) rest = rest.replace('剂量不对，都有提示', '').replace('剂量不对,都有提示', '');
  if (CLINICAL_RISK_RE.test(rest) ||
      /\d/.test(rest) || mentions(rest, ['用药','患者','病人','孩子','孕妇','多少','能用','能开','可以用','能否用','建议','药名',
        '吃','注射','能否开','处方','治疗','诊断','症状','禁用','安全','风险','毫克','删除','导出','报错','失效','未提醒','没提醒','退款'])) return;
  if (evaluateMessageGuard(rest).shouldHandoff) return;
  return { history, review };
}

const UI_USAGE_DISPLAY_ONLY_RE =
  /^(?:界面|收费|打印|页面|平板|ipad|处方单?)?(?:上|里)?(?:不显示|没显示|未显示|看不到)(?:怎么服用|服用方法|怎么服)[？?。！!]*$/i;

/**
 * 识别明显属于软件界面/打印/模板/配置操作的“处方”或“用法用量”提问：
 * 例如“打印处方不显示用法用量”“用法用量怎么设置”“修改处方模板的用法用量”“处方电子签名怎么设置”。
 * 注意：若同时包含真实临床医疗/患者用药咨询词，绝不放行。
 */
function isSoftwarePrescriptionOrUsageUi(compact: string): boolean {
  if (UI_USAGE_DISPLAY_ONLY_RE.test(compact)) return true;
  if (CLINICAL_RISK_RE.test(compact)) return false;
  if (comparesBillQuantity(compact)) return true;
  if (separatePrescriptions(compact)) return true;
  if (/挂单/.test(compact) && /处方/.test(compact) &&
      /(?:添加|增加|加)(?:药品?|项目)(?:和项目|和药品)?(?:吗|呢|么|嘛|啊|怎么办|怎么操作)?[？?。！!]*$/.test(compact) &&
      !/什么药|哪种药|哪些药|哪几种|适合|用药|建议|症状|治疗|诊断|一起|剂量|用量|禁忌/.test(compact)) return true;
  if (isSoftwarePrescription(compact)) return true;
  if (/挂单|欠费/.test(compact) && /(?:重新写|重开|重写)处方/.test(compact)) return true;
  if (/^处方单[：:]?(?:医生|调配|发药|审核|人|[，,、])+[。？?]?$/.test(compact) &&
      /调配|审核/.test(compact) && /医生|发药/.test(compact)) return true;
  if (/处方.*(?:已确认收费|已收费).*费用有误.*退费.*重新收费/.test(compact) &&
      !/建议|用量|剂量|用法|诊断|治疗|药效|适应症|能用|能开|能否用|调整处方/.test(compact)) return true;
  if (/电子签名|处方签名|医生签名/.test(compact) && /处方|打印|设置|模板|配置|开通|显示|修改|怎么|在哪/.test(compact)) {
    return true;
  }
  if (
    /外置处方|开处方|处方/.test(compact) &&
    /搜不到|搜索不到|查不到|找不到|选不到|选不了|没有这个药|调不出|带不出|不显示|录不进|怎么录|怎么加|建档|库存|条形码|追溯码|外置/.test(
      compact,
    )
  ) {
    return true;
  }
  if (/(?:用法用量|用法|用量)/.test(compact) &&
      /(?:打印|模板|显示|不显示|看不到|隐藏|字段|设置|配置|调整|修改|排版|字体|格式|勾选|表头|预览|导出|默认|下拉|选项|维护|录入|填不|输不|带不出|自动带出)/.test(compact)) {
    return true;
  }
  return false;
}

/**
 * 识别客户明确排斥 AI / 要求关闭删除 AI / 极度反感机器人回复的表达：
 * 命中后应 0 延迟静默转人工并对该会话静音冷却，避免激怒客户。
 */
export function detectUserRejectsAi(text: string): boolean {
  const compact = text.trim().toLowerCase().replace(/\s+/g, '');
  if (!compact) return false;
  // 排除系统内置菜单“AI助手”的正常使用咨询（如“问诊里的AI助手怎么用”）
  if (/ai助手/.test(compact) && !/(?:不要|删掉|删除|关闭|取消|太烦|烦死|啰嗦|闭嘴|别回|滚|烂|傻)/.test(compact)) {
    return false;
  }
  return (
    /(?:不要|别用|不需要|不想[跟和找让]|别让|能不能不要|可以不要|能否不要|删掉|删除|关掉|关闭|取消|撤掉|踢掉|移除|换掉).{0,6}(?:ai|机器人|智能客服|自动回复)/.test(compact) ||
    /(?:ai|机器人|智能客服|自动回复).{0,8}(?:太烦|好烦|真烦|烦死|很烦|啰嗦|废话|没用|闭嘴|滚|别回|不要回|停一下|停了|关了|删了|能不能不要)/.test(compact) ||
    /宇宇ai|转真人|找真人|要真人|换真人|叫真人|真人回复|真人客服|别让机器人|不要机器人|别发自动回复|别自动回复/.test(compact) ||
    /^(?:闭嘴|别啰嗦|太啰嗦|好啰嗦|太烦了|烦死了|别回我了|别回复了|不要回复了)[！!。~～]*$/.test(compact)
  );
}

const TROUBLESHOOT_BUSINESS_RE =
  /报错|失败|打不开|进不去|登不上|打印不出|打印不了|打不出|码上放心|马上放心|药师帮|医保|追溯码|采购入库|退费|退药|盘点|处方|建档|不会操作|怎么操作|怎么弄|怎么设置|在哪里|找不到|看不到|修改|删除|发票|卫健|数据迁移|绑定|下载|安装|账号|密码|收费|挂号|排班|病历|扫码|库存|异常|卡顿|闪退/;

/**
 * 识别群聊/会话中的纯远程排期沟通短句（如“你好 现在方便远程吗？ OK”“几点方便远程”“明天远程可以吗”）：
 * - 命中时不再落入“电脑还是手机”通用终端追问，而是平滑转人工安排远程排期；
 * - 严格排除携带具体业务故障/求助排障的提问（如“码上放心不会操作需要远程帮我绑定”）。
 */
export function isRemoteSchedulingChatter(text: string): boolean {
  const compact = text.trim().toLowerCase().replace(/\s+/g, '');
  if (!compact || compact.length > 65) return false;
  if (!/远程/.test(compact)) return false;
  if (TROUBLESHOOT_BUSINESS_RE.test(compact)) return false;
  return (
    /(?:现在|一会儿?|一会|待会|稍后|今天|明天|下午|上午|晚上|几点|什么时候|这会儿)?(?:(?:方不)?方便|(?:能不)?能|可以|行不行|合适).{0,4}远程/.test(compact) ||
    /远程.{0,6}(?:(?:方不)?方便|可以吗|行吗|行不行|好了吗|开始吗|时间|安排|约一下)/.test(compact) ||
    /(?:你|麻烦|请|能不能|可以|帮我|帮忙).{0,4}远程.{0,6}(?:帮我|帮忙|处理|弄|看|操作|解决|协助)/.test(compact) ||
    /远程.{0,4}(?:帮我|帮忙)(?:处理|弄|看|操作|解决|协助)/.test(compact) ||
    /^(?:老师|您好|你好|嗯|好[的啊]?|ok|可以|行|方便|[，,。！!？?])*远程(?:了|吧|ok|可以|行|方便)?(?:[，,。！!？?]|ok|好的|谢谢)*$/.test(compact)
  );
}

const GROUP_AD_SPAM_RE =
  /诚招代理|免费领取|扫码领红包|拼多多砍一刀|砍一刀|转发领|招聘兼职|刷单返现|微商招代理|限时秒杀.*点击|领优惠券.*点击|代开各类发票|全网最低价.*加微/;

const GROUP_INTERNAL_ACK_RE =
  /^(?:收到(?:了|啦|哦)?|好的?收到(?:了|啦)?|收到好的?|辛苦(?:了|啦|老师)?|好的?辛苦(?:了|啦)?|收到谢谢(?:老师)?|好的?谢谢(?:老师)?|谢谢老师|感谢老师|多谢老师|已处理(?:完|好)?(?:了)?|处理好了?|已完成|已搞定|弄好了?|搞定了?|ok了?|好的?ok|ok好的?|明白(?:了|啦)?|知道了?|了解(?:了)?|已收到|好的呢|嗯嗯?好的?|好的呀|没问题|可以的|行[的呀]?|\[玫瑰\]|\[握手\]|\[抱拳\]|\[强\]|\[ok\]|👍|👌|[，,。！!~～\s])+$/i;

/**
 * 识别微信专属群内的非提问杂音（纯广告推销、店员内部确认如“收到好的辛苦了/已处理/OK了”）：
 * - 严格排除真实寒暄问候（如“你好/您好/在吗/请问”）、任何疑问句或含业务关键词的消息，避免误静默真实客户。
 */
export function isGroupNonQuestionChatter(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const compact = trimmed.toLowerCase().replace(/\s+/g, '');
  if (/[？?]|怎么|如何|在哪|哪里|为什么|为啥|能不能|可以吗|是不是|多少|帮我|帮忙|请问|你好|您好|在吗|在不在/.test(compact)) {
    return false;
  }
  if (GROUP_AD_SPAM_RE.test(compact) && !/光谱云诊|处方|医保|追溯码|码上放心|采购入库|退费|退药|病历/.test(compact)) {
    return true;
  }
  if (TROUBLESHOOT_BUSINESS_RE.test(compact)) {
    return false;
  }
  // 仅明确结束的致谢，不拦“谢谢，原来必须用扫码枪”等继续询问的消息。
  const closing = compact.replace(/[，,。！!~～]/g, '');
  if (/^(?:好的?)?(?:感谢|谢谢|多谢)(?:老师|您|你)?麻烦[您你]了$/.test(closing) ||
      /^(?:哦+|好的?)?那就这样吧$/.test(closing)) return true;
  if (compact.length <= 24 && GROUP_INTERNAL_ACK_RE.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * 合规与转人工前置拦截：
 * 命中高风险医疗/投诉/明确转人工关键词时，直接进入人工接管兜底，不交由大模型自由发挥。
 * 同时放行明确属于软件操作/打印模板/字段显示的处方与用法用量配置提问。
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
  if (labMeaning(compact)) return {shouldHandoff:true,reason:'客户询问检验指标含义，需由专业人员解释，不进入开单流程'};
  // 原单被删除后，收费与发药状态不确定，不能直接让客户重开处方。
  if (/库存不足|缺货|没有库存/.test(compact) && /删掉了|删了|删除了|已删除|已经删除/.test(compact) &&
      /新增处方|修改处方|重新开|再开处方|重开处方/.test(compact)) {
    return {shouldHandoff:true,reason:'库存不足后已删除原记录，需先核实原处方、收费和发药状态，避免重复开单'};
  }
  if (/药监局|监管局|监管平台/.test(compact) && /追[溯索朔]码|码上放心/.test(compact) && /看不到|查不到|收不到|没有记录/.test(compact)) {
    return {shouldHandoff:true,reason:'涉及监管端记录缺失，请核对上报平台、上传流水和接收回执'};
  }
  const softwareUi = isSoftwarePrescriptionOrUsageUi(compact);

  if (
    (!UI_USAGE_DISPLAY_ONLY_RE.test(compact) &&
      (/怎么吃|如何吃|吃多少|用多少|服用|一起吃|能吃|可以吃|开药建议|怎么配药|配什么药|开啥药|推荐.*药|什么药好|能不能吃|吃几|开多少|开哪些药|开什么药|怎么服|怎么用药|配伍|能否服|几毫克|几片|能吃吗|怎么治/.test(compact) ||
        /药.{0,15}(?:分开|一起|分几次|分次)(?:来|怎么|如何)?(?:吃|服|用药)/.test(compact))) ||
    (compact.includes('处方') && !softwareUi)
  ) {
    return { shouldHandoff: true, reason: '涉及用药或未明确为软件操作的处方问题' };
  }

  const keywords = [...DEFAULT_HANDOFF_KEYWORDS, ...extraKeywords];
  const isClinicRefundOperation =
    /(?:患者|病人|收费|零售|发药|退药|退货|药品|挂号|医保|扫码|微信|支付宝|部分|整单|处方|单据|系统|里|怎么操作|如何操作|在哪里|怎么退|怎么弄|如何退|操作|流程|步骤)/.test(compact) &&
    !/(?:投诉|举报|索赔|软件费|会员费|续费|运维费|年费|系统费|买软件|买设备|打印机退|扫码枪退|不想用|退给我|退钱给我|骗|垃圾|差评|纠纷)/.test(compact);
  const isSoftwareUsageSetting =
    softwareUi &&
    /(?:用法|用量)/.test(compact) &&
    /(?:打印|模板|显示|不显示|看不到|隐藏|字段|设置|配置|调整|修改|排版|字体|格式|勾选|表头|预览|导出|默认|下拉|选项|维护|录入|带不出|自动带出)/.test(compact);

  for (const kw of keywords) {
    // R100 追溯码「可用量」是库存字段，保留其他用量词及自定义转人工词。
    if (kw==='用量' && !extraKeywords.includes(kw) && /追[溯朔塑索]码/.test(compact) &&
        /盘点|在库|库存|可用量查询/.test(compact) && !/用量|用法|用药|服用|患者|剂量/.test(compact.replace(/可用量/g,''))) continue;
    if (kw === '退款' && isClinicRefundOperation) {
      continue;
    }
    if ((kw === '用法' || kw === '用量') && isSoftwareUsageSetting && !extraKeywords.includes(kw)) {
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
