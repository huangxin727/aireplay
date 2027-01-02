import { traceTaskChanged } from './traceProgress.js';
import { splitBillText } from './billEvidence.js';

// 本轮只保留原单的离散事实。收费、发药、执行相互独立，不由实收差额倒推欠费。
const tasks = [
  'kind',
  'refund',
  'return',
  'price',
  'reprice',
  'balance',
  'debt',
  'dispense',
  'change',
  'records',
] as const;
const payments = ['paid', 'unpaid', 'partial', 'owed', 'refunded'] as const;
const medicines = ['issued', 'pending', 'returned', 'none'] as const;
export type BillingProgress = {
  task: (typeof tasks)[number];
  payment?: (typeof payments)[number];
  medicine?: (typeof medicines)[number];
  executed?: boolean;
  simultaneous?: boolean;
};
export function cleanBillingProgress(value?: BillingProgress): BillingProgress | undefined {
  if (!value || !tasks.includes(value.task)) return;
  const out: BillingProgress = { task: value.task };
  if (value.payment && payments.includes(value.payment)) out.payment = value.payment;
  if (value.medicine && medicines.includes(value.medicine)) out.medicine = value.medicine;
  for (const k of ['executed', 'simultaneous'] as const) if (typeof value[k] === 'boolean') out[k] = value[k];
  return out;
}

export function billingSummary(value?: BillingProgress): string {
  if (!value) return '';
  const taskLabels: Record<BillingProgress['task'], string> = {
    kind: '区分退货与退费',
    refund: '退费核对',
    return: '药房退药',
    price: '收费改价/议价',
    reprice: '收齐后退费重收议价',
    balance: '应收实收差额核对',
    debt: '欠费还款核对',
    dispense: '收费发药衔接',
    change: '已收费改处方核对',
    records: '查询退费流水',
  };
  const paymentLabels: Record<NonNullable<BillingProgress['payment']>, string> = {
    paid: '已收费',
    unpaid: '待收（未收费）',
    partial: '部分收费',
    owed: '已欠费',
    refunded: '已退费',
  };
  const medicineLabels: Record<NonNullable<BillingProgress['medicine']>, string> = {
    issued: '已发药',
    pending: '待发药（未发药）',
    returned: '已退药',
    none: '无药品项',
  };
  const facts = [
    value.payment ? `收款状态=${paymentLabels[value.payment]}` : '',
    value.medicine ? `发药状态=${medicineLabels[value.medicine]}` : '',
    value.executed !== undefined ? `项目已执行=${value.executed ? '是' : '否'}` : '',
    value.simultaneous !== undefined ? `退费同时退药=${value.simultaneous ? '已开启' : '未开启'}` : '',
  ].filter(Boolean);
  return `收费任务：${taskLabels[value.task]}${facts.length ? `。已确认事实：${facts.join('、')}` : ''}`;
}

const partial = /部分收费|部分收款|部分已收|已收部分|收了(?:一)?部分|只收了部分|只收了部分费用/;
const priceIntent =
  /议价|调价|改价|优惠|打折|少收|改.{0,4}(?:金额|价格|实收)|实收.{0,6}(?:改|填|输)|剩下.*不收/;
