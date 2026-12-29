import { pendingTraceAction, mentions } from '../domain/supportPolicy.js';
import { notIssued, uploadSetting } from '../domain/confirmedRules.js';
import { traceFacts, traceTaskChanged, type TraceProgress } from '../domain/traceProgress.js';
import { ambiguousOutboundScan, missedCode as missed, soldMedicine } from '../domain/traceability.js';
import type { VisionAnalysis } from './vision.js';
import { isScreenGuide } from './stockScreenGuide.js';
import type { StockChapter } from './stockEvidence.js';
import type { SessionDiagnosisState } from '../store/memoryStore.js';

// 只从已发送的完整问题恢复排查步骤。复用工作流 ID 查正式资料，不把建议当成已执行。
export const editStatusQuestion =
  '先核对一下原单状态。单据是否已审核，或者已发生销售、出库？这会影响能否修改有效期或其他入库信息。';
const prompts = {
  blockedUnit: '您卡在填写单位这一步。请问当前是采购入库、药品档案，还是收费页面？先不用改库存或拆零设置。',
  unitDetail: '请看一下单位栏，是灰色不能点、下拉没有选项，还是选好后提交时有提示？发提示文字即可。',
  reconcile:
    '在【库存信息】点开药品，进入【批次信息】，点这一批的【追溯码】数量。请分别看“在库”和“已销售出库”，两项合计是否等于这批已采集的码数？先别补扫或改库存。',
  twoOrders:
    '两张单的发药情况要分开查。请在【药房】打开未能发出的那张单，在【发药记录】里核对提示库存不足的那种药。它显示已发药、未发药，还是找不到记录？',
  pendingCharge:
    '待收表示还需核实这张单的收费情况。请看当前页面的完整提示，是只提醒库存不足，还是明确不允许操作？不要重复提交。',
  stockPolicy:
    '【开出设置】控制库存不足时能否开出药品，不能据此确定这笔收费是否成功。请先看【收费】里的原单，显示待收、已收费，还是有拦截提示？请先不要重复收费。',
  partial:
    '同一张处方支持分次发药，但不能只凭库存数量判断系统已经发了哪些药。请在【药房】打开这笔单的【发药记录】，有货的那一种显示已发药吗？',
  // 旧版本发出过这句，保留映射以便接住升级前的“有这笔”。
  traceMovement:
    '漏扫追溯码不能单独说明库存有没有扣减。请在【库存】→【库存信息】点开这款药，查看【变动记录】，对应时间有“发药出库”和变动数量吗？先不要重复出库。',
  traceFlow: '漏扫追溯码不影响正常出入库。完成入库后库存会增加，完成发药出库后库存会按实际出库数量减少。',
  traceStock:
    '正常发药出库后，库存会按实际出库数量减少。比如出库一盒，库存就少一盒。漏扫追溯码不影响正常出入库，不用重复出库。',
  traceDisplayed:
    '会正常显示。只要已经完成发药出库，就有相应的出库记录，库存按实际出库数量减少。漏扫追溯码不影响正常出入库，不用重复出库。',
  traceCollectLater:
    '可以先按原单记录对应的药品和数量，并保留每个原包装的追溯码。不要拿同批其他药盒的码代替，也不要再做一次出库。',
  traceMissing:
    '先别操作原单。补采只能用实际卖出的那盒药的追溯码，不能用同批其他药盒的码代替。您手里有原码记录，或能请患者拍一下原包装上的追溯码吗？不用把完整码发到这里。',
  traceSubstitute:
    '同一批次每个包装的追溯码也不同，不能用剩下那盒的码代替已售的码，也不要为补采再出库。您是想补原单的码，还是准备另行销售剩下的药？',
  tracePlatform:
    '入库采集过追溯码，不代表这次销售已采集或上传。请在码上放心的变动记录里查这笔“商品销售”，核对药品和时间。只有“商品盘存”记录，还是也有这笔销售记录？',
  traceDelegate:
    '可以补采，我不能替您撤单或操作账户。先确认能取得原药盒的追溯码。如果已经发药出库，先在原单完成退药和退费，再点【重新收费】→【追溯码】，采集原码，核对后完成收费和发药出库。请不要另开一单。',
  traceRefundHelp:
    '先确认手上有原药盒的追溯码。请在【药房】找到原单，核对药品和数量，先办理对应药品的退药。再回到【收费】找到原收费单，点【退费】。两项都完成后再点【重新收费】。您现在能找到这笔原单吗？',
  traceRefundNext:
    '退药完成后，到【收费】找到同一笔原单，核对药品和金额后点【退费】。请确认退费结果，先不要另开一单。',
  traceOrder:
    '如果已经发药出库，退药、退费后还要点【重新收费】才能补采。先确认能取得原药盒的码，在【药房】退药，再到【收费】办理原单退费。两项完成后，记得点【重新收费】→【追溯码】，采集原码，核对后完成收费、发药出库。',
  traceFinish:
    '还要确认原单的退药和退费都已完成。然后点【重新收费】→【追溯码】，采集原药盒的码，核对药品和数量后完成收费，再发药出库。不要另开新单。',
  traceHistory:
    '如果之前采集过，可以在【库存信息】点开药品，进【批次信息】，点对应批次【追溯码】列的数字查记录。没采集过的码不能凭批次推算。您是想查已采集的记录，还是找当时漏扫的原码？',
  traceScreen:
    '图里是【码上放心】页面，不能从这里判断这笔单是否已发药。请回云诊【药房】查看原单的发药记录，显示已发药还是未发药？',
  traceScreenAgain:
    '这张图仍是【码上放心】页面，平台设置不能证明原单已采集。先不要改设置。请在云诊【药房】找到这笔单，看【发药记录】。如果找不到，只截原单状态，遮住姓名和完整追溯码即可。',
  traceInStore:
    '可以直接补，前提是药还在库、没有卖出，这种情况不用退货。请在【库存信息】点开药品，找到【批次信息】，能看到对应批次吗？',
  traceSimplify:
    '可以补。只要这批药还在库、没卖出去，就不用退货。咱们先做一步，打开【库存信息】，点一下药品名称。您看到【批次信息】了吗？',
  traceManual:
    '手动入库的也可以。如果药还在库，点【批次信息】里对应批次的【追溯码】数字，先核对已有记录。只补缺少的码，选择包装层级，扫码或手动输入后按回车，核对后点【保存】。',
  traceStockAndFix:
    '正常发药出库后，库存会按实际出库数量减少，漏扫追溯码不影响正常出入库。如需补采，先确认能取得原药盒的追溯码。若原单已经收费并发药，先办理原单退费和退药。两项都完成后点【重新收费】→【追溯码】，采集对应药盒的码，核对后完成收费和发药出库。',
  traceConfirmed:
    '有这笔“发药出库”记录，就说明系统已按记录的数量扣减库存。只核对库存的话，无需再操作。若要补采，请先确认有原药盒的追溯码，再在原单办理退费和退药。确认两项都完成后，点【重新收费】→【追溯码】，扫原药盒上的码，核对后完成收费和发药出库。',
  traceResale:
    '可以补采，请先确认能取得原药盒的追溯码。如果原单已收费并发药出库，需要先在原单办理退费和退药。确认两项都完成后，点【重新收费】，在收费页面点【追溯码】，扫原药盒上的码或手动输入，核对药品和数量后完成收费、发药出库。不要另开一单重复收费。',
  traceRecharged:
    '确认原单退费和退药都已完成后，请在原收费单点【重新收费】，再点【追溯码】，采集对应药盒的完整追溯码，核对药品和数量后完成收费、发药出库。',
  traceDispensed: '收费和发药可能分开操作。请先看原单的发药状态，是已发药出库，还是尚未发药？先不要重复收费。',
  platformInbound:
    '没扫追溯码，不能直接断定平台上没有数据。请先到码上放心的变动记录里查“商品盘存”，核对这次入库的日期和药品。能找到对应的入库记录吗？',
  platformRecord:
    '漏扫后不能直接判断平台有没有记录。请先在码上放心的变动记录中核对，“商品盘存”对应入库，“商品销售”对应销售。有这笔对应的记录吗？',
  importMatch:
    '通过【码上放心入库】导入发货单时，可以带出单据中的追溯码。请先看导入后药品行有没有带出追溯码，还是已经带出但显示未匹配？',
  filterDelivery:
    '请在云诊【采购入库】→【码上放心入库】→【发货单导入】核对日期范围和供应商，也可用这批药的追溯码筛选。现在是完全没有单据，还是有单据但显示“未匹配”？',
  missingArchive:
    '请先在【库存】→【库存信息】查到该药，确认名称、厂家和规格与药盒一致，再对比【库存详情】的追溯码标识码和药盒前 7 位。这里是空的、不一致，还是一致？请不要先删码。',
  shortage:
    '请对照本次选中的药品和【库存信息】中有货的那一条。规格或生产厂家不同会对应不同档案。两边都一致吗？',
  dispensed: '请先在【药房】核对这笔单的发药记录，显示已发药、未发药，还是找不到这笔记录？',
  missedOutbound: '先别重复出库。您说的漏扫，是这笔销售还没在系统里发药，还是已经发药、只漏扫了药盒的追溯码？请先看原单的发药状态。',
  checkOutbound: '请先不要用盘点或报损抵这笔差额。请在【库存】→【库存信息】点开这款药，查看【变动记录】，对应时间有这笔发药出库明细吗？',
  locateMovement: '您找到的是变动记录入口，还是已经看到这笔出库明细了？',
  movement: '请在【库存】→【库存信息】打开对应药品，查看【变动记录】。有这笔发药对应的出库明细吗？',
  edit: editStatusQuestion,
  deliveryPlatform: '您是在码上放心的发货单导入列表里找不到单据，还是在药师帮订单列表里找不到？',
  supplier: '请和供应商确认一下，这批药的发货单已经在码上放心维护并上传了吗？',
  supplierName: '请核对云诊里这张单的供应商名称，和码上放心平台显示的名称完全一致吗？',
  batch: '先确认一下漏扫发生在哪一步。这批药还在库里，还是已经销售或发药出库了？',
  batchCheck:
    '在电脑端打开【库存】→【库存信息】，点药品名称，在【批次信息】找到对应批次，点【追溯码】列的数字（0 也能点）。选择包装层级，扫药盒完整追溯码或手动输入后按回车，核对数量再点【保存】。',
  imported: '请先打开对应的采购入库单，核对是否已经完成入库，还是只导入了发货单？先不要重复入库。',
  stockStage: '请问您是已经完成收费或发药后库存没变，还是做了采购入库后库存没有增加？',
  connection: '扫码枪是有线、无线接收器还是蓝牙连接？',
  device: '扫码后完全没反应，您用的是扫码枪还是设备自带的摄像头？',
  batchStage: '您是已经完成出库，还是还停留在收费页面，没有实际发药？',
  compare: '请对照这笔出库明细的数量和发药单数量，两边是否相符？',
  scanStage: '您是在采购入库时采集，还是在收费发药时扫追溯码？',
  scanResult: '扫码后是完全没反应，还是页面有提示？有提示的话发提示文字就可以，不用发完整追溯码。',
  identifier:
    '请在电脑端【库存】→【库存信息】打开对应药品，核对档案里的追溯码标识码与药盒追溯码前 7 位是否一致。这里显示为空、不一致，还是一致？',
  destination: '您要核对的是码上放心的同步记录，还是医保平台的上传记录？',
  binding: '请先确认诊所是否已完成码上放心入驻，并在光谱云诊完成绑定。现在显示已绑定吗？',
  captured: '这批药在入库和销售两个环节都采集了追溯码吗？',
} as const;
export const scannerConnectionQuestion = prompts.connection;
export const traceStockAnswer = prompts.traceStock;
export const locateMovementQuestion = prompts.locateMovement;
type Step = keyof typeof prompts;

