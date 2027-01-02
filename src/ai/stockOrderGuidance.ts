import { traceUploadIssue } from '../domain/traceUpload.js';
import { deliveryRules, serviceRules } from '../domain/confirmedRules.js';
import type { Advice, Turn } from './confirmedGuidance.js';

const { R03, R19, R57, R58, R59, R60, R69 } = serviceRules;

function purchaseEntry(turn: Turn): Advice | undefined {
  const {text:t,image,state} = turn;
  if (image?.hasErrorPopup || image?.popupErrorText || image?.errorText ||
      /已完成入库|已入库|退货|销售|作废|已出库|上传失败|已发药|补录|删除|报错|无权限/.test(t + (image?.state ?? ''))) return;
  if (image?.page && !['采购入库','未知'].includes(image.page)) return;
  const onReceipt = t.includes('入库') || image?.page === '采购入库';
  const details = t + ' ' + (image?.state ?? '');
  const completed = /提交完入库|已提交入库|未验证|验证率|已(?:经)?(?:手动|拍单|扫码|全部|部分)?(?:入库|导入|提交)|入过库|入库后|入库了|已完成|已销售|已卖|改错|填错|录错|重复入库|退回|冲销|未匹配|编码不匹配/.test(details);
  const mobile = /手机|app/.test(t) || (!/电脑|网页|平板/.test(t) && /手机|app/.test(image?.terminal ?? state?.terminal ?? ''));
  const platform = /[码马]上放心|码上方入库/.test(t);
  if (mobile && !completed && !/电脑|网页版|平板|药师帮|上传|同步|怎么绑定|未绑定|没有绑定|绑定失败|未对接|没对接|找不到|没有数据|看不到|不显示|点不了|无法导入|导入不了|失败|异常|空白|退货|删除|部分入库|追溯码/.test(details) &&
      ((platform && /入库|导入|发货单/.test(t)) || /发货单.{0,8}导入|导入.{0,8}发货单/.test(t) ||
        (state?.workflowId === 'R33' && /^(?:那)?(?:手机|app)(?:上|端)?(?:呢|怎么导入|怎么操作)[?？]?$/.test(t))))
    return {id:'R67',text:serviceRules.R67.mobile};

  const gift = /买赠|赠品|赠药|赠送|买[一二三四五六七八九十两0-9]+送[一二三四五六七八九十两0-9]+/.test(t);
  const repeated = /(?<!不)同一?(?:种|个|款)?药(?:品)?|一样的药|相同的药|(?<!不)同品种/.test(t) &&
    /[两二2多][行个次条种批]|分行|再加|重复添加|不同.{0,3}(?:批次|批号|进价)|批号不同|批次不同|进价不同/.test(t);
  if ((gift || repeated) && (onReceipt || /采购单/.test(t) || state?.workflowId === 'R66') &&
      !completed && !/销售|零售|出库|发药|处方|收费|漏扫|追溯码|平台|退货|退药|补录|删除|建档失败|库存不对|入重|多入|多录/.test(details))
    return {id:'R66',text:serviceRules.R66.rows + (gift ? serviceRules.R66.gift : '')};

  if (state?.workflowId === 'R60' && state.lastReply === R60.locate && !image) {
    if (/^(?:在|是)?(?:追溯码|采集窗口|采码窗口|扫追溯码时)(?:那里|上|里|显示的)?[。！!]*$/.test(t))
      return {id:'R60',reason:'核实追溯码包装层级与实物不符',notice:R60.trace};
    if (/^(?:是|在)?(?:入库单的?)?数量单位(?:栏)?(?:录错了|填错了|选错了)[。！!]*$/.test(t))
      return {id:'R60',text:R60.quantity};
  }
  if (onReceipt && /中包装/.test(t) && /识别|单盒|小包装|一盒/.test(t)) {
    if (/追溯码.{0,6}(?:识别|显示).{0,3}中包装/.test(t) || /追溯码包装层级[：:为是]*中包装/.test(image?.state ?? ''))
      return {id:'R60',reason:'核实追溯码包装层级与实物不符',notice:R60.trace};
    return {id:'R60',text:R60.locate,slot:'purchaseGoal'};
  }
  const branchFollowUp = /^(?:我是|我们是|这是)?(?:(?:分店|分院|分支机构)(?:[，,\s]*(?:没有|找不到|看不到)?新增(?:按钮|入口)?)?|(?:没有|找不到|看不到)新增(?:按钮|入口)?|搜不到)[。？?!！]*$/;
  const prior = turn.previous ?? '';
  if (!completed && !image && !/追溯码|货位|柜号|医保|对码|退货|退费|销售|收费|处方|盘点|领用|报损|删除|停用|报错|失败|无权限|注射器|输液器|试剂|检测|poct/i.test(t) &&
      ((/(?:医疗)?器械/.test(t + (onReceipt ? ' ' + prior : '')) &&
        (/入库|建档|新增|新建|添加|搜不到|没有器械/.test(t) || (/没有器械/.test(prior) && /拍单|手动|入库/.test(t)))) ||
       (state?.workflowId === 'R69' && branchFollowUp.test(t)))) {
    if (/分店|分院|分支机构/.test(t) && !/不是分|非分/.test(t)) return {id:'R69',text:R69.branch};
    return {id:'R69',text:R69.entry};
  }
  if (/手机|平板|移动端|app|扫码入库|拍单|批量导入|excel/.test(t + (image?.terminal ?? state?.terminal ?? ''))) return;
  const manual = /手动入库/.test(t + (image?.pageTitle ?? ''));
  if ((manual && !/追溯码|供应商|批号|有效期|价格|单位|建档失败|没有权限|重复入库/.test(t) &&
       /添加商品|添加药品|新增商品|新增药品|新建商品|新建药品|建档|怎么加商品|怎么加药|搜不到|找不到新增/.test(t)) ||
      (state?.workflowId === 'R59' && !image && branchFollowUp.test(t))) {
    if (/分店|分院|分支机构/.test(t) && !/不是分|非分/.test(t)) return {id:'R59',text:R59.branch};
    return {id:'R59',text:R59.search+R59.add};
  }
  if (image?.page === '采购入库' && /没办法入库|入库不了|不能入库|无法入库|入不了库/.test(t) &&
      /已采集/.test(image.state ?? '') && !/未匹配|不匹配|更换药品|必填|标红|报错|异常|高亮|不足|已提交|未采集/.test([t,image.state,image.formAnomaly,image.summary].join(' ')) &&
      !image.disabledOrMissingControls?.length)
    return {id:'R01',slot:'purchaseGoal',text:'图里“已采集”只说明采码状态，还看不出入库卡在哪里。'+
      (/视频/.test(t)?'为方便按您当前这一步找对应教程，':'')+'请看【入库】按钮是灰色点不了，还是点了有提示？有提示的话发提示原文即可，先别重复提交。'};
}

