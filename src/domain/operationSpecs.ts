import { heldOrderRules } from './confirmedRules.js';
import type { WorkflowProcessSpec } from './workflowSpecs.js';

// 同一模块内的操作可能需要完全不同的单据和操作条件。这里只描述正式流程中的分支。
export const operationSpecs: readonly WorkflowProcessSpec[] = [
  {
    workflowId:'收费挂单操作', module:'收费退费',
    routingPatterns:[/收费.*挂单/],
    preconditions:['患者暂时不能付款，需要保留当前收费单。'],
    steps:['点击挂单。','患者回来后，在收费页面右下角点击收费继续处理。'],
    exceptions:[{symptom:/修改处方|改处方|加药|添加药品|加项目|添加项目/,label:'挂单后修改处方',guidance:heldOrderRules.unknown},
      {symptom:/扣款|支付中|已付款/,label:'付款结果不明',guidance:'先核实交易状态，避免重复收款。',escalate:true}],
  },
  {
    workflowId:'医疗收费票据打印', module:'打印设备',
    preconditions:['确认打印的是医疗收费票据。'],
    steps:['核对是否配备专用票据纸和针式打印机。'],
    exceptions:[{symptom:/激光打印机|普通打印机/,label:'打印设备不适用',guidance:'普通激光打印机无法打印医疗收费票据，请向设备商家核实。'}],
  },
  {
    workflowId:'数据迁移导入', module:'库存管理',
    preconditions:['确认需要迁移已有的库存数据。'],
    steps:['核实能否从原系统导出 Excel 库存表，或是否已有完整的库存表格。','转人工核对导入需求。'],
    exceptions:[{symptom:/新到货|补货/,label:'实际为新到货',guidance:'新到货应办理采购入库。'}],
  },
  {
    workflowId:'解绑药师帮', module:'库存管理',
    preconditions:['确认需要解除药师帮账号与光谱云诊的绑定。'],
    steps:['在药师帮 APP 的设置中打开账号绑定。','核对账号后解除光谱云诊绑定。'],
    exceptions:[{symptom:/没有入口|找不到|无法解绑/,label:'解绑入口异常',guidance:'需核实药师帮 APP 当前页面，不索取账号凭据。',escalate:true}],
  },
  {
    workflowId:'修改零售价', module:'库存管理',
    preconditions:['确认要修改的是药品档案零售价。'],
    steps:['对照修改零售价的教学视频核对药品基础信息。'],
    exceptions:[{symptom:/进价|采购价/,label:'进价录错',guidance:'进价录错需核对采购入库原单。'}],
  },
  {
    workflowId:'重复入库退货', module:'库存管理',
    preconditions:['确认同一到货有两张入库单，分清应保留和多录的单据。'],
    steps:['在采购入库搜索对应药品，核对两张原单。','对照批次、单位和变动记录，未确认前先不要退货。'],
    exceptions:[{symptom:/一张单|数量.{0,4}错/,label:'单张单据数量错误',guidance:'仅一张原单数量填错时，核实原单修改入口，避免误退货。'}],
  },
  {
    workflowId:'收费后库存未变化', module:'收费退费',
    preconditions:['确认是收费后库存总量未减少，核对是否已发药。'],
    steps:['在药房查看对应发药记录。','确认已发药后，在【库存】的【库存信息】中打开对应药品，核对【变动记录】。'],
    exceptions:[{symptom:/变动记录.{0,8}(?:没有|找不到|不对|不符)/,label:'发药与出库明细不符',guidance:'转人工核实发药与库存记录，不重复发药或盘点。',escalate:true}],
    requiredFacts:['billStatus'],
  },
  {
    workflowId:'有库存提示库存不足', module:'收费退费',
    preconditions:['已选中药品，收费时明确提示库存不足。'],
    steps:['对照所选药品与有货档案的规格和生产厂家。','规格或厂家不同会对应不同药品档案。'],
    exceptions:[{symptom:/(?:规格.{0,5}厂家|厂家.{0,5}规格)(?:都|均|是|完全)*(?:一致|相同|一样)/,label:'规格和厂家相同仍提示不足',guidance:'转人工核对所选药品及库存记录，避免重复要求对照。',escalate:true}],
  },
  {
    workflowId:'收费扫码识别药品', module:'收费退费',
    preconditions:['确认在收费页面扫码无法识别药品。'],
    steps:['核对药品资料中的条形码或追溯码标识码前七位。','可尝试输入药名查找，出库时再采集追溯码。'],
    exceptions:[{symptom:/库存不足/,label:'能选到药品但库存不足',guidance:'转为核对规格和生产厂家。'}],
  },
  {
    workflowId:'零售选择接诊人', module:'收费退费',
    preconditions:['核对是零售收费业绩统计。'],
    steps:['在零售收费时确认已选择接诊人。'],
    exceptions:[{symptom:/未指定|未统计/,label:'业绩未归属',guidance:'核对当时是否选择接诊人，不承诺追溯修改历史统计。'}],
  },
  {
    workflowId:'未收费不能改处方', module:'问诊处方',
    routingPatterns:[/(?:未收费|没收费).{0,8}(?:不能|无法|改不了).{0,4}处方/],
    preconditions:['区分处方收费状态和执行状态。'],
    steps:['先核实处方是否已经执行。','已执行的处方即使未收费也不能直接修改，需先由有权限的人员核实撤销执行条件。'],
    exceptions:[{symptom:/无法撤销|不能撤销|撤销失败/,label:'无法撤销执行',guidance:'转人工核实执行记录和操作权限。',escalate:true}],
    requiredFacts:['billStatus'],
  },
  {
    workflowId:'开处方搜不到药', module:'问诊处方',
    routingPatterns:[/(?:开处方|问诊|开药).{0,8}(?:搜不到|找不到|查不到)/],
    preconditions:['区分开方检索和收费页面扫码。'],
    steps:['核对库存信息中的药品类型。','对照当前处方类型是否支持该药品类型。'],
    exceptions:[{symptom:/类型.{0,3}(?:一致|相同|一样)/,label:'类型一致仍搜不到',guidance:'转人工核实档案及开方页面，不代替客户变更药品分类。',escalate:true}],
  },
  {
    workflowId:'复诊未生成新记录', module:'问诊处方',
    routingPatterns:[/复诊.{0,10}(?:没生成|没有生成|新记录)/],
    preconditions:['确认右下角当前显示保存还是编辑。'],
    steps:['显示保存时仍在编辑历史处方。','确认显示编辑后再点复诊，避免继续修改原记录。'],
    exceptions:[{symptom:/覆盖|改了原记录/,label:'历史记录已更改',guidance:'转人工核实原记录，不承诺恢复。',escalate:true}],
  },
  {
    workflowId:'补录历史处方', module:'问诊处方',
    routingPatterns:[/接诊(?:时间|日期).{0,6}改|补录.{0,8}处方/],
    preconditions:['区分补录过往处方和当前复诊。'],
    steps:['说明接诊时间实时生成，无法修改，系统不支持补录过去的处方。'],
    exceptions:[{symptom:/改日期|改时间|改系统时间/,label:'请求修改时间',guidance:'不指导回调系统时间或伪造历史记录。'}],
  },
  {
    workflowId:'码上放心绑定核对', module:'医保追溯码',
    preconditions:['核实码上放心入驻审核是否通过。'],
    steps:['审核通过后在码上放心绑定系统 API。','再核对光谱云诊内的绑定。'],
    exceptions:[{symptom:/代办|帮.{0,3}绑定/,label:'请求代为绑定',guidance:'转人工核实授权，不收集账号凭据。',escalate:true}],
  },
  {
    workflowId:'医保对码提醒', module:'医保追溯码',
    preconditions:['确认是库存信息中医保对码的不合规提醒。'],
    steps:['先核对系统内药品规格。','规格正确时，核对医保码对应的规格及生产厂家。'],
    exceptions:[{symptom:/选哪个|帮.{0,3}选|保证通过/,label:'要求指定编码或承诺审核结果',guidance:'不替客户选码，不承诺审核结果。',escalate:true}],
  },
  {
    workflowId:'手机出库追溯码', module:'医保追溯码',
    preconditions:['确认手机端出库采码场景。'],
    steps:['在手机端收费单中点击追溯码。'],
    exceptions:[{symptom:/没有入口|找不到|不显示/,label:'看不到采码入口',guidance:'核对手机端收费单页面，不能套用电脑端操作。'}],
    requiredFacts:['terminal'],
  },
  {
    workflowId:'处方签名打印', module:'打印设备',
    preconditions:['确认缺少的是处方笺上的审核或调配人员签名。'],
    steps:['在药房选择对应的审核、调配人员。','核实后再打印处方笺。'],
    exceptions:[{symptom:/已选|选过|选好/,label:'选人后签名仍缺失',guidance:'核对对应单据和打印预览，仍异常请人工核实。'}],
  },
  {
    workflowId:'诊疗项目打印', module:'打印设备',
    preconditions:['核对打印单据和希望展示的项目。'],
    steps:['说明处方笺默认不打印诊疗项目。','按实际需要选择检验检查单、治疗理疗单、病历或收费单。'],
    exceptions:[{symptom:/收费单.{0,5}(?:没有|不显示)/,label:'其他单据仍缺项目',guidance:'核对实际单据与预览，避免反复建议改打收费单。'}],
  },
];
