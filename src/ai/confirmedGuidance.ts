import { mentions } from '../domain/supportPolicy.js';
import { serviceRules } from '../domain/confirmedRules.js';
import { missedCode, soldMedicine, traceCode } from '../domain/traceability.js';
import type { SessionDiagnosisState } from '../store/memoryStore.js';
import type { VisionAnalysis } from './vision.js';

type Rule = keyof typeof serviceRules;
type Advice = { id: Rule; text: string; slot?: 'traceDeletePage' } | { id: Rule; reason: string; notice: string };
const answer = (id: Rule, text: string): Advice => ({ id, text });
const matches = (text: string, ...terms: string[]) => mentions(text, terms);

// R21 只判断处方拆分、打印操作。用药安全检查仍由前置门禁优先执行。
export function separatePrescriptions(t: string) {
  return (
    t.includes('口服') &&
    matches(t, '针剂', '输液', '打针', '注射') &&
    matches(t, '处方', '开方', '打印') &&
    matches(t, '分开', '分处方', '分两张', '分成', '打印', '怎么操作', '如何操作') &&
    !matches(
      t,
      '怎么用',
      '同用',
      '一起用',
      '同时用',
      '一起打',
      '能打吗',
      '怎么打针',
      '混用',
      '配伍',
      '剂量',
      '治疗',
      '用药',
      '禁忌',
      '配药',
      '药效',
    )
  );
}

export function renewalRequest(t: string) {
  if (
    matches(
      t,
      '医保',
      '会员',
      '药品',
      '库存',
      '批次',
      '批号',
      '生产日期',
      '药师帮',
      '打印机',
      '合同',
      '运维',
      '退款',
      '对接',
      '短信',
      '发票',
    )
  )
    return false;
  const software = matches(t, '软件', '云诊', '系统', '账号', '服务期');
  return (
    (t.includes('续费') && (software || matches(t, '怎么续费', '哪里续费', '在哪续费', '续费入口', '续费在哪'))) ||
    (software && matches(t, '有效期', '到期时间', '什么时候到期', '使用期限', '剩余天数', '软件到期', '云诊到期'))
  );
}

interface Turn {
  text: string;
  previous?: string;
  state?: SessionDiagnosisState;
  image?: VisionAnalysis;
}

function deletionPage(t: string, image?: VisionAnalysis) {
  const pages = [
    '码上放心',
    '批次信息',
    '药品档案',
    '库存信息',
    '采购入库',
    '收费单',
    '药房',
    '追溯码管理',
    '追溯码页面',
  ];
  const current = pages.find((page) => t.includes(page));
  if (current) return current;
  return pages.find((page) => image?.pageTitle?.includes(page)) ?? pages.find((page) => image?.page === page);
}

// R22 在拿到页面之前不判定可以或不可以删除。不记录客户发来的实际码值。
function deletion(
  t: string,
  previous: string,
  state?: SessionDiagnosisState,
  image?: VisionAnalysis,
): Advice | undefined {
  const following = state?.workflowId === 'R22';
  const request =
    matches(t, '删除', '删掉', '删吗', '能删', '清掉', '清除') &&
    (traceCode.test(t) ||
      traceCode.test(image?.pageTitle ?? '') ||
      (traceCode.test(previous) && !matches(t, '处方', '病历', '单据', '档案', '入库单', '收费单')));
  if (!request && !following) return;
  // 已售、漏采和错绑仍由原单风险流程处理，不能被“在哪个页面”抢先回答。
  if (
    state?.trace?.task === 'sale' ||
    soldMedicine(t) ||
    soldMedicine(image?.state ?? '') ||
    soldMedicine(previous) ||
    missedCode.test(t) ||
    matches(t, '上传失败', '重复流向', '删单', '已售', '错绑', '退药', '退费', '已删除', '删除了')
  )
    return;
  const page = deletionPage(t, image);
  if (!request && !(page || image || matches(t, '用完', '保留', '不知道', '不清楚', '还在', '没了', '没有了'))) return;
  if (!request && matches(t, '怎么入库', '怎么收费', '怎么发药', '打印', '怎么上传', '盘点', '报损')) return;
  const location =
    page ??
    (!image && !following
      ? (deletionPage(previous) ?? deletionPage(state?.page ?? state?.visualTrail?.at(-1)?.page ?? ''))
      : undefined);
  if (location) {
    return {
      id: 'R22',
      reason: '需核实【' + location + '】中追溯码的删除条件',
      notice: '【' + location + '】里的追溯码先保留，我请售后核对这条记录能否删除。',
    };
  }
  if (state?.askedSlots?.includes('traceDeletePage')) {
    if (state.workflowId === 'R22' && state.lastReply === serviceRules.R22.locate)
      return { id: 'R22', reason: '追溯码记录位置仍不明确', notice: '先保留这条记录，我请售后帮您定位。' };
    return answer('R22', serviceRules.R22.locate);
  }
  return { id: 'R22', slot: 'traceDeletePage', text: serviceRules.R22.ask };
}