// 只计算客户明确给出的同单位销售量。不同单位、多个余量或示例不推算。
function splitSale(t: string): Advice | undefined {
  if (!/卖|销售/.test(t) || !/拆零|跨盒|剩.{0,4}(?:片|支|粒|袋)/.test(t) || !/扫|采集|录入/.test(t) ||
      /已卖|卖完|卖出去了|已销售|已出库|已收费|已发药|退货|补扫|服用|用量|剂量|代扫/.test(t)) return;
  const rule = '拆零销售按每个实际药盒追溯码的可用量分别采集，合计要等于本次销售数量，不能用一盒的码代替其他盒。';
  const stock = [...t.matchAll(/剩(?:下|余|了|下了)?(\d{1,4})(片|支|粒|袋)/g)];
  const sale = [...t.matchAll(/(?:卖|销售)(?:出|掉|数量|量|共)?(\d{1,4})(片|支|粒|袋)/g)];
  const left = Number(stock[0]?.[1]), total = Number(sale[0]?.[1]), unit = stock[0]?.[2];
  const sameBalance = stock.length === 1 || (stock.length === 2 && /这剩/.test(t) &&
    stock[1]?.[1] === stock[0]?.[1] && stock[1]?.[2] === unit);
  if (sameBalance && sale.length === 1 && unit === sale[0]?.[2] && left > 0 && total > left &&
      !/每次|每天|每盒|约|大概|或者|分别卖|两盒都|各剩|不卖|不是卖|第二盒/.test(t))
    return {id:'R07',text:'本次卖'+total+unit+'，旧盒码可用且实际取了'+left+unit+'，就给旧盒录'+left+unit+'。剩下'+(total-left)+unit+'用实际取药的新盒码采集，新盒可用量不够时继续按盒分录。'+rule};
  return {id:'R07',text:rule};
}

