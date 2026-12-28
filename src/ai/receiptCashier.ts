import { receiptCashier } from '../domain/confirmedRules.js';
import type { VisionAnalysis } from './vision.js';

const receipt = /收费(?:小票|票据|收据|凭证)|收款小票|小票|收据/;
const operator = /收费员|收费人(?:员)?|收银员|收款人(?:员)?/;
const change = /改|换|设置|调整|是谁|是哪个|怎么[来显]|为什么是|默认|显示的谁|跟谁|谁的名|不是我|名字不对/;

// R18 票面上的收费员与账号管理、统计筛选、隐藏字段和纸张规格是不同问题。
export function receiptCashierReply(text: string, image?: VisionAnalysis, prior = '', lastWorkflow?: string) {
  const t = text.replace(/\s/g, '');
  if (image?.conflict || image?.stepTransition === 'unrelated' || image?.issueType === 'system_bug' ||
      /挂号|发票|统计|权限|隐藏|不显示|打印不全|纸张|尺寸|密码|手机号|退费|退款|改价|改金额|交班|对账|小票(?:的)?(?:内容|模板)|票头|抬头|门店名称|电话|地址|打印机|打印份数|另外|还有个/.test(t)) return;
  const fields = [image?.pageTitle, image?.state, image?.focus, image?.summary].join(' ');
  // 非票据页出现的收费员可能是筛选字段，不沿用旧票种。
  if (image && !receipt.test(fields) && !receipt.test(t)) return;
  const aboutReceipt = receipt.test(t) || receipt.test(fields) || receipt.test(prior);
  if (!aboutReceipt && lastWorkflow !== '小票收费员') return;
  if (operator.test(t) && (change.test(t) || /^(?:是|就是|改)?(?:收费员|收费人|收银员)(?:的)?(?:名字|姓名)?[呢吗？?。]*$/.test(t)))
    return receiptCashier;
  const focus = [image?.focus, image?.summary].join(' ');
  if (operator.test(focus) && receipt.test(fields) && (!t || /这个|这里|名字|姓名|怎么改/.test(t)) &&
      change.test(t || image?.summary || '')) return receiptCashier;
  if ((lastWorkflow === '小票收费员' || operator.test(prior)) &&
      /^(?:那|这个|这里|名字|姓名|这个名字)?(?:怎么改|能改吗|可以改吗|能不能改|在哪改|怎么换|可以换吗|能改成别人吗)[呢吗？?。]*$/.test(t))
    return '不能直接改成其他人的名字。收费小票默认显示收费时登录的成员。';
}
