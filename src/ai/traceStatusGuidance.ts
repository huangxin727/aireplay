import { saleUpload, serviceRules as r } from '../domain/confirmedRules.js';
import { askDispense, traceContext } from './traceContext.js';
import { traceUploadIssue } from '../domain/traceUpload.js';
import type { Advice, Turn } from './confirmedGuidance.js';

const goal='您是要在采购入库时采集，还是在收费发药时采集？如果这笔已经办完，请先核对原单，已采的码不用重扫。';
const uploadSide='请先分清是进货入库还是销售出库，再核对原单已采明细和平台上传记录。您查的是哪一类单据？先不要重复出入库或重传。';
const emptyPage='请先看页面标题。您是看不到供应商发货单、某种药的追溯码，还是查不到一笔上传记录？先别重新导入。';
const checkBinding='请用管理员账号在电脑端【管理】→【诊所设置】→【码上放心设置】核对显示的绑定状态和企业名称。入驻通过、云诊已绑定和具体单据已上传是三件事。';
const purchase='正在采购入库时，在对应药品行核对已采明细和数量，缺少的采集对应实物的完整追溯码，已采的不重扫。';
const sale='销售发药时核对当前单的已采明细，按实际发出的药盒采集，已带出的码不重扫。'+saleUpload+'请在【码上放心】核对本单上传记录。';
const trace=/追[溯朔索塑数遡]码|溯源码/;
const platform=/[码马]上[，,]?[放方]心/;

