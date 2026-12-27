import { uploadSetting } from './confirmedRules.js';
import type { KnowledgeBaseRetriever, KnowledgeHit } from '../kb/retriever.js';

export interface Workflow {
  id: string;
  matches: (text: string) => boolean;
  title: string;
  evidence: RegExp;
  boundary: string;
  ask?: (text: string) => string | undefined;
  source?: string;
  draft?: (text:string)=>string|undefined;
  /** 可选：关联的官方教学视频/指引条目完整标题（运行时从知识库动态提取真实白名单链接） */
  videoTitle?: string;
}

const standard = '光谱云诊标准常见回复库(图文版).docx';
const supplement = '会话高频补充问题.docx';
const both = (a:RegExp,b:RegExp) => (text:string) => a.test(text) && b.test(text);
const trace = /追溯码|追索码|追朔码/;
const mobile = /手机|移动端|安卓|iphone|app端/i;
const outbound = /出库|发药|收费|零售/;
const inbound = /入库|采购|建档|批次信息|补采|补录/;
const print = /打印|打不出/;
const downloadAction = /(?:下载|安装|安装包|怎么下|怎么装|下载链接|下载网址|下载地址|安装链接|软件商店|应用商店|应用市场)/;
const downloadTarget = /(?:光谱云诊|云诊|系统|软件|客户端|软件商店|应用商店|应用市场|安装包|下载网址|下载链接|下载地址|安装链接)/;
const downloadExclude = /打印机|驱动|插件|控件|组件|报表|导出|模板|收费码|收款码|码上放心|马上放心|药师帮|医保|读卡|扫码枪|远程|todesk|向日葵|报错|失败|打不开|进不去|登不上|不信任|拦截|病毒|安全|闪退|卡顿|卸载|更新|升级|安装好|装好了|下载好|下好了|怎么登|如何登|登录方式|验证码/i;
const macTerminal = /(?:苹果电脑|macbook|mac系统|mac端|mac电脑|(?:^|[^a-z])mac(?:$|[^a-z]))/i;
const windowsTerminal = /(?:windows|电脑|电脑端|电脑版|电脑客户端|pc端?|台式机|笔记本|新电脑|换电脑)/i;
const mobileTerminal = /(?:手机|安卓|苹果手机|ios|iphone|鸿蒙|移动端|app)/i;
const anyDownloadTerminal = /(?:手机|安卓|苹果|ios|iphone|鸿蒙|移动端|app|电脑|windows|mac|macbook|pc端?|台式机|笔记本)/i;
export const expiryField=/效期|有效日期|到期日|失效日期/;
const editRequest=/敲错|修改|怎么改|如何改|哪里改|在哪改|哪儿改|调整|更改|改一下|改成|填错|输错|录错|写错|录入错|输入错/;
const simpleOperation=(text:string)=>!/[\n]|手机|移动端|平板|安卓|苹果|失败|权限|报错|异常|不能|无法|没法|不让|不了|找不到|看不到|不显示|没有|已售|已出库|发药|退货|收费|退费|处方|医保|历史|之前|同步|批量|影响|另外|同时|顺便|还能|能不能|帮我|代办/.test(text);
export const bindingCheck=(t:string)=>/码上放心|马上放心/.test(t)&&/绑定|绑好|绑上|绑没绑/.test(t)&&
  /如何确认|怎么确认|怎么确定|如何确定|怎么查|如何查|哪里查|在哪查|哪里看|在哪看|怎么知道|怎么看|如何判断|查看|如何看|怎么判断/.test(t)&&
  !/解绑|报错|失败|代办|帮我|帮忙|重新绑定|绑定流程|如何绑定|怎么绑定|怎么操作|药师帮|入库|发货单|上传|扫码|手机|异常|无法|不能/.test(t);

// 标题用于定位现有文档，正文校验用于阻止只匹配到标题时生成操作建议。
export const editTitle='供应商、入库数量、进价、生产日期或有效期入库填错了如何修改？';

function differentAmounts(pair:RegExpMatchArray|null) {
  return !!pair && pair[2]===pair[4] && Number(pair[1])!==Number(pair[3]);
}

function quantityMistake(t:string){
  if(/不是|没错|不对吗|退药|退费|出库|盘点|重复|批次|进价|有效期|拆零/.test(t))return false;
  return differentAmounts(t.match(/入库单(?:上|的)?数量(?:录|写|填|输)成了?(\d{1,6})(盒|瓶|支|袋|包)[，,。]?(?:其实|实际|应该)(?:只有|是|为)?(\d{1,6})(盒|瓶|支|袋|包)/));
}

// 只比较同单位的系统数量和实物数量，原单录错和退费未回库需分别处理。
function stockMismatch(t:string) {
  if(/入库|发药|收费|退|损耗|报损|追溯|录错|填错|批次|出库|补货|在途|预留|冻结|未同步|没同步|不算|不是|怀疑/.test(t))return false;
  return differentAmounts(t.match(/(?:系统|库存)(?:系统|库存|上|里|显示|是|有|为){0,5}(\d{1,6})(盒|瓶|支|袋|包)[，,。]?(?:实际|实物|清点|货架上?|架子上|店里)(?:清点|只有|还有|有|是|剩下|只剩|为|数了){0,3}(\d{1,6})(盒|瓶|支|袋|包)/));
}

export function stockEdit(issue:string){
 const q=issue.replace(/\s/g,'');
 const editing=quantityMistake(q)||editRequest.test(q)||/改错|改正|纠正|能改|想改|弄错|有误|不对|错误|改[一]?下|改哪里|改吗|改不了|搞错|打错|记错|填反/.test(q);
 if(!editing)return;
 const stock=/入库|采购单/.test(q);
 const field=expiryField.test(q)||/生产日期|进价|进货价|采购价|入库数量|进货数量|采购数量/.test(q);
 if(!stock&&(!field||/账号|账户|会员|证书|许可证|合同|套餐|系统|服务期|软件|授权/.test(q)))return;
 if(/拆零|最小包装|盘点|档案|零售价|售价|预警|权限|隐藏/.test(q))return;
 if(/撤销|退货|重复入库|冲销|删除|作废/.test(q))return 'unsupported';
 return field||/供应商|供货商|数量|入库单/.test(q)?'edit':'unsupported';
}

export function freshStock(t:string) {
  if(stockEdit(t)||/新货.{0,8}送来/.test(t)&&/录错|错了|写错|填错|退货|未到|还没|重复|不是|并非|没送/.test(t))return false;
  return /新到货|新进货|刚到货|刚到了一批|刚进货|新货(?:今天|昨天)?刚?送来|店内增货|补货|又进了|又来货|新到的货|刚进的货|进了一批|来货了|新来了一批|又到了一批/.test(t)
    && /入库|库存|盘点|增加|数量|加到库|加到系统|怎么录|怎么加|怎么入/.test(t)
    && !/并非刚到|不是刚到|不是.{0,5}(进货|入库|补货|到货|增货)|没有.{0,3}(进货|到货|补货)|没进货|没到货|还没到|取消补货/.test(t);
}

export const stockReply = '老师您好，店里新到货的话，请到【采购入库】录入这批货的数量哦。即使系统里已有药品档案，新到的货也要办理采购入库来记录库存~';

