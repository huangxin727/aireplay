import type { BillingProgress } from './billingProgress.js';
import {
  canCollectAtPharmacy, heldOrderRules, identifierRule, labTemplate, packCorrection, pendingStock,
  pharmacyCollection, regulatorSetting, resumeDispensing, saleUpload, serviceRules, stockOnly, uploadSetting, zeroItemRefund,
} from './confirmedRules.js';

// 数据源只负责读取事实。未识别的条件保留为 unknown，不能用关键词填补单据状态。
export const mentions = (text: string, terms: readonly string[]) => terms.some(term => text.includes(term));

export type PendingCheck = 'pending' | 'clear' | 'unknown';
export function availabilityAction(dispense: PendingCheck, charge: PendingCheck) {
  const decisions = {
    pending: { pending:'wait', clear:'wait', unknown:'wait' },
    clear: { pending:'wait', clear:'checkLock', unknown:'checkCharge' },
    unknown: { pending:'wait', clear:'checkDispense', unknown:'checkBoth' },
  } as const;
  return decisions[dispense][charge];
}

// R04 两种来源加项目的路径一致。仅有局部按钮时保留 unknown。
const heldActions = {
  '处方': { drug: heldOrderRules.prescription, project: heldOrderRules.project },
  '零售': { drug: heldOrderRules.retail, project: heldOrderRules.project },
  unknown: { drug: heldOrderRules.unknown, project: heldOrderRules.project },
};
export function heldAction(source: keyof typeof heldActions, target: 'drug' | 'project') {
  return heldActions[source][target];
}

// R05 调用方已排除退款处理中、已退费、已执行、混合项目及状态冲突。
const refund = '回【收费】选原单，确认该项已收、未退费且没有已执行项目，再点右下角【退费】，只勾选要退的项目，核对金额后再确定。';
const refundActions: Record<NonNullable<BillingProgress['medicine']>,string> = {
  returned: '已退药就不用再退。' + refund,
  pending: '这项不用退药。' + refund,
  none: '这项不用退药。' + refund,
  issued: '已发药的项目，先看退费弹窗是否提示同时退药。若为“仅退费”，确认药品实际退回后，到【药房】选已发原单，点【退药】，核对药品和数量后确定，再回【收费】核对可退项目。若已同步退药，请勿重复退。',
};
export function refundAction({medicine, simultaneous}: Pick<BillingProgress,'medicine'|'simultaneous'>) {
  if (!medicine) return;
  if (medicine !== 'issued' || simultaneous === undefined) return refundActions[medicine];
  return simultaneous
    ? '已开启【退费同时退药】时，确认药品实际退回、原单已收且未退、项目未执行，在【收费】点【退费】，核对同步退药提示及项目后再确定，不要再单独退药。'
    : '确认药品实际退回后，到【药房】选已发原单，点【退药】，核对药品和数量后确定，再回【收费】核对可退项目。';
}

// R07 文本、上下轮和看图共用待发药判定。只问库存时不展开补采流程。
export function pendingTraceAction(text: string, facts = text, paidKnown = false) {
  if (!canCollectAtPharmacy(facts, paidKnown)) return;
  return stockOnly(text)
    ? { intent:'stock', text: pendingStock, chapter:'库存变动' } as const
    : { intent:'collect', text: pharmacyCollection, chapter:'发药方式' } as const;
}

