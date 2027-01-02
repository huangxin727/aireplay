import { mentions } from '../domain/supportPolicy.js';
import { serviceRules } from '../domain/confirmedRules.js';
import { missedCode, soldMedicine, traceCode } from '../domain/traceability.js';
import type { SessionDiagnosisState } from '../store/memoryStore.js';
import type { VisionAnalysis } from './vision.js';
import { episodeGuidance } from './episodeGuidance.js';
import { confirmedEscalation, deviceFault, scopedOperation } from './serviceScope.js';
import { confirmedOperations, insuranceReturn, matching } from './confirmedOperations.js';
import { traceStatusGuidance } from './traceStatusGuidance.js';
import { purchaseTraceGuidance } from './purchaseTraceGuidance.js';
import { orderStatusGuidance } from './orderStatusGuidance.js';
import { stockOrderGuidance } from './stockOrderGuidance.js';

type Rule = keyof typeof serviceRules | 'R02' | 'R04' | 'R07' | 'R11';
type Clarification = 'traceDeletePage' | 'actionGoal' | 'labLocation' | 'billRows' | 'templateKind' |
  'supplyGoal' | 'purchaseGoal' | 'registrationGoal' | 'accessGoal' | 'displayTarget';
export type Advice = { id: Rule | 'R01'; text: string; slot?: Clarification } | { id: Rule | 'R01'; reason: string; notice: string };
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

export interface Turn {
  recentUsers?: string[];
  text: string;
  previous?: string;
  state?: SessionDiagnosisState;
  image?: VisionAnalysis;
}