export function confirmedStockQuestion(text:string) {
  const t=text.replace(/\s/g,'');
  return freshStock(t) && t.length<=90 && !/退货|医保|追溯|扫码|上传|同步|报错|失败|无法|不能|已入库|已经入库|入库了|做过入库|盘点过|盘点了|不对|不一致|重复|撤销|权限|手机版?|平板|供应商|批次|有效期|导入|拍照|拍单|建档|价格|进价|没增加|没有增加|不增加|没变化|找不到|不显示|另外|顺便|还有个|怎么办理退/.test(t);
}

export const printerFaultReply='老师您好，看情况像是打印机设备本身的故障，建议您直接联系打印机厂家的售后，让他们帮您检查一下打印机哦~';

// 硬件故障需要明确指向打印设备。软件页面、连接问题和否定表达不按设备损坏处理。
export function printerFault(text:string){
  const q=text.replace(/\s/g,'');
  if(!/打印机/.test(q)||/不是|没坏|没有坏|并非|打印机是好的|修好了|换了|换新|坏了没|坏了吗|能正常开机|能正常打印|可以正常打印|能开机了|其他软件|别的软件|别的设备|只有|是不是|会不会|怀疑|可能|设置|预览|模板|纸张|驱动|蓝牙|连接|连不上|打印机坏了?吗|另外|顺便|还有个/.test(q))return false;
  return /打印机(?:完全|本身|硬件|设备|机器|电源|彻底|真的|已经|又|突然|也|都|，|。|,)*(?:坏(?:[了掉啦]|$)|故障了|出故障|损坏|无法开机|开不了机|不能开机|开不起来|不通电|通不了电|按电源键没反应)/.test(q);
}

export const printerHardware:Workflow={
  id:'打印机硬件故障',matches:printerFault,
  title:'[打印] 安装打印机',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
  evidence:/打印机商家.*硬件连接/,
  boundary:'明确损坏或无法开机时建议联系打印机厂家售后。可正常打印、仅云诊异常时核对系统设置。'
};