// 找到入口不等于看到了核对结果。保留原问题的语义，让后续短答仍由同一步处理。
const progressQuestions: Partial<Record<Step, string>> = {
  stockPolicy: '原收费单现在显示待收、已收费，还是有拦截提示？',
  traceMovement: '这笔交易的变动记录里，有对应的“发药出库”明细吗？',
  platformRecord: '在码上放心的变动记录中，有对应的商品盘存或商品销售记录吗？',
  reconcile: '该批次在库和已销售出库的码数加起来，和已采集的数量一致吗？',
  partial: '有货的那项在发药记录中显示已发药吗？',
  twoOrders: '未能发出的那张单里，这款药显示已发药还是未发药？',
  dispensed: '找到记录后请看一下，这张单显示已发药还是未发药？',
  missedOutbound: '原单显示已发药、未发药，还是查不到这笔销售单？',
  checkOutbound: '请看变动记录里是否有这笔发药出库明细。',
  filterDelivery: '找到了这张单后，药品行是否提示橙色的“未匹配”？',
  imported: '采购入库单上显示已完成入库，还是仅导入了发货单？',
  identifier: '请看看追溯码标识码一栏，是空的、与药盒前 7 位一致，还是不一致？',
  missingArchive: '药品档案里的标识码和药盒前 7 位是否一致，还是空的？',
  shortage: '请对照两条药品档案，规格和厂家是否都一致？',
};
const promptSteps = new Map<string, Step>();
for (const key of Object.keys(prompts) as Step[]) {
  promptSteps.set(prompts[key], key);
  const question = progressQuestions[key];
  if (question) promptSteps.set(question, key);
}
// 数量只影响展示，仍能从已发出的消息恢复库存核对步骤。
const units = /(?:\d{1,4}|[一二两三四五六七八九十百千]+)(?:盒|瓶|支|袋|板|包|箱)/g;
function stockStep(text: string) {
  return (
    promptSteps.get(text) ??
    (text.startsWith('正常发药出库后') ? promptSteps.get(text.replace(units, '一盒')) : undefined)
  );
}
function stockQuantityAnswer(t: string) {
  const quantities = [...new Set(t.match(units))];
  if (
    quantities.length === 1 &&
    !/\d{5}|\d+多|几盒|每瓶/.test(t) &&
    !/\d[.．]\d|拆零|半盒|规格|每盒|还剩|剩下/.test(t)
  )
    return prompts.traceStock.replaceAll('一盒', quantities[0]);
  return prompts.traceStock.replace('比如出库一盒，库存就少一盒。', '');
}
promptSteps.set(stockQuantityAnswer(''), 'traceStock');

export function stockProgressQuestion(reply: string) {
  const key = stockStep(reply);
  return key && progressQuestions[key];
}
export type SupportStep =
  | { id: string; text: string; question: boolean; chapter?: StockChapter; related?: string }
  | { reason: string; notice?: string };
const ask = (id: string, step: Step, chapter?: StockChapter): SupportStep => ({
  chapter,
  related: step === 'partial' ? stock : undefined,
  id,
  text: prompts[step],
  question: step !== 'batchCheck' && step !== 'shortage',
});
const explain = (id: string, text: string, chapter?: StockChapter): SupportStep => ({
  id,
  text,
  question: false,
  chapter,
});
function pendingStep(text: string, paidKnown = false) {
  const action = pendingTraceAction(text, text, paidKnown);
  if (action) return action.intent === 'stock' ? explain(stock, action.text) : explain('药房发药采码', action.text, action.chapter);
}
const transfer = (reason: string): SupportStep => ({ reason });
export function isStockPrompt(reply?: string) {
  return Boolean(reply && (stockStep(reply) || isScreenGuide(reply)));
}
export function unresolvedOutboundAdjustment(prior: string, text: string) {
  return stockStep(prior) === 'checkOutbound' && /报损|盘点/.test(text) && !traceTaskChanged(text);
}
const shortage = '有库存提示库存不足',
  stock = '收费后库存未变化',
  delivery = '码上放心发货单';
const batch = '入库追溯码',
  scan = '零售扫码',
  sync = '码上放心自动上传',
  edit = '采购入库纠错';
const inStore =
  /未售|没售|没有卖|现有库存|还没卖|没有销售|未发货|库存里(?:面)?补录|还在库|未出库|没(?:有)?出库|没(?:有)?卖|没(?:有)?发药|未销售|未售出|还没销售|未发药|^在库/;
const scanIssue = /扫不|扫了没|识别不|录不|扫没反应|扫描不了|不存在|扫不上|扫不到/;
const absent = /没有|没看到|找不到|看不到|查不到|不显示|没找到|搜不到|没数据|没信息|空白|为空|没出来|不出来/;
const failure = /还是不行|依然不行|仍然不行|仍然没有|还是没有|报错|失败|仍提示|还是提示/;
const yes = /^(?:是的?|对的?|有的?|是这样|对|嗯|都有|有了|有记录|确认了)$/;
const negative = /对不上|不符|不一样|不一致|没(?:有)?|未|不对|不相同|不相符|不是|^否$/;
const same = /完全一致|一致|一样|相同|相符|对得上/;

export function traceScreenStep(prior: string, screen: VisionAnalysis): SupportStep | undefined {
  const step = stockStep(prior);
  if (screen.page !== '码上放心' || screen.conflict || screen.errorText || screen.popupErrorText) return;
  if (step !== 'batchStage' && step !== 'traceDispensed' && step !== 'traceScreen') return;
  return {
    id: sync,
    related: stock,
    chapter: '码上放心同步设置',
    question: false,
    text: step === 'traceScreen' ? prompts.traceScreenAgain : prompts.traceScreen,
  };
}

export function declinedTraceHelp(prior: string, current: string) {
  return (
    stockStep(prior) === 'traceManual' && /^(?:暂时|先)?(?:不需要|不用了)(?:了|谢谢)?[。！!]*$/.test(current)
  );
}