// 只使用本轮报错和同一排障任务。列表为空、药品明细为空和部分入库是三个不同问题。
function purchase(t: string, error: string, turn: Turn): Advice | undefined {
  const { image, state } = turn;
  if (image?.page && !['采购入库', '库存信息', '未知'].includes(image.page)) return;
  if (/采购单已入库完成[，,。]?不可重复入库/.test((t+' '+error+' '+(image?.state ?? '')).replace(/\s/g,'')))
    return {id:'R19',text:R19.blocked};
  const empty = /码上放心单据药品明细为空/.test(t + ' ' + error);
  const checking = state?.lastReply === R19.empty;
  if (empty || checking) {
    if ((checking || /平台|网页/.test(t)) && /(?:有|能看到|能查到)(?:完整|有效)?(?:的)?(?:药品)?明细|明细(?:都|是|也)?有/.test(t) &&
        !/没有|未查到|有没有|是否|看不到/.test(t))
      return {id:'R19', reason:'码上放心同单有明细，云诊导入仍报药品明细为空', notice:R19.mismatch};
    if (empty) return {id:'R19', text:R19.empty};
  }
  if (image && !error && !image.hasErrorPopup && !image.conflict &&
      /发货单.*已.*导入.*未提交入库/.test(image.state ?? '') &&
      /已经?入库了/.test(t) && !/退货|部分|撤销|删除|另一|上传|作废|追溯码/.test(t))
    return {id:'R19', text:'提示说的是这张发货单已导入、尚未提交。您提到已经入库，先别再次提交。请在【库存信息】点药品名，打开【变动记录】，核对日期、批号和数量，看同一笔货是否已从其他入口入库。'};
  // 上一轮的建议不能证明入库失败。即便历史坐席提过删除，也先核对实际流水。
  const context = (turn.previous ?? '') + ' ' + t;
  if (!error && !image?.hasErrorPopup && /入库/.test(context) &&
      /没(?:有)?(?:改变|变动|变化|增加)|库存没变/.test(context) &&
      /(?:删掉?|删除|撤掉).{0,6}(?:再|重新).{0,3}入库/.test(t) &&
      !/追溯码|草稿|退货|重复入库|档案/.test(context))
    return {id:'R19', text:'先别删除或重复入库。在【库存信息】点开这款药的【变动记录】，对照日期、批号和数量，看有没有这笔入库记录。'};
  if (error || image?.hasErrorPopup || /未到货|没收到货|退货|单位|换算|数量不对|漏扫|追溯码|作废|删除|报错|失败/.test(t)) return;
  if (/已(?:经)?入库|入库后/.test(t) && /录错厂家|厂家.{0,4}(?:错了|录错|填错|选错)/.test(t))
    return {id:'R01',reason:'已入库的厂家信息需核对原单与关联药品档案',notice:'请保留原入库单，先别改档案或重复入库。我请售后核对这批药的厂家、对应档案和后续出库记录，再确认怎么更正。'};
  if (/有没有(?:已经)?入过库|有没有入库|是否(?:已|已经)?入过库|怎么知道.{0,6}入过库/.test(t) &&
      !/待入库|药师帮|发货单|订单导入|码上放心|草稿|未提交|统计/.test(t))
    return {id:'R19',text:'药品已匹配档案不能证明这批货已入库。先别重复录入，在【库存信息】点药品名，打开【变动记录】，按日期、批号和数量核对这笔入库。'};
  const following = (state?.workflowId === 'R19' && !checking) ||
    ['订单入库防重','待入库查重','未入库单据核对'].includes(state?.workflowId ?? '');
  const order = t.includes('待入库') && (/药师帮|订单导入|发货单/.test(t) || /直接.{0,3}入库/.test(t));
  if ((following || order) && /只入(?:库)?了?(?:一半|一部分|部分)|部分入库|还没全部入库|只完成了?部分入库/.test(t))
    return {id:'R19', text:R19.partial};
  if (following && !image && /^(?:这笔货?|同一笔货?)?(?:已|已经)?(?:全部|全都|都)入库了?(?:[，,]?(?:日期)?批号(?:和)?数量都(?:一致|对上了|对))?[。！!]*$/.test(t))
    return {id:'R19', text:deliveryRules.marked};
  if (order && !/草稿|未提交|还没入库|未入库/.test(t + (image?.state ?? '')) &&
      /能直接|可以直接|直接入库|入没入|怎么核实|有没有入库|是否入库|入过没|怎么查/.test(t))
    return {id:'R19', text:/药师帮|订单导入|发货单/.test(t) ? deliveryRules.check :
      '先别直接入库。到【库存信息】点药品名，打开【变动记录】，按日期、批号和数量核对这笔货是否已经入库。只看到待入库不能确定要再入一次。'};
}

