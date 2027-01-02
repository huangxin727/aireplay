import { notIssued as unissued } from './confirmedRules.js';
import { missedCode, soldMedicine, traceCode } from './traceability.js';

// 只保存客户确认的阶段。未提供的项为未知，不写入实际码值、金额、单号或助手建议。
const fields = [
  'issued',
  'original',
  'returned',
  'refunded',
  'scanned',
  'chargedAgain',
  'issuedAgain',
] as const;
type Field = (typeof fields)[number];
export type TraceProgress = { task: 'sale' | 'batch' | 'lookup' | 'pending' } & Partial<Record<Field, boolean>>;

export function cleanTraceProgress(value?: TraceProgress): TraceProgress | undefined {
  if (!value || !['sale', 'batch', 'lookup', 'pending'].includes(value.task)) return;
  const out: TraceProgress = { task: value.task };
  for (const k of fields) if (typeof value[k] === 'boolean') out[k] = value[k];
  return out;
}

export function traceSummary(value?: TraceProgress) {
  if (!value) return '';
  const labels: Record<Field, string> = {
    issued: '原单已发药',
    original: '有原包装码',
    returned: '已退药',
    refunded: '已退费',
    scanned: '已补扫',
    chargedAgain: '已重收',
    issuedAgain: '已重新发药',
  };
  const facts = fields
    .filter((k) => value[k] !== undefined)
    .map((k) => labels[k] + (value[k] ? '（是）' : '（否）'));
  return (
    '追溯任务：' +
    { sale: '已售补采', batch: '入库补录', lookup: '查询历史码', pending: '待核实发药状态' }[value.task] +
    (facts.length ? '。客户自述：' + facts.join('、') : '')
  );
}

export function traceTaskChanged(text: string) {
  return /换了?(?:一|另)?(?:张|笔|个)单|另一(?:张|笔|个)(?:订单|单|药)|另外一(?:笔|张)|新的一笔|这不是刚才|不是这(?:笔|张)|(?:其实|说错了|不是[，,。 ]).{0,6}(?:没|未|还没)(?:有)?入库/.test(
    text,
  );
}

export function refundImpact(text: string) {
  return /(?:会不会|是否|真的|实际|影响|原路|到账|退到|退给|扣钱|返钱|重复).{0,12}(?:退钱|退款|退费|钱|金额|支付|患者|顾客|扣款)|(?:退款|退费|退钱).{0,15}(?:会不会|影响|原路|到账|退到|退给|支付|金额|患者|顾客)/.test(
    text,
  );
}