function status(text: string) {
  const facts: Partial<BillingProgress> = {};
  let conflict = false;
  function set<K extends keyof BillingProgress>(key: K, value: BillingProgress[K]) {
    if (facts[key] !== undefined && facts[key] !== value) conflict = true;
    facts[key] = value;
  }
  // 一个分句可同时说明收款和发药。分开处理否定词，例如“已收费还没发药”。
  for (const clause of text.split(/[，,。；;！!\n]/)) {
    const s = clause.replace(/(?:怎么|如何|在哪|哪里).*[?？]$/, '');
    if (
      /如果|假如|比如|还没退完|未能|未成功|没成功|退药了没|退费了没|还没发完|正在退|是否有|能否|(?:已退费|已发药|已退药|已收费)了没|(?:已发药|已收费|已退费|已退药)后|假设|是否|还是|(?:了|过|费|药)没$|(?:吗|么)[？?]?$|有没有|能不能|不是|并非|不确定|可能|好像|之前|原来是|失败|不成功|打算|准备|要先|需要|先退药|同时退药|退费后|退药后|[？?]$/.test(
        s,
      )
    )
      continue;
    if (
      /已(?:经)?退费|退完费|退费成功|退了费|退费了|费用已退/.test(s) &&
      !/没(?:有)?退费|未退费|部分|没退了费/.test(s)
    )
      set('payment', 'refunded');
    if (partial.test(s) && !/不是|未部分|未收|取消|筛选|按钮|选项/.test(s)) set('payment', 'partial');
    if (
      /(?<!剩余|还需|仍需)待收(?!款?金额|款?[:：]?\s*\d)|未收费|没(?:有)?收(?:过)?费|一分没收/.test(s) &&
      !/没收完|部分/.test(s)
    )
      set('payment', 'unpaid');
    if (
      /已(?:经)?(?:收完费|收费|收款|结清|结算)|收完费了|收费完成|收齐了|收完了|余款已收|补收完了|确认收费了|已经收完了|^(?:显示)?已收$/.test(
        s,
      ) &&
      !/没(?:有)?(?:确认)?收|没补收|部分|已收费项目|未确认收费|没有结清/.test(s)
    )
      set('payment', 'paid');
    if (
      /^(?:是|显示|状态为|已)?欠费(?:了)?$|标记(?:了|为)?欠费|欠费单据|已欠费|显示欠费/.test(s) &&
      !/没|未|取消/.test(s)
    )
      set('payment', 'owed');
    if (/未发药|待发药|没(?:有)?发药|药还?没发|^还?没发$/.test(s)) set('medicine', 'pending');
    if (
      /已(?:经)?发药|发药了|药发了|发完药了|^(?:已发|发了)$/.test(s) &&
      !/没(?:有)?发|未发|部分|分次/.test(s)
    )
      set('medicine', 'issued');
    if (
      /已(?:经)?退药|退药了|药已?退了|退了药|退药成功/.test(s) &&
      !/没(?:有)?退药|未退药|部分|没退了药/.test(s)
    )
      set('medicine', 'returned');
    if (/没有药|不含药|只有诊疗|纯项目/.test(s)) set('medicine', 'none');
    if (/未执行|没(?:有)?执行|没有诊疗|只有药|已撤销执行/.test(s)) set('executed', false);
    else if (/已(?:经)?执行|执行过了|执行了/.test(s)) set('executed', true);
  }
  // 只认明示的选中状态，不能仅凭复选框名称判断开关。
  for (const part of text.replace(/[【】\s]/g, '').split(/[，,。；;！!]/)) {
    if (/如果|是否|吗|[?？]|筛选|不是|不确定/.test(part)) continue;
    if (/仅退费|(?:未|没|没有|取消)(?:勾选|开启|开|勾)(?:退费)?同时退药|同时退药[：:]?(?:未勾选|没勾选|已?关闭|未开启|未选中)/.test(part))
      set('simultaneous', false);
    else if (/已(?:经)?(?:开启|勾选)了?(?:退费)?同时退药|同时退药[：:]?已(?:勾选|开启|选中)/.test(part))
      set('simultaneous', true);
  }
  return { facts, conflict };
}

// R05 只说明项目和药品标记不同，不据此认定药品已发或可退。
export function separateRefundRows(detail: string) {
  const projectReturned = /项目(?:行)?[：: ]*(?:标记|显示)?已退费/.test(detail);
  const otherMedicine = /药品?行[：: ]*(?:未见|无|没有|未标|未退)|药品?还?没退|剩下的药/.test(detail);
  return projectReturned && otherMedicine && !/筛选|不同单|另一单|药品?行[：: ]*已退费/.test(detail);
}

// 明细行的退费状态不能当作整张收费单的状态。
export function mixedRefund(detail: string) {
  return (
    /部分退费|部分已退|退了部分/.test(detail) || separateRefundRows(detail) ||
    (/已退费|退费了|退费成功/.test(detail) && /未退费|没退|退不|不能退|无法退/.test(detail))
  );
}