export const workflows: Workflow[] = [
  printerHardware,
  {
    id:'部分退费',matches:t=>/收费|退费/.test(t)&&/部分退|退一部分|只退一部分/.test(t)&&!/不能|不了|失败|报错|无法/.test(t)&&!/采购退货/.test(t),
    title:'[收费] 怎么部分退费退药',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/勾选.*数量/,
    boundary:'只解释选择退费项目和数量，不要建议补齐费用或整单退费，不承诺到账。',
    draft:t=>!/已发药|医保|实际到账|微信|已执行/.test(t)?'老师您好，可以部分退费的哦~ 在退费时勾选要退的项目，填好需要退的数量就可以，不需要整单退。':undefined,
    videoTitle:'[教学视频] 收费功能教学视频',
  },
  {
    id:'处方模板设置',matches:t=>/处方模板/.test(t)&&/设置|新建|创建|保存/.test(t)&&!/报错|失败|删除|打印/.test(t),
    title:'如何设置处方模板？已开处方和未开处方分别如何保存模板？',evidence:/管理页面.*问诊设置.*新建/,
    boundary:'仅解释软件模板入口，个人与通用模板不可混淆。',
    draft:t=>!/已开|共用|个人|通用|分享|权限/.test(t)?'老师您好，在管理页面的问诊设置里，选择对应的模板去新建。':undefined,
    videoTitle:'[教学视频] 如何配置处方模板？',
  },
  {
    id:'新到货入库',matches:freshStock,
    title:'手动入库如何操作？可以录入哪些信息？',evidence:/采购入库.*完成入库/,
    draft:t=>confirmedStockQuestion(t)?stockReply:undefined,
    boundary:'客户补货是新增采购，已有档案也要按采购入库记录新到货。只说明采购入库的做法。',
    videoTitle:'[教学视频] 药品手动入库。',
  },
  {
    id:'药师帮订单入库',
    matches:t=>/药师帮/.test(t)&&/入库|导入库存|导入订单/.test(t)&&/如何|怎么|一键|在哪|未匹配|没有匹配/.test(t)&&
      !/码上放心|马上放心|追溯|报错|失败|无法|不了|找不到|没入库|未入库|退货|解绑|手机|异常|不显示|对不上/.test(t)&&!freshStock(t),
    title:'药师帮订单一键入库如何绑定和操作？绑定规则是什么？',
    evidence:/采购页面.*立即绑定.*同步.*订单.*入库/,
    boundary:'只介绍光谱云诊内的药师帮采购订单入库，不与码上放心发货单导入混用。',
    draft:t=>/未匹配|没有匹配|怎么匹配|如何匹配/.test(t)
      ?'入库前，先确认订单商品和库存资料的匹配关系。未匹配的商品可以点击药品框，搜索并选择对应的库存资料，或新建资料进行匹配。'
      :'在采购页面点击“立即绑定”完成药师帮绑定。已绑定的话，等采购订单同步后，找到对应订单，点击“入库”。',
  },
  {
    id:'采购入库纠错', matches:t=>stockEdit(t)==='edit',
    ask:t=>!/入库|采购单/.test(t)?'老师您好，想确认一下是采购入库单上的信息录错了，还是要修改药品档案呢？':undefined,
    draft:t=>{
      if(t==='采购入库单进价填错了怎么修改')
        return '老师您好，请在【采购入库】打开对应的采购入库单。如果右侧有“修改”按钮，点击后核对并修改进价，再保存。';
      // “之前有一张”仅描述原单，仍保留已售、权限、审核等限制条件。
      t=t.replace(/^之前有(?:一张|个|一笔)(?=采购入库单)/,'');
      if(!simpleOperation(t)||!(editRequest.test(t)||quantityMistake(t))||/零售|销售价|过期|批量|批号|删除|作废|有效期预警|供应商|生产日期|进价|入库前|未入库|保质期|锁定|审核|灰色|不允许/.test(t))return;
      if(quantityMistake(t)||/采购入库单(?:上|里|的|把|将)*(?:药品|入库)?数量(?:填错|写错|录错|输错)/.test(t)&&!/效期/.test(t))
        return '老师您好，请在【采购入库】打开对应的采购入库单。如果右侧有“修改”按钮，点击后核对并修改入库数量，再保存就可以啦~';
      if(expiryField.test(t)&&!/数量/.test(t))
        return '老师您好，请进入【采购入库】打开对应的采购入库单，将鼠标移到右侧看到“修改”按钮后点击，核对并修改有效期再保存就可以啦~';
    },
    title:editTitle, evidence:/采购入库单.*修改.*保存/,
    boundary:'仅针对已找到对应采购入库单的情况。未显示修改按钮时不能承诺可改，也不要建议盘点或删除档案。',
    videoTitle:'[操作小视频] 进价、数量等信息录错了该如何修改？',
  },
  {
    id:'已接诊记录删除',matches:t=>/已.{0,2}接诊|接诊记录/.test(t)&&/删|删除/.test(t)&&!/收费|退费|报错|失败/.test(t),
    title:'[问诊] 接诊记录可以删除吗？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/不能删除.*处方/,
    boundary:'说明已接诊记录不可直接删除，可删除处方内药品或候诊状态退号，不得承诺后台代删。',
  },
  {
    id:'诊疗项目打印',matches:t=>/诊疗项目/.test(t)&&/打印|处方/.test(t)&&!/设置|模板|纸张/.test(t),
    title:'[打印] 处方单打印不了诊疗项目怎么办？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/不属于处方[\s\S]*收费单/,
    boundary:'说明处方笺/普通处方不打印诊疗项目，如需打印诊疗项目可打印检验检查单、治疗理疗单、病历或收费单。',
  },
  {
    id:'账实不符盘点',matches:t=>!freshStock(t)&&(stockMismatch(t)||/库存/.test(t)&&/(?:对不上|账实不符|一直不对|库存不对的?怎么(?:修改|调整)|实际数量不一致)/.test(t))&&!/退费|退药|发药|追溯码|报损|撤销/.test(t),
    title:'请说明临时盘点的操作方法和适用场景。',evidence:/采购入库记录/,
    draft:t=>!/首次|录入|录进去|导入|补货|退|报错|入库了|失败/.test(t)?'已有库存和实际数量不一致时，先核对药品是否有采购入库记录。有采购入库记录且药品种类不多时，可以用临时盘点核对实际数量。':undefined,
    boundary:'明确区分新到货入库与已有库存账实不符盘点；首次建库或新到货需先采购入库，已有库存差异可通过盘点核对调整，不得把盘点当作退药或撤销手段。',
  },
  {
    id:'临时盘点',matches:t=>!freshStock(t) && /临时盘点|少量.{0,6}盘点/.test(t),
    title:'请说明临时盘点的操作方法和适用场景。',evidence:/采购入库记录/,
    boundary:'先核对采购入库记录。不能把盘点当作报损撤销或退药的替代操作。',
  },
  {
    id:'全量盘点',matches:t=>!freshStock(t) && /全量盘点|盘点表|批量盘点/.test(t),
    title:'请说明全量盘点的操作方法和适用场景。盘点表如何填写？',evidence:/实际包装数量.*实际拆零数量/,
    draft:t=>/导出|下载/.test(t)&&!/失败|报错|找不到|无法/.test(t)?'在全量盘点中勾选盘点范围并确认，点击下载模板，选择按药品或按批次下载盘点表。':undefined,
    boundary:'区分实际包装数量和拆零数量，不代客户推断数量。',
    videoTitle:'[教学视频] 如何进行全量盘点？',
  },
  {
    id:'报损出库',matches:t=>/报损/.test(t) && /怎么报损|如何报损|报损怎么|新增报损|近效期|报损操作|报损步骤|哪里报损|在哪.{0,4}报损/.test(t) && !/依旧|失败|不对|异常|追溯码/.test(t),
    title:'近效期商品应如何处理？请描述报损出库的操作步骤。',evidence:/新增报损/,
    boundary:'只解释报损出库，不推断撤销方式。',
  },
  {
    id:'收费与药房',matches:t=>(/零售/.test(t) && /退费/.test(t) && !/部分退|重新收费|退一部分/.test(t)) || /退药/.test(t) && /退费|怎么退药|如何退药|退药流程|库存|药房退药/.test(t) || both(/退费|钱.*退|退了钱|退了款/,/库存|数量|没回来|发药|已执行/)(t),
    title:'退费退药有哪两种方式？请分别描述操作步骤。',evidence:/退费同时进行退药.*药房.*撤销执行/,
    ask:t=>/库存|数量|没回来/.test(t) && !/退药|药房|只.{0,4}退.{0,2}费|只退了钱/.test(t)
      ? '您当时只在收费页面退了费，还是也在药房操作了退药？':undefined,
    draft:t=>t==='已在药房完成退药但还未退费，怎么操作退费'
      ?'老师您好，如果药房已确认退药、原单还没有退费，可以回到收费页面，核对原收费单后点击“退费”。有已执行的诊疗项目时，不能直接退费，需要先核实执行状态。'
      :/零售/.test(t) && !/已退|已执行|到账|医保|失败|报错|不能|无法/.test(t)
      ?'如果已经发药，请先确认是否勾选了退费同时进行退药。若未勾选，先在药房点击退药，勾选需要退药的项目并确定，再到收费页面退费。已执行的诊疗项目需先撤销执行。':undefined,
    boundary:'核对已发药、退药、同时退药设置及项目执行状态。不得建议重复退费，不得认定库存已恢复或推断变动时点。',
    videoTitle:'[教学视频] 收费功能教学视频',
  },
  {
    id:'重新收费',matches:t=>both(/退费/,/重新收费|重收/)(t) && !/操作不了|失败|报错|异常/.test(t),
    title:'退费后如何重新收费？',evidence:/右下角.*重新收费/,
    boundary:'只适用于已退费单据，不推断其他单据可重新收费。',
    draft:t=>/退费后|已经退费|已退费|退完费|退费成功/.test(t)&&!/不能|无法|不见|不显示|点不了|报错|失败|医保|部分|退药|到账|库存|议价|权限|退货|没退|未退|已经点|没有|能否|撤销/.test(t)
      ?'老师您好，在收费页面右下角点击“重新收费”就可以了。':undefined,
    videoTitle:'[教学视频] 收费功能教学视频',
  },
  {
    id:'入库追溯码',matches:t=>both(trace,inbound)(t) && !/没问题|符合|优先出|批次不对|出库|结算/.test(t),
    title:'如何采集药品入库追溯码？建档里的追溯码标识码有什么区别？',evidence:/批次信息[\s\S]*标识码/,
    draft:t=>/忘|漏|补录|补采|没有录/.test(t)&&!/码上放心|同步|上传|已售|出库|手机|报错|失败/.test(t)?'已经入库的药品，可以进入【库存】的【库存信息】，点击对应药品，在【批次信息】的【追溯码】里补充采集。':undefined,
    boundary:'区分建档标识码与批次采集。不能把电脑路径直接用于手机端。',
    videoTitle:'[教学视频] 如何采集追溯码',
  },
  {
    id:'手机出库追溯码',matches:t=>trace.test(t)&&mobile.test(t)&&outbound.test(t),
    title:'手机系统上怎么出库扫追溯码',source:supplement,evidence:/收费单.*追溯码/,
    boundary:'限定手机端收费单入口，不补充资料未列出的按钮或电脑路径。',
  },
  {
    id:'零售扫码',matches:t=>trace.test(t)&&!mobile.test(t)&&outbound.test(t),
    title:'如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？',evidence:/标识码.*零售收费/,
    ask:t=>!/电脑|客户端|网页|零售|不存在|标识码|还要.*扫|再扫|需要.*扫|二次/.test(t)?'您是在手机端还是电脑端操作出库扫码？':undefined,
    draft:t=>/还要.*扫|再扫|需要.*扫/.test(t)&&!/报错|失败|不存在|手机|码上放心/.test(t)
      ?'需要的。采购入库采集与零售收费出库属于不同环节，出库结算时仍需在零售收费页面扫描追溯码。':/零售/.test(t)&&!/报错|失败|不存在|异常|无法|不能|不出/.test(t)?'在采购入库或库存信息的批次信息里采集好追溯码后，可以在零售收费页面扫描追溯码出库。':undefined,
    boundary:'区分采购入库采集与零售收费出库扫码两个环节，出库结算时仍需扫码；未核对档案不能断言错绑。',
  },
  {
    id:'码上放心发货单',matches:t=>(both(/码上放心|马上放心/,/发货单|采购记录|导入/)(t)&&/找不到|看不到|没有|不显示|没找到|查不到|缺少/.test(t))
      || (both(/药师帮/,/码上放心|马上放心/)(t)&&/入库/.test(t)&&/不能|无法|找不到|没有|不了/.test(t)),
    title:'为什么在码上放心入库发货单导入找不到需要入库的药品？',source:supplement,evidence:/供应商.*上传/,
    draft:t=>!/已上传|已经上传|报错|失败/.test(t)?'请先和供应商核对这批药品的发货单是否已在码上放心维护并上传。供应商上传后，才能通过发货单导入带出对应的药品。':undefined,
    boundary:'说明在药师帮等平台采购也需核对供应商是否已在码上放心维护上传单据，维护后才会自动带出；不能断言供应商一定未上传，也不要当作云诊登录问题。',
  },
  {
    id:'处方医嘱打印',matches:both(print,/医嘱/),
    title:'处方里写了医嘱，打印出来的处方不显示医嘱怎么办？',evidence:/打印设置.*医嘱.*保存/,
    draft:t=>/^处方(?:里写了)?医嘱怎么打印[？?]?$/.test(t)
      ?'老师您好，如果已录入医嘱，请进入【管理】里的【打印设置】，在处方打印配置里勾选“医嘱”并保存。':undefined,
    boundary:'仅解释已录入医嘱的打印显示设置，不能生成医嘱。',
    videoTitle:'[教学视频] 如何打印处方笺等资料',
  },
  {
    draft:t=>!/失败|报错|无法选择|权限|已选择/.test(t)?'处方笺上的审核、调配人员签名，需要先在药房菜单里选择对应人员，之后才能打印出来。':undefined,
    id:'处方签名打印',matches:both(print,/审核人|调配人|审核签名|调配签名/),
    title:'如何打印处方笺、病历等资料？打印前需要做什么设置？',evidence:/药房.*对应人员/,
    boundary:'区分审核、调配人员与医生签名。不能推断医生签名设置。',
    videoTitle:'[教学视频] 如何打印处方笺等资料',
  },
  {
    id:'收费打印纸张',matches:t=>print.test(t)&&/收费单|小票/.test(t)&&/纸张|纸型|尺寸|大小|默认打印机/.test(t)&&!/偏了|驱动|连接|哪里买|卡纸/.test(t),
    title:'如何打印收费单等资料？打印前需要做什么设置？',evidence:/打印机.*纸张规格/,
    boundary:'核对打印机、纸张规格，不能推断设备故障或驱动问题。',
  },
  {
    id:'医保对码提醒',matches:t=>/医保|对码/.test(t)&&/不合规/.test(t),
    title:'库存信息医保对码时提示“不合规提醒”怎么办？',evidence:/规格.*厂家/,
    boundary:'只解释软件提示和核对字段，不替客户选择编码或保证医保审核通过。',
  },
  {
    id:'医保对码入口',matches:t=>/医保对码|医保怎么对码/.test(t)&&/流程|怎么|如何|在哪|步骤|入口|操作/.test(t)&&!/不合规|不符合/.test(t),
    title:'医保对码的操作流程',source:supplement,evidence:/规格.*两定/,
    draft:t=>/^医保对码(?:在哪|在哪里|怎么操作|怎么对|的操作流程)[？?]?$/.test(t)
      ?'老师您好，请点击医保对码的名称输入框选择档案，按药品规格或两定信息核对医保码，也可以从两定查询后手动输入。':undefined,
    boundary:'仅解释对码入口，具体编码由客户按规格和两定信息核实。',
    videoTitle:'医保对码的操作流程',
  },
  {
    id:'GSP验收',matches:t=>/验收记录|gsp.*验收/i.test(t),
    title:'GSP验收记录是如何产生的？手机端入库是否会产生验收记录？',evidence:/电脑端.*手机端.*不会/,
    ask:t=>/没有|不出|没生成|找不到|看不到|不显示|没看到|没出|没产生/.test(t)
      && !/(电脑|客户端|网页|手机|移动端|安卓|app|iphone)(端|上|里|操作|完成|做|的|采购|进行|了|用|从|是){0,7}(入库|入的库)|入库.{0,5}(用|是|在)(电脑|手机)|^(电脑|手机)(端)?(上|做的|操作的)?[。！!]?$/i.test(t)
      ?'这笔采购入库是用电脑完成的，还是用手机完成的？':undefined,
    boundary:'按实际完成采购入库的终端判断，不能把当前查看记录的终端当作入库终端。',
  },
  {
    id:'Mac登录',matches:t=>macTerminal.test(t)&&!/mac地址/i.test(t)&&/(?:安装|下载|安装包|怎么下|怎么装|下载链接|下载网址|下载地址|安装链接|软件商店|应用商店|应用市场|使用|登录|客户端|怎么用)/.test(t)&&!/报错|失败|打不开|登不上/.test(t),
    title:'苹果Mac系统如何使用光谱云诊？',evidence:/谷歌浏览器.*guangpuyun/,
    boundary:'仅限苹果电脑：说明苹果 Mac 电脑无需下载客户端，直接通过谷歌浏览器访问官网 zs.guangpuyun.cn 使用即可，不要给出苹果手机或 Windows 安装说明。',
  },
  {
    id:'进价权限',matches:both(/进价|成本价/,/权限|隐藏|不显示|不可见|不让.*看|看不到|管理员/),
    title:'问诊页面的药品说明书怎么设置不显示进价？',evidence:/数据权限.*管理员/,
    boundary:'只说明权限核对方式，不能假定当前用户是管理员或协助绕过权限。',
    videoTitle:'[操作小视频] 如何在库存页隐藏进价等信息？',
  },
  {
    id:'重复入库退货',matches:t=>!/(?:不是|并非|没有|避免|防止).{0,6}(?:重复入库|入库重复|入了两次|录了两次|做了两次)/.test(t)&&(/重复入库|入库重复|(?:采购|入库单|入库).{0,6}(?:入了|做了|录了|操作了)两(?:次|遍)/.test(t)||(/采购退货/.test(t)&&/怎么|如何|咋|操作|步骤|流程/.test(t)))&&!/报错|失败|无法/.test(t),
    title:'采购入库时同一个药品重复入库如何处理？',evidence:/采购入库[\s\S]*退货/,
    boundary:'说明在采购入库页面找到对应入库单右下角操作退货，不建议直接删除档案或用盘点代替退货。',
    draft:t=>/重复入库|入库重复|两次|两遍/.test(t)&&!/分两次|两笔|两张不同|不同批|取消退货|撤销退货|已售|已卖|卖了|销售|发药|已出库|退过|退了|退不了|没法|没有|权限|已用|已拆|不能|找不到|不显示|看不到|审核|已锁|单据状态|追溯码|放心|药师帮|手机|同步|扫码|是不是|会不会|能不能重复|能重复|如何判断|怎么查重|预防|防止|提示|会怎样|重复入库吗/.test(t)
      ?'老师您好，如果同一笔采购确实入库了两次，请到【采购入库】搜索对应药品，核对后打开多入的那张单，在右下角选择【退货】。':undefined,
  },
  {
    id:'最小包装数量修改',matches:t=>/最小包装|拆零比例/.test(t)&&/错|修改|改|调整/.test(t)&&!/报错|失败|无法/.test(t),
    title:'最小包装数量填错了如何修改？有过拆零记录的药品如何修改？',evidence:/库存数量变为0[\s\S]*删除档案/,
    boundary:'说明已售卖出库需先将库存归零再删除档案重新入库，有过拆零记录需按专项说明谨慎处理，不承诺直接改数值。',
    videoTitle:'[操作小视频] 有过拆零记录的药品如何修改最小包装数量？',
  },
  {
    id:'药品类型修改',matches:t=>/药品类型/.test(t)&&/错|修改|改|调整/.test(t)&&!/报错|失败|无法/.test(t),
    title:'药品类型选错了如何修改？请区分不同情况说明。',evidence:/删除档案[\s\S]*重新建档/,
    boundary:'按是否已入库有库存与仅建档两种情况说明，不得直接承诺在原档案上修改类型。',
  },
  {
    id:'开处方搜不到药',matches:t=>/(?:开处方|问诊|开药).{0,10}(?:搜不到|找不到|查不到).{0,6}药|(?:搜不到|找不到|查不到).{0,6}药.{0,10}(?:处方|问诊)|(?:已|昨日)入库.{0,10}处方.{0,6}(?:搜不到|找不到)/.test(t)&&!/医保|码上放心|发货单/.test(t),
    title:'药品已经入库了，但问诊开处方时搜不到该药品（收费页面却能搜到）怎么回事？',evidence:/药品类型[\s\S]*成药处方/,
    boundary:'引导核对库存信息中的药品类型与所开处方类型是否一致，不代替客户判断具体药品分类。',
  },
  {
    id:'码上放心自动上传',matches:t=>/码上放心|马上放心/.test(t)&&/自动上传|自动同步|自动对接|不用.*操作|需要.*手动|怎么上传.*追溯码|追溯码.*上传/.test(t)&&!/失败|报错|还是0|没同步|未同步/.test(t),
    title:'[追溯码] 怎么上传追溯码到码上放心',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/入驻绑定[\s\S]*自动同步上传/,
    boundary:uploadSetting + '分别核对对应业务是否实际采码，不得承诺未绑定或历史漏采数据会自动补传。',
  },
  {
    id:'码上放心一键入库',matches:t=>/码上放心|马上放心/.test(t)&&/一键入库|怎么.*入库|如何.*入库|入库.{0,4}(?:报错|失败|不了)/.test(t)&&!/找不到|看不到|没有|不显示|药师帮/.test(t),
    title:'[库存] 码上放心一键入库怎么用？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/码上放心入库[\s\S]*发货单导入/,
    boundary:'说明需先绑定码上放心平台，在采购入库的码上放心入库中点击发货单导入；未找到单据或报错时核对绑定与供应商维护情况。',
    videoTitle:'[教学视频] 码上放心一键入库',
  },
  {
    draft:t=>!/格式|偏移|设置|已经|不出/.test(t)?'打印医疗收费票据需要专门的票据纸和针式打印机，普通激光打印机无法打印。':undefined,
    id:'医疗收费票据打印',matches:t=>/医疗(?:收费)?票据/.test(t)&&/打印|没有|怎么|打印机/.test(t)&&!/报错|失败/.test(t),
    title:'[打印] 打印医疗收费票据',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/针式打印机/,
    boundary:'说明打印医疗收费票据需配合票据纸与针式打印机，不推荐具体硬件品牌或代购设备。',
  },
  {
    id:'多台电脑同时登录',matches:t=>/多台电脑|几台电脑|两台电脑|同时登|一起登/.test(t)&&!/报错|失败|登不上|打不开/.test(t),
    title:'[客户端] 同一个账号能同时登录多台电脑吗？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/多台电脑[\s\S]*同时登录/,
    boundary:'说明同一账号支持多台电脑同时登录及通用版账号配额说明，不承诺合同外免费增号。',
  },
  {
    id:'解绑药师帮',matches:t=>/药师帮/.test(t)&&/解绑|取消绑定|解除绑定/.test(t)&&!/报错|失败|掌店易/.test(t),
    title:'[采购] 光谱云诊解绑药师帮账号',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/药师帮APP[\s\S]*账号绑定/,
    boundary:'说明需在药师帮 APP 内解除光谱云诊绑定，不索取客户药师帮账号密码。',
  },
  {
    id:'数据迁移导入',matches:t=>(/数据迁移|旧系统.{0,10}导|老系统.{0,10}导|excel.{0,10}导入.{0,6}库存/i.test(t))&&!/报错|失败/.test(t),
    title:'[库存] 数据迁移',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/Excel[\s\S]*导入/,
    boundary:'说明可将旧系统数据或完整库存整理为 Excel 表格后协助导入，不承诺直连其他厂商数据库自动同步。',
    videoTitle:'[教学视频] Excel入库+药师帮采购一键入库',
  },
  {
    id:'合并患者档案',matches:t=>/合并患者|患者.{0,6}合并|多个档案.{0,6}合并/.test(t)&&!/报错|失败/.test(t),
    title:'[患者] 合并患者',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/患者管理[\s\S]*合并/,
    boundary:'说明可在患者管理中使用合并患者功能，原有就诊记录会保留，不得承诺代删患者病历。',
  },
  {
    id:'收费后库存未变化',matches:t=>/收费/.test(t)&&/库存.{0,8}(没变|没有变|没减少|未减少|没扣|没变化)/.test(t)&&!/退费|退药/.test(t),
    title:'完成收费之后，库存页面的库存总量没有变化是怎么回事？',evidence:/发药记录[\s\S]*变动记录/,
    draft:t=>/^(?:完成)?收费(?:之后|后)(?:库存|库存总量)(?:没变化|没有变化|没变|没减少|未减少|没扣)(?:了|是怎么回事|怎么回事|怎么办)?[。？?]*$/.test(t)
      ?'老师您好，请先在【药房】核对这笔收费对应的发药记录。若已经发药，请到【库存】的【库存信息】中打开对应药品，在【变动记录】里核对出库明细。':undefined,
    boundary:'引导先核对药房发药记录，再在库存信息变动记录查看出入库明细，不断言系统漏扣库存。',
  },
  {
    id:'药房分次发药',matches:t=>/分次发药|分批发药|分开.*发药/.test(t)&&!/报错|失败/.test(t),
    title:'[药房] 药房菜单分次发药',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/分次发药[\s\S]*单个药品/,
    boundary:'说明同一处方支持分次发药，成药可按单个药品发、中药可按处方分批发。',
  },
  {
    id:'出库先进先出原则',matches:t=>/出库原则|先进先出|优先出库|出库.{0,6}顺序/.test(t)&&!/报错|失败/.test(t),
    title:'系统的出库原则是什么？请分情况说明优先级。',evidence:/快过期[\s\S]*先进先出/,
    boundary:'按近效期优先、同效期或无效期按先进先出、录追溯码优先出对应批次三条顺序说明。',
  },
  {
    id:'扫码提示不存在',matches:t=>/(?:条形码|追溯码).{0,8}(?:不存在|未绑定)/.test(t)&&!/零售收费/.test(t),
    title:'零售收费时扫条形码或追溯码提示“条形码或追溯码不存在”怎么办？',evidence:/库存信息[\s\S]*标识码/,
    boundary:'引导进入库存信息核对药品档案的条形码或追溯码标识码（前 7 位），不得断言商品未建档。',
  },
  {
    id:'手机端下载安装',matches:t=>mobileTerminal.test(t)&&downloadAction.test(t)&&!downloadExclude.test(t)&&!macTerminal.test(t),
    title:'手机端如何下载和使用光谱云诊？',evidence:/App Store[\s\S]*安卓/,
    boundary:'说明苹果手机直接在 App Store 搜索“光谱云诊”下载安装、安卓手机通过官方安卓下载二维码扫码安装，禁止编造外部链接，不要因客户问及软件商店或网址而拒答或转人工。',
    videoTitle:'[操作小视频] 安卓如何安装光谱云诊APP?',
  },
  {
    id:'补录历史处方',matches:t=>/接诊(?:时间|日期)/.test(t)&&/修改|更改|能改|可以改|怎么改/.test(t)&&!/统计|收费|挂号|导出|权限|病历/.test(t)||
      /补录|补登|补写/.test(t)&&/以前|之前|前几天|过去|昨天|历史/.test(t)&&/处方/.test(t)&&!/退费|打印|病历|模板|导出/.test(t),
    title:'接诊时间是否可以修改？能否补录之前的处方记录？',evidence:/实时生成.*无法修改.*补录.*不可以/,
    boundary:'只说明系统接诊时间与历史处方补录的限制，不外推至已有病历的补充编辑。',
    draft:t=>/处方/.test(t)?'老师您好，接诊时间由系统实时生成，不能手动修改，也不能补录之前的处方记录。':'老师您好，接诊时间由系统实时生成，不能手动修改。',
  },
  {
    id:'零售选择接诊人',matches:t=>/零售/.test(t)&&/接诊人/.test(t)&&/怎么选|如何选|勾选|在哪选|哪里选/.test(t)&&
      !/固定|默认|权限|更改|修改|不显示|找不到|没有|统计|业绩|挂号|问诊/.test(t),
    title:'[统计] 医生业绩统计为什么显示未统计？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
    evidence:/零售收费.*选.*接诊人/,boundary:'只能说明零售收费时选择接诊人，不推断默认设置、按钮位置和权限。',
    draft:()=> '老师您好，请在零售收费时选择本次的接诊人。若页面上没有显示接诊人选项，麻烦告诉我您用的是手机还是电脑。',
  },
  {
    id:'收费扫码识别药品',matches:t=>/收费|零售/.test(t)&&/扫码|扫条形码|扫条码|扫追溯码/.test(t)&&
      /识别不出|识别不了|不识别|扫不出|扫不到/.test(t)&&!/提示|不存在|未绑定|库存不足|退费|故障|扫码枪|入库/.test(t),
    title:'[库存] 收费时扫追溯码、条形码识别不出药品？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
    evidence:/追溯码标识码.*条形码.*输入药品名称/,boundary:'仅适用于扫码识别失败，可核对药品资料或尝试输入名称，不认定客户未维护条码。',
    draft:()=> '老师您好，您可以先输入药品名称查找。扫码识别需要药品资料里维护了对应的条形码或追溯码标识码，麻烦核对一下。',
  },
  {
    id:'有库存提示库存不足',matches:t=>/库存不足/.test(t)&&/(?:明明有|有库存|库存.{0,6}有)/.test(t),
    title:'收费时提示“库存不足”，但库存信息里明明有这个药的库存，怎么回事？',evidence:/规格[\s\S]*生产厂家/,
    boundary:'引导核对所开药品与有库存档案的规格和生产厂家是否一致，不代替客户修改处方。',
    draft:t=>/收费/.test(t)&&!/报错|失败|已经核对|一样|相同|一致|退费|批次|锁定/.test(t)?
      '老师您好，请核对收费时选中的药品与库存中有货的药品，看看规格和生产厂家是否一致。如果不同，系统会按两个药品档案区分。':undefined,
  },
  {
    id:'码上放心绑定核对',matches:bindingCheck,
    title:'客户需要对接码上放心，请详细说明完整的对接流程和后续使用方式。',
    evidence:/绑定完成之后[\s\S]*库存-采购入库-码上放心入库[\s\S]*发货单导入[\s\S]*供应商/,
    boundary:'仅指导自查绑定后的功能。不能从能否拉取发货单推断账号绑定状态，缺单也可能与供应商维护有关。',
    draft:t=>simpleOperation(t)?'绑定后可在【库存】→【采购入库】→【码上放心入库】点击【发货单导入】，查看供应商维护的采购记录。没有记录也可能是供应商尚未维护单据，不能仅凭这一点判断绑定是否成功。':undefined,
  },
  {
    id:'码上放心对接流程',matches:t=>/码上放心|马上放心/.test(t)&&/(?:对接流程|怎么对接|如何对接|怎么绑定|如何绑定|入驻流程|怎么入驻|绑定.{0,4}(?:失败|报错))/.test(t)&&!/处理完|处理好|进度/.test(t),
    title:'客户需要对接码上放心，请详细说明完整的对接流程和后续使用方式。',evidence:/入驻码上放心[\s\S]*API/,
    boundary:'说明先入驻码上放心、审核后绑定 API 再在云诊绑定的完整顺序，绑定报错时核对 API 配置，不承诺代办第三方审核。',
    videoTitle:'[管理] 码上放心平台绑定',
  },
  {
    id:'部分收费后整单议价',matches:t=>/部分.{0,4}收费|收了部分/.test(t)&&/议价/.test(t)&&!/报错|失败/.test(t),
    title:'[收费] 收取了部分费用整单议价',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/全部收费[\s\S]*重新收费/,
    boundary:'说明需先全部收费、退费后再点击重新收费即可整单议价，不跳过退费重收步骤。',
    videoTitle:'[操作小视频] 收费单整单议价',
  },
  {
    id:'邀请成员管理',matches:t=>/(?:邀请|添加|新增).{0,4}(?:成员|员工|医生账号|子账号)/.test(t)&&!/报错|失败|超过|超5个/.test(t),
    title:'[教学视频] 如何邀请成员并进行管理？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/weixin\.qq\.com\/sph\/AmpP0UlYm/,
    boundary:'说明邀请成员管理的操作指引并附带官方视频，不承诺免费增加超额账号。',
    videoTitle:'[教学视频] 如何邀请成员并进行管理？',
  },
  {
    id:'预约挂号设置',matches:t=>/预约挂号/.test(t)&&/设置|怎么|如何|开启|教程/.test(t)&&!/报错|失败|公众号/.test(t),
    title:'[教学视频] 如何设置预约挂号',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/weixin\.qq\.com\/sph\/AmZlp6Kt0/,
    boundary:'说明预约挂号设置指引并附带官方视频，不承诺关联公众号等未上线功能。',
    videoTitle:'[教学视频] 如何设置预约挂号',
  },
  {
    id:'拍单入库教程',matches:t=>/(?:拍单|拍照).{0,4}入库/.test(t)&&/怎么|如何|操作|教程|步骤/.test(t)&&!/识别不了|识别失败|不识别|识别不出|不清楚|模糊|报错|失败/.test(t),
    title:'[教学视频] 如何拍单入库',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/weixin\.qq\.com\/sph\/Ab39yiOC9/,
    boundary:'仅适用于询问拍单入库操作方法的场景，识别异常或故障须交人工排查。',
    videoTitle:'[教学视频] 如何拍单入库',
  },
  {
    id:'次卡使用指南',matches:t=>/次卡/.test(t)&&/怎么|如何|开通|使用|设置|操作|教程/.test(t)&&!/报错|失败|退/.test(t),
    title:'[营销] 次卡怎么开通使用？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/卡项管理[\s\S]*抵扣/,
    boundary:'说明先在诊疗项目建项再到营销卡项管理新增次卡，并附带官方操作视频。',
    videoTitle:'[教学视频] 次卡操作指南',
  },
  {
    id:'修改零售价',matches:t=>/零售价|销售价/.test(t)&&editRequest.test(t)&&!/之前收费|区间|报错|失败|历史|影响|已收费|医保|进价|进货价/.test(t),
    draft:t=>simpleOperation(t)&&!/进价|进货价|成本价|加成|会员价|调价单|生效|小数|折扣|自动|单据|没入库|未入库|之前|有效期|批号|供应商|数量|入库前|为什么|怎么回事|怎么会|变了|改了|改过|改完|改后/.test(t)
      ?'药品录入后，可以按下方操作视频修改零售价等基础信息。':undefined,
    title:'[操作小视频] 药品录入后如何修改零售价等基础信息',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/weixin\.qq\.com\/sph\/AcZV1XIyu/,
    boundary:'说明药品录入后修改零售价等基础信息的操作指引并附带官方视频。',
    videoTitle:'[操作小视频] 药品录入后如何修改零售价等基础信息',
  },
  {
    id:'拆零药品入库',matches:t=>/(?:拆零|散装|零头|\+\d+[粒片支袋瓶])/.test(t)&&/入库|录入|怎么录/.test(t)&&!/最小包装|比例|错|修改|报错|失败/.test(t),
    title:'[库存] 拆零的药品怎么入库怎样录入',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/拆零单位[\s\S]*自动换算/,
    boundary:'说明可通过采购入库直接按拆零单位录入并自动换算，不得承诺盘点替代入库。',
  },
  {
    id:'追溯码一箱一码',matches:t=>/追溯码/.test(t)&&/(?:一箱|整箱|一个码|一个追溯码|一盒\d+[袋片粒瓶]|可用数量|扫几次|扫多少)/.test(t)&&!/报错|失败/.test(t),
    title:'追溯码的实际可用数量如何确定',source:supplement,evidence:/每箱只有箱子有1个追溯码|每个码只能扫一盒/,
    boundary:'区分每盒独立追溯码（一码一盒）与整箱单追溯码（按入库规格对应瓶/袋数），不代客户核定具体包装数。',
  },
  {
    id:'系统进不去排查',matches:t=>/(?:光谱云诊|系统|软件|客户端)/.test(t)&&/(?:进不去|打不开|进不了)/.test(t)&&!/打印机|码上放心|苹果|mac|手机|500|502|504|白屏|崩溃/i.test(t),
    title:'[其他] 系统进不去',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/网络[\s\S]*清空缓存并刷新/,
    boundary:'按检查网络、核对电脑时间日期、右键清空缓存并刷新三步引导，若仍打不开或报系统故障码则转人工排查。',
  },
  {
    id:'修改登录密码',matches:t=>/(?:修改|更改|重置|忘记)密码|默认密码|原始密码/.test(t)&&!/医保|码上放心|药师帮|报错|失败/.test(t),
    title:'[其他] 修改密码',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/忘记密码[\s\S]*修改密码/,
    boundary:'区分登录前通过忘记密码重置与登录后右上角修改密码，明确系统无默认密码，严禁索要客户密码或验证码。',
  },
  {
    id:'业绩与收费统计差异',matches:t=>/业绩统计/.test(t)&&/收费统计/.test(t)&&/(?:不一致|对不上|不一样|区别|差异)/.test(t),
    title:'[统计] 为什么业绩统计和收费统计里的金额不一致',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/统计口径不一样[\s\S]*复诊/,
    boundary:'说明业绩统计按接诊时间、收费统计按实际收费时间口径不同，不代替客户核对具体账目金额。',
  },
  {
    id:'变更诊所更名',matches:t=>/(?:变更诊所|诊所更名|修改系统名称|换.*店使用|换一家诊所)/.test(t)&&!/报错|失败/.test(t),
    title:'[其他] 变更诊所（修改系统名称）',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/不支持更换到其他店使用/,
    boundary:'说明常规不支持更换至其他诊所使用及涉及数据迁移与对接成本，不擅自承诺免费换店。',
  },
  {
    id:'执行功能说明',matches:t=>/执行/.test(t)&&/(?:作用是什么|干嘛的|有什么用|是什么功能|用来干嘛)/.test(t),
    title:'[执行] 执行这个作用是什么',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/护理操作[\s\S]*输液/,
    boundary:'说明执行功能用于护士站记录输液、雾化、皮试等护理操作，不需要可不使用且不影响其他功能。',
  },
  {
    id:'Windows客户端安装',matches:t=>windowsTerminal.test(t)&&downloadAction.test(t)&&!downloadExclude.test(t)&&!macTerminal.test(t),
    title:'[教学视频] 如何安装光谱云诊系统视频+客户端下载链接',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/guangpuyunzhen-setup\.exe/,
    boundary:'仅适用于 Windows 电脑，直接提供官方客户端下载链接与安装教学视频并引导下载后双击安装，不要编造第三方软件商店方式，也不要因客户问及软件商店而拒答或转人工。',
    videoTitle:'[教学视频] 如何安装光谱云诊系统视频+客户端下载链接',
  },
  {
    id:'不能整单议价',matches:t=>/整单议价/.test(t)&&/(?:不能|不了|无法|为什么|怎么开启|没显示)/.test(t)&&!/部分.{0,4}收费|收了部分/.test(t),
    title:'[收费] 为什么不能整单议价',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/收费设置[\s\S]*允许整单议价/,
    boundary:'说明需在管理-收费设置开启整单议价，且单据未收取过任何费用；已收部分费用需先全收再退费重收。',
    videoTitle:'[操作小视频] 收费单整单议价',
  },
  {
    id:'无需录入追溯码',matches:t=>/无需录入追溯码|不用录追溯码|没有追溯码/.test(t)&&/(?:销售|收费|出库|提示|显示|中药|商品)/.test(t)&&!/报错|失败/.test(t),
    title:'[库存] 销售时有些写的无需录入追溯码',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/成药和器械[\s\S]*没有追溯码/,
    boundary:'说明目前仅成药和医疗器械支持录入追溯码，商品、中药等品类无追溯码属正常提示。',
  },
  {
    id:'未收费不能改处方',matches:t=>/(?:未收费|没收费).{0,8}(?:不能|无法|改不了).{0,4}(?:修改)?处方|(?:修改)?处方.{0,6}(?:未收费|没收费).{0,6}(?:不能|改不了)/.test(t),
    title:'[问诊] 未收费怎么不能修改处方',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/已经执行[\s\S]*撤销执行/,
    boundary:'说明若处方已执行，即使未收费也需先撤销执行才能修改处方。',
  },
  {
    id:'复诊未生成新记录',matches:t=>/复诊/.test(t)&&/(?:没有生成|没生成|没新建|原记录里修改|新的接诊记录)/.test(t),
    draft:t=>/^(?:为什么)?复诊(?:没|没有)生成新(?:的)?(?:接诊)?记录[？?]?$/.test(t)
      ?'老师您好，请看右下角的按钮。如果显示“保存”，说明还在编辑历史处方。等按钮显示“编辑”后再点“复诊”，才会生成新的接诊记录。':undefined,
    title:'[问诊] 为什么复诊没有生成新的接诊记录',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/右下角[\s\S]*编辑/,
    boundary:'说明右下角显示保存表示仍在编辑原处方，需先保存使按钮变为编辑后再点复诊才会生成新记录。',
  },
  {
    id:'收费挂单操作',matches:t=>/收费/.test(t)&&/挂单/.test(t)&&/(?:怎么|如何|在哪|找回)/.test(t)&&!/报错|失败|追溯码/.test(t),
    title:'[收费] 收费时如何挂单？',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/挂单[\s\S]*右下角/,
    boundary:'说明可在收费页面点挂单暂存，患者付款时在收费页面右下角点收费继续。',
  },
  {
    id:'运维费缴纳入口',matches:t=>/运维(?:服务)?费/.test(t)&&/(?:怎么交|如何交|哪里交|在哪交|缴费入口)/.test(t)&&!/免|为什么|退/.test(t),
    title:'[管理] 怎么交运维服务费',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',evidence:/管理→产品服务[\s\S]*199元/,
    boundary:'说明使用管理员账号在管理-产品服务在线缴纳年运维费，不查特定客户合同免期也不承诺减免。',
  },
];

