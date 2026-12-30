import { mentions } from '../domain/supportPolicy.js';
import { detectDomains } from './multiQuestion.js';
import type { VisionAnalysis } from './vision.js';

// R01 只用于无上下文的开场。短句不足以确定客户身份、订单或操作目标。
export function openingQuestion(text: string): string | undefined {
  const t = text.normalize('NFKC').trim().replace(/[?。!]+$/, '');
  if (/^(?:现在|已经)?(?:完事|办完|弄完|处理完|处理好|办好|搞定|解决)(?:了没|了吗|了么|没|没有|了)$/.test(t) &&
      /[?？没吗么]/.test(text))
    return '您想问哪件事的进度？简单说一下要办的事就可以。';
  if (detectDomains(t).length || mentions(t, paymentWords) ||
      mentions(t, ['人工','客服','投诉','退款','退钱','转账','远程','删除','报错','失败'])) return;
  if (t.length <= 40 && /[他她]想问问$/.test(t) && mentions(t,['不懂','不熟悉','不太会']))
    return '可以的，想问的是哪一项操作？';
  const fragment = t.replace(/吧$/, '');
  if (['[姓名]', '[已遮盖]', '[已脱敏]'].includes(fragment) ||
      (/^\p{Script=Han}{2,3}$/u.test(fragment) &&
        '王李张刘陈杨黄赵吴周徐孙马朱胡郭何林罗高郑梁谢宋唐许韩冯邓曹彭曾肖田董潘袁蔡蒋余于杜叶程魏苏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤'.includes(fragment[0])))
    return '您想在系统里做什么操作？说一下要办的事就行，不用发个人信息。';
}

// 已知业务边界只决定该停下、换题还是问一个定位问题，不从数字猜单据状态。
const paymentWords = ['支付','付款','扣款','扣钱','实扣','付了','扣了','收了两次','多扣','多付'];
const mismatchWords = ['对不上','不一样','不一致','金额不对','钱不对','价格不对','多扣','多付','重复扣','扣了两次','收了两次','多收了'];
const amountQuery = '金额对不上，先别改实收或再次付款。请问是在诊所给患者收费，还是购买软件或设备时看到的？';
const pendingQuery = '请先别重复付款。您看到的是付款前的金额，还是已经扣款的账单？';
const pushedQuery = '先别重复收款。请核对患者手机上的支付结果或【收费看板】的流水，这笔是否已经扣款？不用发付款信息。';
export function disputedPayment(text: string) {
  const t = text.normalize('NFKC').replace(/\s/g,'');
  if (!mentions(t, paymentWords)) return false;
  if (mentions(t,mismatchWords)) return true;
  // 不将单号、日期、电话当作价格，也不将客户正常询问分笔付款当作异常。
  const amounts = new Set([...t.matchAll(/(?<![\d./-])\d{1,6}(?:\.\d{1,2})?(?![\d./-])/g)].map(m=>Number(m[0])));
  return amounts.size > 1 && mentions(t,['显示','标价','应付','应收','实际','怎么是','咋是','变成','扣了','实扣','扣款']);
}

export function paymentBoundary(text:string, lastReply?:string, image?:VisionAnalysis) {
  const visible = image && !image.conflict && image.stepTransition!=='unrelated'
    ? [image.state,image.popupErrorText,image.errorText,image.formAnomaly].join(' ') : '';
  const current = [text,visible].join(' ');
  // R06 已推单只能说明操作受阻，不能据此判断钱已到账。只接续刚才的核款问题。
  const pushed = /已推单[，,、。\s]*不可操作|正在处理中的拉卡拉交易流水/.test(current);
  const paidOnBill = image?.bill?.payment === '已收' || image?.bill?.payment === '部分收费';
  const samePayment = lastReply === pushedQuery && !image?.conflict && image?.stepTransition !== 'unrelated' &&
    !/另一|别的单|换单|其他患者|新问题/.test(text);
  const pushedFollow = samePayment &&
    (/扣款|已扣|扣了|付了|已付|付过|支付成功|不知道|不确定|查不到|没到账|处理中|取消不了|无法取消|^(?:是的?|有|没办法确认)[。！!]*$/.test(current.trim()) ||
      paidOnBill);
  if (pushed || pushedFollow) {
    if (samePayment || paidOnBill || image?.conflict ||
        /已经?扣|扣了|扣款成功|支付成功|付过|付了|已经?付|已经?支付|不确定|不知道|查不到|无法取消|取消不了|没到账|重复扣|多扣|异常/.test(current))
      return {reason:'推单或渠道交易受阻，需核实原单及扣款流水',notice:'请先别再次收款，保留原单和支付记录，我请售后核对这笔交易。'};
    return {question:pushedQuery};
  }
  const follow = (lastReply === amountQuery || lastReply === pendingQuery) &&
    (mentions(text,[...paymentWords,'已扣','扣过','付过','已付','收费','软件','设备','患者','不知道','不确定','没付']) || (!text && !!image));
  if (!follow && !disputedPayment(text) && !disputedPayment(visible)) return;
  const unknown = mentions(current,['不确定','不知道','没到账','重复','两次','中断','失败','多扣','多付','多收']);
  const charged = image?.bill?.payment==='已收' || image?.bill?.payment==='部分收费' || current.includes('实际扣款') ||
    mentions(current,['扣了','已扣','扣过','实扣','扣款成功','支付成功','付了','付过','已付','已收款','已支付','已收费','已付款','流水']);
  if (unknown || charged || lastReply===pendingQuery || image?.conflict || mentions(current,['医保','退款','退费','软件','设备','续费','订单'])) {
    return {reason:'支付金额有差异，需核实订单及实际扣款结果',notice:'请先别改金额或重复付款。请保留原单和支付记录，我帮您转人工核对。'};
  }
  const clinic = image?.page==='收费单' || image?.page==='零售收费' || mentions(current,['患者','收费单','收费页面','诊所收费']);
  return {question: follow || clinic ? pendingQuery : amountQuery};
}

export function labMeaning(text:string) {
  const t=text.toUpperCase().replace(/\s/g,'');
  if (mentions(t,['怎么开','开单','打印','录入','检验单','项目','关联','同步','收费','检测中','导入','查不到','绑定','设置','报告单','不显示'])) return false;
  const marker = ['SAA','CRP','血常规','血清淀粉样蛋白','C反应蛋白','白细胞','血糖','甲乙流'];
  return mentions(t,marker) && (mentions(t,['检查什么','查什么','测什么','代表什么','啥意思','是什么意思','什么指标','正常吗','怎么看结果','偏高','偏低']) ||
    marker.some(name=>t===name+'?'||t===name+'？'));
}
