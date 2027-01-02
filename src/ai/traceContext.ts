import {serviceRules as rules} from '../domain/confirmedRules.js';
import {traceUploadIssue} from '../domain/traceUpload.js';
import type {Advice, Turn} from './confirmedGuidance.js';

const trace=/追[溯朔塑索遡数]码|溯源码|采码|应采|已采/;
const platform=/[码马]上[放方]心/;
export const askDispense='入库和销售要分别核对本单已采明细，已带出的不重扫。已收费还不能确定是否发药，先别退费重开。这笔药已发药出库，还是待发药？';
const askPackage='已发药的先核对原单采码记录。您还能找到本次实际发出药盒的原追溯码吗？先别退费或用其他盒代扫。';
const askBusiness='请先看原单上传记录，是采购入库还是销售发药？不用重传或重做出入库。';
const waitDispense='已收费但还没发药，打开【药房】里的待发单，发药时采集本次实物的追溯码。已采的不重扫，不用退药退费或重新收费。';
const yes=/^(?:是的|是|能|可以|还在|能找到|有|还有|有原码|还在手上|原盒还在)[。！!]*$/;
const no=/^(?:没有了?|没了|找不到了?|拿不到了?|丢了|没原码|药盒丢了|盒子没了)[。！!]*$/;
const pending=/^(?:是|这笔)?(?:还没发药|没有发药|未发药|还没发|待发药|未出库|还没出库)[。！!]*$/;
const done=/^(?:是|这笔)?(?:已发药|已经发药|已发药出库|发药出库了|已经出库|已出库|发完了|发药了|已经发了|发了)了?[。！!]*$/;

const historyPackage='截图显示已发药，先不要直接点扫码。历史列表为空不能证明漏采，请核对对应原单和药品的采码记录。确认漏采后，还能找到实际发出药盒的原码吗？';
function requireOriginal(): Advice {
  return {id:'R92',reason:'已发药原码无法取得，需核实原单',notice:rules.R92.guidance};
}