export function traceFacts(
  previous: TraceProgress | undefined,
  text: string,
  workflow?: string,
): TraceProgress | undefined {
  const t = text.trim().replace(/追[朔索塑遡数]码|溯源码/g, '追溯码');
  const newQuestion = traceCode.test(t) && (missedCode.test(t) || /没填|未填|未录|未采|补扫|补采|补录/.test(t));
  const shift =
    traceTaskChanged(t) || /换个问题|另外问|顺便问|另一个问题|打印|发票|挂号|登录|处方修改|改密码/.test(t);
  const prior = shift ? undefined : cleanTraceProgress(previous);
  if (shift && !newQuestion) return;
  const lookup =
    /以前|之前|查询|找回|历史|上次/.test(t) && /查|看|找/.test(t) && /追溯码|原码|采集的码/.test(t);
  if (workflow === '药房发药采码' || workflow === 'R97') return { task: 'pending', issued: false };
  const notIssued = unissued.test(t);
  const isSaleWorkflow = workflow === '已售追溯补采' || workflow === 'R92';
  const isBatchWorkflow = workflow === '入库追溯码' || workflow === 'R82';
  const isR07Workflow = workflow === 'R07';
  const sale = isSaleWorkflow || (soldMedicine(t) && !notIssued);
  const task = lookup
    ? 'lookup'
    : notIssued && (prior?.task !== 'batch' || /收费/.test(t))
      ? 'pending'
      : sale
        ? 'sale'
        : (newQuestion && /入库|还在库|仍在库/.test(t)) || (isBatchWorkflow && !/收费|出库/.test(t))
          ? 'batch'
          : (prior?.task ??
            (isBatchWorkflow || (isR07Workflow && /收费|发药|漏扫|没填|补采|补扫/.test(t))
              ? 'pending'
              : undefined));
  if (!task || (!prior && !newQuestion && !isSaleWorkflow && !isBatchWorkflow && !isR07Workflow)) return;
  const next: TraceProgress = prior ? { ...prior, task } : { task };
  if (notIssued) next.issued = false;
  if (
    prior?.task === 'sale' &&
    /^(?:是的[，, ]*)?(?:退药和退费|这两项|两项|两个)(?:都|已经)*(?:完成了|退了|退好了|办好了|成功了)[。！!]*$/.test(
      t,
    )
  ) {
    next.returned = true;
    next.refunded = true;
  }
  if (task !== 'sale') return next;
  if (!notIssued && (soldMedicine(t) || workflow === 'R92') && !/如果|假如|是否|有没有|是吗|了吗|是不是/.test(t))
    next.issued = true;
  if (/^(?:没有了?|没了|找不到了?|拿不到了?|丢了|没原码|药盒丢了|盒子没了)[。！!]*$/.test(t) || workflow === 'R92')
    next.original = false;
  else if (/^(?:是的|是|能|可以|还在|能找到|有|还有|有原码|还在手上|原盒还在)[。！!]*$/.test(t) && (prior?.issued || next.issued))
    next.original = true;
  // 一次只吸收已经发生的事实，不能把“退了药，怎么退费”当作两步均已完成。
  for (const part of t.split(/[，。,；;！!\n]|(?=(?:还没|未|没有|没)(?:退药|退费))/)) {
    if (
      /如果|假如|假设|是否|是不是|有没有|能不能|可以|会不会|要不要|[吗嘛？?]|准备|打算|应该|怎么|如何|只要|需要|先点|失败|报错|没成功|不成功|没完成|了没|了没有|之后|的话/.test(
        part,
      )
    )
      continue;
    if (
      /拿不到|找不到原码|没找到原码|没找回来|没有原码|没有照片|联系不上|原包装.*(?:丢|不在|找不到)|(?:原盒|药盒|盒子).*(?:丢|没了|不在|找不到)|药.*拿走|患者拿走/.test(
        part,
      )
    )
      next.original = false;
    else if (
      !/没|不|未|其他|别的|同批/.test(part) &&
      /有原码|有照片|有原包装|(?:原盒|原包装|药盒)(?:还)?在|还在手上|拿到.*(?:码|照片)|找到.*原码|照片.*(?:发来|收到)|拍到了/.test(part)
    )
      next.original = true;
    const status = (what: string) => {
      if (
        new RegExp(
          '(?:还没|未|没|没有|并未)(?:有|完成)?' + what + '|' + what + '(?:没|未)(?:有|完成|成功)',
        ).test(part)
      )
        return false;
      if (/没|未|不|别|否|撤销|取消|待|正在|以后|就行|再点|还要|先退|然后|再退|要退/.test(part)) return;
      if (
        new RegExp('(?:刚刚|已|已经|刚|完成了?)' + what + '|' + what + '(?:完成|成功|好了|完了|了)').test(part)
      )
        return true;
    };
    const both = /^(?:我|已|已经|原单)*(?:退药和?退费|退费和?退药)(?:都|已经|已)*(?:成功了?|完成了?|好了|了)$/.test(
      part,
    );
    const returned = both || status('退药'),
      refunded = both || status('退费');
    if (returned !== undefined) next.returned = returned;
    if (refunded !== undefined) next.refunded = refunded;
    if (returned === false || refunded === false) {
      delete next.scanned;
      delete next.chargedAgain;
      delete next.issuedAgain;
    }
    if (next.returned && next.refunded) {
      if (
        (prior?.scanned || prior?.chargedAgain) &&
        /^(?:我|现在|已经|已|又|重新|完成)*(?:发药|发药出库)(?:了|完成|成功)?$/.test(part) &&
        /已|了|完成|成功/.test(part)
      )
        next.issuedAgain = true;
      if (/^(?:码|追溯码|我|已|已经)*(?:补扫|扫|采集)(?:好|完|成功)了?$/.test(part)) next.scanned = true;
      if (status('重新收费') || /^(?:收完费了|收费成功了?)$/.test(part)) next.chargedAgain = true;
      if (status('重新发药') || (next.chargedAgain && status('发药'))) next.issuedAgain = true;
    }
  }
  return next;
}