// 先识别业务对象。前文只承接本轮相关的短答，已有明确失败提示仍由专用分支处理。
export function traceStatusGuidance({text:t,previous='',state,image:v,recentUsers}:Turn):Advice|undefined {
  if (!v && /^(?:是|和|与)?医保有关系的?[。！!]*$/.test(t) && /智能监管/.test(previous))
    return {id:'R01',slot:'actionGoal',text:'请先核对通知上的监管平台全名和要求办理的项目。仅凭“医保相关”还不能确定是哪个对接流程，不用发送密钥、证件或验证码。'};
  if (!v && /^(?:怎么|如何)?绑(?:定)?[码马]上放心[。！!？?]*$/.test(t))
    return {id:'R96',text:r.R96.guidance+'请勿在群里发密钥或验证码。'};
  if (!v && /处方|开方/.test(t) && /自动生成追[溯朔]码/.test(t) && !/医保|上传|报错|退费|失败/.test(t))
    return {id:'R58',text:'开处方不能代替采集实物码。请核对实际发出的药品包装和本单已采明细，已经带出的不重扫，未采的按对应包装上的完整追溯码采集，不要自行编码。'};
  if (!v && !/退货|医保|支付|上传失败|已注销/.test(t)) {
    if (platform.test(t) && /对接错|绑错|绑定错|绑定.{0,4}企业错|企业绑错/.test(t))
      return {id:'R101',reason:'核实绑定企业和原上传记录',notice:r.R101.guidance};
    if (/消毒用品|器械/.test(t) && /没有追溯码|无追溯码|没有码/.test(t) && /手动|建档|入库|录入/.test(t) && !/已入库|标识码|收费|销售/.test(t))
      return {id:'R102',text:r.R102.guidance};
    if (trace.test(t) && /盘点|盘亏|盘盈/.test(t) && /可用|影响|变化|剩余|减少|增加/.test(t) && !/报损|采集失败|上传|已采了|数量不一致/.test(t))
      return {id:'R100',text:r.R100.guidance};
  }
  const context=traceContext({text:t,previous,state,image:v,recentUsers});
  if (context) return context;
  const last=state?.lastReply;
  const phone=/手机|平板|app|移动端/i.test(t+(v?.terminal ?? state?.terminal ?? ''));
  const current=[t,v?.popupErrorText,v?.errorText].join(' ');
  const screen=[v?.state,v?.summary,v?.pageTitle].join(' ');
  if (v?.conflict || v?.stepTransition==='unrelated' || traceUploadIssue(current+' '+screen)) return;
  if (!v && trace.test(t) && /退费后|已退费|退费了/.test(t) && /再出售|再卖|重新销售|再次销售/.test(t) && !/失败|医保|扣款|退货|没退|部分/.test(t))
    return {id:'R49',text:'先核对原单，退费和退药都完成后，追溯码可用量才会恢复。再次出售时按本次实物和可用量采集，原单只退费时先核对退药状态，不要重复退费。'};
  if (!v && trace.test(t) && /退货|退药/.test(t) && /自动退|自动返|码会退|码也退|怎么退码/.test(t) &&
      !/失败|不一致|报错|没退|未退|已退|重复|支付|医保|上传|删除/.test(t)) {
    if (/供应商|供货商|采购/.test(t)) return {id:'R95',text:'采购退货完成后会自动退回对应追溯码，核对原单实退商品、数量和对应码，先别重复退货。'};
    if (/退药|患者|病人/.test(t) && !/退货还是|退药还是/.test(t)) return {id:'R49',text:r.R49.available};
    return {id:'R95',slot:'actionGoal',text:r.R95.guidance+'患者退药要退费和退药都完成。您这笔属于哪一种？'};
  }
  if (last?.startsWith(r.R95.guidance) && /^(?:是)?(?:患者退药|退药|供应商退货|采购退货|向供应商退货)[。！!]*$/.test(t))
    return /退药/.test(t)?{id:'R49',text:r.R49.available}:{id:'R95',text:'采购退货完成后会自动退回对应追溯码，核对原单实退商品、数量和对应码，先别重复退货。'};
  if (phone && trace.test(t) && /已收费|收费了|收费完/.test(t+screen) && /未发药|待发药|还没发药/.test(t+screen) &&
      /能扫|怎么采|能采|补扫|能录|补录/.test(t) && !/已发药|已出库|退费|退药|医保|支付|失败|报错|部分收费|欠费|漏扫/.test(current+screen) && !v?.hasErrorPopup && !v?.bill?.rows.some(x=>x.medicine==='已发药'))
    return {id:'R97',text:r.R97.guidance};
  if (v && !v.hasErrorPopup && trace.test(t) && /收费了|已收费|收费完/.test(t) &&
      /没填|漏扫|入库录入|出库再录/.test(t) && /已收费/.test(screen) &&
      !/未发药|已发药|待发药|已出库|已退|退药|医保|欠费|支付|失败|部分收费/.test(current+screen) &&
      !v.bill?.rows.some(row=>row.medicine && row.medicine!=='未知'))
    return {id:'R07',slot:'actionGoal',text:askDispense};
  if (/医保|支付|扣款|药监局|监管局|退费|退药|投诉|退货|器械|验证码|密码|权限|作废|强制/.test(current)) return;
  if (!v && /卫健/.test(t) && trace.test(t) && /是不是|是.{0,6}吗|区别/.test(t))
    return {id:'R01',slot:'actionGoal',text:'您要核对的是药品追溯码上传到码上放心，还是当地卫健平台要求的对接项目？请先看通知里的平台名称，不需要发证件。'};
  if (!v && /监管码/.test(t) && /出库单|审核/.test(t))
    return {id:'R01',slot:'actionGoal',text:'请先核对是哪个平台的哪类出库单审核未通过，以及提示原文。先别把监管码直接当药品追溯码补扫，也不要重复出库。'};
  if (platform.test(t) && /appkey|绑定.{0,5}(?:教程|文档|说明书)|对接文档/i.test(t) && !/驳回|审核中|失效|解绑|错误|失败/.test(t))
    return {id:'R96',text:r.R96.guidance+'群里不用发密钥。'};
  if (!phone && /当前追溯码.*(?:已采集.*已有行|已经在.*处采集)/.test(current) && !/上传|删码|删除/.test(current))
    return {id:'R91',text:r.R91.guidance};
  if (v?.hasErrorPopup || v?.popupErrorText || v?.errorText) return;
  if (phone && platform.test(t) && /没有|不见|找不到|看不到/.test(t) && !/记录|入库|绑定|审核|企业|发货单|上传|失败|药品|退药|退货|收费|库存数/.test(t) && /首页|界面|模块|入口|手机|app/i.test(t+screen))
    return {id:'R94',slot:'displayTarget',text:'您这边没看到入口，想只上传还是需要入库？App 首页【码上放心】只上传，发货单入库请看【库存】→【码上放心入库】。对应入口缺失时请核对客户端版本号、开通和绑定情况。'};
  if (v) {
    if (platform.test(t) && /接入|对接|绑定/.test(t) && /^已绑定/.test(v.state??'') &&
        !/解绑|未绑定|绑定失败|上传|修改|重新/.test(t))
      return {id:'R56',text:'截图里显示【已绑定】。可以再核对企业名称是否正确，是否上传成功要看具体单据的上传记录，不用为了验证绑定重新入库。'};
    if (phone && platform.test(t) && /没有|不见|找不到/.test(t) && /入库/.test(t) && /库存/.test(screen) && /缺|仅见|没有|未见|看不到|未显示/.test(screen))
      return {id:'R67',slot:'displayTarget',text:'App 支持从【库存】→【码上放心入库】导入发货单。截图里没看到您说的入口，您用的 App 版本是多少？首页【码上放心】只上传，不会增加库存。先别换入口重复录，仍找不到可转人工核对。'};
    if (/发药出库/.test(v.state??'') && /上传失败/.test(v.state??'') && trace.test(t) && /上传/.test(t))
      return {id:'R08',text:'截图显示发药出库上传失败。请先打开该条记录查看失败原因，核对原单是否已收费、已采码及“销售发药”开关。请告诉我失败提示原文，不用发完整码，也先别重复出库或重传。'};
    if (platform.test(t) && /发货单导入/.test(v.pageTitle??'') && /列表为空|没有数据/.test(screen) && /没东西|找不到|空的|没有/.test(t))
      return {id:'R33',text:'图中发货单列表为空。先到电脑【管理】→【诊所设置】→【码上放心设置】核对绑定状态，再核对发货单的日期范围和供应商，再请供应商核实对应发货单是否已上传。列表为空不能确定原因，先别重复入库。'};
    if (v.page==='采购入库' && trace.test(t) && /快捷|怎么录|怎么采集|如何录/.test(t) &&
        !/上传|删除|已入库|已提交|已完成|补采|已出库|未匹配|报错|失败|发药/.test(t+(v.state??'')+(v.formAnomaly??'')))
      return {id:'R01',slot:'purchaseGoal',text:purchase+'您是想逐盒扫码，还是想带入供应商发货单上的码？'};
    if (trace.test(t) && /没有|看不到|查不到/.test(t) && /在库/.test((v.state??'')+v.summary) &&
        /追溯码|单码/.test((v.pageTitle??'')+v.summary) && !/删除|补采|录错|修改|出库|采码失败/.test(t))
      return {id:'R54',slot:'displayTarget',text:'截图里能看到在库记录，不能凭这一页确认每盒是否采齐。您是找不到某个药盒的记录，还是要回采购入库单找采集入口？不用发完整码。'};
    return;
  }
  if (last===goal && /^(?:采购)?入库(?:时|的)?[。！!]*$/.test(t)) return {id:'R01',text:purchase};
  if (last===goal && /^(?:销售|收费|发药|销售出库|收费发药)(?:时|的)?[。！!]*$/.test(t)) return {id:'R08',text:sale};
  if (last===emptyPage && /^(?:供应商)?发货单[。！!]*$/.test(t))
    return {id:'R33',text:'先核对绑定状态、日期范围和供应商，再请供应商核对对应发货单。'+r.R19.blocked};
  if (last===emptyPage && /^(?:原单)?上传记录[。！!]*$/.test(t)) return {id:'R01',slot:'actionGoal',text:uploadSide};
  if (last===uploadSide && /^(?:采购|进货)?入库[。！!]*$/.test(t)) return {id:'R88',text:r.R88.source};
  if (last===uploadSide && /^(?:销售|发药|出库|销售出库|销售发药)[。！!]*$/.test(t)) return {id:'R81',text:r.R81.forward};
  if (/追溯/.test(t) && /库存/.test(t) && /清除|清空|清零/.test(t))
    return {id:'R19',reason:'需核对已有库存和实际追溯需求',notice:'先别清库存或重新入库。请保留原单，核对库存变动和实际在库数量，我帮您转人工确认是要补采还是处理库存差异。'};
  if (trace.test(t) && /有的话不需要扫|有的话不用扫/.test(t) && /入库/.test(previous))
    return {id:'R93',text:'只有本单已采明细和数量核对一致，才不用重扫。包装上有码不代表单据已采齐，缺少的按对应实物核对。'};
  if (!trace.test(t) && !/不扫追溯/.test(t) && !platform.test(t) && !/自验证率/.test(t)) return;
  if (platform.test(t) && /入库/.test(t) && /还用重复|还要重复|还需要再入|还要再入/.test(t) && !/上传失败|部分|没入库|未入库|只在|平台上|网页|药师帮/.test(t))
    return {id:'R30',text:'先看云诊原单和【库存信息】里的变动记录。已经在云诊入库的同一批货不用重复入库。'+r.R30.supplement};
  if (trace.test(t) && /怎么使用|如何使用|怎么用/.test(t) && !/入库|出库|上传|发药|收费|绑定|标识码|失败|不行/.test(t))
    return {id:'R01',slot:'actionGoal',text:goal};
  if (trace.test(t) && /手动入库/.test(t) && /无法识别|识别不了|扫不出/.test(t) && !/未绑定|已入库|修改|已完成|报错|失败/.test(t))
    return {id:'R01',slot:'actionGoal',text:'是扫码找不到商品，还是选好药品后在该行采集不了？请核对实物规格和厂家，告诉我页面提示原文，不用发完整码，先别重新入库。'};
  if (trace.test(t) && /需要买|要买|得买/.test(t) && /枪/.test(t) && /出库|零售/.test(t))
    return {id:'R37',text:r.R37.scanner+'选药和采码分开核对。包装上完整的药品追溯码能看清时，也可以在采集框手动输入完整数字。'};
  if (platform.test(t) && /出库/.test(t) && /扫了|已扫/.test(t) && /会有|能看到|会显示/.test(t) && !/失败|库存|重复|关闭|没采/.test(t))
    return {id:'R08',text:saleUpload+'请按原单核对码上放心销售上传记录，扫码本身不能证明上传成功。'};
  if (phone && platform.test(t) && /没有|找不到|不见/.test(t) && /模块|首页|主页/.test(t) && !/上传记录|发货单|入库失败/.test(t))
    return {id:'R94',slot:'displayTarget',text:'App 首页【码上放心】只上传，不增加库存。导入发货单入库请看【库存】→【码上放心入库】。您缺少的是哪个入口？先别重复导入。'};
  if (platform.test(t) && /无法通过|没搞定|没有把.*搞定/.test(t) && /入库/.test(t) && !/失败|已入库|重复|补采|已完成|已导入/.test(t))
    return {id:'R33',slot:'purchaseGoal',text:'先别重复入库。您是找不到发货单，还是选中后导入有提示？请告诉我当前页面标题或提示原文。'};
  if (trace.test(t) && /卖没了|卖光|售罄|卖完|已售|已出库|已发药/.test(t) &&
      /没[有了]?追[溯朔索塑数]码|(?:没有|找不到|拿不到|丢了|没了).{0,4}(?:原码|原盒|药盒)|(?:原码|药盒|原盒|追溯码).{0,4}(?:没了|丢了|拿不到|找不到)/.test(t) && !/上传失败|注销|删除|在库补/.test(t))
    return {id:'R92',reason:'已售药品原码缺失，需核实历史记录',notice:r.R92.guidance};
  if (phone && platform.test(t) && /首页|主页|加上了|有这个|两个|区别|只上传|会入库|增加库存|有没有|有吗|在哪/.test(t) &&
      !/失败|驳回|删除|报错|退回|补采|验证率|解绑|怎么绑定|上传记录/.test(t))
    return {id:'R94',text:r.R94.guidance};
  if ((trace.test(t)||platform.test(t)) && /重复/.test(t) && /出库|扫码|扫了两次/.test(t) &&
      /提示|提醒|拦截|可用量/.test(t) && !/上传|已销售|重复流向|流向重复|单据重复|删除|报错|失败/.test(t))
    return {id:'R91',text:r.R91.guidance+(platform.test(t)?'平台有记录不能证明云诊已采码。请核对云诊原单，不要靠重扫测试。':'')};
  if (!phone && trace.test(t) && /怎么查|如何查|在哪.*看|怎么看|哪里查|查一下|查到|查询|哪里看|哪里知道/.test(t) &&
      /去向|使用记录|使用详情|有没有出库|是否.*出库|已出库|余量|实际可用数量|是否卖出|出库了没|出库(?:以后|后).*查|查询出库药品/.test(t) && !/删除|上传|补采|漏扫|失败|报错|补录|发货单/.test(t))
    return {id:'R90',text:r.R90.guidance+(platform.test(t)?'只在码上放心平台出库不会反向扣减云诊库存。':'')};
  if (!phone && trace.test(t) && /扫|一个码/.test(t) && /发货单|整单|整张单/.test(t) &&
      !/药师帮|报错|失败|已入库|入过库|重复|补采|没有发货单|找不到/.test(t))
    return {id:'R93',text:r.R93.guidance+'不能保证扫一个码就能找到发货单或采齐整单。'};
  if (trace.test(t) && /扫码|扫描/.test(t) && /出库|零售|收费/.test(t) && /无法直接出药品|扫不出药品|不出药品信息/.test(t) && !/未绑定|报错|已出库/.test(t))
    return {id:'R87',slot:'actionGoal',text:'先别删码重扫或重新入库。请核对商品档案的规格、厂家、启用和允许销售状态。扫码找不到商品的是哪个端、哪个页面？有提示请告诉我原文，不用发完整码。'};
  if (/失败|重复流向|上传异常/.test(t) && trace.test(t) && /上传/.test(t) && !/入库|销售|发药|出库|已注销|重复|平台|开关/.test(t))
    return {id:'R01',slot:'actionGoal',text:'先看这条上传记录的失败原因。是采购入库还是销售发药？请告诉我提示原文，不用发完整码，先别重复出入库或重传。'};
  if (trace.test(t) && !phone && /excel|电子表格/i.test(t) && /入库|库存/.test(t) && /没.*建档|未建档|先建档/.test(t) && !/失败|导入后|旧系统|迁移/.test(t))
    return {id:'R84',text:'没有商品档案时，必须先建档才能自行导入。可联系人工协助迁移建档。'+r.R84.excel+'导入商品信息后还要核对已采明细，商品档案不能代替实物采码。'};
  if (trace.test(t) && /报损/.test(t) && /能不能扫|可以扫|能扫吗/.test(t) && !phone && !/失败|已报损|不一致|重复/.test(t))
    return {id:'R83',text:r.R83.column};
  if (trace.test(t) && /一盒|同盒/.test(t) && /提示|已扫完/.test(t) && /拆零|病人|患者|多次|几次/.test(t) && !/上传|退|失败/.test(t))
    return {id:'R91',text:r.R91.guidance+'看剩余可用量，不能只按扫码次数判断是否用完。'};
  if (/追溯/.test(t) && /不扫|只扫了一个|少扫一盒/.test(t) && /让售卖|能不能确认收费|能卖吗/.test(t) && !/提示|失败|已售|已收费|代扫|同一个码/.test(t))
    return {id:'R07',text:'漏扫追溯码不影响正常出入库。能否确认收费还要看当前单的提示，不能仅凭少扫就认定一定会拦截。采码时每盒有独立码的要分别采集，少扫一盒就核对本单已采明细，补扫实际售出的那一盒，不能用同一个码代扫。'};
  if (trace.test(t) && /挨个输入|逐盒输入/.test(t) && !/销售|已入库|出库|失败|报错/.test(t))
    return {id:'R07',text:'请先看当前单已采明细，已经带出的不重扫。每盒有独立码的，缺哪盒就采哪盒的实物码，不能用一盒代扫其他盒。'};
  if (platform.test(t) && /入库/.test(t) && /不用扫|自动有追溯码|不需要扫/.test(t) && !/重复|退|失败|已售|发药|补采/.test(t))
    return {id:'R93',text:'发货单导入不代表追溯码已经采齐。先核对原单逐行已采明细和数量，已带出的不用重扫。在库需要补采时只能修改原采购单，不要重新入库。'};
  if (platform.test(t) && /入库后|入库到光谱|入库到云诊|入库以后/.test(t) && /自动上传|直接导入码上放心/.test(t) &&
      !/销售|发药|出库|已上传|报错|失败|关闭|上传不了|退货/.test(t))
    return {id:'R88',text:r.R30.normal+'请按入库方式核对上传设置。手动、拍单或药师帮入库看【除“码上放心入库”以外其他类型的采购入库】。选过【暂不上传】的请先查原单记录。'};
  if (platform.test(t) && /没有这个企业|没有企业名|查不到企业/.test(t) && !/驳回|退回|失败/.test(t))
    return {id:'R56',slot:'actionGoal',text:'您是在绑定时找不到自己的企业名称，还是在发货单列表找不到供应商？先核对页面标题和绑定状态，别重复导入。'};
  if (platform.test(t) && /上游单位|上游企业/.test(t) && /入库/.test(previous) && !/失败|删除|退货/.test(t))
    return {id:'R30',text:'录入上游单位不能说明某张单已经验证。请先看云诊原入库单和平台上传记录，已经入库的不要重新入库。只有找发货单时才要核对供应商的发货记录。'};
  if (platform.test(t) && /如何与.*同步|怎么跟.*同步|出入库匹配/.test(t) && !/已入库|失败|报错|不同步|历史|上传记录/.test(t))
    return {id:'R30',text:r.R30.normal+'先按入库来源核对对应上传设置和已采明细。'+saleUpload+'只在码上放心出库不会反向扣减云诊库存，请按原单查上传记录。'};
  if (platform.test(t) && /^(?:请问|您好|你好)?[，,]?(?:(?:需要)?申请[码马]上放心|[码马]上放心(?:平台)?[，,]?(?:怎么|如何)(?:加入|入驻|入住|申请))[。?？]*$/.test(t))
    return {id:'R99',text:r.R99.guidance};
  if (platform.test(t) && /联系方式|客服电话/.test(t))
    return {id:'R01',reason:'需核实平台官方联系渠道',notice:'我帮您转人工核实码上放心的官方联系渠道，群里不用提供证件或验证码。'};
  if (trace.test(t) && /中药|中草药|饮片/.test(t) && !/中成药|上传|失败|已入库|退货|已出库|报错|已开启/.test(t))
    return {id:'R98',text:r.R98.guidance+'包装上看不到完整码时不要拼码。'};
  if (trace.test(t) && /采购.*不能输|采购.*无法录/.test(t) && !/器械|失败|已入库|退货/.test(t))
    return {id:'R01',slot:'actionGoal',text:'先看实物包装是否有完整追溯码。您是包装上没有码，还是当前单据有实物码但不能录入？有提示请告诉我原文，不用发完整码或自行拼码。'};
  if (trace.test(t) && /txt|文本文档|文本文件/i.test(t) && /扫到|发给|传给|发群|发到|导出/.test(t))
    return {id:'R01',reason:'需核对批量码的用途、原单范围及交接方式',notice:'请先不要在群里发送整份追溯码文件，也别为整理文件重复出入库。我帮您转人工确认需要核对的范围和交接方式。'};
  if (platform.test(t) && /也能去除|能去掉|能删除|能移除/.test(t) && trace.test(previous+t) && !/标识码/.test(t))
    return {id:'R22',reason:'平台侧追溯记录需单独核对',notice:'云诊的在库记录和码上放心的记录要分开核对。请保留平台原记录，先别删码或重新入库，我帮您转人工核实。'};
  if (/删除|移除|撤销|解绑|失败|报错|驳回|重新绑定|重复扫码|无法登录|入错|不一致|数量不符|已注销/.test(t)) return;
  if (trace.test(t) && /盘点/.test(t) && /实物|账实/.test(t) && /少|多|对不上|差异/.test(t) &&
      !/已完成|已盘点|已经盘|盘完|已提交|提交后|报损/.test(t))
    return {id:'R64',text:'先按同一药品、批号和单位核对，盘点的实际数量填实物清点数，不填差额。'+r.R64.collect+'只采对应实物的码，不要用其他盒的码补差。'};
  if (/^(?:老师|你好|请问|您好)?[，,]?(?:追[溯朔索]码|溯源码)(?:怎么|如何)(?:录入?|扫|采集|用|操作)(?:呢|啊)?[?？。]*$/.test(t))
    return {id:'R01',slot:'actionGoal',text:goal};
  if (trace.test(t) && /操作流程|使用流程|入库和出库怎么扫/.test(t) &&
      !/平台入驻|补采|补录|销售后|已出库|已发药|漏扫|已入库|无法|怎么退/.test(t))
    return {id:'R08',text:purchase+sale};
  if (trace.test(t) && /帮忙|代办|帮我/.test(t) && /都接收|全部接收|批量接收|一键接收/.test(t))
    return {id:'R01',slot:'purchaseGoal',text:'您想导入供应商发货单，还是核对历史追溯码的上传结果？这两种情况要分开查，先不要整批导入或重传。'};
  if (!platform.test(t)) return;
  if (/什么都看不到|什么都没有|页面空白|里面怎么是空的/.test(t) && !/发货单|销售|入库|出库|注册|审核/.test(t))
    return {id:'R01',slot:'displayTarget',text:emptyPage};
  if (/注册好了吗|审核通过了吗|入驻好了吗/.test(t))
    return {id:'R56',text:'需要在码上放心平台查看本次入驻审核状态。还在审核就等结果，不用重复提交资料。通过后再核对平台授权和云诊绑定。'};
  if (/药师帮/.test(t) && /能不能|不能通过|可以通过|能通过|能用|可以用/.test(t) && /入库/.test(t) &&
      !/已入库|已提交|重复|补齐|上传|批号|没找到|没查到|未匹配|数量|没有发货单|找不到/.test(t))
    return {id:'R33',text:'药师帮采购的货也可以按码上放心发货单入库，前提是已对接、有对应发货单，而且这笔货还没在云诊入库。'+(phone?r.R67.mobile:r.R33.import)+'同一笔只用一个入口，逐行核对批次、数量和已采明细。'};
  if (/进货和出货|进货出货|入库和出库怎么操作/.test(t) && !/已入库|已出库|漏扫|补录|验证率|不显示/.test(t))
    return {id:'R33',text:'已对接且有发货单时，'+(phone?r.R67.mobile:'电脑端'+r.R33.import)+'同一笔货只入库一次，核对本单实际采集数量。'+sale+'只在码上放心出库不会反向扣减云诊库存。'};
  if (/(?:接口|系统).{0,4}(?:连接了吗|绑定好了吗|关联了吗)|有没有绑定/.test(t) && !/销售|上传失败|已解绑|入库|出库|授权失败/.test(t))
    return {id:'R56',text:checkBinding};
  if (/没[有]?追溯码/.test(t) && /同步|上传/.test(t) && !/已售|已出库|已收费|发药|入库|销售|明细/.test(t))
    return {id:'R01',slot:'actionGoal',text:uploadSide};
}