export function billingFacts(previous: BillingProgress | undefined, text: string, screen = '') {
  const t = text
    .replace(/[ \t【】]/g, '')
    .trim()
    .replace(/不是整单议价|没有(?:用|点|做)整单议价/g, '没用议价');
  if (
    traceTaskChanged(t) ||
    /另一个问题|另一个患者|另外一单|别的单|换个患者|换单|另外问|换个问题|新单|另一位|别的患者|采购|供应商|入库|发票|税票|打印|追[溯朔]|扫码|条形码|医保|会员|运维|续费|统计|营收|发药人|权限|挂号|收费项目设置|手续费|库存/.test(
      t,
    )
  )
    return;
  const prev = cleanBillingProgress(previous);
  let task = prev?.task;
  if (prev?.task === 'kind' && /患者|顾客|门店|卖出|零售/.test(t)) task = 'refund';
  else if (t.includes('退货') && t.includes('退款') && !/码|库存|采购|设备|机器|试剂/.test(t)) task = 'kind';
  else if (/退费[^，,。；;！!]*?(?:信息|记录|明细|流水)|查.*退费商品/.test(t)) task = 'records';
  else if (/应收.*实收|实收.*应收|还显示要收|剩下.*不收/.test(t)) task = 'balance';
  else if (
    /议价|整体调价|收费.{0,8}(?:收错|改价)|收完费.{0,8}修改/.test(t) ||
    ((!!prev || /收费|收完|实收|已收|收款/.test(t)) && /改价|改.{0,5}(?:钱数|金额|价格)/.test(t))
  )
    task = 'price';
  else if (/不退费.*改|已收费.*改处方/.test(t)) task = 'change';
  else if (/退药怎么|怎么退药|如何退药|只退药|退药在哪/.test(t)) task = 'return';
  else if (/还款|欠费.*(?:开|设置|发药|操作|怎么|如何)|(?:怎么|如何|开启|允许).*欠费|欠费.*出库/.test(t))
    task = 'debt';
  else if (
    /退费|患者退|退药/.test(t) &&
    !/(?:重新收费|部分退|退一部分|退了药|退药了|已(?:经)?退药|退费后|已(?:经)?退费)/.test(t) &&
    !['change', 'price', 'balance'].includes(task ?? '')
  )
    task = 'refund';
  else if (
    /同时发药|收费.*怎么发药|收费.*如何发药|接诊.*怎么收费|怎么收费发药/.test(t) ||
    (!task && /收费.*(?:没发药|未发药|忘.*发药)/.test(t))
  )
    task = 'dispense';
  const split = mixedRefund(t + ' ' + screen);
  if (split) task = 'refund';
  const user = status(t);
  if (
    /^(?:已|已经)?(?:把)?(?:剩余|剩下的|剩下|余款|剩下的费用|余下的费用)?(?:都)?(?:收完|收齐|补齐|全部收费完成|收费完成)了?[。！!]*$/.test(
      t,
    ) &&
    prev?.task === 'reprice'
  )
    user.facts.payment = 'paid';
  if (prev?.task === 'debt' && /没(?:有)?欠费|未欠费|不是欠费/.test(t)) task = 'balance';
  if (prev?.task === 'kind' && /供应商|采购/.test(t)) return;
  // 只从整单读取收款状态。明细里的“已退费”不代表整单退完。
  const { header, items } = splitBillText(screen);
  const statement = items.length && items.some(item=>item.includes('退费')) ? header : screen;
  const image = status(
    /筛选|如果|请选择|列表|按钮|未选中|或|多个|不确定|选项|标签|待收.*已收|已收.*待收|已发药.*未发药|未发药.*已发药/.test(
      screen,
    )
      ? ''
      : statement.replace(/[【】]/g, '').replace(/剩余待收(?:款|金额)?/g, '余额'),
  );
  const payment = user.facts.payment ?? image.facts.payment;
  if (!task && payment === 'partial') task = 'balance';
  if (!task && /改.{0,3}实收|实收.{0,4}(?:改|填|输)/.test(t)) task = 'price';
  if (!task && priceIntent.test(t) && /实收/.test(t)) task = 'price';
  if (!task) return;
  const conflict =
    user.conflict ||
    image.conflict ||
    Object.entries(image.facts).some(([k, v]) => {
      const x = user.facts[k as keyof BillingProgress];
      return x !== undefined && x !== v;
    });
  const reset = /更正|说错|看错|不是|没欠费|没有欠费|未欠费|不确定|退费失败|退药失败/.test(t);
  const state: BillingProgress = conflict
    ? { task }
    : { ...(reset ? {} : prev), task, ...image.facts, ...user.facts };
  // 只追踪有改价诉求的原单，不能把实收差额本身推断为部分收费。
  if (
    !split &&
    !conflict &&
    !reset &&
    state.payment !== 'owed' &&
    !/欠费|挂账|还款|换单|不改价/.test(t) &&
    ((state.payment === 'partial' && (priceIntent.test(t) || prev?.task === 'price')) ||
      (prev?.task === 'reprice' &&
        /退药|退费|收齐|收完|已收|收费|议价|改价|余款|下一步|然后|接着|哪里|怎么弄|^$/.test(t)))
  )
    state.task = 'reprice';
  // 收齐时可能同步发药。不要沿用部分收费阶段的未发药标记。
  if (
    prev?.payment === 'partial' &&
    payment === 'paid' &&
    prev.medicine === 'pending' &&
    !user.facts.medicine &&
    !image.facts.medicine
  )
    delete state.medicine;
  if (split) {
    delete state.payment;
    delete state.medicine;
  }
  if (/没(?:有)?退费|未退费/.test(t) && state.payment === 'refunded') delete state.payment;
  if (/没(?:有)?退药|未退药/.test(t) && state.medicine === 'returned') delete state.medicine;
  if (/还款成功|已还款|已经还了|还过了/.test(t) && !/未|没|吗|失败|[？?]/.test(t)) delete state.payment;
  return { state, conflict };
}