export const resumeTerms = ['不退了','不想退了','取消退药','撤回退药','撤销退药','重新发药','再发一次药'];
export const identifierTerms = ['标识码','前七位','前7位'];
// 仅决定给生成器哪些约束，不据此断言客户做过操作或执行任何动作。
const guardrails: {id:string; terms:string[]; pattern?:RegExp; instruction:string}[] = [
  {id:'R04', terms:['挂单'], instruction:heldAction('unknown','drug')},
  {id:'R09', terms:['零元'], pattern:/(?<![\d.])0(?:\.0+)?元/, instruction:zeroItemRefund + '实收或应退显示零元不能证明项目定价为零或退费成功。'},
  {id:'R10', terms:resumeTerms, instruction:resumeDispensing + '已退费、已重新发药或状态冲突时不要引导再次发药。'},
  {id:'R08', terms:['码上放心','自动上传','追溯码','销售发药','自动同步'], instruction:uploadSetting + saleUpload + '只看本笔上传记录判断结果。不能把平台入驻、绑定或验证等同已上传。入驻审核中不要索取证件或账号。'},
  {id:'R15', terms:['化验单'], instruction:labTemplate + '打印不全要转人工核对，不在聊天里索取远程码。'},
  {id:'R14', terms:['拆零','包装'], instruction:'不能仅凭禁止符号或库存为零让客户删除档案。拆零记录锁定后的重建由专门流程处理。'},
  {id:'R13', terms:identifierTerms, instruction:identifierRule + serviceRules.R72.device},
  {id:'R12', terms:['药监局'], instruction:regulatorSetting + '开通对接不代表监管方已收到某笔数据。'},
  {id:'R28', terms:['自验证率','出入库验证率','出入库率'], instruction:serviceRules.R28.where + serviceRules.R28.detail + '不能凭比例推断单据状态。'},
  {id:'R29', terms:['拍单入库','拍照入库'], instruction:serviceRules.R29.mobile + '仅适用于手机端的操作入口。'},
  {id:'R30', terms:['码上放心入库','入库同步','入库去重'], instruction:serviceRules.R30.normal + serviceRules.R30.supplement},
  {id:'R66', terms:['采购入库','采购单','手动入库','发货单导入','导入选中订单'], instruction:'采购入库先区分“正在录入”还是“已提交入库”，并区分电脑端与手机 App：1）正在录入的采购单可多次添加同一药品填不同批次/进价（赠品另加一行进价填 0），无需重复建档，不按重复入库引导退货；2）未入库的码上放心发货单导入区分电脑端【库存】→【采购入库】→【新增采购入库】→【码上放心入库】与手机 App【库存】→【码上放心入库】→【导入选中订单】，已入库的货严禁跨端重复导入，入库状态不明先到【库存信息】点药品名查【变动记录】；3）只指导客户当前所处环节，不把逐盒扫追溯码和整单导入发货单混在同一套步骤里。'},
  {id:'R69', terms:['医疗器械','器械'], instruction:serviceRules.R69.entry},
  {id:'R70', terms:['加工费','加工栏','代加工'], pattern:/加工.{0,12}代煎|代煎.{0,12}加工/, instruction:serviceRules.R70.source + '未确认本单是待收还是已收前，先核对收款状态，不能直接让客户取消勾选【加工】或退费。' + serviceRules.R70.unpaidAdjust},
  {id:'R11', terms:['单位录错','包装单位填错'], pattern:/支.{0,6}成.{0,4}盒/, instruction:'先区分采购入库和销售发药。' + packCorrection.purchase + packCorrection.sale},
];
function matchingGuardrails(text:string) {
  return guardrails.filter(g=>mentions(text,g.terms) || g.pattern?.test(text));
}
// 监管对接和档案标识需要客户自己提到对应对象。助手之前提出的猜测不算确认。
export function scopedReferences(text:string) {
  const topics = new Set(matchingGuardrails(text).map(rule=>rule.id));
  if (/器械/.test(text) && !/药品/.test(text)) topics.delete('R13');
  return (id:string) => (id!=='R12' && id!=='R13') || topics.has(id);
}
export function ruleInstructions(text:string) {
  return matchingGuardrails(text).map(g=>g.instruction);
}

// R06 仅在确认改价意图并排除实收流水异常后调用。
const finishPrice =
  '点原单右下角【重新收费】，回到待收后用【整单议价】改到目标金额，再完成收费。别再改实收栏。';
export const partialSteps =
  '部分收费后不能直接整单议价。\n① 在【收费】选原单，点【全部收费】，只收剩余待收金额，已收的不要再收。\n② 收齐后办理原单退费退药。已发药且分开退时，先到【药房】退药，再回【收费】退费。未发药或已退药的只退费。\n③ ' +
  finishPrice;

export const discountDebtSteps =
  '原单已显示欠费，先不用议价。核对收款记录无误后，在【收费】选【欠费】里的原单，点【还款】，只收剩余欠款，已收部分不要再收。\n' +
  '收齐后办理原单退费退药。已发药且分开退时先到【药房】退药，再回【收费】退费。未发药或已退药的只退费。\n' + finishPrice;