// 两种终端的扫码选药与销售采集分开判断。手机端顺序不外推至电脑。
function retail(t: string, previous: string, state?: SessionDiagnosisState, image?: VisionAnalysis) {
  const terminal = image?.terminal && image.terminal !== '未知' ? image.terminal : state?.terminal;
  const desktop =
    matches(t, '电脑', '网页') || ((terminal === '电脑' || terminal === '网页') && !matches(t, '手机', 'app'));
  const mobile = !desktop && (matches(t, '手机', 'app', '移动端') || terminal === '手机');
  const screen = [image?.page, image?.pageTitle, image?.state, image?.formAnomaly].join(' ');
  // 支付弹窗可能同时展示置灰的欠费、医保等选项，按钮名不能说明当前支付状态。
  if (
    (state?.billing?.payment && state.billing.payment !== 'unpaid') ||
    matches(t, '欠费', '医保', '议价', '退费', '退药') ||
    matches(
      t + screen,
      '收款失败',
      '已扣款',
      '已收费',
      '收费成功',
      '部分收费',
      '已欠费',
      '存在欠费',
      '医保结算中',
      '退费中',
      '已退费',
      '已发药',
      '已出库',
      '上传失败',
      '采购入库',
    )
  )
    return;
  const cash =
    matches(t, '现金收费', '现金收款', '现金结算') || (matches(t, '收费', '收款') && (t + screen).includes('现金'));
  const amount =
    matches(t, '输入', '实收', '金额', '数字') &&
    matches(
      t,
      '不变',
      '不动',
      '变0',
      '变成0',
      '变为0',
      '变零',
      '归零',
      '不能改',
      '改不了',
      '可以改',
      '能改',
      '输不',
      '自动清零',
    );
  const follow =
    state?.workflowId === 'R23' &&
    !desktop &&
    (!image || matches(screen, '零售收费', '收费单', '现金', '实收', '零售价'));
  if (matches(t, '已经设置', '有零售价', '已经填', '设置过', '有价格', '零售价有', '零售价已')) return;
  if (
    (follow || (mobile && cash)) &&
    matches(t, '实收', '金额') &&
    matches(t, '可以改', '能改') &&
    !matches(t, '不能改', '变0', '变成0', '归零', '不变', '不动', '输不')
  ) {
    return answer('R23', serviceRules.R23.edit);
  }
  if (follow && (amount || (!t && image) || matches(t, '没设置', '没填', '没有价格', '零售价为空'))) {
    return answer('R23', amount && !image ? serviceRules.R23.retry : serviceRules.R23.price);
  }
  if (mobile && cash && amount) return answer('R23', serviceRules.R23.start);

  const sale =
    matches(t, '零售', '买药', '卖药', '收费', '出库', '发药') ||
    image?.page === '零售收费' ||
    (matches(previous, '零售', '买药', '卖药', '收费', '发药') && !matches(previous, '入库', '采购')) ||
    state?.workflowId === 'R24';
  if (
    !sale ||
    missedCode.test(t) ||
    matches(t, '入库', '采购', '批次', '扫不上', '扫不出', '绑定', '删除', '重复', '未上传', '已售', '拆零', '退货')
  )
    return;
  const both = matches(t, '条形码', '条码', '商品码') && t.includes('追溯码');
  if (both || (mobile && t.includes('追溯码') && matches(t, '扫码', '扫追溯码', '回填', '怎么扫', '先扫', '直接扫'))) {
    return answer('R24', desktop ? serviceRules.R24.identify : serviceRules.R24.mobile);
  }
  if (state?.workflowId === 'R24' && matches(t, '怎么上传', '会上传', '能上传', '哪里看', '怎么查'))
    return answer('R24', serviceRules.R24.upload);
}