// 只用本轮事实判断。核对后的简短续答须来自同一任务。
function stockExceptions({text:t,image,state}:Turn, error:string):Advice|undefined {
  const {R71,R72,R73,R74}=serviceRules;
  const current=[t,error,image?.state,image?.pageTitle].join(' ').replace(/\s/g,'');
  if (!error && !image?.hasErrorPopup && !/手机|平板|app|已(?:经)?(?:售|卖|出库|退)|卖了|售出|退过|重复入库|退不了|退货失败|作废|取消|患者|销售|零售|负数|撤回|报错|同步|重复提交/.test(current+(image?.terminal ?? state?.terminal ?? ''))) {
    if (state?.workflowId==='R75' && state.lastReply===serviceRules.R75.verify &&
        /^(?:是|确实|确实是|真的|实际)?(?:要|有货)?退(?:货|回)?给供应商[。！!]*$/.test(t))
      return {id:'R75',text:serviceRules.R75.actual};
    if (/入库|采购单|采购退货/.test(current) && /退货|退给供应商/.test(t)) {
      if (/数量不对|盒数不对|数量错|录错|填错|输错|入错|入多|识别错|拍错|没[有]?退货/.test(t))
        return {id:'R75',text:serviceRules.R75.verify,slot:'purchaseGoal'};
      if (/单个|单项|单独|只退|一项|一种|退给供应商/.test(t))
        return {id:'R75',text:serviceRules.R75.actual};
    }
  }
  const {R78,R79}=serviceRules;
  const issue=traceUploadIssue(current);
  const unresolved=/^(?:我)?(?:已经?)?(?:稍后|后来|刚刚|重新)?(?:核对|核实|检查|确认|查|看)?(?:了原单|过了?|完了?|了)?[，,]?(?:结果)?(?:还是|仍然?|依然|还)(?:不明确|没有结果|没结果|不清楚|查不到|没出来|没有最终结果|这个提示)[。？！!？?]*$/.test(t);
  if (state?.workflowId==='R79' && state.lastReply===R79.check && unresolved && (!image || issue==='pending'))
    return {id:'R79',reason:R79.reason,notice:R79.notice};
  if (issue==='pending') return {id:'R79',text:R79.check};
  if (issue) return {id:'R78',text:R78[issue]+R78.caution};
  const loss=/追溯码采集数量[与和]报损数量不一致|报损数量[与和]追溯码采集数量不一致/.test(current);
  const mismatch=/发药单明细[和与]发药单不匹配/.test(current);
  const checked=/核[对实](?:过|了|完)|确认过|检查过|查过了/.test(t);
  const still=/仍然?|还是|依然|还不|对不上|无法核对/.test(t);
  const short=!image && /^(?:我)?(?:已经?)?(?:核对|核实|检查|确认|查)?(?:过了?|完了?|了)?[，,]?(?:结果)?(?:还是|依然|仍然?|还)?(?:不一致|对不上|不匹配|一样报错|同样提示|这个提示)[。？！!？?]*$/.test(t);
  for(const id of ['R73','R74'] as const) {
    const rule=id==='R73'?R73:R74;
    const prompt=id==='R73'?loss:mismatch;
    const follow=state?.workflowId===id && state.lastReply===rule.check;
    if ((prompt && ((checked && still) || (follow && still))) || (follow && short))
      return {id,reason:rule.reason,notice:rule.notice};
    if (prompt) return {id,text:rule.check};
  }
  if (/器械/.test(current) && /标识码|前[七7]位|14位/.test(current) &&
      !error && !image?.hasErrorPopup && !/已绑定|换绑|重复|占用|冲突|报错|匹配失败|拼接|序列号|删除/.test(current))
    return {id:'R72',text:R72.device};
  const supplement=/从码上放心补齐追溯码|请先完成所有商品的库存匹配.*从码上放心补齐/.test(t+error) ||
    (/从码上放心补齐追溯码/.test(current) && /补齐|补码|没带码|怎么补/.test(t)) ||
    (/药[师事]帮/.test(current) && /入库|导入|订单/.test(current) && /追[溯朔]码|补码/.test(current) &&
      /补齐|补码|没带|没有带|没[有带]码|怎么补|补充/.test(t));
  if (supplement && !/手机|平板|app|已入库|已经入库|入库后|上传|出库|退货|报错|绑定失败|供货方|已提交|已作废/.test(current+(image?.terminal ?? state?.terminal ?? '')) &&
      (!error || error.includes('请先完成所有商品的库存匹配'))) {
    const unavailable=/(?<!非)(?<!不是)总部|未开[启通]|没开[启通]|找不到|看不到|未绑定|已完成/.test(current);
    return {id:'R71',text:unavailable?R71.scope+'先核对本单状态，不要另建入库单。':R71.scope+R71.steps};
  }
}