// 前一轮只有明确的追问可以接续短答，不把客服提出的假设当作本单状态。
export function traceContext({text:t,image:v,state,previous='',recentUsers=[]}:Turn):Advice|undefined {
  const last=state?.lastReply??'';
  const e=v?.trace;
  const page=v?.pageTitle??'';
  const err=[v?.errorText,v?.popupErrorText].join(' ');
  if (v?.conflict || v?.stepTransition==='unrelated' || /另外|另一[个张笔]|换[个张笔]|(?<!是)不是这(?!个药)|其他患者|医保|欠费|部分收费|退药|已退费|退款|密码|权限|投诉|支付|扣款|删除|解绑|报损|盘点|退货|作废/.test(t+err)) return;
  if (v) {
    const visible=[page,v.state].join(' ');
    if (/未授权.{0,10}appkey/i.test(err.replace(/\s/g,'')) && /追[溯朔]码|码上放心|入库|api/i.test(t))
      return {id:'R96',text:'当前提示平台未授权 AppKey，先别再次导入。'+rules.R96.guidance+'请勿发送密钥或验证码。'};
    // App 的关联入库单说明可能落在弹窗或普通提示中。优先识别同一条提示，不吞掉其他错误。
    if (trace.test(t) && /刚才卖|已卖/.test(t) && /还在/.test(t) && !/退费|已退药/.test(t) &&
        /关联入库单/.test([err,visible,v.summary].join(' ')) && [v.errorText,v.popupErrorText].every(s=>!s || /关联入库单/.test(s)))
      return {id:'R07',slot:'actionGoal',text:'图片提示的是采购补码。已入库仍在库的药品只能修改原采购入库单。刚卖出的这盒先保留原码，核对销售原单的已采明细和发药状态，先别重复入库或退费。该药是待发药还是已发药？'};
    if (!err.trim() && !v.hasErrorPopup) {
      if (trace.test(t) && /是不是.*上传|上传成功了吗|算上传了吗/.test(t) && !e?.upload && /输入框|查询|质量看板/.test(visible+' '+v.summary) && !/上传成功|上传失败|处理中/.test(visible))
        return {id:'R01',slot:'actionGoal',text:'仅凭查询或输入页面不能确定上传结果。'+askBusiness};
      if (e?.upload==='上传失败' && !e.business && /上传失败/.test(visible) && /^(?:请问)?(?:怎么|如何)(?:重新)?上传[？?。]*$/.test(t) && !/医保|结算|支付/.test(visible+previous))
        return {id:'R01',slot:'actionGoal',text:'图里有上传失败的记录，请先查看对应行的失败原因，不要直接重传。您这笔是采购入库、销售发药，还是医保结算？只需提示文字，不用发完整码。'};
      if (trace.test(t) && /中包装|整箱|一箱/.test(t) && /怎么设置|怎么转换|如何拆开/.test(t) && !/已入库|销售|出库|已售/.test(t))
        return {id:'R60',slot:'actionGoal',text:'先核对实物包装层级、每件内装数量和原采购单状态。不能直接把箱码当单盒码，也不要为换算数量改单位或重复采集。当前是还在录入采购单，还是已完成入库？'};
      if (platform.test(t) && /自动对码/.test(t) && /导入|上传/.test(t))
        return {id:'R01',slot:'actionGoal',text:'不能凭码上放心上传结果判断医保对码状态。请确认您说的是库存档案里的医保对码，还是导入商品与库存档案的匹配？先不要重复导入。'};
      if (/收费/.test(t) && trace.test(t) && /哪|那里/.test(t) && /暂无患者|搜索患者/.test(visible+' '+v.summary) && !/已发药|支付|失败/.test(t))
        return {id:'R01',slot:'actionGoal',text:'患者搜索页看不到这笔药品的采码状态。请先核对对应收费单，您是要在收费时采集，还是已经收费后补采？已收费还要看这项药有没有发药。'};
      if (/扫码入库/.test(previous) && /^(?:可以[,，]?)?怎么操作[?？。]*$/.test(t) && /暂无数据|列表为空/.test(visible) && /追溯码|码上放心/.test(page+' '+v.summary))
        return {id:'R93',text:'空列表不能说明是否已经绑定。先到电脑【管理】→【诊所设置】→【码上放心设置】核对绑定状态。已绑定且有发货单时，'+rules.R33.import+'逐行核对实物和已采明细，不重复入库。'};
      if (platform.test(t) && /对接|绑定/.test(t) && /谁负责|谁来弄|谁帮忙/.test(t) && !/失败|绑错|重新/.test(t))
        return {id:'R96',text:'平台授权完成后，由云诊管理员在电脑【管理】→【诊所设置】→【码上放心设置】核对绑定。需要协助对接可以转人工，群里不要发证件、密码或验证码。'};
      if (/扫码出库/.test(t) && /没扫码|未扫码/.test(t) && /出库单据|自验证率/.test(visible))
        return {id:'R28',text:'请先核对码上放心出库统计的日期和筛选条件。'+rules.R28.detail+'再对照云诊原单已采明细和销售上传结果，先别重复出库或重传。'};
      if (/整箱|一箱/.test(t) && /一瓶|一支|一盒/.test(t) && trace.test(previous) && /入库/.test(previous))
        return {id:'R60',slot:'actionGoal',text:'先别改单位或重新入库。请对照原采购单和实物，核对显示一瓶的是商品数量栏、追溯码包装层级，还是该码的可用量？这三处不能直接换算。'};
      if (platform.test(t) && /码上放心入库/.test(t) && /选不上|不能勾|勾不上|选不了|灰色/.test(t) && /销售发药|采购退货|码上放心设置|对接设置/.test(visible))
        return {id:'R88',text:'设置页【码上放心入库】固定勾选，不能手动切换。旁边的【除“码上放心入库”以外其他类型的采购入库】是独立选项。不能凭这个控件判断绑定或上传结果，请核对当前绑定企业和原单上传记录。'};
      if (platform.test(t) && /哪|位置|哪里/.test(t) && /绑定/.test(t) && /首页|常用功能/.test(visible+' '+v.summary) && !/失败|绑错|重新/.test(t))
        return {id:'R96',text:'核对绑定请到电脑端【管理】→【诊所设置】→【码上放心设置】查看企业名称和状态。已绑定就不用再绑。还未绑定时，'+rules.R96.guidance};
      if (/流向重复/.test(visible) && /采购入库|上传记录/.test(visible) && /追溯码|上传|重复|重新录入|影响|怎么办/.test(t))
        return {id:'R78',text:'不能仅凭重复录入判断库存是否变动。'+rules.R78.flow+'核对对应原单上传结果和库存变动记录。'+rules.R78.caution};
      if (platform.test(t) && /扫码枪|扫描枪/.test(t) && e?.business==='采购入库' && e.upload==='上传失败')
        return {id:'R58',text:'采集不一定要扫码枪。'+rules.R58.manual+'截图显示采购入库上传失败，先查看对应记录的失败原因。已采的不要重扫或重新入库。'};
      if (/无需采集/.test(visible) && trace.test(t) && /保存|修改|哪能改/.test(t))
        return {id:'R01',slot:'actionGoal',text:'截图里这一行显示【无需采集】。先别重复保存或重新入库。请核对当前单据标题和状态。若是已入库且仍在库的药品要补采，只能在电脑【库存】→【采购入库】打开原单点【修改】。原单仍无法保存请保留提示转人工。'};
      if (e?.business==='采购入库' && e.upload==='处理中' && /多久|多长时间|什么时候/.test(t) && platform.test(t) && !/上传成功|上传失败/.test(visible))
        return {id:'R79',text:'当前采购入库记录显示【处理中】，还没有最终结果。'+rules.R79.check};
      if (/处理中/.test(visible) && /上传成功/.test(visible) && /码上放心|上传|销售发药|发药出库/.test(t+visible))
        return {id:'R79',text:'图中既有上传成功的记录，也有处理中的记录。请按对应原单分别查看。处理中的记录，'+rules.R79.check};
      if (/药师帮/.test(t) && trace.test(t) && /同步|带出|自动/.test(t) && /入库/.test(t) && !/已入库|完成入库|已完成|已发药|已售|失败/.test(t+visible))
        return {id:'R71',text:'不能只凭导入订单或输入框判断已经采齐。先核对原单状态和各行已采明细，已带出的不重扫。'+rules.R71.scope+rules.R71.steps};
      if (/黄色预警|黄[色灯]提示/.test(t) && trace.test(t))
        return {id:'R01',slot:'actionGoal',text:'仅凭颜色不能确定原因。请先核对出现预警的页面和对应行提示原文，不用发完整码。先不要为消除预警重复入库或重扫。'};
    }
  }
  if (!err.trim() && !v?.hasErrorPopup && !/上传失败|已注销|驳回|失败|解绑|错绑|重绑|审核中|冲突|登录不了|登不进/.test(t)) {
    if (/条形?码/.test(t) && /扫.{0,12}出来.{0,9}不是|扫错药|扫出别的|占了.{0,16}条形码|条[形]?码.{0,6}错药/.test(t))
      return {id:'R87',reason:'条形码与商品档案不符需核对',notice:'先暂停使用该条形码选药，核对实物与【库存信息】中两个商品的名称、规格、厂家和条形码。先别覆盖编码、改数量或重新入库，我帮您转人工核实档案。'};
    if (platform.test(t) && /如何对接|怎么对接|怎么绑定|如何绑定/.test(t) && !/已绑定|绑定了|已对接|授权过|其他系统|药师帮|已开通|上传|企业|发货单|导入|入库|销售|退货/.test(t))
      return {id:'R96',text:'请先核对入驻是否已审核通过，已经绑定的不重复绑定。'+rules.R96.guidance+'请勿在群里发送密钥或验证码。'};
    if (platform.test(t) && /软件.{0,8}安装|安装.{0,8}软件/.test(t) && /什么时候|多久|几点/.test(t))
      return {id:'R99',reason:'人工核实软件安装和平台对接排期',notice:'安装和码上放心对接时间需要由实施人员核实，我帮您转人工确认排期。请勿在群里发送证件或验证码。'};
    if (/自验证率/.test(t) && /低|为什么|原因/.test(t))
      return {id:'R28',text:'单看比例不能定位原因。'+rules.R28.detail+'对照同一日期范围和业务方向，逐笔核对原单的采集和上传结果，先不要重传或重复出入库。'};
  }
  // 只承接客户连续反馈的同一故障，不能用上一轮客服猜测填充状态。
  const scanChain=recentUsers.slice(-3);
  const scanText=scanChain.join(' ');
  const scanFollow=!v && scanChain.length>=2 && trace.test(scanText) &&
    scanChain.every(x=>/扫码枪|扫[枪码]|追[溯朔]码|无反应|没反应|无任何提示|没有提示|绿灯/.test(x) && !/另外|换个|退药|退费|支付|医保|已发药|已出库/.test(x)) &&
    /无反应|没反应|无任何提示/.test(scanText) && /扫码枪|扫枪/.test(previous) &&
    /(?:库存|收费|问诊).{0,18}(?:不行|没反应|无反应)/.test(t);
  if (scanFollow || (!v && trace.test(t) && /没反应|无反应|没有改变|没有变化|没变化|没显示数字/.test(t) && /刷|扫/.test(t) &&
      !/已发药|已出库|报错|未绑定|强制|上传|提交|确定|修改|入库单|失败|重复/.test(t))) {
    return {id:'R37',slot:'actionGoal',text:(scanFollow?'您前面提到扫码枪的情况。':'')+'先别重复扫或修改档案。请看刚才操作的是选药搜索框还是追溯码采集框，框里有数字出现吗？如果采集框已有完整实物码且尚未提交，可按回车确认一次。已采明细有这盒就不用再扫，不用发完整码。'};
  }
  if (!v) {
    if (trace.test(t) && /扫到其[他它].{0,4}药|扫到别的药|扫串药|扫错药品/.test(t) && /绑定|信息.{0,4}错|关联/.test(t))
      return {id:'R87',reason:'追溯码可能关联了其他药品，需核对原始记录',notice:'请先停止继续绑定或重复扫。保留原单和实物，核对两种商品的名称、规格、厂家、档案标识码和已采行。先别删码或覆盖档案，我帮您转人工核实。'};
    if (trace.test(t) && /出库/.test(t) && /还需不需要|是否还要|还要不要/.test(t) && !/漏扫|已出库|补采|报错|失败|强制/.test(t))
      return {id:'R07',text:'入库与出库分别核对。销售需要上传到码上放心时，核对本次发出的实物药盒和本单已采明细，缺的按实物采集，已带出的不重扫。漏扫本身不影响正常出库。'};
    if (platform.test(t) && /也有显示|也能看到/.test(t) && /勾选|导入/.test(previous) && /只有.{0,6}品|没把产品|漏了商品/.test(previous))
      return {id:'R19',text:'您说平台有显示，请核对同一张发货单的商品明细、云诊已匹配行和原单是否已入库。仍少商品请保留两边记录转人工核实，不要重复导入或盘点补差。'};
    if (/上传/.test(previous) && trace.test(previous) && /签到/.test(previous) && /网络没问题|能正常上网/.test(t))
      return {id:'R01',slot:'actionGoal',text:'您已经核对了网络。请看不能签到的是哪个平台，页面的提示原文是什么？先不要重复上传，也不用发送证件、验证码或完整药品码。'};
    if (trace.test(t) && /还没.{0,3}上|没有上/.test(t) && /刷新/.test(t))
      return {id:'R01',slot:'actionGoal',text:'刷新页面不能证明这笔药已采码或已上传，请先核对原单已采明细。您是没有采到码，还是已经采集但查不到上传记录？先不要重新收费或重复发药。'};
    if (/操作错误|误操作|退错/.test(previous) && /退货/.test(previous) && platform.test(t) && /验证了|已验证/.test(t))
      return {id:'R75',reason:'误退货后核实原单和平台记录',notice:'平台已验证不能证明云诊库存已经恢复。先不要重新入库或重传，请保留原采购单和退货单，我帮您转人工核对库存变动及平台记录。'};
    if (/手机|app/i.test(previous) && /^(?:我)?(?:现在)?(?:先)?(?:弄|做|怎么操作)?追[溯朔]码入库[。？！!?]*$/.test(t))
      return {id:'R67',text:rules.R67.mobile+'没有发货单而要拍单时，可到【库存】→【拍单入库】。只选一种方式，逐行核对实物、数量和采码明细。'};
    if (trace.test(t) && /售出|卖出/.test(t) && /扫码|扫描/.test(t) && /网站出库|重复出库/.test(previous) && !/失败|没扫|漏扫|退|重复|异常/.test(t))
      return {id:'R81',text:'先核对销售原单已采明细和码上放心上传记录。已经上传成功的不用再到平台重复出库。'};
    if (/开处方|开方/.test(t) && trace.test(t) && /怎么弄|在哪扫|哪里扫|怎么采/.test(t) && !/已发药|漏扫|已收费|无法|报错|失败|补采|入库|生成/.test(t))
      return {id:'R07',text:'开处方后，先核对这张单的收费和发药状态。待发药的请在【药房】打开对应待发单，按实际发出的药盒采集。已采的不重扫，已发药的先查原单记录，不直接补扫。'};
    if (platform.test(t) && /上传到.{0,5}云诊.{0,12}上传到|开通.{0,13}自动扫描/.test(t) && !/失败|已售|已入库|重复|异常/.test(t))
      return {id:'R81',text:'云诊可以向码上放心上传。开通对接不能代替实物采码。先核对入驻审核和平台 AppKey 授权、云诊绑定，再分别检查采购入库和销售发药的采集明细、上传设置及原单上传记录。不要重复出入库。'};
    if (platform.test(previous) && /接收不到|搜不着|找不到发货单/.test(previous) && /入库|发货单/.test(previous) && /^(?:已|已经)?绑(?:定)?(?:好了|了)[。！!]*$/.test(t))
      return {id:'R33',text:'您已确认绑定，先核对发货单的收货企业、日期范围和供应商，再看云诊原单有没有入库。仍查不到请供货方核对发货单，先别重复导入。'};
    if (trace.test(previous) && /进货|入库/.test(t) && /出货|销售|发药/.test(t) && /哪|那里|怎么/.test(t) && !/已入库|已发药|失败|报错/.test(t))
      return {id:'R07',text:'进货时在采购入库单对应药品行核对追溯码，出货时在收费或药房发药时按实际发出药盒采集。两边分别核对已采明细，已经带出的不重扫。您用手机还是电脑？'};
    if (trace.test(previous) && /前期|以前/.test(t) && /没.{0,3}扫出去/.test(t) && !/已发药|已出库|未发药/.test(t))
      return {id:'R07',slot:'actionGoal',text:'先不要把以前的码集中扫出去。请核对原单的发药和采码记录，之前的药已经发药出库，还是仍在库？已发药的还需核对原盒码，不能用其他盒代扫。'};
    if (platform.test(t) && /入库/.test(t) && /打勾|勾选/.test(t) && /自动入库|自动采集/.test(previous) && trace.test(previous) && !/失败|报错|退回/.test(t))
      return {id:'R33',text:'勾选不能证明这张单已经采齐或上传。先核对原采购单的入库状态、各行已采数量和上传记录，已入库不要再导入。销售发药时还要单独核对本次实物码。请以本单已采明细为准，缺少的按实物核对。'};
    if (/^(?:无法确认|确认不了|不能确认|点不了确认)[啊呀呢。！!]*$/.test(t) && platform.test(previous) && /已[经]?入库/.test(previous) && !/还没|未入库|没入库/.test(previous))
      return {id:'R30',slot:'actionGoal',text:'您前面说这批货已经入库，先别重复导入或确认。请核对云诊原采购单和平台变动记录。现在是哪个页面无法确认，有什么提示？'};
    if (platform.test(t) && /才申请|刚申请/.test(t) && platform.test(previous) && /只有一个单|找不到发货单|查不到发货单/.test(previous))
      return {id:'R33',text:'仅凭申请时间不能确定缺单原因。先核对入驻审核和绑定状态，再查发货单日期范围、供应商和原单是否已经入库，不要重复导入。'};
    if (trace.test(t) && /有的有|有些有|部分有/.test(t) && /没|缺/.test(t) && !/上传失败|已出库|已发药|已入库/.test(t))
      return {id:'R01',slot:'actionGoal',text:'勾选上传设置不能证明每盒已经采码。您说的没有码，是实物包装没有，还是这张单的已采明细里找不到？先别拿其他盒代扫。'};
    if (/^(?:这批|这张单)?(?:入库了|已经入库了?|已入库)[，,。！!]*$/.test(t) && /补采|漏采|没扫/.test(previous) && trace.test(previous))
      return {id:'R01',slot:'actionGoal',text:'请先核对原采购单已采明细。这批药目前仍在库，还是已经发药出库？先别重新入库。'};
    if (last==='请先核对原采购单已采明细。这批药目前仍在库，还是已经发药出库？先别重新入库。') {
      if (/^(?:还|仍)?在库[。！!]*$/.test(t)) return {id:'R82',text:rules.R82.amend};
      if (done.test(t)) return {id:'R07',text:askPackage};
    }
    if (last===askDispense) {
      if (pending.test(t)) return {id:'R07',text:waitDispense};
      if (done.test(t)) return {id:'R07',text:askPackage};
    }
    if ((last===askPackage || last===historyPackage) && no.test(t)) return requireOriginal();
    if ((last===askPackage || last===historyPackage) && yes.test(t))
      return {id:'R07',text:'先确认原单已发药且确实漏采，原盒码与实物一致。需要补采时，在原单完成退费和退药，再点【重新收费】采集原盒码，完成收费和发药。不能另开新单或用其他盒代扫。'};
    if (last===askBusiness) {
      if (/^(?:采购|进货|采购入库|入库)[。！!]*$/.test(t)) return {id:'R88',text:rules.R88.source};
      if (/^(?:收费|销售|发药|出库|销售发药|销售出库)[。！!]*$/.test(t)) return {id:'R81',text:rules.R81.forward};
    }
    if (/^(?:已经?|现在)?(?:绑定了|绑好了|已绑定|绑定好了)[,，。！!]*$/.test(t) && platform.test(previous) && /上传记录|查不到上传|同步失败/.test(previous))
      return {id:'R01',slot:'actionGoal',text:askBusiness};
    return;
  }
  if (!v.hasErrorPopup && !err.trim()) {
    const screen=v.state??'';
    if (/勾选|开关/.test(screen) && /码上放心设置/.test(page) && /绑定了|绑好了/.test(t) && !e?.binding && !/失败|绑错|重新/.test(t))
      return {id:'R56',slot:'actionGoal',text:'图中勾选的是上传范围。您说已经绑定，请核对原采购单的入库状态和上传记录，先别重复导入。您是在云诊看不到库存，还是在码上放心看不到记录？'};
    if (/强制拦截/.test(screen) && trace.test(t) && /默认|别的|怎么回事/.test(t))
      return {id:'R01',slot:'actionGoal',text:'“应采≠已采强制拦截”是设置项。先核对当前药品行、实物盒码和应采、已采数量，不要重复扫。您说的是带出了别的商品，还是同一商品的其他码？'};
    if (/采购入库/.test(page+' '+v.page+' '+v.summary) && /已采/.test(screen) && !/未采|不一致|已入库/.test(screen) && /需要扫|要扫码|还用扫/.test(t) && !/销售|发药|已出库/.test(t))
      return {id:'R33',text:'图中能看到已采标记，还要逐行核对实物、应采和已采数量。已经带出的不用重扫，缺少的再按对应实物码采集。先查原单状态，已入库不要再提交。'};
  }
  const marked=trace.test(t+page) || platform.test(t+page) || !!e;
  const brief=/^(?:这个|这个呢|这样|这里|这个怎么弄|这个怎么处理|怎么处理|怎么办|怎么操作|咋办|可以了吗|怎么回事|然后呢)?[。？！!?]*$/.test(t);
  if (!marked || !(brief||trace.test(t)||platform.test(t)||/采集|漏扫|上传|补扫|补录|发货单|接入|绑定/.test(t))) return;
  const issue=traceUploadIssue(t+' '+err+' '+(v.state??'')+(e?.view==='上传记录'?' 码上放心上传':''));
  if (issue==='pending') return {id:'R79',text:rules.R79.check};
  if (issue) return {id:'R78',text:rules.R78[issue]+rules.R78.caution};
  if (v.hasErrorPopup || err.trim() || /审核|注册|驳回|AppKey/i.test(t)) return;
  if (/销售历史追溯码/.test(page) && /已发药/.test(v.state??'') && !/未发药|待发药|退药|筛选|部分|是否|未确认|不确定/.test(v.state??'') && /扫码|采集|补扫/.test(t) && !/未发药|待发药|上传|退费/.test(t) && !v.bill?.rows.some(row=>row.medicine!=='已发药'))
    return {id:'R07',slot:'actionGoal',text:historyPackage};
  if (e?.view==='上传记录' && e.business && !['采购入库','销售发药'].includes(e.business)) return;
  if (e?.view==='上传记录' && (brief || /上传|同步|失败|没显示|成功|查不到/.test(t))) {
    if (e.upload==='未获最终结果'||e.upload==='处理中') return {id:'R79',text:rules.R79.check};
    if (e.upload==='上传失败' && e.business==='销售发药')
      return {id:'R08',text:'这条销售发药记录显示上传失败。先打开本条查看失败原因，再核对已收费、已采码和“销售发药”开关。请告诉我失败提示原文，不用发完整码，先别重复出库。'};
    if (e.upload==='上传失败' && e.business==='采购入库')
      return {id:'R88',text:'这条采购入库记录显示上传失败，请先查看本条失败原因。'+rules.R88.source};
    if (e.upload==='上传成功') return {id:'R08',text:'截图中这条记录显示上传成功。请核对日期和业务类型是否对应原单，不要重复上传。其他单据和平台验证结果要分别核对。'};
    if (!e.business && (e.upload==='上传失败'||e.list==='列表为空')) return {id:'R01',slot:'actionGoal',text:askBusiness};
  }
  if (e?.view==='绑定设置' && e.binding && (brief||/接入|对接|绑定|关联/.test(t)) && !/上传|修改|错误|绑错/.test(t))
    return e.binding==='已绑定' ? {id:'R56',text:'截图显示【已绑定】，请核对企业名称。绑定不代表每张单已上传，不用重复入库。'} :
      {id:'R96',text:'当前页面显示未绑定。'+rules.R96.guidance};
  if (e?.view==='发货单导入' && e.list==='列表为空' && !/已入库|已导入|退回/.test(t))
    return {id:'R33',text:'图中发货单列表为空。先到电脑【管理】→【诊所设置】→【码上放心设置】核对绑定状态，再核对日期范围和供应商。仍查不到请供应商核对发货单，先别重复入库。'};
  if (e?.receipt==='已入库' && /还要.*入库|重复入库|再入库/.test(t))
    return {id:'R19',text:'原单已显示入库，同一笔不要重复入库。'+rules.R19.blocked};
  if (!trace.test(t+page) && e?.view!=='追溯码采集' && last!==askDispense) return;
  if (/上传|同步|修改档案|入库失败|入库单|只查|标识码/.test(t)) return;
  const bill=v.bill;
  if (bill?.payment!=='已收' || !/漏扫|补采|补录|补扫|没填|没扫|采集|出库再录/.test(t) && !(brief && last===askDispense)) return;
  const rows=bill.rows.filter(row=>row.kind==='药品');
  if (bill.empty || !rows.length || rows.some(row=>row.refund==='已退费'||row.medicine==='已退药')) return;
  if (rows.every(row=>row.medicine==='未发药')) {
    if (/已发药|已出库/.test(t)) return {id:'R01',slot:'billRows',text:'图中药品行与您说的发药状态不同，请先核对同一笔原单和对应药品，先别退费或再次发药。'};
    if (v.terminal==='手机' && e?.editable==='可编辑') return {id:'R97',text:rules.R97.guidance};
    return {id:'R07',text:waitDispense};
  }
  if (rows.every(row=>row.medicine==='已发药') && !/未发药|待发药|还没发/.test(t)) {
    if (/没原码|卖完.*没|找不到原|药盒丢/.test(t)) return requireOriginal();
    return {id:'R07',text:askPackage};
  }
  if (rows.some(row=>row.medicine!=='未知')) return {id:'R01',slot:'billRows',text:'请先核对要补采的是哪一行药品，以及那一行的发药状态。先别整单退费或重扫。'};
  return {id:'R07',slot:'actionGoal',text:askDispense};
}