// 进度只取自客户的确认。步骤变更与模型重写不会导致上一动作被当成已完成。
export function traceContinuation(text: string, prior?: TraceProgress): SupportStep | undefined {
  if (!prior || traceTaskChanged(text) || text.length > 120) return;
  const t = text.trim().replace(/[，,。！!\s]/g, '');
  if (
    !t ||
    /删除|删掉|换绑|处方|医保|监管|另外|顺便|发票|打印|盘点|报损|作废|远程|上传|登录|权限|投诉|部分|重复扣|点不动|失败|报错|不能保存/.test(
      t,
    )
  )
    return;
  const guide = (reply: string) => explain('已售追溯补采', reply, '已售追溯补采');
  if (prior.task === 'lookup' && /查|找|之前|上次|已采集/.test(t) && !/找不到|查不到|没有|没采/.test(t))
    return explain(
      batch,
      '查已采集的码，先在【库存信息】打开药品，进【批次信息】，点对应批次的【追溯码】数量。请只查看记录，不用重新采集。现在看得到这一批的记录吗？',
    );
  if (prior.task === 'batch' && /采过|已经采|已扫|有记录|已经录/.test(t) && /再扫|重复|还要|还需要/.test(t))
    return explain(
      batch,
      '已采过的同一盒不用再扫。请在【批次信息】核对该批次【追溯码】的记录，只补仍在库且确实缺少的码。',
    );
  if (prior.task !== 'sale') return;
  if (!prior.refunded && !prior.returned) {
    const next = pendingStep(t);
    if (next) return next;
  }
  if (/未发药|没(?:有)?发药|没(?:有)?出库|未出库/.test(t))
    return {
      reason: '客户更正了原单发药状态，请核实原单',
      notice: '前后提到的发药状态不一致。请先保留原单，不要退药或再次收费，我请同事核实这笔单的记录。',
    };
  if (/(?:另一|剩|其他|同批).{0,10}(?:代替|补扫|替代|扫)|代扫/.test(t)) return guide(prompts.traceSubstitute);
  const next = traceFacts(prior, text);
  if (next?.task !== 'sale') return;
  if (
    /联系不上|没找回来|没办法拿到|原码拿不到|无法取得原码/.test(t) ||
    (prior.original === false &&
      /^(?:没有|没有了|没留|没拍|找不到|没有照片|还是没有|拿不到|没有原码)(了)?$/.test(t))
  )
    return {
      reason: '无法核对原包装码，请保留原单核实',
      notice: '先保留原单，不要用其他药盒代扫或再出库。我请同事核对原单和采集记录。',
    };
  if (/原包装.{0,5}(?:找不到|没有了|不在|丢)|找不到原包装|没有原码|药盒不在/.test(t))
    return guide(prompts.traceMissing);
  if (/^(?:我|刚|刚刚|已|已经|都)*(?:退了|退好了|退完了|退成功了)(?:下一步呢|然后呢|怎么办)?[？?]?$/.test(t))
    return guide('请看一下原单，您完成的是退药、退费，还是两项都完成了？先不要重复提交。');
  const follow =
    /^(?:然后呢|下一步呢?|接下来呢|怎么办|怎么弄|我不会|找到原单了|找到了|好了|都好了|两项都完成了|两个都退了|是的)[？?]?$/.test(
      t,
    );
  if (
    !follow &&
    !/退药|退费|扫好了|补扫完|采集好了|重新收费|重新发药|已(?:经)?(?:完成)?发药|收费成功|收完费/.test(t)
  )
    return;
  if (next.original === false)
    return guide('请先确认能否取得已售原包装的追溯码或清晰照片。拿不到原码时请保留原单，先不要办理退药退费。');
  if (/没反应|不成功|不能|不了|无法|灰色|异常|没完成|没有完成|没成功|未成功/.test(t)) return;
  if (next.returned && next.refunded) {
    if (next.issuedAgain)
      return guide('请在原单核对本次发药数量和已采集的追溯码是否对应。都对上了吗？先不要再次收费或出库。');
    if (next.chargedAgain)
      return guide(
        '已重新收费，先核对原单是否已采集对应的原包装码，并查看发药状态。已发药的不要再出库，原单现在显示已发药吗？',
      );
    if (next.scanned)
      return guide(
        '请核对原单的药品、数量和刚采集的原包装码。确认无误且尚未结算时完成收费，再核实发药状态，避免重复发药。',
      );
    return guide(prompts.traceRecharged);
  }
  if (next.returned)
    return guide(
      '您已退药。先确认有对应的原包装码，再在【收费】找到同一笔原单。核对退费状态和金额，尚未退费才点【退费】。确认成功后再点【重新收费】，不要重复退药。',
    );
  if (next.refunded)
    return guide(
      '原单已退费，请先确认这笔药的退药状态。退费不代表一定退药成功，先不要重新收费。原单是否也已退药？',
    );
  if (/^(?:扫好了|已经扫了|重新收费了|补扫完了)$/.test(t))
    return guide('请先核对原单是否已完成退药和退费，以及本次采集是否对应原包装。暂时不要再次提交或出库。');
  if (/^(?:我|已经|我已经)?(?:找到了|找到原单了|好了|保存好了|设置好了|弄完了)$/.test(t))
    return guide('请核对原包装码和这笔单的退药、退费状态。已经办理了哪一步？');
}