export function repriceAction(
  {payment,medicine,simultaneous}:Pick<BillingProgress,'payment'|'medicine'|'simultaneous'>,
  previous:BillingProgress['payment'], disabled:boolean,
) {
  switch (payment) {
    case 'partial': return partialSteps;
    case 'paid':
      if (medicine && medicine!=='issued')
        return '这一步不用再退药。在【收费】选原单，点【退费】完成退费。' + finishPrice;
      if (simultaneous)
        return '余款已收齐，不要再收。已开启【退费同时退药】，在【收费】核对实际退回的药品和数量后退费，不用另退药。' + finishPrice;
      return '余款已收齐，不要再收。已发药且分开退的先在【药房】退药，再回【收费】退费。未发药的只退费。' + finishPrice;
    case 'refunded':
      if (medicine!=='issued' && !disabled) return '已经退费的不用再退。药品未发或已退回后，' + finishPrice;
      return;
    case 'unpaid':
      if (previous==='refunded') return '现在已经回到待收，打开【整单议价】填写目标金额，点【确定】，再完成收费。不要改实收栏。';
  }
}

// 工具只提供规则适用边界和操作依据，不提供单据状态。需按条件决策的条目不允许直接作为答复。
export const procedures = {
  R44: ['处方模板导出 Excel 和云端留存',serviceRules.R44.export],
  R45: ['药品柜号与物资货位，盘点不能查看',serviceRules.R45.scope],
  R46: ['已设置仍打印不出处方后记，转人工',serviceRules.R46.notice],
  R47: ['医保月度清算申请一律转人工',serviceRules.R47.notice],
  R48: ['码上放心与实际供货方不一致转人工',serviceRules.R48.notice],
  R49: ['退费退药后的追溯码可用量，区别于平台上传状态',serviceRules.R49.available + serviceRules.R49.check],
  R50: ['平板和 iPad 录药入库，不涉及打印',serviceRules.R50.open],
  R51: ['输液处方关联项目和处方打印范围',serviceRules.R51.associate + serviceRules.R51.print],
  R52: ['整年医保结算明细打印或导出转人工，单笔小票不适用',serviceRules.R52.notice],
  R54: ['查看或筛选未售出（在库）药品追溯码的两个电脑端入口', serviceRules.R54.entry],
  R55: ['云诊退费同步撤销医保结算条件、省内异地二次点击退费及手机与外网模式限制', serviceRules.R55.sync + serviceRules.R55.gzyd + serviceRules.R55.mobileOrExternal],
  R56: ['在诊所设置中同时绑定码上放心与 POCT 账号的步骤', serviceRules.R56.both],
  R57: ['药房显示已发药但库存变动记录查不到出库流水的原因与转人工边界', serviceRules.R57.causes + serviceRules.R57.missing],
  R58: ['追溯码扫不出时手动输入完整数字规则与无完整码禁拼码边界', serviceRules.R58.manual + serviceRules.R58.incomplete],
  R66: ['正在录入的采购单同药多行、不同批号和买赠进价',serviceRules.R66.rows + serviceRules.R66.gift],
  R67: ['仅手机 App 的码上放心发货单导入',serviceRules.R67.mobile],
  R68: ['码上放心入驻审核已驳回，区别于待审核或首次申请','先查看失败原因，需要协助时转人工，不索取证件或手机号。'],
  R86: ['电脑端拍单入库，手机入口按 R29',serviceRules.R86.pc+serviceRules.R86.match],
  R87: ['电脑药品收费扫码提示未绑定商品档案',serviceRules.R87.verify+serviceRules.R87.blocked],
  R88: ['采购入库查不到上传记录时按原单来源核实',serviceRules.R88.source],
  R90: ['电脑查单码去向',serviceRules.R90.guidance],
  R91: ['出库重复扫码与可用量',serviceRules.R91.guidance],
  R92: ['已售完且原码不可得',serviceRules.R92.guidance],
  R93: ['电脑端发货单导入',serviceRules.R93.guidance],
  R94: ['App 两个码上放心入口',serviceRules.R94.guidance],
  R95: ['退码先区分患者退药和供应商退货',serviceRules.R95.guidance],
  R96: ['码上放心平台绑定 AppKey',serviceRules.R96.guidance],
  R97: ['App 已收费单查看采码入口',serviceRules.R97.guidance],
  R98: ['中药追溯码',serviceRules.R98.guidance],
  R99: ['首次申请码上放心',serviceRules.R99.guidance],
  R100: ['仅盘点数量与可用量',serviceRules.R100.guidance],
  R101: ['码上放心对接错企业',serviceRules.R101.guidance],
  R102: ['无码消毒用品或器械入库',serviceRules.R102.guidance],
  R89: ['采购进价、库存成本和扣库顺序',serviceRules.R89.check],
  R83: ['电脑报损没有追溯码入口，区别于数量不符',serviceRules.R83.column],
  R84: ['自行用 Excel 采购入库与旧系统迁移建档',serviceRules.R84.excel+serviceRules.R84.migration],
  R85: ['电脑收费小票隐藏明细',serviceRules.R85.hide],
  R80: ['没有实物库存只开方打印，共库资料和收费限制',serviceRules.R80.print],
  R81: ['云诊和码上放心出库方向及库存核对',serviceRules.R81.reverse+serviceRules.R81.forward],
  R82: ['已入库且仍在库的药品补采，只能修改原采购入库单',serviceRules.R82.amend],
  R78: ['码上放心上传记录的明确报错，仅按对应提示核对',Object.values(serviceRules.R78).join('')],
  R79: ['码上放心限流、平台异常或未取得最终处理结果',serviceRules.R79.check],
  R75: ['采购数量录错先查原单，实际退供应商按行退货',serviceRules.R75.verify+serviceRules.R75.actual],
  R76: ['电脑收费设置自定义收费方式，不能推断平台自动扣款',serviceRules.R76.custom],
  R77: ['普通自费单使用两种支付方式，医保、欠费和优惠改价不适用',serviceRules.R77.first+serviceRules.R77.rest],
  R71: ['电脑端药师帮未完成导入单补齐追溯码',serviceRules.R71.scope + serviceRules.R71.steps],
  R72: ['器械档案标识码位数与药品档案的差别',serviceRules.R72.device],
  R73: ['报损追溯码采集数量不一致',serviceRules.R73.check + '核对仍不一致就留原单转人工。'],
  R74: ['发药单明细和发药单不匹配',serviceRules.R74.check + '核对仍不匹配就留原单转人工。'],
  R69: ['医疗器械采购入库方式与在物资类别下建档入口（不在诊疗项目建档）', serviceRules.R69.entry],
  R70: ['中药加工费与代煎项目同时出现时的来源核对、收款状态确认与调整入口', serviceRules.R70.source + serviceRules.R70.verifyFirst + serviceRules.R70.unpaidAdjust],
  R62: ['导出月末库存数量与金额、自选日期的进销存统计', serviceRules.R62.export],
  R63: ['零售收费的扫码选药、批号与近效期出库顺序', serviceRules.R63.retail],
  R64: ['盘点页面提示如需采集追溯码请指定批次盘点', serviceRules.R64.collect],
  R65: ['当前手机版药房入口', serviceRules.R65.entry + '没有当前截图时不能描述界面状态，找不到入口时核对 App 版本。'],
  R59: ['电脑手动入库搜索商品、缺少档案时新增与分店限制', serviceRules.R59.search + serviceRules.R59.add],
  R60: ['采购入库单盒识别为中包装，区分采码层级与数量单位', Object.values(serviceRules.R60).join('')],
  R61: ['处方签字人、接诊医师与药房审核调配人员的生效范围', serviceRules.R61.doctor + serviceRules.R61.pharmacy],
  'R05-unpaid': ['未收费处方需要修改或去掉项目，撤销执行的条件', serviceRules.R05.unpaidEdit],
  R21: ['问诊中口服药与针剂分开开方和打印，不涉及临床用药', serviceRules.R21.start + serviceRules.R21.print],
  R22: ['各页面删除追溯码边界：总览页和已出库不可删，仅批次信息中未出库的在库录错码可移除', serviceRules.R22.overview + serviceRules.R22.inStock],
  R23: ['手机零售现金收费输入实收金额变零', serviceRules.R23.start + '不能根据金额为零断言缺少商品或零售价。'],
  R24: ['手机零售扫追溯码选药后按已采明细核对是否回填，不适用于器械、采集拦截或按钮无响应', serviceRules.R24.mobile],
  R26: ['药师帮入库缺少批号、生产日期、有效期', serviceRules.R26.fields + '不用于药品匹配、数量或追溯码问题。'],
  R27: ['实物少于系统数量，盘点与报损如何选择', serviceRules.R27.loss + serviceRules.R27.expired],
  R28: ['码上放心入库与出库自验证率、未上传明细', serviceRules.R28.where + serviceRules.R28.detail],
  R29: ['手机端在哪里拍照录入随货单，仅说明入口', serviceRules.R29.mobile],
  R30: ['已对接码上放心，云诊入库顺序及同笔网页入库后补录，不含批量同步', serviceRules.R30.normal + serviceRules.R30.supplement],
  R32: ['全部药品的效期预警，不是修改药品有效期', serviceRules.R32.period],
  R33: ['电脑端码上放心历史发货单导入云诊，不重复导入已入库的货', serviceRules.R33.import + serviceRules.R33.verified],
  R34: ['注射器、输液器有追溯码时可采集，手机点确定无响应', serviceRules.R34.scan + serviceRules.R34.restart + '重启仍不行转人工。'],
  R35: ['云诊关联检验结果，区分 POCT 设备检测和报告打印', Object.values(serviceRules.R35).join('')],
  R36: ['仅手机待收单确认多出可编辑药品行，已收费或删除失败转人工', serviceRules.R36.remove + '不得据此修改原处方、用量或已收费记录。'],
  R37: ['零售、处方发药和领用的出库入口，扫码选药不等于完成采码，手机零售另按 R24', Object.values(serviceRules.R37).join('')],
  R03: ['待发药品勾选不了、中药按组勾选或发药单已关闭', '仅适用于待发药品勾选框。库存不足或没有该药时按实际到货补足再回药房原单发药，无需退费。已有货先核对规格、厂家和可售数量，不重复入库。已发药不要再发。' + serviceRules.R03.group + serviceRules.R03.closed],
  R05: ['分开或同步退药、项目已退和已执行项目撤销', '按钮灰色不能证明已发药，只看到选项名不能判断是否开启。' + serviceRules.R05.setting + '仅限项目已退、药品另行处理时：' + serviceRules.R05.remaining + '仅为退费、退药或修改处方处理对应已执行项目时：' + serviceRules.R05.infusion],
  R38: ['库存列表最近有效期及原采购入库单修改，不适用于预警周期', serviceRules.R38.change + serviceRules.R38.disabled],
  R39: ['手机收费选已有项目和新增诊疗项目', serviceRules.R39.select + serviceRules.R39.mobile],
  R40: ['退费后医保进销存销售退货上传失败，无论是否直刷医保均转人工', serviceRules.R40.notice],
  R41: ['追溯码采集弹窗的未对码，不适用于未录入或上传失败', serviceRules.R41.both + serviceRules.R41.source],
  R42: ['问诊和零售收费中查看来货价、进价，不能代改权限', serviceRules.R42.hover],
  R43: ['打印机选购、平板兼容和多台电脑共用，不承诺型号', serviceRules.R43.tablet + serviceRules.R43.system + serviceRules.R43.share],
  R06: ['优惠误改实收导致部分收费或明确欠费', '只在希望改价且流水清楚时适用。应收实收差额不能证明仍待收。' + partialSteps + '\n' + discountDebtSteps],
  'R07-split': ['拆零销售跨盒采码', '按每个实际药盒追溯码的可用量分别采集，合计等于本次实际销售量。不用其他药盒代扫。'],
  'R07-stage': ['销售漏扫想补采，区分待发和已出库', '只知已收费，先查本单是否发药。' + pharmacyCollection + '已收费且已发药出库才办理原单退费退药，再点【重新收费】，采集原药盒追溯码，完成收费发药出库。不用其他药盒代扫。'],
  R10: ['药房已退药但未退费，想恢复发药', '仅客户明确改变主意且未退费、未重新发药时适用。已退费、退费中或状态冲突时不要再次发药。' + resumeDispensing],
  'R19-blocked': ['采购单已入库完成且不可重复入库',serviceRules.R19.blocked],
  'R19-empty': ['码上放心发货单导入提示药品明细为空或仅部分入库', serviceRules.R19.empty + serviceRules.R19.partial],
  R20: ['供应商发货单导入数量不对', '仅限发货单导入，先区分与实际数量还是进货数量不符。发货单数量由供应商维护，入库后在【库存】→【盘点】按实际数量调整，不重复入库。'],
} as const;