function stock(t: string, state?: SessionDiagnosisState, image?: VisionAnalysis) {
  const fields = [image?.pageTitle, image?.state, image?.formAnomaly, image?.focus, image?.summary].join(' ');
  const importing = matches(t, '药师帮') || (image?.page === '采购入库' && fields.includes('药师帮'));
  const supplierField = matches(t + fields, '生产日期', '批号', '有效期', '效期', '有效日期');
  const missing = matches(
    t,
    '不显示',
    '没显示',
    '不能自动',
    '没有自动',
    '没带',
    '未带出',
    '没有带出',
    '没填',
    '不带',
    '没有回填',
    '没回填',
    '不自动',
    '空白',
    '不识别',
    '没识别',
    '空的',
    '不能识别',
  );
  if (
    !matches(
      t,
      '追溯码',
      '错了',
      '对不上',
      '重复',
      '待入库',
      '数量',
      '已入库',
      '导入失败',
      '匹配不到',
      '未匹配',
      '价格',
      '不匹配',
      '药品名称',
    ) &&
    !matches(image?.formAnomaly ?? '', '未匹配', '编码不匹配')
  ) {
    if (
      state?.workflowId === 'R26' &&
      matches(t, '大部分', '其他', '其它', '别的', '有的', '有些', '这一单', '这单') &&
      matches(t, '显示', '带出', '回填', '能识别', '没填', '有的')
    )
      return answer('R26', serviceRules.R26.other);
    if (importing && missing && supplierField) return answer('R26', serviceRules.R26.fields);
  }

  if (
    matches(
      t,
      '发药',
      '出库',
      '退药',
      '退费',
      '漏扫',
      '追溯',
      '批次错',
      '上传',
      '有效期改',
      '报损错',
      '已报损',
      '撤销',
      '未提交',
      '发货单',
      '采购入库',
      '录错',
      '可售',
      '锁定',
      '禁售',
      '盘盈',
    )
  )
    return;
  const prior = state?.workflowId === 'R27';
  const expired =
    matches(t, '过期药', '药品过期', '已过期', '过期了', '过期的药') &&
    !matches(t, '没过期', '没有过期', '未过期', '不是过期', '还没');
  if (expired && matches(t, '报损', '盘点', '盘亏', '库存怎么处理')) return answer('R27', serviceRules.R27.expired);
  if (prior && matches(t, '报损', '再盘点', '两个都')) return answer('R27', serviceRules.R27.once);
  if (prior && state.lastReply === serviceRules.R27.expired) return;
  if (prior && matches(t, '填多少', '数量', '实盘数', '原来那个')) return answer('R27', serviceRules.R27.count);
  const shortage = matches(
    t,
    '实货少',
    '实物少',
    '实际少',
    '实际库存少',
    '账多实少',
    '库存比实物多',
    '库存比实货多',
    '实物比系统少',
  );
  if (shortage && matches(t, '中药', '饮片', '库存', '盘点', '报损') && !matches(t, '丢失', '被盗', '多录', '系统少了'))
    return answer('R27', serviceRules.R27.loss);
}

export function confirmedGuidance({ text, previous = '', state, image }: Turn): Advice | undefined {
  if (image?.conflict || image?.stepTransition === 'unrelated' || image?.issueType === 'system_bug') return;
  const t = text.trim().toLowerCase().replace(/\s+/g, '');
  if (matches(t, '权限不足', '扣款', '不到账', '投诉', '退款', '转人工', '密码', '验证码', '帮我操作')) return;
  const remove = deletion(t, previous, state, image);
  if (remove) return remove;
  if (image?.hasErrorPopup || image?.popupErrorText || image?.errorText) return;
  const printTogether = matches(t, '印在一张', '打在一张', '同一张', '还是一张', '一张纸', '打印到一张');
  if (
    state?.workflowId === 'R21' &&
    (printTogether || matches(t, '分开打印', '怎么分开', '在哪里设置', '打印设置') || separatePrescriptions(t))
  ) {
    return answer('R21', serviceRules.R21.print);
  }
  if (separatePrescriptions(t)) {
    return answer('R21', serviceRules.R21.start + (printTogether ? serviceRules.R21.print : ''));
  }
  return retail(t, previous, state, image) ?? stock(t, state, image);
}
