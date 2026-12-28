import { registrationTicket } from '../domain/confirmedRules.js';
import type { VisionAnalysis } from './vision.js';

const ticket = /(?:挂号(?:预约)?|排队|取号)(?:的|用的)?(?:小票|票据|凭证|票)|小票.{0,6}(?:挂号|排队)/;
const print = /打印|打小票|打票|小票|纸宽|纸张/;
const size = /尺寸|纸张|纸宽|大小|宽度|规格|毫米|版式|格式|(?:50|58|80)\s*(?:mm|改|换|的纸|$)|(?:改|调|换|打|选|用|支持)(?:成|到)?(?:50|58|80)(?!\d)/i;
const other = /收费小票|收费票据|收费单|收据|发票|处方|病历|语音|库存|药房|追溯码|登录|药盒标签|化验单|退费|退号|取消挂号|补缴|转人工|投诉|密码|远程|打印机型号|蓝牙|换个问题/;
const follow = /^(?:那|这个|这里|我)?(?:怎么打|怎么弄|下一步|怎么操作|找不到|没有|点不了|在哪[里儿]?|没看到|选了|已指定医生|候诊|已诊|未选医生|没选医生|已经选了医生)(?:了|呢|啊|呀)?[？?。!！]*$/;

export function isRegistrationTicket(text: string) {
  const t = text.replace(/\s/g, '');
  return ticket.test(t) || /挂号(?:预约)?(?:单子?)?(?:怎么|如何|在哪|后|完|了)?打印|打印(?:门诊)?挂号|挂号(?:预约)?.{0,8}(?:小票|挂号凭证)/.test(t);
}

/** 只看当前票种和本轮实际可见的字段。候诊人数、排队号不代表选中患者的状态。 */
export function registrationReply(text: string, image?: VisionAnalysis, prior = '', lastReply = '', reminder = false) {
  const t = text.replace(/\[(?:客户|录屏)语音(?:前60秒)?转文字\][:：]/g,'').replace(/\s/g, '');
  if (image?.conflict || image?.stepTransition === 'unrelated' || image?.issueType === 'system_bug' ||
      image?.terminal === '手机' || /手机端|小程序|平板|(?:不是|不打)挂号/.test(t) || other.test(t)) return;
  if (/打印机.{0,8}(?:驱动|连接|安装|脱机)|卡纸|打印空白|打印不全/.test(t)) return;
  const fields = [image?.pageTitle, image?.state, image?.focus, image?.formAnomaly].join(' ');
  const visual = fields + ' ' + (image?.summary ?? '');
  const registrationPage = image?.module === '挂号预约' || image?.pageTitle === '挂号预约' || /挂号(?:预约)?(?:详情|弹窗)/.test(fields) ||
    (/挂号/.test(fields) && /选择医生/.test(fields) && /就诊时间/.test(fields));
  const continuing = isRegistrationTicket(prior) && (reminder || size.test(t) || print.test(t) ||
    follow.test(t) || (!t && registrationPage));
  if (!isRegistrationTicket(t) && !isRegistrationTicket(visual) && !(registrationPage && print.test(t)) && !continuing) return;
  const {size: width, print: path, button, entry, conditions} = registrationTicket;
  if (reminder) {
    // 纠正旧版的通用打印指引，不延续错误的入口或尺寸。
    if (/(?:改|设置|选|调).{0,8}80|【问诊】|【收费】/.test(lastReply) && !/只支持\s*58/.test(lastReply))
      return '更正一下，' + width + path;
    if (size.test(prior) && !/只支持\s*58|仅支持\s*58/.test(lastReply)) return width + path;
    if (lastReply.includes('【保存】左边')) return width;
    if (!lastReply.includes('挂号预约')) return path;
    if (!lastReply.includes('候诊')) return conditions + button;
    return button;
  }
  if ((size.test(t) || size.test(visual)) && !/点不了|不能打印|找不到打印|没有打印/.test(t))
    // 实物凭证也会识别成挂号预约模块，但客户尚未进入软件的挂号弹窗。
    return width + (continuing || (registrationPage && !/凭证|小票/.test(visual)) ? '' : entry);
  const current = t + ' ' + fields;
  if (/未指定医生|没(?:有)?选医生|未选择医生|医生(?:为空|未选)/.test(current) || /不指定医生/.test(t))
    return '这笔挂号要先指定医生。患者处于【候诊】状态后，点弹窗右下角的【打印】。';
  if (/(?:患者|当前|状态|该行|本单|这笔).{0,6}(?:已诊|待签|已退|非候诊)(?!\s*\d)|不在候诊/.test(current) || /^已诊/.test(t))
    return conditions + '请在【挂号预约】选择对应的候诊记录。';
  if (registrationPage && image?.visibleActions?.includes('打印') &&
      !image.disabledOrMissingControls?.some(x => x.includes('打印')) &&
      /已指定医生|已选(?:择)?医生|医生已选/.test(fields) && /(?:当前|患者|状态|本单|该行).{0,6}候诊(?!\s*\d)/.test(fields))
    return '这笔挂号已选医生，患者正在候诊。直接点右下角【保存】左边的【打印】。';
  if (continuing && /找不到|在哪|哪里|没看到/.test(t)) return button;
  return path;
}