// 正常扣库、在售前采集和已售后补采是三个不同的问题。只根据客户确认的状态推进。
function saleTraceStep(t: string, step: Step | undefined, wasSold: boolean): SupportStep | undefined {
  const stockAnswer = step === 'traceStock' || step === 'traceMovement' || step === 'traceDisplayed';
  const afterSale =
    stockAnswer ||
    step === 'traceStockAndFix' ||
    step === 'traceConfirmed' ||
    step === 'traceResale' ||
    step === 'traceRecharged' ||
    step === 'traceDelegate' ||
    step === 'traceOrder' ||
    step === 'traceFinish' ||
    step === 'traceRefundHelp' ||
    step === 'traceRefundNext' ||
    step === 'traceMissing' ||
    step === 'traceSubstitute' ||
    step === 'traceCollectLater';
  const stage =
    step === 'batch' ||
    step === 'batchStage' ||
    step === 'traceDispensed' ||
    step === 'traceScreen' ||
    step === 'traceScreenAgain' ||
    step === 'traceHistory';
  const explicit = /追溯码/.test(t) && missed.test(t);
  const inBatch = step === 'traceInStore' || step === 'traceSimplify' || step === 'traceManual';
  if (step === 'tracePlatform' && /^(?:只有商品盘存|只有盘存|只有入库)(?:记录)?$/.test(t))
    return explain(
      sync,
      '这只能确认入库环节。先核对原销售单是否采集了实际卖出的原包装码，不要用其他药盒补扫或重复出库。',
      '追溯上传记录',
    );
  if (!t || (!explicit && !afterSale && !stage && !inBatch) || t.length > 140) return;
  if (
    /医保|监管|药监|社保|删|绑错|换绑|投诉|远程|发票|挂号|密码|打印|拆零|负库存|报损|盘点|部分|重复扣|另一个问题/.test(
      t,
    )
  )
    return;
  const saleGuide = (key: Step) => explain('已售追溯补采', prompts[key], '已售追溯补采');
  const missingOriginal = step === 'traceMissing' || step === 'traceSubstitute';
  if (
    missingOriginal &&
    /没有原码|联系不上|拿不到|找不到|没有照片|没有记录|没保留|没留|没法联系|^没有[了吗？?]*$/.test(t)
  ) {
    return {
      reason: '无法取得已售原包装追溯码，需核对原单和采集记录',
      notice: '先保留原单，不要用其他药盒代扫或再出库。我请同事核对原单和采集记录。',
    };
  }
  if (missingOriginal && /平台|码上放心|马上放新|采集过/.test(t))
    return explain(sync, prompts.tracePlatform, '追溯上传记录');
  if (/码上放心|平台|上传|同步|补传|凭证/.test(t)) return;
  if (stage) {
    const next = pendingStep(t, step === 'traceDispensed');
    if (next) return next;
  }
  // 兼容升级前未保存结构化进度的会话。
  if (afterSale && /^(?:已经|已)退药了?(?:还没退费|然后呢|下一步呢)?$/.test(t))
    return saleGuide('traceRefundNext');
  if (
    (inBatch || step === 'batch' || (explicit && /入库/.test(t))) &&
    !wasSold &&
    !/收费|出库|发药|失败|报错|锁定|无权限|灰色|不能保存|不一致|已售|已卖/.test(t)
  ) {
    if (inBatch && /手动录入|手工录入|手动入库|看到.*批次|打开了|看到了|下一步|然后呢|怎么扫/.test(t))
      return explain(batch, prompts.traceManual);
    if (inBatch && /没听懂|不明白|啥意思|什么意思|不会|不行嘛|不行吗|能不能补/.test(t))
      return explain(batch, prompts.traceSimplify);
    if (/不退货|不用退货|直接补|可以补.*吗|能不能补/.test(t)) return explain(batch, prompts.traceInStore);
  }
  if (
    inBatch &&
    wasSold &&
    !inStore.test(t) &&
    !/失败|报错|没收费|未收费|没有收费|权限|线下|未完成|没走系统/.test(t)
  )
    return saleGuide('traceResale');
  if ((stage || afterSale) && /以前|之前|历史|原来/.test(t) && /追溯码|原码/.test(t) && /查|看|找/.test(t))
    return explain(batch, prompts.traceHistory);
  if (
    (afterSale || stage || explicit) &&
    /拿走|带走|药.{0,4}不在|没(?:有)?药盒|药盒丢|找不到原码|拿不到.{0,4}码|用.{0,6}(?:另一|别的|同批|剩下).{0,6}(?:码|代替|补)|剩.{0,8}(?:批次|代替|出掉)/.test(
      t,
    )
  )
    return saleGuide(
      step === 'traceMissing' || /代替|替代|代扫|换一盒|另一盒|剩下/.test(t)
        ? 'traceSubstitute'
        : 'traceMissing',
    );
  if (missingOriginal || step === 'traceHistory') {
    if (!/没|未|不|无/.test(t) && /有原码|有照片|拿到了|找到原码|有记录|拍到了|拍过来|^有$/.test(t))
      return saleGuide('traceResale');
    if (missingOriginal && /退费|退药|补扫|补录|补采|怎么弄|怎么操作/.test(t))
      return {
        reason: '补采前原码尚未核实',
        notice: '先不要操作退药退费。请保留原单，我请同事核对原包装码和原单记录。',
      };
  }
  if (
    (stockAnswer || step === 'traceCollectLater') &&
    /^(?:那|还能|还可以|能不能|可以|怎么|如何|再|我|这个|追溯码|已经出库|现在)*(?:再扫|扫一遍|补扫|补采|补录)(?:一下|吗|嘛|啊|呢|[？?])*$/.test(
      t,
    )
  )
    return saleGuide('traceResale');
  if (stockAnswer && /统一|集中|一起处理/.test(t)) return saleGuide('traceCollectLater');
  if (
    (afterSale || stage || (explicit && wasSold)) &&
    /退药|退费|退款/.test(t) &&
    /扫码|扫追溯码|发药|重新收费/.test(t) &&
    /是吗|对吗|可以吗|对不对|是这样|这样.*行吗/.test(t) &&
    !/错误|失败|不能|权限|报错|没发药|未发药|未出库|没出库/.test(t)
  )
    return saleGuide('traceOrder');
  if (
    afterSale &&
    !/失败|报错|权限|灰色|点不动|没反应|不能|未出库|没出库|未发药|没发药|未收费|没收费|作废|强制|拦截/.test(t)
  ) {
    if (/怎么退费|怎么退药|如何退|退药.*不会|退费.*不会|^我?不会[？?]?$/.test(t))
      return saleGuide('traceRefundHelp');
    if (/这样.*(?:扫|收费)|扫.*收费.*(?:行吗|可以|对吗)|重新收费.*(?:就行|对吗)/.test(t))
      return saleGuide('traceFinish');
    if (/还能扫|再扫|补采|补扫|补录|重扫/.test(t) && /撤销|帮我|代办|弄一下/.test(t))
      return saleGuide('traceDelegate');
  }
  if (
    /删|撤销|作废|冲销|更正|换绑|绑错|改码|错码|批量|部分|拆零|整箱|重复|另外|顺便|代办|投诉|报损|退货|历史|多笔|多张|处方修改|锁定|负库存|盘点/.test(
      t,
    )
  )
    return;
  if (
    /没入库|未入库|没.{0,5}通过电脑|线下卖|标识码|强制|拦截|扫不|没扫上.*没反应|没有药盒|药盒丢|药品不符|库存不足|没走系统|没用系统|没有通过系统/.test(
      t,
    )
  )
    return;
  if (
    afterSale &&
    /退费|退药|重收|重新收费|补采|扫码|发药/.test(t) &&
    /失败|报错|没反应|不成功|找不到|不能|不了|没权限|无权限|灰色|点不动/.test(t)
  )
    return transfer('漏采补录流程受阻，请核对原单退费退药与收费状态，避免重复提交');
  if (
    afterSale &&
    /^(?:原单|我|已经|已)*(?:退费和?退药|退药和?退费)(?:都|已经|已)*(?:完成|好了|了|成功)(?:了|接下来呢|下一步呢|怎么补采|怎么办|[？?])*$/.test(
      t,
    )
  )
    return saleGuide('traceRecharged');
  if (/退费|退药|退款|重收|权限|报错|失败/.test(t)) return;
  if (step === 'traceMovement' && yes.test(t)) return saleGuide('traceConfirmed');
  if (stockAnswer && /^(?:有这笔|有发药出库|有出库记录|有这条记录|已经扣了|扣了|有明细)(?:的|了)?$/.test(t))
    return saleGuide('traceConfirmed');
  if (stockAnswer && /^(?:没有|没找到|没有这笔|没有出库记录|没看到这笔|没有发药出库记录)$/.test(t))
    return transfer('漏扫后未找到对应的库存扣减，需核对原单发药状态和库存流水，不要重复出库');
  if (
    stockAnswer &&
    /^(?:那|我|这个|现在|还|要|想|需要|追溯码)*(?:怎么|如何|能不能|可以)?补(?:扫|录|采集?|上)?(?:追溯码|呢|吗|啊|[？?])*$/.test(
      t,
    )
  )
    return saleGuide('traceResale');
  const stockProblem = /(?:没(?:有)?|未)(?:变|扣|减|少)|数量不符|没动/.test(t);
  if (
    stockProblem &&
    ((explicit && /库存|药房库/.test(t)) || (stockAnswer && /库存|^没(?:有)?(?:变|扣|减|少)/.test(t)))
  )
    return ask(stock, /已(?:经)?发药|有发药记录/.test(t) ? 'movement' : 'dispensed');
  if (!explicit && !(stage && t.length <= 25 && !/挂号|发票|登录|打印|病历/.test(t))) return;
  if (wasSold && inStore.test(t)) return transfer('同批药品涉及已销售和在库两种状态，请分别核对采集情况');
  if (explicit && !/不符|不对|多了|批次/.test(t)) {
    if (/影响.{0,4}(?:出入库|入库)|入库.{0,5}(?:增加|影响)/.test(t)) return explain(stock, prompts.traceFlow);
    const stockQuery =
      /库存.{0,7}(?:少|扣|减|变|影响)|药房库.{0,9}少|影响.{0,4}(?:库存|出库)|扣.{0,2}库存|出库.{0,6}正常显示/.test(
        t,
      );
    if (stockQuery && !/入库漏|入库忘/.test(t)) {
      if (wasSold && /怎么补|如何补|补录|补扫|补采/.test(t)) return saleGuide('traceStockAndFix');
      return explain(
        stock,
        /出库.{0,6}正常显示|显示出库/.test(t) ? prompts.traceDisplayed : stockQuantityAnswer(t),
      );
    }
  }
  if (/待收|未收费|没(?:有)?收费|还没收款/.test(t) && !wasSold)
    return explain(
      scan,
      '原单仍为待收且还未发药时，在【收费】页面先采集对应药盒的追溯码，核对数量后再完成收费和发药出库。',
      '收费前采集',
    );
  if (/已收费|已经收费|收费了|收完费|结算了|已结算/.test(t) && !wasSold) {
    if (notIssued.test(t)) return transfer('发药或采码状态冲突，请核对原单，避免重复操作');
    return ask(batch, 'traceDispensed');
  }
  if (stage && /^(?:发药出库|销售出库|卖出去了|卖掉了|卖了)$/.test(t)) return saleGuide('traceResale');
  if (
    (step === 'traceDispensed' ||
      step === 'traceHistory' ||
      step === 'traceScreen' ||
      step === 'traceScreenAgain') &&
    /未发药|没(?:有)?发药|未出库|没(?:有)?出库|尚未/.test(t)
  )
    return transfer('仅能确定未发药，收费状态或追溯码情况仍需核实');
  if (
    wasSold &&
    !/待收|尚未|还没|没有出库|未发药|没发药|没扣|没减|没变|没少|没发出|没有少|没法出库|没收费|未收费|没有收费|未完成|未结算|还未|没结算/.test(
      t,
    )
  )
    return saleGuide('traceResale');
}

