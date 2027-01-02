import { serviceRules as r } from '../domain/confirmedRules.js';
import { traceUploadIssue } from '../domain/traceUpload.js';
import type { Advice, Turn } from './confirmedGuidance.js';

const purpose='您是想把发货单上的追溯码带入采购单、给已入库的药补采，还是把已采集的码上传到码上放心？已采的不重扫。';
const inStock='请先核对原采购入库单和已采明细。需要补码的药还在库，还是已经收费或发药了？先别重新入库或用其他盒的码代扫。';
const orderSource='先在【库存信息】点药品名称查【变动记录】，核对日期、批号和数量。已经入库的不要再导入。这笔货是码上放心发货单，还是药师帮订单？';
const result='请先到【码上放心】按入库日期查原单的上传记录。是没有这笔记录、还在处理中，还是明确显示上传失败？如果有失败原因，请告诉我提示原文。先别重复入库或重传。';

// 采购导入、在库补采和平台上报有不同的原单。只在本人上一轮明确追问时接受短答。
export function purchaseTraceGuidance({text:t,image,state,previous=''}:Turn):Advice|undefined {
  if (image?.terminal==='电脑' && !image.conflict && image.stepTransition!=='unrelated' &&
      /零售收费|门诊收费|收费/.test(image.page ?? '') && !/器械|医保|已收费|已出库|退费|退药|已发药|投诉/.test(t+(image.state ?? '')) &&
      /^(?:条形码[/／])?追溯码未绑定商品档案$|^条形码未绑定商品档案$/.test((image.popupErrorText||image.errorText||'').trim()))
    return {id:'R87',slot:'actionGoal',text:r.R87.verify};
  if (!image && /重复入库|入库重复/.test(t) && /删除|删掉|删了|为啥|为什么|时间是同时|怎么处理/.test(t) &&
      !/并非|不是|防止|避免|报错|失败|已售|退药|已退|已出库|已收费|审核|退货|会不会|是不是|药师帮|码上放心|另一/.test(t))
    return {id:'R75',slot:'purchaseGoal',text:r.R75.duplicate};
  if (/误点|点错|不小心/.test(t) && /手动入库/.test(t) && !/已售|退费|退药|已退货|支付|报错/.test(t) &&
      !image?.hasErrorPopup && !image?.errorText && !image?.popupErrorText)
    return {id:'R19',slot:'purchaseGoal',text:'您点的是发货单列表的【已手动入库】标记，还是在采购入库单里提交了入库？先在【库存信息】查这批药的【变动记录】，别直接删单、退货或再入库。'};
  if (/盘点.{0,5}(?:为|到|成)?[0零]/.test(t) && /入库/.test(t) && /效期|批号|有效期/.test(t) && !/已售|退货|扣款|报错|医保/.test(t) &&
      !image?.hasErrorPopup && !image?.errorText && !image?.popupErrorText)
    return {id:'R19',slot:'purchaseGoal',text:'盘点为零不能证明这批货从未入库。先别点入库，请在【库存信息】查【变动记录】，核对之前的入库和盘点记录。您是有新到货，还是只想补原批次的批号、效期？'};
  if (!image && /作废.{0,4}重新入库/.test(t) && !/收费|医保|退货|退药|退费|投诉/.test(t))
    return {id:'R19',slot:'purchaseGoal',text:'先不要作废或重新入库。请核对原采购单和药品的【变动记录】。是云诊没有这笔入库记录，还是已经入库、平台查不到上传结果？'};
  if (image || /退费|医保|支付|退药|作废|退货|撤销|删除|强制|报损|器械|收费失败|投诉/.test(t)) return;
  if (/盘点/.test(t) && !/盘点.{0,4}(?:完毕|完成).{0,20}多计量单位/.test(t)) return;
  const terminal=t+(state?.terminal ?? '');
  const phone=/手机|app|移动端/i.test(terminal);
  const platform=/[码马]上放心/.test(t);
  const last=state?.lastReply;
  if (traceUploadIssue(t)) return;
  if (/药师帮/.test(t) && /采购|入库|订单/.test(t) && /按日期|搜索日期|日期筛选|筛选日期|改下时间/.test(t) && !/效期|改生产日期|退货|失效|药品批号/.test(t))
    return {id:'R19',slot:'purchaseGoal',text:'先别按日期批量改订单状态。您是要在药师帮订单导入列表筛选以前的订单，还是改已经入库的单据日期？已处理的货先按【变动记录】核实，确认已全部入库才标记【已手动入库】。'};
  if (/药师帮/.test(t) && /单子也?没了|订单没了|找不到单子/.test(t) && /入库|录入库存/.test(t))
    return {id:'R19',slot:'purchaseGoal',text:'先别再手动录入。请在【库存信息】查同一规格和厂家的药品，按日期、批号、数量核对【变动记录】。这批货是没有入库记录，还是有入库记录但开单时搜不到？'};
  if (/^(?:请问|你好|老师)?(?:录药的时候|录药时|采购)?(?:可不可以|可以|能不能|能)?(?:直接)?扫码入库(?:吗|么|呢)?[?？。]*$/.test(t))
    return {id:'R01',slot:'actionGoal',text:'您是想扫商品条形码查找药品、在入库单采集实物盒码，还是想通过码上放心查找整张发货单？扫到一个码不能证明整单已采齐或已经入库。'};
  if (platform && /重复/.test(t) && /出库/.test(t) && /提示|提醒/.test(t) && !/上传失败|已销售|流向重复|单据重复/.test(t))
    return {id:'R07',slot:'actionGoal',text:'不要靠再次扫码测试是否重复出库。先核对原单采码明细、销售记录和库存变动。您指的是同一盒拆零继续使用，还是同一笔整盒销售再次扫描？'};
  if (platform && /不是.{0,6}绑定了吗|绑定过了吧|接口连接了吗/.test(t) && !/权限|失败|解绑|入驻|审核/.test(t))
    return {id:'R56',text:'当前绑定状态要在电脑端【管理】→【诊所设置】→【码上放心设置】核对。绑定不能证明历史单据已上传，请按原单查上传记录，先不要重新入库或重复上传。' + (/验证率|百分0\./.test(previous)?'如果您指的是自验证率，'+r.R28.detail:'')};
  if (/追溯码|入库/.test(t) && /标识码/.test(t) && /出不了库|无法出库/.test(t) && !/已发药|报错|提示/.test(t))
    return {id:'R07',slot:'actionGoal',text:'档案标识码和单据采集的完整追溯码用途不同。先核对原单状态，您是扫码找不到药品，还是选好药品后提交出库时被拦截？请告诉我提示原文，不用发完整码。'};
  if (/入库/.test(t) && /不带码|没码|没有码/.test(t) && !/追溯码|条形码|发货单|医保码/.test(t))
    return {id:'R01',slot:'actionGoal',text:'您说的不带码，是没有商品条形码，还是包装上找不到完整的药品追溯码？这两种码用途不同，请先别借用其他盒的码。'};
  if (/^(?:老师|你好|请问)?(?:怎么|如何)(?:采购)?入库(?:来|啊|呢|最快|最方便|忘了)?[?？。]*$/.test(t))
    return {id:'R01',slot:'purchaseGoal',text:'请先确认这批货还没有入库。您手上有纸质随货单、Excel 表、药师帮订单、码上放心发货单，还是只有实物？我按您手上的资料给对应入口。'};
  if (/药师帮/.test(t) && /采购|订单|进货/.test(t) && /入库/.test(t) && /不显示信息|订单不见|找不到订单|没有订单/.test(t) &&
      !/码上放心|已入库|已提交|售出|上传|报错|未匹配|药品明细/.test(t))
    return {id:'R19',slot:'purchaseGoal',text:'先在【库存信息】查药品的【变动记录】，确认没有从其他入口入库。您是在药师帮订单列表找不到这张订单，还是能打开订单但里面没有对应商品？不要先另建入库单。'};
  if (platform && /已绑定|绑定完|已经绑定/.test(t) && /还需要操作|接下来|下一步/.test(t) && !/报错|异常|失败|入库|出库/.test(t))
    return {id:'R56',slot:'actionGoal',text:'您接下来是要导入到货的发货单，还是要确认销售记录有没有上传？绑定成功不能证明某一笔已经入库或上传。'};
  if (/入库重复|重复入库/.test(t) && /入不了库|不能入库|入库不了/.test(t) && !/不是|避免|防止|已售|已出库/.test(t))
    return {id:'R75',slot:'purchaseGoal',text:r.R75.duplicate+'另一项入不了库的药，请提供页面提示原文，不用重新提交。'};
  if (platform && /(?:全部|都).{0,8}(?:出掉|出库)/.test(t) && /验证率/.test(t))
    return {id:'R28',text:'不要为了验证率批量出入库。'+r.R28.detail+'按真实原单核对，已经办过的不重复操作。'};
  if (platform && /入库|发货单|进货记录|供应商|饮片/.test(t) && /(?:没有|查不到|没查到|没找到).{0,9}(?:数据|发货单|进货记录)/.test(t) &&
      !/上传|出库|药师帮|失败|明细为空|已入库|已导入|药品明细|销售/.test(t))
    return {id:'R33',text:'列表为空不能确定供应商没有上传。请先核对绑定状态、日期范围和供应商，再请供应商核实对应发货单。先查已有入库记录，别重复入库。'};
  if (!/上传失败|提示|报错|已售出|已发药|已收费|售后|权限/.test(t)) {
    if (/入库/.test(t) && /全部退|全退了|全部都退/.test(t) && !/供应商|厂家|供货商/.test(t))
      return {id:'R75',slot:'purchaseGoal',text:'先别整单退货或重新入库。您是实际要把货退给供应商，还是想纠正录错的数量或单据？请先核对原入库单和变动记录。'};
    if (/(?:重新|再|自己|还要|需要).{0,6}手动入库.{0,4}(?:一遍|一次)/.test(t) && !/未入库|从未入库|没入过|新到货/.test(t))
      return {id:'R19',text:r.R19.blocked+'已经实际入库的同一笔货，不用再手动入库。'};

    if (/药师帮/.test(t) && platform && !/已入库|已经入库|上传|入库后|已提交|已完成|总部|未开启|关闭|手机|发药|销售|缺批号/.test(terminal) &&
        (/一次.{0,8}(?:[码马]上放心|药师帮).{0,5}(?:药师帮|[码马]上放心)/.test(t) ||
         /追[溯朔索]码/.test(t) && /有相关|一起带|会带|自动.{0,6}(?:带入|带出|录入|采集)|是否也有/.test(t)))
      return {id:'R71',text:'同一批货只入库一次。导入药师帮订单后，先看已采明细和数量，已带出的不重扫。'+r.R71.scope+'有对应发货单时，'+r.R71.steps};
    if (platform && /(?:怎么|如何)(?:绑定|连通|连接|关连|关联|对接)|怎么和[码马]上放心平台关连|需要.{0,8}邦定/.test(t) &&
        !/入库|出库|上传|发货单|导入|审核中|驳回|失败|未通过|解绑|重新|绑定了|已绑定|已对接|poct|药监|身份证|支付/.test(t))
      return {id:'R56',text:'请先确认码上放心入驻审核通过，在码上放心平台授权广州光谱健康有限公司。再用管理员账号在电脑端打开【管理】→【诊所设置】→【码上放心设置】，点【去绑定】，填写码上放心企业名称并保存。不用在群里发账号或验证码。'};
    if (platform && /一次|每个|每一个|每盒|逐盒/.test(t) && /追溯码/.test(t) && /要扫|都.{0,3}扫|不用扫/.test(t) &&
        !/拆零|整箱|中包装|已出库|代扫|漏扫|报错/.test(t))
      return {id:'R07',text:'平台上有记录不能证明这张单已采齐。先核对本单逐行已采明细和数量，已采的不重扫。每盒有独立码的，缺少哪盒就扫哪盒的实物码，不能用一盒代替其他盒。'};

    if (platform && /平台.{0,5}已经?出库/.test(t) && /哪一盒|哪盒|哪一批/.test(t))
      return {id:'R81',text:r.R81.reverse+'先分清这笔是仅在平台操作，还是云诊也有对应的销售单和采码明细。不能凭当前在库数量推断出的是哪一盒。'};
    if (platform && /药师帮/.test(t) && /自动.{0,6}传到|会传到/.test(t) && !/已入库|已提交|出库|发药/.test(t))
      return {id:'R88',slot:'purchaseGoal',text:'您是只在药师帮下了采购订单，还是已经把订单导入云诊并完成了入库？下单不能证明云诊已入库或已上传。已入库时先核对本单采码、采购入库自动上传设置及平台上传记录，不重复导入。'};
    if (platform && /没弄上|未对接上/.test(t) && /入库|出库/.test(t))
      return {id:'R56',slot:'purchaseGoal',text:'请先核对电脑端【管理】→【诊所设置】→【码上放心设置】的绑定状态。是还没绑定，还是已绑定、只有部分原单查不到上传记录？先别重复出入库。'};
    if (platform && !/总部|药师帮|已入库|入库了|入库后|出库|上传|找不到|没查到|失败|器械|无法|怎么查|补录|连不上|不能|没绑定/.test(t) &&
        /(?:如何|怎么用?)[码马]上放心入库|[码马]上放心怎么入库/.test(t))
      return phone?{id:'R67',text:r.R67.mobile}:{id:'R33',text:'已对接码上放心时，电脑端'+r.R33.import+'按供应商、日期核对发货单、药品和数量。已入库的不要重复导入。手机端走【库存】→【码上放心入库】，勾选发货单后点【导入选中订单】。'};
  }
  if (!phone && !/平板/.test(terminal) && /拍照入库|拍单入库|拍单识别|拍单后/.test(t) &&
      !/退回|失败|错误|报错|改不了|已(?:经)?入库|已提交|重复|保存|上传不了|不成功|发货单|追溯|收费|药师帮|数量不对|价格不对/.test(t)) {
    const matching=/建档|建资料|新增|没有档案|未匹配|怎么匹配|如何匹配/.test(t);
    if (matching && /分店/.test(t)) return {id:'R86',text:r.R86.branch};
    if (matching || /怎么用|如何|哪里|在哪|操作|怎么拍|怎么使|怎么入/.test(t)) {
      const mobile=/电脑|网页|pc/.test(terminal)?'':'手机端打开【库存】→【拍单入库】。';
      return {id:'R86',text:matching?'电脑端拍单先看识别结果。'+r.R86.match:mobile+r.R86.pc+r.R86.match};
    }
  }
  if (!phone && /条形码|追溯码/.test(t) && /未绑定(?:商品|药品)档案/.test(t) && /电脑|零售|收费|门诊/.test(t) && !/发药|已售|重新入库/.test(t))
    return {id:'R87',slot:'actionGoal',text:r.R87.verify};
  if (last===r.R87.verify && /一致|一样|仍然报错|还是不行|对不上/.test(t))
    return {id:'R87',reason:'收费扫码与档案需核实',notice:r.R87.blocked};
  if (last===result && /^(?:还是|一直|就)?(?:没有|没|查不到|看不到)(?:这笔|对应的?)?(?:上传)?记录[。！!]*$/.test(t))
    return {id:'R88',text:r.R88.source};
  if (platform && /入库/.test(t) && /(?:查不到|看不到|没有|找不到|没查到).{0,6}上传记录|上传记录.{0,6}(?:没有|为空|找不到|查不到)/.test(t) &&
      !/销售|出库|退货|发药|处理中|上传失败|入驻|审核/.test(t))
    return {id:'R88',text:r.R88.source};
  if (/进价/.test(t) && /成本价|成本|加权平均/.test(t) && /上次|之前|加权|不同批次|先进先出/.test(t) &&
      !/不能修改|不能改|改不了|退费|报错|提示/.test(t))
    return {id:'R89',reason:'需按原单批次核实成本统计口径',notice:r.R89.check};
  if (last===purpose || last===orderSource) {
    if (/^(?:是|要|想)?(?:手机|电脑|app)?(?:从)?[码马]上放心(?:的)?(?:发货单)?(?:带入|导入|入库)?[。！!]*$/.test(t)) {
      if (phone) return {id:'R67',text:r.R67.mobile};
      return {id:'R33',text:'已对接时，电脑端'+r.R33.import+'手机端在【库存】→【码上放心入库】勾选发货单，点【导入选中订单】。同一笔货只用一个入口，已入库的不要再次导入。'};
    }
    if (last===purpose && /^(?:是|要|想)?(?:把)?(?:已经?采集的码|已采的码)?上传(?:到)?(?:[码马]上放心|平台)?[。！!]*$/.test(t))
      return {id:'R30',slot:'purchaseGoal',text:result};
    if (last===purpose && /^(?:是|要|想)?(?:已[经]?入库的?药?)?(?:补采|补录|补扫)(?:追溯码)?[。！!]*$/.test(t))
      return {id:'R82',slot:'billRows',text:inStock};
  }
  if (last===inStock && /^(?:药品?|都|全部|这批药)?(?:仍在库|还在库|在库|没卖|没有卖|没卖出去|未售出|没卖过)[。！!]*$/.test(t))
    return {id:'R82',text:r.R82.amend};
  if (last===inStock && /^(?:已[经]?收费|收了费)[，,]?(?:还没发药|未发药|待发药)[。！!]*$/.test(t))
    return {id:'R07',text:'这笔已收费还没发药，请到【药房】打开待发单，发药时采集对应实物的追溯码。已采的不重扫，不用退费或重新收费。'};
  if (last===result && /^(?:还是|一直)?(?:处理中|还在处理中|没结果|没有结果|结果不明)[。！!]*$/.test(t))
    return {id:'R79',text:r.R79.check};
  if (platform && /入库/.test(t) && !/出库|销售|发药|收费|绑定失败|审核|已驳回|验证率|限流|未激活|注销|重复|已销售|药师帮/.test(t)) {
    if (/上传不了|传不上|上传不[到去]|上传失败|无法上传|没有上传|没上传|未上传成功/.test(t) && !/怎么查|在哪查|明细|批量|关闭/.test(t))
      return {id:'R30',slot:'purchaseGoal',text:result};
    if (/连不了|连接不上|连不上|无法连接/.test(t))
      return {id:'R56',slot:'purchaseGoal',text:'先别重新绑定或重复入库。是码上放心平台本身打不开，还是能登录平台、在云诊绑定或导入发货单时有提示？请告诉我提示原文，不用提供账号或验证码。'};
  }
  if (/入库|采购单/.test(t) && /追[溯朔]码/.test(t) &&
      /批量上传|批量导入/.test(t) && !/已入库|失败|报错|已上传|待发|发药|出库|药师帮|发货单|销售|收费|已售/.test(t))
    return {id:'R01',slot:'actionGoal',text:purpose};
  if (/已(?:经)?入库|入库后|入库时忘了/.test(t) && /追[溯朔]码/.test(t) && /补[录扫采]|漏扫|漏采|忘扫|忘了扫|忘记扫|没扫/.test(t) &&
      !/在库|没卖|未售|已售|卖了|卖出|销售|收费|发药|出库|怎么去查|怎么查看|未提交|已完成|报错|提示|批量|补齐|不能修改|改不了|没找到|找不到|上传|绑定|标识码|未匹配/.test(t))
    return {id:'R82',slot:'billRows',text:inStock};
  if (/一键入库/.test(t) && /重复/.test(t) && /已[经]?入过?库/.test(t) && !/药师帮|[码马]上放心|手动|部分|只入|有些|待入库|提示/.test(t))
    return {id:'R19',slot:'purchaseGoal',text:orderSource};
  if (/消字号/.test(t) && /开处方|开方/.test(t))
    return {id:'R01',reason:'消字号商品分类和处方可选范围需核实',notice:'先别为了开方把商品类别改成药品。请保留当前档案分类和页面提示，我帮您转人工核对该类商品的可用范围。'};
  if (/多计量单位|多单位/.test(t) && /追溯/.test(t) && /箱|盒/.test(t))
    return {id:'R60',reason:'需区分追溯包装层级和库存单位换算',notice:'库存计量单位和追溯码包装层级要分开核对。请先保留现有档案、实物包装和批次记录，别直接改换算或重复盘点。我帮您转人工核实。'};
}