function deletionPage(t: string, image?: VisionAnalysis) {
  if (/【库存】\s*(?:→|>|-|\/)\s*【追溯码】|库存里的追溯码|库存追溯码/.test(t) || image?.pageTitle?.includes('库存追溯码')) {
    return '库存追溯码';
  }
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
  const page = deletionPage(t, image);
  const explicitStockTracePage =
    page === '批次信息' || page === '库存追溯码' || page === '追溯码管理' || page === '追溯码页面';
  // 已售、漏采和错绑仍由原单风险流程处理，不能被“在哪个页面”抢先回答；
  // 但客户已明确在【批次信息】或【库存→追溯码】页询问删除“已出库”记录时，直接告知已出库不可删并转人工。
  if (
    state?.trace?.task === 'sale' ||
    missedCode.test(t) ||
    matches(t, '上传失败', '重复流向', '删单', '错绑', '退药', '退费', '已删除', '删除了') ||
    (!explicitStockTracePage &&
      (soldMedicine(t) || soldMedicine(image?.state ?? '') || soldMedicine(previous) || t.includes('已售')))
  )
    return;
  if (!request && !(page || image || matches(t, '用完', '保留', '不知道', '不清楚', '还在', '没了', '没有了', '在库', '未出库', '录错'))) return;
  if (!request && matches(t, '怎么入库', '怎么收费', '怎么发药', '打印', '怎么上传', '盘点', '报损')) return;
  const location =
    page ??
    (!image && !following
      ? (deletionPage(previous) ?? deletionPage(state?.page ?? state?.visualTrail?.at(-1)?.page ?? ''))
      : undefined);
  if (location) {
    const combinedFacts = [t, previous, image?.state ?? ''].join(' ');
    const outboundOrUsed = matches(combinedFacts, '已出库', '出库了', '用完', '卖完', '已售');
    if (location === '库存追溯码' || location === '追溯码管理' || location === '追溯码页面') {
      if (outboundOrUsed) {
        return {
          id: 'R22',
          reason: '总览页及已出库追溯码均不支持删除，需人工核实',
          notice: serviceRules.R22.outbound,
        };
      }
      return answer('R22', serviceRules.R22.overview);
    }
    if (location === '批次信息' || (location === '库存信息' && !image?.pageTitle?.includes('药品档案'))) {
      if (outboundOrUsed) {
        return {
          id: 'R22',
          reason: '已出库或已用完药品的批次追溯码不支持删除，需人工核实',
          notice: serviceRules.R22.outbound,
        };
      }
      return answer('R22', serviceRules.R22.inStock);
    }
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
  if (!desktop && (mobile || state?.terminal==='手机') && (t.includes('追溯码') || state?.workflowId==='R24') &&
      /带出|带入|回填|还要扫|再扫|重扫|要扫两次|已采明细/.test(t))
    return answer('R24',serviceRules.R24.mobile);
  const both = matches(t, '条形码', '条码', '商品码') && t.includes('追溯码');
  if (both || (mobile && t.includes('追溯码') && matches(t, '扫码', '扫追溯码', '回填', '怎么扫', '先扫', '直接扫'))) {
    return answer('R24', desktop ? serviceRules.R24.identify : serviceRules.R24.mobile);
  }
  if (state?.workflowId === 'R24' && matches(t, '怎么上传', '会上传', '能上传', '哪里看', '怎么查'))
    return answer('R24', serviceRules.R24.upload);
}

// R27 要同时有账面余量和实物已空两条事实。不能把“没有权限/没有记录”当成实物为零。
function emptyPhysicalStock({text, previous = '', state, image}: Turn) {
  const context = [previous, text, image?.state, image?.formAnomaly].join(' ');
  if (state?.billing || state?.trace || image?.bill || (image && image.page !== '库存信息') ||
      matches(context, '追溯','发药','销售','已售','收费','出库','入库','过期','报损','录错','盘点过','已盘点',
        '批次','丢失','被盗','锁定','可售','禁售','多录','退货','领用','不确定','好像','可能','如果','假如',
        '不是','另一个','另一种','换了药')) return false;
  const balance = /(?:显示|系统|账上|电脑|软件|上面)(?:上|里|还|显示|仍|是){0,4}(?:有库存(?!记录|权限|信息|明细)|库存还有|有余量)/;
  const clauses = text.split(/[，,。!！、;；]/);
  const empty = clauses.some(part =>
    /(?:实物|实际|实货|店里|仓库|其实)(?:上|是|早|就|已经|已|都|一盒|一点){0,6}(?:没有|没了|为零|用完)(?:药|货|库存)?(?:的|了){0,3}$/.test(part));
  if (!empty) return false;
  // 不用上一轮的数量覆盖本轮对系统库存的更正。
  return balance.test(text) || (!matches(text, '系统','账上','显示','电脑','软件') && balance.test(previous));
}

function stock(turn: Turn) {
  const {text:t, state, image} = turn;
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
  if (emptyPhysicalStock(turn))
    return answer('R27', '先不用删药品。' + serviceRules.R27.loss);
  const shortage = matches(
    t,
    '实货少',
    '实物少',
    '实际少',
    '实际库存少',
    '账多实少',
    '账多货少',
    '库存比实物多',
    '库存比实货多',
    '实物比系统少',
  );
  if (shortage && matches(t, '中药', '饮片', '库存', '盘点', '报损') && !matches(t, '丢失', '被盗', '多录', '系统少了', '已盘点', '已经盘点', '盘点过', '盘点后', '刚盘点', '报损过', '报损后', '已调减', '已经报损'))
    return answer('R27', serviceRules.R27.loss);
}

function expiryWarning(t: string, state?: SessionDiagnosisState): Advice | undefined {
  const { R32 } = serviceRules;
  if (matches(t, '软件', '账号', '会员', '权限', '报错', '失败', '收不到', '没提醒', '不生效', '无法保存')) return;
  if (state?.workflowId === 'R32' && !state.fromStaff && state.lastReply === R32.period &&
      ['怎样设置', '怎么设置', '在哪里设置', '在哪设置', '在哪改'].includes(t.replace(/[？?。]/g, '')))
    return answer('R32', R32.check);
  if (matches(t, '效期', '过期', '近效') && matches(t, '预警', '提醒', '提前', '效期武警'))
    return answer('R32', R32.period);
}

// R34 采集页行内校验有时会被看图模型放进 errorText。只接受完整的已知提示，不能吞掉其他错误。
function scanQuantityNotice(value: string) {
  const line = value.normalize('NFKC').replace(/[\s,。:！!]/g, '');
  return /^(?:当前商品)?应采数量和已采数量不相等(?:请核对)?(?:应采[\d.支盒袋瓶个套件毫升ml]+已采[\d.支盒袋瓶个套件毫升ml]+)?$/i.test(line);
}

// R34 设备端未知时只给条件指引，不把再次描述卡点当成已重启。
function consumableScan(t: string, state?: SessionDiagnosisState, image?: VisionAnalysis): Advice | undefined {
  const { R34 } = serviceRules;
  const follow = state?.workflowId === 'R34' && !state.fromStaff;
  const item = matches(t, '注射器', '输液器') && matches(t, '追溯码', '采码') ||
    (image?.pageTitle?.includes('追溯码采集') && matches(image.state??'', '注射器', '输液器'));
  if (!item && !follow) return;
  const facts = [t, image?.state, image?.formAnomaly, image?.summary].join(' ');
  if (image?.bill || matches(facts, '支付成功','收费成功','重复收费','已收费','扣款','退款','入库','退药','退费',
      '上传','医保','未对码','解绑','删除','改价','权限不足')) return;
  if (image) {
    const capture = image.pageTitle ? image.pageTitle.includes('追溯码采集') : image.module === '医保与追溯码';
    if (!capture || image.hasErrorPopup || image.popupErrorText || image.terminal === '电脑') return;
  }
  const blocked = matches(t, '没反应', '无响应', '点不动', '点不了', '不行', '卡住', '没用', '没解决', '还是一样');
  const mobile = matches(t, '手机', 'app') || image?.terminal === '手机';
  const checkRestart = '手机 App 重启后还是点不动吗？';
  const tried = !matches(t, '没重启', '还没', '未重启', '如果', '怎么重启') &&
    matches(t, '重启了', '重启过', '重启后', '重启还是', '重新打开了');
  if ((tried && blocked && (mobile || (follow && state.lastReply?.includes('重启')))) ||
      (follow && state.lastReply === checkRestart && !matches(t, '没重启', '还没', '未重启') &&
        (blocked || ['是', '是的', '对', '嗯'].includes(t))))
    return { id: 'R34', reason: '手机端耗材采码重启后仍无响应', notice: R34.transfer };
  if (blocked && (mobile || (follow && t.includes('确定') && image?.terminal !== '电脑' && !t.includes('电脑')))) {
    if (follow && state.lastReply?.includes('重启')) return answer('R34', checkRestart);
    const discrepancy = image && [image.errorText, image.formAnomaly, image.state].some(s => s && scanQuantityNotice(s));
    return answer('R34', (discrepancy ? '图里应采和已采数量不一致，请先核对包装上的追溯码。' :
      item && !follow ? R34.scan : '') + (mobile ? '' : '如果是') + R34.restart);
  }
  if (item && !blocked) return answer('R34', R34.scan);
}

// R30 单笔去重、R33 历史发货单导入。不能根据列表“未入库”推断云诊库存。
function inboundSync(t: string, state?: SessionDiagnosisState): Advice | undefined {
  const { R30, R33 } = serviceRules;
  const follow = state?.workflowId === 'R30' && !state.fromStaff;
  const historical = state?.workflowId === 'R33' && !state.fromStaff;
  const platform = matches(t, '码上放心', '马上放心', '放心码平台');
  if (!/已入库|入库了|已导入|已采集|已售|出库|手机|删除|重复|不匹配|未匹配|数量不对|报错|失败|明细为空|退货|补录|上传/.test(t)) {
    if (platform && /(?:没|没有|查不到|找不到)(?:有)?(?:进货信息|进货记录|发货单)/.test(t))
      return answer('R33','先确认云诊已绑定码上放心，在【采购入库】→【码上放心入库】→【发货单导入】核对日期和供应商。如果仍为空，再请供应商核实对应发货单是否已上传。先别重复入库。');
    if (/不是药[师事]帮|非药[师事]帮/.test(t) && /一键导入|一键入库/.test(t) && t.includes('追溯码'))
      return answer('R33','如果已绑定码上放心，且平台有对应发货单，可以从发货单导入。'+R33.import+'导入后逐行核对药品和追溯码有没有带出，避免重复采集。');
    if (/每盒|逐盒|一盒一盒/.test(t) && /手动入库/.test(t) && !/追溯|扫码/.test(t))
      return answer('R33','同一药品同一批次可按实际到货数量录入，不同批次分开核对。数量录入和逐盒采码是两件事。如果已对接码上放心并有发货单，'+R33.import);
  }
  if (!follow && !historical && !platform) return;
  if (matches(t, '已手动入库', '手工入库', '已在云诊', '云诊已', '云诊里已', '拍单入库', '开关', '关闭', '没绑定',
    '未绑定', '没对接', '未对接', '解绑', '出库', '销售', '退货', '盘点', '删除', '撤销', '修改', '报错', '失败',
    '异常', '差异', '不一致', '自验证率', '供应商不', '重复了', '已经重复', '换一笔', '另一笔', '没找到', '找不到', '无法导入')) return;
  if (historical && matches(t, '没有导入吗', '没导入吗'))
    return answer('R33', '只看两边的数据还不能确定。先看云诊的【采购入库】里有没有这笔入库单，已有的不要重复导入。');
  if (historical && matches(t, '手动可以入库', '手动入库了', '已经手动入库'))
    return answer('R33', '如果云诊已手动入库，这笔就不用再导入了。后续新到货直接在云诊入库即可。');
  const stockSync = t.includes('库存') && matches(t, '同步', '导入', '批量') &&
    matches(t, '光谱', '云诊', '历史', '存量', '以前', '原来');
  if ((platform || historical) && (stockSync || matches(t, '批量入库', '订单在哪里下载', '平台都有数据', '一起入库'))) {
    if (historical && state.lastReply === R33.select) return answer('R33', '原来的货也可以按发货单导入，只补云诊没有的那部分。' + R33.verified);
    if (historical) return answer('R33', R33.select);
    return answer('R33', R33.import);
  }
  if (historical && matches(t, '已验证', '验证过', '重复上传', '会重复')) return answer('R33', R33.verified);
  if (follow && t.includes('药师帮') && matches(t, '还没入', '还没有入', '未入库', '还没开始') && !matches(t, '数量', '价格', '不对', '匹配'))
    return answer('R26', '从药师帮进的货，直接在云诊导入药师帮订单入库即可。' + serviceRules.R26.fields);
  const duplicate = matches(t, '两个单据', '两笔', '会重复', '会不会重', '重复吗', '去重');
  if (follow && duplicate && state.lastReply === R30.supplement) return answer('R30', R30.duplicate);
  if (!t.includes('入库') || !platform) return;
  const webFirst = matches(t, '网页', '平台已', '码上放心已', '入库码上放心', '先在码上放心', '只在码上放心');
  if (webFirst && matches(t, '未入库', '还没', '补录', '已经入库', '入库了', '入库码上放心', '已入库')) {
    if (follow && state.lastReply === R30.supplement) return;
    return answer('R30', R30.supplement);
  }
  if (matches(t, '同步', '两边', '两次', '还需要', '还要', '需要再', '上传吗') &&
      !matches(t, '待入库', '未入库', '没有同步', '没同步', '不同步', '未同步', '历史库存', '下载', '没上传'))
    return answer('R30', R30.normal);
}

// R28/R29 只解释查看位置，不以截图中的比例推断某笔单据已上传或允许重新入库。
function lookupGuide(t:string, previous:string, state?:SessionDiagnosisState, image?:VisionAnalysis):Advice|undefined {
  if (matches(t,'退费','退药','删除','补传','重新上传','怎么上传','撤销','解绑','重复入库','重新入库','盘点','报错','失败','修改','无法','点不了','打不开','没反应','识别错','不识别','找不到','没有入口')) return;
  if (t.includes('异常') && !/担心.*(?:不达标|异常)/.test(t)) return;
  const {R28,R29}=serviceRules;
  const screen=[image?.pageTitle,image?.state,image?.focus,image?.summary].join(' ');
  const metric=(s:string)=>matches(s,'自验证率','出入库验证率','出库验证率','入库验证率');
  if (/扫?追溯码率|追溯码扫码率/.test(t) && /查|看|哪里|哪儿/.test(t))
    return answer('R28','如果您指的是入库、出库自验证率，云诊里看不到，请到【码上放心】查看。您要查的是这个比例还是某笔单的采集记录？');
  if (metric(t) && /同时发药/.test(t) && /出库|扣库存/.test(t) && !/没扣|没出库|未出库|库存不足/.test(t))
    return answer('R28','选择【同时发药】后，完成收费且发药出库成功，才按实际数量扣库存。可到【药房】看原单发药状态，已发的不用再发。' + R28.where);
  const follow=state?.workflowId==='R28' && !state.fromStaff;
  if (t.includes('码上放心') && /按.{0,3}支.{0,6}(?:使用|出库)/.test(t) && /率.*达标|验证率|合规率/.test(t) &&
      !/报错|失败|补传|退费|撤销|删除/.test(t))
    return answer('R28','仅凭按支出库不能判断平台是否核验通过。请在【码上放心】核对这笔销售上传记录和出库自验证率。'+R28.detail+'先别重复出库。');
  const rateOnScreen=!!image && metric(screen) && (image.page==='码上放心' || screen.includes('码上放心') || follow || previous.includes('出入库率'));
  if (image && metric(image.state ?? '') && /入库(?:自)?验证率/.test(t) && !/出库(?:自)?验证率/.test(t) &&
      /以前|之前|历史|怎么验证|导入/.test(t))
    return answer('R28','您要查的是入库自验证率。'+R28.detail+'先对照原入库单，不要按比例重复导入以前的单据。');
  // 自验证率续问的第一张图常停在上下游出入库单列表，“未验证”可能只是筛选条件。
  if (follow && !t && image && (image.page==='码上放心' || screen.includes('码上放心'))) {
    if (rateOnScreen || screen.includes('药品品种数据概况')) {
      if (!state.lastReply?.includes('药品品种数据概况')) return answer('R28',R28.detail);
      if (!state.lastReply.endsWith(R28.next)) return answer('R28',R28.next);
    } else if (!state.lastReply?.includes('药品品种数据概况')) {
      const center=screen.includes('追溯合规中心') ? '追溯合规中心' : '追溯码合规中心';
      return answer('R28','您已打开码上放心。点左侧【'+center+'】→【药品品种数据概况】，查看入库、出库自验证率和未上传明细。');
    }
  }
  const detail=matches(t,'未上传明细','未上传的明细') && (follow || t.includes('码上放心'));
  const supplement=follow && !t && image && !image.pageTitle && (!image.page || image.page==='未知') &&
    image.issueType==='need_more_info' && !image.state && !image.formAnomaly && previous.includes('出入库率');
  if (metric(t) || t.includes('出入库率') || detail || supplement ||
      (rateOnScreen && (!t || t==='这个' || t==='怎么看' || t==='这里')) ||
      (follow && !image && matches(t,'提升','百分百','%','％','哪个页面') && !matches(t,'折扣','毛利','议价','优惠','加成'))) {
    if (t.includes('出入库率') && !metric(t) && !rateOnScreen)
      return answer('R28','如果您问的是码上放心的自验证率，云诊里看不到，要到【码上放心】查看。');
    const target = t.includes('出库自验证率') && !t.includes('入库自验证率') ? '出库' :
      t.includes('入库自验证率') && !t.includes('出库自验证率') ? '入库' : '';
    if (!detail && !follow && !matches(t,'提升','100','未上传','为什么','怎么提高')) return answer('R28',R28.where);
    if (follow && state.lastReply?.includes('药品品种数据概况') && !detail) {
      if (state.lastReply.endsWith(R28.next)) return;
      if (state.lastReply.includes('入库自验证率') && t.includes('扫码出库') && !t.includes('入库'))
        return answer('R28','之前看的是入库自验证率。扫码出库要看【药品品种数据概况】里的出库自验证率和未上传明细，不用重复出库。');
      return answer('R28',(target ? '这里看'+target+'自验证率。' : '') + R28.next);
    }
    return answer('R28',(target ? '您问的是'+target+'自验证率。' : '') + R28.detail);
  }
  const mobile = matches(t,'手机','app') || image?.terminal==='手机' ||
    (!image && !matches(t,'电脑','平板','网页') && state?.terminal==='手机');
  if (mobile && !matches(t,'电脑','平板','网页','视频','教程','未匹配','不对','不会识别','已入库','拍过','已拍','拍不了','识别不了','入库不了','入库后') &&
      (!image || image.terminal!=='电脑')) {
    if (matches(t,'拍单入库','拍照入库')) return answer('R29',R29.mobile);
    if (/入库/.test(t) && /一(?:个|张)单.{0,5}(?:全部|一起)|整单录入/.test(t) && !/退货|追溯|药师帮|码上放心|订单导入/.test(t))
      return answer('R29',R29.mobile+'有纸质进货单可以先拍整张，逐行核对匹配的药品、批号和数量，确认这笔货没入过再提交。');
  }
  if (!image && t.includes('负责') && t.includes('药') && matches(t,'进出','出入库') &&
      !state?.askedSlots?.includes('actionGoal') && !matches(t,'权限','账号','统计','查询','记录','设置'))
    return {id:'R29',text:R29.action,slot:'actionGoal'};
}

export function confirmedGuidance({ text, previous = '', state, image, recentUsers }: Turn): Advice | undefined {
  if (image?.conflict || image?.stepTransition === 'unrelated') return;
  const t = text.trim().toLowerCase().replace(/\s+/g, '');
  const turn = {text:t, previous, recentUsers, state:state?.fromStaff ? undefined : state, image};
  const insurance = insuranceReturn(turn) ?? confirmedEscalation(turn);
  if (insurance) return insurance;
  if (matches(t, '权限不足', '扣款', '不到账', '投诉', '退款', '转人工', '密码', '验证码', '帮我操作')) return;
  if (image?.issueType === 'system_bug') return;
  // R05 明确的先退药提示，不能从“退费”两个字推断药品已退回。
  if (image && /退费|退款/.test(t) && /请先退药(?:后)?再(?:进行)?退费/.test([image.popupErrorText,image.errorText].join(' ')) &&
      !/医保|欠费|已执行|已退药|退药了|未发药|没发药|已退费|同时退药|重复|失败|已扣|权限|退款中|退费中/.test(t+(image.state ?? '')+(image.errorText ?? '')) &&
      !image.bill?.rows.some(r=>r.medicine==='已退药'||r.medicine==='未发药') &&
      (!image.bill || ['未知','已收'].includes(image.bill.payment)))
    return answer('R05',serviceRules.R05.returnFirst);
  const stockOrder = traceStatusGuidance(turn) ?? purchaseTraceGuidance(turn) ?? orderStatusGuidance(turn) ?? stockOrderGuidance(turn);
  if (stockOrder) return stockOrder;
  const scanStatus = image?.errorText?.trim();
  if (scanStatus && image?.pageTitle?.includes('追溯码采集') && image.terminal === '手机' &&
      (['未录入','未采集','追溯码未录入'].includes(scanStatus) || scanQuantityNotice(scanStatus)) &&
      t.includes('确定') && matches(t,'没反应','无响应','点不了','点不动'))
    return consumableScan(t,turn.state,image);
  const remove = deletion(t, previous, state, image);
  if (remove) return remove;
  const fault = deviceFault(turn);
  if (fault) return fault;
  if (image?.hasErrorPopup || image?.popupErrorText || image?.errorText) {
    const errors = [image.popupErrorText, image.errorText].filter(Boolean);
    // 问诊截图可能夹带桌面清理通知。仅放行 R70 的收费状态核对，不放行任何改单步骤。
    if (image.page==='问诊' && !image.hasErrorPopup && !image.popupErrorText &&
        /^检测到\s*\d+\s*个无用大文件[，,]\s*占用大量磁盘空间[。！!]?$/.test(image.errorText?.trim() ?? '')) {
      const advice=confirmedOperations(turn);
      if (advice?.id==='R70' && 'slot' in advice && advice.slot==='billRows') return advice;
    }
    if (errors.length && errors.every(error => error?.trim() === '未对码')) return matching(turn);
    return;
  }
  const operation = scopedOperation(turn) ?? confirmedOperations(turn);
  if (operation) return operation;
  if (t.includes('追溯码') && t.includes('上传') && t.includes('库存') && /扣|减少/.test(t) &&
      !/入库|退货|退药|退费|失败|漏扫|漏采|没扣|不扣|不减|没有减少|重复|冲销|报损|领用/.test(t) &&
      (!image || !/采购|入库/.test([image.pageTitle,image.page,image.state].join(' '))))
    return answer('R08', serviceRules.R08.stock);
  const consumable = consumableScan(t, state, image);
  if (consumable) return consumable;
  const lookup=lookupGuide(t,previous,state,image);
  if (lookup) return lookup;
  const sync = expiryWarning(t, state) ?? inboundSync(t, state);
  if (sync) return sync;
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
  return retail(t, previous, state, image) ?? stock(turn) ??
    episodeGuidance(turn);
}