export function stockSupport(
  input: string,
  state?: SessionDiagnosisState,
  prior = '',
  previous = '',
): SupportStep | undefined {
  const t = input
    .trim()
    .replace(/[，,。！!\s]/g, '')
    .replace(/追[朔索]码|溯源码/g, '追溯码')
    .replace(/马上放心/g, '码上放心');
  if (
    /追溯码/.test(t) &&
    /漏扫|忘.{0,3}扫|没(?:有)?扫|漏采/.test(t) &&
    /删掉|删除|药监局|监管局|监管检查/.test(t)
  )
    return {
      reason: '漏采涉及记录变更或监管核查，请核对原单及平台回执，避免删除或重复出库',
      notice: /删/.test(t)
        ? '请先保留原单，不要删除追溯码或重复出库。您是想补采漏扫的码、查询原码，还是发现了错码？我请同事一起核对。'
        : '请保留原单与平台回执，先不要重复出库，我请同事帮您核实。',
    };
  if (/追溯码/.test(t) && /删掉|删除|删一条|删码|删掉一条/.test(t) && /出库|售出|入库单|销售|收费/.test(t))
    return transfer('涉及已有关联或原单上的追溯码，请核对原单和药品档案，避免删除后重录');
  if (/医保|社保|两定/.test(t) && /追溯码/.test(t) && /上传|同步/.test(t))
    return transfer('需核实当地医保平台上传记录及回执');
  if (
    /没(?:有)?入库|尚未入库|还未入库/.test(t) &&
    /采购入库单|草稿/.test(t) &&
    /未保存|没(?:有)?保存|尚未保存/.test(t)
  )
    return explain(
      '新到货入库',
      '先在【采购入库】核对这笔单是否仍是草稿，暂时不要新建第二张入库单。原单还在列表里吗？',
    );
  const step = stockStep(prior);
  const wasSold = soldMedicine(t);
  // 同一任务的短答从上轮目标接续，只使用已核实章节。不把图上某个数字当作整单结果。
  if (step==='reconcile' && /之前|以前|录入|采集过/.test(t) && /都有|有了|不是有/.test(t) &&
      !/删除|改码|退货|漏采|部分/.test(t))
    return explain(batch,'之前采集过的码要分开看在库和已销售出库两部分。请在同一批次核对两项合计与原采集数量，不能只用在库数量判断码丢了。核对前不用重复采集。');
  if (state?.askedSlots?.includes('recordKind') && /找回记录|查记录|发药记录/.test(t) && !/删除|修改|撤销/.test(t))
    return ask(stock,'dispensed');
  if (state?.askedSlots?.includes('unidentifiedStock') && /发货单.*导入|导入.*发货单/.test(t) && !/删除|退货|调拨|退款/.test(t))
    return explain(delivery,'请先对照发货单与采购入库单的药品、批号和数量，再看是否存在“未匹配”的行。确认是哪几盒漏入之前，不要改数量或再次导入。','发货单筛选');
  if (/购进|补货|进了一批|进了一些/.test(t) && /原有库存|原来的库存|已有的库存/.test(t) &&
      /修改|重新入库/.test(t) && !/退|重复|误|错|报损|盘点/.test(t))
    return explain('新到货入库','新购进的一批请做一次【采购入库】，不要在原有库存上改数量。先核对这次到货的批号、效期和实际到货数量，确认这批没有入过库再录入。');
  if (/录入以前|录入原来|历史库存|以前的货|之前的货/.test(t) && /便捷|快点|方便|麻烦/.test(t) &&
      /入库|供货商|供应商/.test(previous+t) && !/退货|删|修改|盘点|出库/.test(t))
    return explain('新到货入库','先区分是已有库存核对，还是从未入过库的到货单。尚未入库的单据可以在【采购入库】里选择适用的录入方式。您手里有发货单、Excel 表格，还是只有实物？');
  if (state?.askedSlots?.some(k=>k==='receiptPosted'||k==='receiptLine') && /已.*入库|点入库保存|已经保存/.test(t) &&
      /删除|删了|少了一|漏了/.test(t) && !/退货|退款|报错|售出|恢复库存/.test(t))
    return explain('新到货入库','其他药已入库，先不要整单重录。先核对原单明细和这款药的库存变动，确认确实漏入且没有其他入库记录后，才按【采购入库】单独录入缺少的药品。');
  if (state?.askedSlots?.includes('receiptLine') && /^(?:怎么改|怎么修改|如何修改)[？?]?$/.test(t) && /效期/.test(previous))
    return ask(edit,'edit');
  if (state?.askedSlots?.includes('deliveryRows') && /导入|只有|就.{0,5}药/.test(t) &&
      !/退货|删除|报错|重复|未匹配|已入库|售出|撤销/.test(t))
    return explain(delivery,'如果是同一张发货单，先核对导入后有没有橙色的“未匹配”行。若整行都缺，请对照导入前后的药品、批号和数量。仅凭少了几行不能断定供应商漏传，先不要重复入库。','发货单筛选');
  if (state?.askedSlots?.includes('traceCountScope') &&
      /^(?:怎么回事|什么意思|为什么|同一批次?|同一批|之前.*录入.*都有了|采集入库过了)[,，?？。]*$/.test(t))
    return ask(batch,'reconcile');
  if (/出库后.*库存.*(?:没变|没有变|没减|没有减)/.test(t) && !/调拨|报损|退货|退药|扫码|追溯|不足/.test(t))
    return ask(stock,'dispensed');
  if (/相加|加在一起|加到原|合并到原/.test(t) && /库存/.test(t) &&
      /购进|进货|补货|新到货|又买|采购入库/.test(previous) && !/退货|盘点|删除|已入库.*没/.test(t))
    return explain('新到货入库','同一药品的新到货要做采购入库。完成入库后再核对库存总量和新批次的数量，原有批次不需要改。若只存了草稿，请先核对原单状态，不要重复入库。');
  if (/手动采集|手工采集/.test(t) && /怎么|如何|流程|步骤/.test(t) &&
      /入库/.test(previous+t) && /追溯码/.test(previous+t) && !/已售|卖出|发药|出库|删除|报错|失败|退货/.test(previous+t))
    return explain(batch,'只对仍在库且确实漏采的药盒操作。'+prompts.batchCheck+' 已采过的不用再扫，已售的不要按这个入口补录。','追溯批次补录');
  if (/未绑(?:入|定)?(?:药品|商品)?档案/.test(t) && /扫|出库|追溯码/.test(t+previous) &&
      !/删除|换绑|医保|监管/.test(t))
    return ask('扫码提示不存在','identifier','档案标识');
  if (/追溯码/.test(t) && /(?:同步|上传)/.test(t) && /码上放心/.test(t) &&
      /出库|销售/.test(t) && /能|可以|是否/.test(t) && !/失败|报错|不一致|拦截|重复|监管|异常|补传|退药|医保|删除|没扫/.test(t))
    return explain(sync,'可以配置销售发药自动上传。先核对是否已入驻并绑定码上放心，再看【管理】→【诊所设置】里的自动上传设置是否勾选销售发药，并确认这笔单实际采集了追溯码。是否上传成功要看平台记录。','码上放心同步设置');

  if (/码上放心/.test(t) && /上传异常|上传报错|报错.{0,30}重复|重复.{0,10}报错/.test(t) &&
      !/删|监管|医保|重复流向/.test(t))
    return explain(sync, '请不要重复上传或删除原单。绑定和采集都不能证明这笔单已上传成功。请看码上放心的处理结果，报错原文是什么？只发提示文字就好，不用发完整追溯码。', '码上放心同步设置');
  if (/码上放心|发货单/.test(t) && /导入|导的/.test(t) && /只有|就这|只导|只出|只显示|少了|部分/.test(t) &&
      !/删|监管|医保|退款/.test(t))
    return explain(delivery, '先不要重复入库。请核对同一张发货单，导入前的明细是否齐全？导入后是少了整行药品，还是有药品显示“未匹配”？', '发货单筛选');
  if (/码重复流向拦截|追溯码.{0,8}重复流向/.test(t) && !/删除|清空|医保|监管/.test(t))
    return explain(sync, '先保留原单，不要删除、重建或重复上传。请在码上放心的变动记录里核对同一笔业务，入库看“商品盘存”，销售看“商品销售”。对应时间有这笔记录吗？', '追溯上传记录');
  if (ambiguousOutboundScan(t)) return ask(stock, 'missedOutbound');
  if (step === 'missedOutbound' && !traceTaskChanged(t)) {
    if (/未发药|没(?:有)?发药|查不到|没有单|未出库|没出库/.test(t))
      return transfer('未确认系统发药出库，请核对原单及发药记录，不要重复收费或扣库');
    if (/已(?:经)?发药|已出库/.test(t) && /追溯码/.test(t) && missed.test(t))
      return explain('已售追溯补采', /补采|补扫|怎么办/.test(t) ? prompts.traceResale : stockQuantityAnswer(t), '已售追溯补采');
    if (/盘点|报损|对不上|不一致|数量不对|已发药|已出库|库存没变/.test(t) && !/删除|退款|退费|医保|上传|部分|拆零/.test(t))
      return ask(stock, 'checkOutbound');
  }
  if (/条形码|条码|69码/.test(t) && /追溯码/.test(t) && /一种|任意|都可以|代替|二选一/.test(t) &&
      !/删除|退费|医保|报错|失败/.test(t))
    return explain(scan, '扫码选药和采集追溯码是两件事。商品条形码用于识别药品，不能替代药盒的追溯码。要做追溯采集，请逐盒扫对应包装的完整追溯码，核对应采和已采数量。', '收费识别');
  if (/^(?:就|只)?(?:录入|扫|采集)(?:一个|一次)(?:就)?(?:可以|行|够)(?:了)?[吧吗]?[?？]?$/.test(t) &&
      /追溯码/.test(previous) && !/拆零|散装|大包装/.test(previous))
    return explain(batch, '要看您录的是档案标识码还是每盒的追溯码。维护标识码只能帮助识别药品。若要采集多盒药的追溯码，每盒都要采集自己的完整码，不能用一个码代表整批。', '档案标识');
  if (t.includes('追溯码') && mentions(t, ['扫','补采','补录','采集'])) {
    const next = pendingStep(t);
    if (next) return next;
  }
  const sale = saleTraceStep(t, step, wasSold);
  if (sale) return sale;
  if (
    !t ||
    t.length > 140 ||
    /另外|换个|顺便|退费|退药|退款|退货|删除|删掉|重收|重复扣|盘点|医保|药监局|社保|监管|投诉|远程|病历|剂量|处方修改|修改处方|用量|密码|打印|权限|价格|报损|手机|小程序|作废|撤销|锁定|负库存|拆零|整箱|重复发药|副作用|上传接口|帮我查|代办/.test(
      t,
    )
  )
    return;
  if (
    /库存不足|采购入库|库存信息|药品档案/.test(t) &&
    /单位.{0,6}(?:不能填|填不了|无法填|不能选|选不了)|不能填写单位/.test(t)
  )
    return ask(shortage, 'blockedUnit');
  const policy =
    /库存不足/.test(t) &&
    /开不了|能开|允许|不让开|开不出|还[能让]|也让开|负销售|不可以开|不能开|不够.{0,5}能开/.test(t);
  if (
    /库存不足/.test(t) &&
    /影响收费|收不了费|能(?:不能|否)收费|可以收费|允许收费|能继续收费|可以继续收费|影响结算/.test(t)
  )
    return ask(shortage, 'stockPolicy', '出库设置');
  if (policy && !/有库存|还有库存|还有货|发药记录|已发药|收费后|删|修改|结算/.test(t))
    return explain(
      shortage,
      '电脑端请有管理权限的同事打开【管理】→【库存设置】→【出库设置】，看【开出设置】。这里可以设置为允许开出并提醒、允许开出不提醒，或不允许开出。请先确认当前选项是否符合诊所要求。若明确需要禁止开出，由管理员选择【不允许开出】并保存。',
      '出库设置',
    );
  if (
    /追溯码/.test(t) &&
    missed.test(t) &&
    /收费了|已收费|结算了|已发药|出库了/.test(t) &&
    /影响|拆零|部分|一盒/.test(t)
  )
    return transfer('已收费后存在漏采，需对照原单、实际出库数量及采集明细核实影响');
  if (/影响/.test(t) && !/没有上传会有影响/.test(t)) return;
  const id = state?.workflowId;
  const short = t.length <= 40 && !/[?？]|是不是|有没有|能不能|如果|假如|要不要|怎么|为什么|如何|请问/.test(t);
  const trace = /追溯码/.test(t);
  const platform = /码上放心/.test(t);
  if (
    /^(?:采购)?入库(?:单|时)?(?:把)?(?:药品)?(?:有效期|效期|入库数量|数量|进价)(?:填|写|录|输)错了?[?？]?$/.test(
      t,
    )
  )
    return ask(edit, 'edit');
  const soldOrUnknown = (): SupportStep => ({
    reason: '涉及已销售或已发药的漏采追溯码，请核对原单和平台状态，避免重复收费发药',
    notice:
      '这笔涉及已销售或已发药的追溯码，请先保留原单，不要把已售药品按在库补录，也不要重复收费或发药。我会请同事核对原单和采集记录。',
  });
  if (short && step && !/开票|打印|密码|挂号|登录|病历|对码|退款|授权|账号/.test(t)) {
    switch (step) {
      case 'blockedUnit':
        if (/入库|档案|收费|库存信息/.test(t)) return ask(shortage, 'unitDetail');
        break;
      case 'unitDetail':
        if (/灰|不能|没有|提示|选不了|无法|没反应/.test(t))
          return transfer(
            '已确认单位栏不可编辑或提交异常，请核对当前页面、终端与对应档案，避免贸然修改库存设置',
          );
        break;
      case 'reconcile':
        if (negative.test(t) || /有差|少|多了/.test(t))
          return transfer('已核对同批在库和已销售出库的追溯码，两项合计与采集数不符，请查批次明细');
        if (yes.test(t) || same.test(t) || /相等|对上了/.test(t))
          return explain(
            batch,
            '两项合计对上的是已采集的码数。再按同一批次、同一包装层级核对进货和实际采集情况。若进货数仍有差异，请保留原单交售后核查，不要直接补码。',
          );
        break;
      case 'stockPolicy':
        if (/已收费|已经收费|已收款/.test(t) && !/未|没|不确定/.test(t)) return ask(stock, 'dispensed');
        if (/待收|未收|没收费/.test(t) && !/拦截|不能|不允许|报错/.test(t))
          return ask(shortage, 'pendingCharge', '出库设置');
        if (/待收|未收|没收费|拦截|不允许|不能|报错/.test(t))
          return transfer('已核对收费单未完成或有拦截，请核实开出设置和收费状态，避免重复收费');
        break;
      case 'pendingCharge':
        if (/只是提醒|只提醒|仅提醒|只提示|只有提示/.test(t)) return ask(shortage, 'shortage');
        if (/禁止|不能|不允许|拦截|报错|无法|不让/.test(t))
          return transfer('待收单明确拦截，请核对原收费单和库存设置，不要重复提交');
        break;
      case 'partial':
        if (/没|未|不确定|找不到/.test(t))
          return transfer('分次发药记录未确认，请对照收费单与药品明细，避免重复发药');
        if (yes.test(t) || /已发药|已经发药/.test(t)) return ask(stock, 'movement');
        break;
      case 'tracePlatform':
      case 'platformInbound':
      case 'platformRecord':
        if (negative.test(t) || absent.test(t))
          return transfer('历史漏采且平台缺少对应记录，请核对原单与平台回执，不要重复上传');
        if (yes.test(t) || /有商品销售|有商品盘存/.test(t))
          return explain(
            sync,
            '请核对这条记录对应的商品、时间和环节。商品盘存是入库，商品销售是销售。已有对应记录时先不要重复上传。',
            '追溯上传记录',
          );
        break;
      case 'importMatch':
      case 'filterDelivery':
        if (/未匹配|橙色/.test(t) || (prior === progressQuestions.filterDelivery && yes.test(t)))
          return explain(
            delivery,
            '有单据但显示“未匹配”时，请先对照该行的名称、规格和厂家，核实是否已有对应库存档案。确认是同一种药再关联，拿不准时先不要入库。',
            '发货单筛选',
          );
        if (step === 'importMatch' && (absent.test(t) || /^没/.test(t)))
          return transfer('发货单已导入但没有带出追溯码，请核对供应商原单是否有采集数据');
        if (prior === progressQuestions.filterDelivery && /^没有|^不是|已匹配/.test(t))
          return explain(
            delivery,
            '请核对发货单和采购入库单的药品、批号及数量，先确认这笔采购是否已经入库，避免重复导入。',
            '发货单筛选',
          );
        if (absent.test(t) || /^没/.test(t)) return ask(delivery, 'supplier');
        break;
      case 'edit':
        if (
          !wasSold &&
          !/已审核|已出库|已销售|已发生|已经销售|已发药|灰色|不能修改|无法修改/.test(t) &&
          /未审核|没审核/.test(t) &&
          /未出库|没出库|没销售|没有出库|没有销售|没发生后续业务/.test(t)
        )
          return explain(
            edit,
            '请在【采购入库】打开原采购入库单。若右侧有【修改】按钮，只调整填错的字段，核对批次和数量后保存，再打开原单确认。若按钮不可用，请告诉我页面提示。',
          );
        if (wasSold || /已审核|已出库|已销售|灰色|不能修改/.test(t))
          return transfer('原采购单已审核、发生后续业务或不可编辑，需核对原单状态及修改权限');
        break;
      case 'imported':
        if (/已完成|已入库|已经入库|完成了/.test(t) && !/没|未/.test(t))
          return transfer('采购单已完成入库，库存仍未增加，请核对该入库单和药品批次流水');
        if (/没入库|未入库|仅导入|只导入/.test(t))
          return explain(
            edit,
            '先核对原采购入库单的到货数量、批次和有效期，再确认单据状态。不要重复创建采购单。',
          );
        break;
      case 'stockStage':
        if (/收费|发药/.test(t) && !/入库/.test(t))
          return ask(stock, /已发药|已经发药/.test(t) ? 'movement' : 'dispensed');
        if (/入库/.test(t)) return ask(edit, 'imported');
        break;
      case 'shortage':
        if (/不一致|不一样|不同/.test(t))
          return explain(
            shortage,
            '规格或生产厂家不同会对应不同药品档案。请先核对本次选中的档案和实际库存，避免重复入库。',
          );
        if (/只有|只核对|还没|没看|没核对|不确定/.test(t))
          return transfer('规格或生产厂家尚未核对完整，请协助对照两个药品档案');
        if (same.test(t) || yes.test(t))
          return transfer('已核对规格和生产厂家一致，仍提示库存不足，需要核查库存记录');
        break;
      case 'twoOrders':
      case 'dispensed':
        if (wasSold && t.includes('变动记录') && absent.test(t) && !trace)
          return transfer('已确认发药，变动记录没有对应出库明细，请保留原单核对库存流水，避免重复发药');
        if (/未发药|没发药|没有发药|没找到|没有记录|查不到/.test(t))
          return transfer('收费后未确认发药记录，请核对收费单与发药状态，避免重复发药');
        if (/已(?:经)?发药|发药了|有发药记录/.test(t)) return ask(stock, 'movement');
        break;
      case 'locateMovement':
        if (/只有入口|是入口|只找到.*入口|怎么查/.test(t)) return ask(stock, 'movement');
        if (/看到.*明细/.test(t) && !negative.test(t)) return ask(stock, 'compare');
      // 已明确有无明细时，沿用出库记录的判断。
      case 'checkOutbound':
        if (negative.test(t) || absent.test(t) || failure.test(t))
          return transfer('库存差异尚未查到对应出库记录，请核实原单和流水，避免直接调整库存');
        if (yes.test(t) || /有这笔|有明细|有出库/.test(t)) return ask(stock, 'compare');
        break;
      case 'movement':
        if (negative.test(t) || absent.test(t) || failure.test(t))
          return transfer('已确认发药，变动记录没有对应出库明细或数量不符，请比对发药单及库存流水');
        if (yes.test(t) || /有这笔|有明细|有出库/.test(t)) return ask(stock, 'compare');
        break;
      case 'compare':
        if (negative.test(t)) return transfer('客户已找到出库明细，数量与发药单不符，请核对库存流水');
        if (same.test(t) || yes.test(t))
          return explain(
            stock,
            '这笔出库数量已经对上了。如果库存总量仍有差异，请告诉我差异数量和时间范围，方便继续核对。',
          );
        break;
      case 'deliveryPlatform':
        if (platform) return ask(delivery, 'supplier');
        if (/药师帮/.test(t)) return; // 交给药师帮专用流程
        break;
      case 'supplier':
        if (/没(?:有)?(?:维护|上传|传)|未上传|还没|^没有$/.test(t))
          return explain(
            delivery,
            '请先让供应商在码上放心维护并上传这批发货单，再回到发货单导入列表核对。暂时查不到单据不能说明绑定失败。',
          );
        if (/已(?:经)?(?:维护|上传|传)|上传了|传了|确认上传|供应商说有/.test(t) || yes.test(t))
          return ask(delivery, 'supplierName');
        break;
      case 'supplierName':
        if (/不一致|不一样|不同/.test(t))
          return explain(delivery, '请和供应商核对平台上的完整名称及这批发货单的收货单位，先不要重复入库。');
        if (same.test(t) || yes.test(t))
          return transfer('供应商已确认上传，名称一致，导入列表仍无单据，请核对发货记录和绑定关系');
        break;
      case 'batchStage':
      case 'batch':
        if (inStore.test(t) && wasSold) return transfer('同批药品涉及已销售和在库两种状态，请分别核对采集情况');
        if (/已经收费|已收费|收费了|已经结算|已结算/.test(t) && !/未收费|没(?:有)?收费/.test(t))
          return transfer('原收费单已收费，先核对发药及采集记录，避免重复结算');
        if (/待收|未收费|没(?:有)?收费|还没收款/.test(t) && !wasSold)
          return explain(
            scan,
            '若原单仍是待收且尚未发药，请在当前【收费】页面先采集药盒上的追溯码，核对药品和采集数量。历史销售查询页不能采集。',
            '收费前采集',
          );
        if (inStore.test(t)) return ask(batch, 'batchCheck');
        if (wasSold || /^(?:出库|销售|发药)$/.test(t)) return soldOrUnknown();
        break;
      case 'batchCheck':
        if (failure.test(t) || /不符|对不上|找不到|没变化|差一|少了/.test(t))
          return transfer('已检查库存批次追溯码，数量仍不符或无法采集，需核对该批次采集明细');
        break;
      case 'scanStage':
        if (/入库|出库|收费|发药|销售/.test(t)) return ask(/入库/.test(t) ? batch : scan, 'scanResult');
        break;
      case 'scanResult':
        if (/不存在|识别不|未绑定/.test(t) && id !== batch) return ask('扫码提示不存在', 'identifier');
        if (/没反应|没声音|没动静|没显示|无反应/.test(t)) return ask(scan, 'device');
        if (failure.test(t) || /未关联|缺少|重复|已使用/.test(t))
          return transfer('已扫码仍有提示，请核对采集环节、提示内容及当前单据');
        break;
      case 'device':
        if (/扫码枪/.test(t)) return ask(scan, 'connection');
        if (/摄像头/.test(t)) return transfer('摄像头扫码无反应，请核对设备及相机权限');
        break;
      case 'missingArchive':
      case 'identifier':
        if (/不一致|不同|不一样/.test(t))
          return transfer('追溯码标识码与当前药品不一致，请核对药品档案，避免错误关联');
        if (/空的|为空|没填|没有填/.test(t))
          return explain(
            '扫码提示不存在',
            '请先确认选中的是同一药品档案，核对追溯码标识码前 7 位，补充保存后再扫码。',
          );
        if (same.test(t) || yes.test(t))
          return transfer('已核对追溯码前 7 位一致，扫码仍异常，需人工核对标识码及该批次');
        break;
      case 'destination':
        if (/医保|两定/.test(t))
          return transfer('请核实当地医保平台上传流水及返回提示，不适用码上放心同步规则');
        if (platform) return ask(sync, 'binding');
        break;
      case 'binding':
        if (/没绑定|未绑定|没有绑定|没绑|还没/.test(t))
          return explain(
            sync,
            '请先完成码上放心入驻和绑定，再核对入库和销售时是否都采集了追溯码。历史记录能否补传需要另行核实。',
          );
        if (/已(?:经)?绑定|绑好了|绑定了/.test(t) || yes.test(t)) return ask(sync, 'captured');
        break;
      case 'captured':
        if (negative.test(t) || missed.test(t))
          return transfer('已确认绑定，但存在漏采或采集情况未明，请核对原单及平台上传记录');
        if (yes.test(t) || /都(?:扫|采)|已(?:经)?采集|都录/.test(t))
          return transfer('已绑定且入库、销售均采集，仍有同步疑问，请核对平台回执与上传流水');
    }
    if (failure.test(t) || /不知道|不清楚|看不懂|不会操作/.test(t))
      return transfer('当前排查步骤无法继续，请接续核实：' + prior);
  }
  if (
    short &&
    id === stock &&
    /变动记录/.test(prior) &&
    /看到.*出库明细|有这笔|有明细|有出库/.test(t) &&
    !negative.test(t)
  )
    return ask(stock, 'compare');
  if (short && id === stock && /变动记录/.test(prior) && /没有|不对|对不上|不符|没找到/.test(t))
    return transfer('已确认发药，变动记录没有对应出库明细或数量不符，请比对发药单及库存流水');
  if (
    short &&
    id === delivery &&
    /供应商.*上传/.test(prior) &&
    !negative.test(t) &&
    /已上传|已经上传|传了/.test(t)
  )
    return ask(delivery, 'supplierName');
  if (
    short &&
    /追溯码/.test(previous) &&
    /入库|出库/.test(prior) &&
    /^(?:入库|出库|收费|发药)(?:时|的时候)?$/.test(t) &&
    scanIssue.test(previous)
  )
    return ask(/入库/.test(t) ? batch : scan, 'scanResult');
  if (short && step && !/入库|库存|码上放心|追溯码|发货单|收费/.test(t)) return;

  // 数量对账与单笔销售漏采分开处理。
  if (
    trace &&
    /进货量|进货数量/.test(t) &&
    /在库/.test(t) &&
    /销售出库|已销售/.test(t) &&
    !/删|怎么补|补录|调整|修改|退|平台/.test(t)
  )
    return ask(batch, 'reconcile');
  const changeRequest = /怎么补|补录|补采|补扫|重新|代办|冲销|改码|更正|重扫|处理|追溯码.*怎么办/.test(t);
  if (
    trace &&
    missed.test(t) &&
    platform &&
    !changeRequest &&
    !/生成出库单|已卖|卖完|售出|卖出去|批量/.test(t) &&
    /平台.{0,12}(?:未验证|没有|没数据|没记录)|(?:没有|没).{0,4}数据|未验证|怎么查看/.test(t)
  )
    return ask(
      sync,
      /入库|录入.{0,5}库存/.test(t) && !/销售|发药|出库/.test(t) ? 'platformInbound' : 'platformRecord',
      '追溯上传记录',
    );
  if (/库存不足/.test(t) && /两张单|发出去了.{0,12}发不出去|发出去.{0,12}发不出去/.test(t))
    return ask(stock, 'twoOrders');
  if (/库存不足/.test(t) && /发药记录|有库存的先发/.test(t)) return ask('药房分次发药', 'partial');
  if (trace && /基础信息|建档/.test(t) && /七位|7位|标识码/.test(t) && !/录错|绑错|换绑/.test(t))
    return explain(
      batch,
      '档案里的前 7 位标识码用来识别药品，和每盒完整追溯码的采集分开管理。请先在【库存信息】核对该药的标识码，再去【批次信息】看对应批次已采集的数量，不要重复补扫。',
    );
  if (trace && /录错|绑错|错的|另一个产品|另一种药|绑定错|串码/.test(t))
    return {
      reason: '追溯码可能关联了其他药品，请核实原档案和批次，避免自行换绑或删除记录',
      notice:
        '现在扫出的药品与实际药品可能不一致。请先保留原单，不要删除或换绑追溯码，我请同事核对对应药品和批次。',
    };
  if (trace && /两个药|两种药/.test(t) && /一个追溯码|扫不了|识别不到/.test(t))
    return ask('扫码提示不存在', 'missingArchive');
  if (
    trace &&
    /未绑定商品档案|未关联该单据|未绑定药品|未关联药品/.test(t) &&
    /收费|结算|零售|发药|出库/.test(t)
  )
    return ask('扫码提示不存在', 'missingArchive');
  if (
    !wasSold &&
    !missed.test(t) &&
    /扫码出库|出库扫码|扫追溯码|追溯码.{0,5}扫/.test(t) &&
    /没有药品.{0,2}信息|没有商品信息|部分药品|有些药|一部分药/.test(t) &&
    !/采购入库时|已售|上传|没反应/.test(t)
  )
    return ask('扫码提示不存在', 'missingArchive');
  if (trace && /批量补录|批量补扫/.test(t) && !wasSold && !/已收费|出库/.test(t))
    return explain(
      batch,
      '目前能确认的是按批次补录，不能确认支持整批一键补齐。药品仍在库时，打开【库存信息】→药品→【批次信息】，点对应批次的【追溯码】数字，选择包装层级，扫码或输入后回车，核对数量并保存。',
      '追溯批次补录',
    );
  if (
    /发货单/.test(t) &&
    !platform &&
    /没有找到|没找到|找不到/.test(t) &&
    /码上放心|马上放心/.test(prior + previous)
  )
    return ask(delivery, 'filterDelivery', '发货单筛选');
  if (
    platform &&
    /发货单|供应商的出库单|识别不到这个单据/.test(t) &&
    /没有抓取|搜不到|查不到|没有找到|识别不到这个单据|没有.{0,7}发货单|发货单.{0,8}没有/.test(t) &&
    !/导入完|导入后|库存|上传会有|没有上传|器械|输液器/.test(t)
  )
    return ask(delivery, 'filterDelivery', '发货单筛选');
  if (
    platform &&
    /在码上放心(?:平台)?入库/.test(t) &&
    /云诊|系统/.test(t) &&
    /查不到|不显示|没显示|不同步/.test(t) &&
    !/发货单|库存不足|扫码|出库/.test(t)
  )
    return explain(
      sync,
      '在码上放心平台直接入库，库存不会反向同步到光谱云诊。先在云诊【库存】→【采购入库】核对是否已有这批单据。若确认没有，再从【新增采购入库】→【码上放心入库】→【发货单导入】查找这张单，避免重复入库。',
      '码上放心同步设置',
    );
  if (
    platform &&
    /自动上传|不用上传|需要.*上传|没有上传会有影响/.test(t) &&
    /上游|供应商|发货单|设置/.test(t) &&
    !/失败|报错|漏扫|补录/.test(t)
  )
    return explain(
      sync,
      '供应商上传发货单是为了导入进货信息，不能据此判断本店已上传。请管理员在【管理】→【诊所设置】→【码上放心设置】查看绑定状态和对应的自动上传选项，再核对入库、销售时是否实际采集。',
      '码上放心同步设置',
    );
  if (
    /强制|拦截|设置成|盘亏|删掉|会不会|能否批量|批量补|禁止|假设|监管局|药监局|开不了|重新扫|收费成功|结算成功|上传会有|未验证/.test(
      t,
    )
  )
    return;
  if (trace && /上传失败|同步失败|上传报错|平台拒绝/.test(t))
    return transfer('追溯码上传异常，请核对平台返回信息与上传流水，避免重复提交');
  if (trace && /手动采集/.test(t) && /自动采集/.test(t) && /商家|供应商/.test(t))
    return ask(delivery, 'importMatch', '发货单筛选');
  if (trace && /未上传|没(?:有)?上传|没(?:有)?同步|未同步|自动上传|自动同步/.test(t)) {
    if (/供应商|商家|上游/.test(t)) return ask(delivery, 'supplier');
    if (!platform && !(short && /码上放心|马上放心/.test(previous) && !/医保|监管|社保/.test(previous)))
      return ask(sync, 'destination');
    if (/未上传|没(?:有)?上传|没(?:有)?同步|未同步|不会自动/.test(t))
      return ask(sync, /已(?:经)?绑定/.test(t) ? 'captured' : 'binding');
    return explain(
      sync,
      uploadSetting + '按实际业务采集追溯码，上传结果到【码上放心】查看。历史漏采记录是否能补传需要单独核实。',
    );
  }
  if (
    /入库|发货单导入/.test(t) &&
    /没有库存|没库存|库存.{0,4}(?:没增加|没有增加|没变|没显示|没有变化)/.test(t) &&
    !/收费|发药|销售|库存不足/.test(t)
  )
    return ask(edit, 'imported');
  if (
    absent.test(t) &&
    !/有没有|入口|按钮|操作方法|出库|没有库存|导入完|导入以后|扫码|扫不/.test(t) &&
    (/发货单|随货同行单/.test(t) || (platform && /采购记录|单据|搜索|供应商|药材公司/.test(t)))
  ) {
    if (!platform) return /药师帮/.test(t) ? undefined : ask(delivery, 'deliveryPlatform');
    if (/供应商.{0,6}(?:已上传|已经上传|上传了)/.test(t)) return ask(delivery, 'supplierName');
    return ask(delivery, 'supplier');
  }
  if (trace && missed.test(t) && !/是否|提示|重复|医保|收费时|需要扫|不用扫/.test(t)) {
    if (wasSold && inStore.test(t)) return transfer('同批药品涉及已销售和在库两种状态，请分别核对采集情况');
    if (wasSold) return soldOrUnknown();
    if (/已收费|已经收费|收完费|已结算|收费了|出库了/.test(t)) return ask(batch, 'batchStage');
    if (/前[7七]位|全码|标识码/.test(t))
      return explain(
        batch,
        '标识码是追溯码的前 7 位，用于识别药品。补录时请打开【库存信息】中对应药品的【批次信息】，在【追溯码】中采集药盒上的完整追溯码。',
      );
    if (inStore.test(t) || /有库存|库存中|原有的货/.test(t)) return ask(batch, 'batchCheck');
    if (platform && /上传|同步|数据|平台/.test(t))
      return transfer('涉及历史漏采与平台记录，需核对原单及平台回执，不能保证自动补传');
    if (/出库|收费了|结算了|销售时/.test(t)) return ask(batch, 'batchStage');
    return ask(batch, 'batch');
  }
  if (trace && scanIssue.test(t) && !/扫码枪|条形码|医保|上传|同步|是否|能出库吗/.test(t)) {
    if (/不存在/.test(t) && !/入库/.test(t)) return ask('扫码提示不存在', 'identifier');
    if (!/入库|出库|销售|发药|收费/.test(t)) return ask(scan, 'scanStage');
    return ask(/入库/.test(t) ? batch : scan, 'scanResult');
  }
  if (
    /库存不足/.test(t) &&
    !/价格|负数|允许|能否|能不能|可以|会不会|设置|修改处方|单位|购买|不能开|收不了|删掉|厂家.*不一致|规格.*不一样/.test(
      t,
    )
  ) {
    if (/规格.*厂家.*(?:一致|相同|一样)/.test(t) && !/不一致|不一样|不同/.test(t))
      return transfer('已核对规格和生产厂家一致，仍提示库存不足，请核查库存记录');
    return ask(shortage, 'shortage');
  }
  if (/^(?:那|现在)?库存(?:还是)?(?:没变化|没有变化|没变|没减少|没有扣|没扣)(?:吧|啊|呀|了)?[？?]?$/.test(t))
    return ask(stock, 'stockStage');
  if (
    /收费|发药|销售/.test(t) &&
    /库存.{0,5}(?:没变|没有变|没扣|没有扣|没减|没有减|未减少|不减少)/.test(t) &&
    !/码上放心|医保|诊疗项目|挂单/.test(t)
  ) {
    return ask(
      stock,
      !/没(?:有)?发药|未发药|不确定/.test(t) && /已(?:经)?发药|有发药记录/.test(t) ? 'movement' : 'dispensed',
    );
  }
}