export function stockOrderGuidance(turn: Turn): Advice | undefined {
  const {text:t, image, state} = turn;
  const error = [image?.popupErrorText, image?.errorText].filter(Boolean).join(' ');
  if (/换单|另一(?:张|笔)|别的药|换个问题|医保|退费|退药|支付|收款|欠费|撤销|投诉|代扫|权限/.test(t + error)) return;
  const exception=stockExceptions(turn,error);
  if (exception) return exception;
  if (/另一个/.test(t+error)) {
    // 同一张单的另一个药品行，不继承跨单操作。
    const sameOrder = /(?:一张|同一|这张).{0,5}单/.test(t) && /一样的药|相同的药|同一种药/.test(t);
    const row = sameOrder ? purchaseEntry(turn) : undefined;
    return row?.id === 'R66' ? row : undefined;
  }
  const current = [image?.pageTitle,image?.state,...(image?.disabledOrMissingControls ?? [])].join(' ');
  if (/如需采集追溯码[，,]?请指定批次盘/.test((error+' '+current+' '+t).replace(/\s/g,'')) &&
      !/销售|收费|退货|已完成盘点|撤销|删除|作废|入库单/.test(t+current) &&
      (!image?.page || /^(未知|盘点|库存信息)$/.test(image.page)))
    return {id:'R64',text:serviceRules.R64.collect};
  const entry = purchaseEntry(turn);
  if (entry) return entry;
  const receipt = purchase(t, error, turn);
  if (receipt) return receipt;
  const pharmacy = !image || image.page === '药房' || (image.page === '未知' && image.module === '药房');
  const desktop = !/手机|平板|移动端|app/.test(t + (image?.terminal ?? state?.terminal ?? ''));
  if (pharmacy && desktop && /该发药单已关闭/.test(t + ' ' + error))
    return {id:'R03', text:R03.closed};
  if (error || image?.hasErrorPopup) return;
  const status = image?.state ?? '';
  if (!/已完成|失败|报错|异常|已出库|已退|已发药|补录|重复|删除|修改|撤回/.test(t)) {
    if (desktop && /库存|进销存/.test(t) && /导出|导一下|导个|导出来/.test(t) &&
        /月末|月底|期末|季度末|库存数量.{0,6}金额/.test(t) && !/盘点|模板|采购明细|追溯|导入/.test(t))
      return {id:'R62',text:serviceRules.R62.export};
    if (/零售/.test(t+(image?.page ?? '')) && /批号|批次/.test(t) && /挑|选|近效期|先出|顺序/.test(t) &&
        !/入库|盘点|追溯码|退货|库存不足|过期|锁定|查询记录|怎么查/.test(t))
      return {id:'R63',text:serviceRules.R63.retail};
    const missingPharmacy = /药房(?:界面|页面|入口)?(?:找不到|看不到|没看到)$|(?:找不到|看不到|没看到)药房(?:界面|页面|入口)?$/.test(t.replace(/[。？?!！]+$/, ''));
    if (!desktop && /手机|app/.test(t+(image?.terminal ?? state?.terminal ?? '')) && /药房/.test(t+current) &&
        (missingPharmacy || /敬请期待|入口|哪里|在哪|怎么进|怎么打开|没有药房|用不了|进不去/.test(t+current)) &&
        !/签字|打印|价格|隐藏|人员|待发|审核|调配|记录|不能发药/.test(t) &&
        (!image || /药房/.test(current) || !image.page || image.page==='未知'))
      return {id:'R65',text:serviceRules.R65.entry+(/敬请期待/.test(current)?serviceRules.R65.oldScreen:missingPharmacy?serviceRules.R65.locate:'')};
  }
  if (!image && /旧库存|以前的库存/.test(t) && /能开|开处方/.test(t) && !/已开|开不了|已发药/.test(t))
    return {id:'R01',slot:'actionGoal',text:'先别把旧库存重新入库。在【库存信息】能查到对应规格和厂家的药品档案吗？还要区分是开方时选不到药，还是收费后发不了药。'};
  if (!image && /按发药|点发药/.test(t) && /成本价|进价|来货价/.test(t) && /看不到|才能看/.test(t))
    return {id:'R01',slot:'displayTarget',text:'先不要为了查看价格点发药。您要在【问诊】、零售收费还是【药房】看价格？不同页面要分开核对。'};
  if (/库存(?:是|为)?0(?![.\d])/.test(t) && /直接添加|怎么加库存/.test(t) &&
      (!image || ['库存信息','未知'].includes(image.page ?? '未知')) && !/可售/.test(t) && !/锁定|禁售|已入库|盘点/.test(t+status))
    return {id:'R01',slot:'purchaseGoal',text:'这是新到货要录入，还是实物有货、之前录过但系统库存显示为 0？先别重复入库。'};
  if (image?.terminal === '手机' && /(?:怎么|如何|哪里|哪儿).{0,4}(?:加|添加|增加)库存/.test(t) &&
      !/已入库|盘点|扣|追溯|异常|退货|锁定/.test(t) && ['库存信息','采购入库','未知'].includes(image.page ?? '未知'))
    return {id:'R29',text:'如果是新到货、有纸质进货单，'+serviceRules.R29.mobile+'已经入过这笔货的话，请先核对原入库记录，别再录一次。'};
  if (/库存不足/.test(t) && /收费了|已收费|已收款/.test(t) && /发不了药|药房/.test(t) &&
      !/退药|已发药|已出库|已交付|已关闭|勾选|发药按钮|追溯|已退费/.test(t + status) &&
      (!image || ['药房','未知','收费单'].includes(image.page ?? '未知'))) {
    if (/待发药|未发药/.test(status) && !/未见|未显示|无法判断|列表|筛选/.test(status))
      return {id:'R03',slot:'actionGoal',text:'这笔还有待发药品。先别重复入库或退费，是缺库存的药品行勾选不了，还是整单的【发药】按钮点不了？'};
    return {id:'R37',slot:'actionGoal',text:'先别退费或再次发药。收费并不能证明已出库，请在【药房】打开原单，看缺库存的这款药是待发药还是已发药？'};
  }
  if (/码上放心|马上放心/.test(t) && /改掉|改了|修改了/.test(t) && /药房|云诊/.test(t) && /码/.test(t) && !/密码|验证码/.test(t))
    return {id:'R01',reason:'外部平台改码后需核对原单采集和上传记录',notice:'先别在药房重复改码或出库。请保留云诊原单和码上放心的修改记录，我请售后核对两边的采集和上传情况。'};
  if (image?.page === '库存信息' && /库存|可售/.test(t) && /怎么设置|如何修改|怎么修改|怎么加|添加/.test(t) &&
      /(?:库存总量|总库存|在库).{0,6}(?:与|和|、)可售(?:库存)?(?:显示|均为|都是|都为|均是|均显示|为)*0(?![.\d])/.test(status) &&
      !/锁定|禁售|解锁|盘点|退货|已入库/.test(t + status))
    return {id:'R01',slot:'purchaseGoal',text:'图里库存总量和可售库存都显示为 0。您是刚到货要录入，还是这款药已经入库了，数量仍显示为 0？'};
  if (!image && /(?:以前|原来|之前|旧)的?库存/.test(t) && /录入|导入/.test(t) && !/已经|重复|错误|不对|失败/.test(t))
    return {id:'R01',slot:'purchaseGoal',text:'这些药在云诊里是首次录入，还是已经有过入库记录？如果之前录过，先到【库存信息】点药品名看【变动记录】，避免重复增加库存。'};
  if (!image && /(?:已卖|卖掉了|已经卖|卖了).{0,12}(?:没出库|没有出库|未出库)/.test(t))
    return {id:'R01',slot:'actionGoal',text:'先别盘点或重复出库。这笔销售在云诊有收费单吗？有的话，到【药房】查原单，看显示待发药还是已发药。'};
  if (!image && /退货.{0,6}(?:怎么|如何)出库/.test(t) && !/采购|供应商|患者|顾客|销售|零售|已退|退过/.test(t))
    return {id:'R01',slot:'actionGoal',text:'您是要把进货退给供应商，还是患者把已买的药退回来了？这两种情况处理的单据不同。'};
  if (!image && /盘点(?:已|已经)?完成.{0,6}发药/.test(t) && !/不足|已发药|发不了|失败/.test(t))
    return {id:'R37',text:'盘点完成后不用再建盘点单。到【药房】搜索患者，打开原单核对发药状态，只处理仍待发的药品和数量，已发的不要再发。'};
  if (desktop && /药房/.test(t+(image?.page ?? '')) && /待发/.test(t) && /怎么发药|如何发药|怎么操作/.test(t) &&
      (!image || ['未知','药房'].includes(image.page ?? '未知')) && !image?.disabledOrMissingControls?.length &&
      !/已发药|已出库|已交付|已关闭|不足|不够|退药|退费|无法|不了|灰色|不能|已发过|自动|未收费|欠费|漏扫|追溯码/.test(t+status))
    return {id:'R37',text:'在【药房】搜索患者，打开对应的待发单。核对药品和数量，只勾选这次要发的待发药品，点【发药】。已发过的不要再发。'};
  const dispensing = pharmacy && /发药|药房/.test(t + (image?.page ?? ''));
  if (pharmacy && !image && state?.workflowId === 'R03' && state.lastReply?.includes('整单的【发药】按钮') &&
      !/已发药|已出库|已交付|已关闭|退|换药|库存不足|其他|另一/.test(t)) {
    if (/整单|发药按钮|整个按钮/.test(t))
      return {id:'R03',text:'整单按钮点不了，先别补库。请看原单的发药状态和按钮旁的提示，方便的话截一下这两处，遮住患者信息。'};
    if (/勾选|勾不|那一行|复选框/.test(t))
      return {id:'R03',text:'已有库存先别重复入库。请核对待发药品和库存档案的规格、厂家是否一致，再看这款药的可售数量够不够。'};
  }
  if ((!image || (['药房','未知'].includes(image.page ?? '未知') && !image.disabledOrMissingControls?.length &&
      !/已发药|已出库|已关闭|库存不足|已退药|勾选|置灰|灰色/.test(status + (image.formAnomaly ?? '')))) &&
      /库存(?:有量|有货|充足|足够)|有库存/.test(t) && /发不了药|无法发药|不能发药/.test(t) &&
      !/已发药|勾选|按钮|灰色|报错|追溯|不足/.test(t))
    return {id:'R03',slot:'actionGoal',text:'先别重复入库。是待发药品那一行勾选不了，还是整单的【发药】按钮点不了？有弹窗的话，告诉我提示原文就行。'};
  if (desktop && !image && /收费/.test(t) && /自动发药吗|会自动发药/.test(t) && !/已发药|异常|未扣|库存|怎么设置|关闭|取消|开启|追溯/.test(t))
    return {id:'R37',text:'处方一般在收费完成后自动发药。仅凭已收费不能确定这单已发，也不能保证当天会自动补发。请到【药房】搜患者，看原单是待发药还是已发药，已发的不要再发。'};
  const check = /勾选不了|勾不上|无法勾选|不能勾选|勾不了|整组.{0,3}选不了/.test(t) ||
    image?.disabledOrMissingControls?.some(control=>/药品|中药/.test(control) && /勾选框|复选框/.test(control) && /禁用|置灰|灰色/.test(control));
  if (pharmacy && (dispensing && check || state?.workflowId === '发药库存核对' || state?.workflowId === '发药勾选受限') &&
      !/已发药|未核对|没核对|不一样|不一致|不足|不够|不同/.test(t + status) &&
      /同规格同厂家|(?:规格.{0,4}厂家|厂家.{0,4}规格).{0,4}(?:一致|一样)/.test(t) &&
      /可售(?:库存|数量)?(?:也|是|都)*(?:充足|足够|够)/.test(t))
    return {id:'R03', reason:'发药勾选受限，客户已核对规格、厂家和可售数量', notice:R03.checked};
  if (desktop && dispensing && check && /中药处方|中药饮片|中药颗粒/.test(t + status) &&
      !/已发药|已出库|已关闭|已交付|已发过|重新发药|退药|退费|作废/.test(t + status))
    return {id:'R03', text:R03.group};

  // R57 询问可能原因与报告这笔原单已经查过，处理方式不同。
  if (!/码上放心|追溯|未发药|没发药|待发药/.test(t) &&
      /已经?发药|发药了/.test(t) && /变动记录|出库流水/.test(t) &&
      /(?:查不到|没查到|没有|找不到|没看到).{0,6}(?:出库|流水|变动记录)|变动记录.{0,6}(?:没有变化|没变化|没有出库)/.test(t)) {
    if (/一般|可能有哪些|什么情况下|哪些情况/.test(t) && !/这笔|这张|已经查|查过|查了|核对过/.test(t))
      return {id:'R57', text:R57.causes};
    return {id:'R57', reason:'已发药且变动记录未见对应出库流水，核对原单和台账', notice:R57.missing};
  }

  const trace = /追[溯朔索]码/.test(t) || /追溯码采集/.test(image?.pageTitle ?? '');
  if (!image && trace && /重复的?追[溯朔索]码|追[溯朔索]码重复/.test(t) &&
      !/已出库|已售|已销售|已发药|上传|平台|已入库|删除|移除|报错|重复流向|码上放心/.test(t))
    return {id:'R01',slot:'actionGoal',text:'先别删码或重复提交。是入库采集时提示重复，还是收费发药时出现重复，或是在库存记录里看到两条？不用发完整码。'};
  if (trace && !/报错|失败|上传|补录|补采|删除|重复|代扫|绑定|医保|药监|合规|必须扫.*规定/.test(t)) {
    if (/复制|粘贴|手动输入/.test(t) && /不能出库|出不了库|无法出库/.test(t))
      return {id:'R01',slot:'actionGoal',text:'先别重复出库。是追溯码填进去后无法确认，还是码已经采集、出库时被拦住？请告诉我页面提示原文，不用发完整码。'};
    const sale = splitSale(t);
    if (sale && !/已出库|已发药|已收费/.test(status)) return sale;
    if (/追溯码.{0,5}(?:和|跟|与)库存.{0,4}(?:对不上|不一致)/.test(t))
      return {id:'R01',slot:'actionGoal',text:'先别补录或调整库存。是入库时采集的码数与入库数量不符，还是发药后在库码数和库存余额对不上？'};
    if (/入库.{0,6}(?:不扫|不采集).{0,6}(?:吗|行不行)|非要.{0,8}采集追溯码才算出库/.test(t))
      return {id:'R07',text:'就云诊的库存记录来说，漏扫追溯码不影响正常出入库。销售时要完成发药出库才按实际出库数量扣库存，单独收费或采码不能证明已经出库。'};
  }
  if (trace && /手输|手动输|手动录|手填|键盘|扫不[出上了]|扫不到/.test(t) &&
      !/漏扫|补采|补录|已售|上传|删除|换绑|绑定|重复|条形码|条码|报错|无效|不支持|输不了|格式错误|已输入|输入了|还是不行|输入的|不能出库|出不了库|无法出库/.test(t)) {
    if (/标识码|序列号|拼接|看不清|不完整|残缺|只有半|少了几位/.test(t + status))
      return {id:'R58', reason:'无法确认包装上的完整追溯码，不能自行拼码', notice:R58.incomplete};
    if (/手输|手动输|手动录|手填|键盘|完整.{0,5}(?:码|数字)/.test(t))
      return {id:'R58', text:R58.manual};
  }
  if (desktop && image?.pageTitle === '追溯码' && /追[溯朔索]码/.test(t) && /查|在哪|哪里看/.test(t) &&
      /在库\s*0(?!\d)|搜索并选择药品|暂无数据/.test(status) &&
      !/已选择|已选中|搜不到|筛选不了|批次|补录|移除|删除|上传|验证率|已售/.test(t+status))
    return {id:'R54',text:'在当前【追溯码】页，先在上方搜索并选中具体药品，再看下方每盒的记录。只查还没卖出的码就点【在库】。'};
  const lookup = state?.workflowId === 'R54' || /未售出|在库追溯码/.test(t);
  const emptyList = /^(?:这里|这个|上面|列表|页面)?(?:是空的|空的|没有数据|没数据|什么都没有)[。？?]*$/.test(t);
  const selectDrug = status.includes('请在上方搜索并选择药品后查询');
  if (lookup && desktop && !/批次|删除|漏扫|补录|移除|补采|已选中|已选择药品/.test(t + status + (image?.pageTitle ?? '')) &&
      (!image || /追溯码/.test(image.pageTitle ?? '')) && (emptyList || selectDrug))
    return {id:'R54', text:'在电脑【库存】→【追溯码】页，先在上方搜索并选中具体药品，再点【在库】。还没选药品时列表是空的。'};
}