let externalWorkflows: Workflow[] = [];
export function setExternalWorkflows(list: Workflow[]): void {
  externalWorkflows = [...list];
}
export function getAllWorkflows(): Workflow[] {
  return [...workflows, ...externalWorkflows];
}

export function planWorkflow(text: string, clarification?: string) {
  const clean = text.replace(/\s+/g,'');
  if(/^(?:我的|药品)?库存(?:里|上)?的?数量(?:不对|有误|对不上|错了)[啊呢？?。]*$/.test(clean)){
    return {rules:[],question:'老师您好，麻烦确认一下：是采购入库单上数量填错了，还是系统库存和实际清点的数量不一致呀？',handoff:undefined};
  }
  if (/库存/.test(clean) && /账实不符|库存对不上|库存不对/.test(clean) && /入库|补货|录入|录进去/.test(clean) && !/一直不对|退费|发药|追溯码/.test(clean) && !freshStock(clean)) {
    return {rules:[],question:'老师您好，想确认一下您是首次导入库存、采购入库，还是系统库存和实际数量不一致需要盘点呀？',handoff:undefined};
  }
  if (/打印/.test(clean)&&/横向|横版/.test(clean)&&/纵向|竖版|竖向/.test(clean)&&/固定|默认|分开|分别/.test(clean)) {
    return {rules:[],handoff:'缺少按单据分别保存打印方向的正式依据',question:undefined};
  }
  if (/码上放心|马上放心|后台|技术|工单|对接|上传/.test(clean) && /处理完了?吗|处理好了吗|处理得怎么样|处理进度|帮我弄好了吗|帮我处理了吗/.test(clean)) {
    return {rules:[],handoff:'需查询客户实际处理进度',question:undefined};
  }
  if (/拍单.{0,6}(识别不了|识别失败|不识别|识别不出|报错|异常)/.test(clean)) {
    return {rules:[],handoff:'拍单识别异常涉及后台识别排查，需人工核实',question:undefined};
  }
  if (/(?:交费|缴费|续费|运维(?:服务)?费|收费|付费)/.test(clean) && /(?:免几|免费期|免运维|免交|免缴|不是免|说好免|承诺免|减免|优惠期|合同)/.test(clean)) {
    return {rules:[],handoff:'涉及合同免期、费用减免或实际缴费记录，需人工核实账户权益',question:undefined};
  }
  if (
    downloadAction.test(clean) &&
    downloadTarget.test(clean) &&
    !downloadExclude.test(clean) &&
    !anyDownloadTerminal.test(clean)
  ) {
    if (
      clarification &&
      /^(?:都|两个都|全都|全部|电脑和手机都|手机和电脑都)?(?:要|需要|发一下|给我|发我)[啊呀呢吧。！!]*$/.test(
        clarification.trim(),
      )
    ) {
      return {
        rules: workflows.filter((w) => w.id === 'Windows客户端安装' || w.id === '手机端下载安装'),
        question: undefined,
        handoff: undefined,
      };
    }
    return {
      rules: [],
      question: '老师您好，请问您是要在电脑端安装，还是手机 APP 下载呢？告诉我后我马上发您对应的下载方式哦~',
      handoff: undefined,
    };
  }
  const builtIn = workflows.filter(w=>w.matches(clean));
  const rules = builtIn.length ? builtIn : externalWorkflows.filter(w=>w.matches(clean));
  const handoff = /报损/.test(clean) && /撤销|恢复|取消|错|退回|换回来|反悔|撤回/.test(clean)
    ? '报损纠错涉及库存，现有出库说明无法证明可以撤销' : undefined;
  const question = rules.map(r => {
    if (r.id === 'GSP验收' && clarification && /^(用|是|用的)?(手机|电脑|安卓|客户端|app|移动端|网页)(端)?(上|做的|操作的|入库的)?[。！!]?$/i.test(clarification.trim())) return;
    return r.ask?.(clean);
  }).find(Boolean);
  return {rules,question,handoff};
}

export function workflowHit(index: KnowledgeBaseRetriever, rule: Workflow, minScore: number): KnowledgeHit | undefined {
  const source = rule.source ?? standard;
  return index.search(rule.title,20,minScore).find(({item}) =>
    (item.isFaq ? item.source===source && item.question===rule.title : item.source===source+' > '+rule.title)
      && rule.evidence.test(item.answer ?? item.content.slice(rule.title.length)));
}

const OFFICIAL_GUIDE_HOSTS = /^https:\/\/(?:weixin\.qq\.com\/sph\/|gpyzh\.yuque\.com\/|zs\.guangpuyun\.cn\/|com-cms-pub\.guangpuyun\.cn\/)/i;

/** 从正式知识库动态提取规则关联的官方教学视频/图文指引链接（仅允许白名单域名，绝不硬编码编造） */
export function resolveWorkflowGuideLink(
  index: KnowledgeBaseRetriever | undefined,
  rule: Workflow | undefined,
): { label: string; url: string } | undefined {
  if (!index || !rule?.videoTitle) return undefined;
  const hit = index
    .search(rule.videoTitle, 10, 0.2)
    .find(({ item }) => !item.correction && !item.reviewedCase && item.question === rule.videoTitle);
  if (!hit) return undefined;
  const text = hit.item.answer || hit.item.content;
  const urls = text.match(/https?:\/\/[^\s，。；！？）】<>（(]+/gi) ?? [];
  const url = urls.find((u) => OFFICIAL_GUIDE_HOSTS.test(u));
  if (!url) return undefined;
  const isVideo = url.includes('weixin.qq.com/sph/');
  return { label: isVideo ? '操作视频参考' : '操作指引参考', url };
}

// 单据纠错的图文和视频必须来自对应条目，不能用普通进货教程代替。
export function stockEditGuide(index:KnowledgeBaseRetriever,rule:Workflow,hit:KnowledgeHit){
  if(rule.id!=='采购入库纠错'||hit.item.source!==standard+' > '+editTitle)return;
  const video=(text:string)=>text.match(/https:\/\/weixin\.qq\.com\/sph\/[\w-]+(?=$|[\s，。；！？）】<>（(])/u)?.[0];
  const inline=video(hit.item.content);
  const official=inline?undefined:index.search(rule.videoTitle!,10,0.2).find(({item})=>
    !item.correction&&!item.reviewedCase&&item.question===rule.videoTitle&&
    item.source==='七鱼官方常用语知识库.xlsx[七鱼官方常用语]');
  const url=inline??(official&&video(official.item.answer||official.item.content));
  return {url,images:[...new Set(hit.item.images??[])]};
}
