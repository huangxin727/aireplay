import type { SessionDiagnosisState } from '../store/memoryStore.js';

export type RequiredDiagnosisFact = 'terminal' | 'orderOpened' | 'orderStatus' | 'account' | 'preview';

export interface WorkflowExceptionBranch {
  symptom: RegExp;
  label: string;
  guidance: string;
  escalate?: boolean;
}

export interface WorkflowProcessSpec {
  workflowId: string;
  module: string;
  /** 关联同族业务流程 ID（命中时同样归入本流程骨架） */
  relatedWorkflowIds?: string[];
  /** 未命中精确 workflowId 时，按业务关键词兜底匹配流程骨架 */
  routingPatterns?: RegExp[];
  /** 兜底文本匹配时的排除模式，避免跨流程误命中 */
  excludeRoutingPattern?: RegExp;
  preconditions: string[];
  steps: string[];
  exceptions: WorkflowExceptionBranch[];
  requiredFacts?: RequiredDiagnosisFact[];
}

export interface MatchedWorkflowException {
  workflowId: string;
  module: string;
  label: string;
  guidance: string;
  escalate: boolean;
}

export const workflowSpecs: readonly WorkflowProcessSpec[] = [
  {
    workflowId: '新到货入库',
    module: '库存管理',
    relatedWorkflowIds: ['拆零药品入库', '重复入库退货', 'GSP验收', '拍单入库教程', '数据迁移导入'],
    routingPatterns: [
      /(?:新到货|新进货|刚到货|补货|又进了|拍单入库|手动入库|拆零.{0,4}入库|重复入库|采购退货|验收记录|gsp.*验收)/i,
    ],
    excludeRoutingPattern: /(?:不是|并非|不需要).{0,6}(?:新到货|新货|补货|新入库|新增入库)/,
    preconditions: [
      '确认属于店里新到货或补货（区别于已有库存账实不符盘点或原采购入库单录错）。',
      '即使系统里已有药品档案，新到的货仍需办理采购入库来记录库存，不能用盘点代替入库。',
    ],
    steps: [
      '进入【采购入库】页面，选择对应药品档案（未建档可先建档）。',
      '录入本次新到货数量、进价、批次/有效期等信息（拆零药品按拆零单位录入自动换算）。',
      '核对无误后点击完成入库，系统自动记录库存与批次。',
    ],
    exceptions: [
      {
        symptom: /重复入库|入库重复|(?:入了|录了|做了)两(?:次|遍)/,
        label: '同一采购重复入库',
        guidance: '在采购入库搜索对应药品，打开多入的那张单据，在右下角选择退货处理，不要用盘点或删除档案代替。',
      },
      {
        symptom: /验收记录|gsp.*验收/i,
        label: 'GSP验收记录未生成',
        guidance: '按实际完成采购入库的终端判断：仅电脑端入库会产生GSP验收记录，手机端入库不会自动生成。',
      },
      {
        symptom: /没收到货|尚未收货|货还没到|未到货/,
        label: '尚未实际收货',
        guidance: '先核实看到的是供应商平台发货单还是光谱云诊已完成的采购入库单，未收货不建议提前办理入库。',
      },
      {
        symptom: /拍单.{0,6}(?:识别不了|识别失败|不识别|识别不出|报错|异常)/,
        label: '拍单入库识别异常',
        guidance: '拍单识别异常涉及后台识别排查，需转人工核实。',
        escalate: true,
      },
    ],
    requiredFacts: ['terminal'],
  },
  {
    workflowId: '药师帮订单入库',
    module: '库存管理',
    relatedWorkflowIds: ['解绑药师帮'],
    routingPatterns: [/药师帮/],
    excludeRoutingPattern: /码上放心|马上放心/,
    preconditions: [
      '已在光谱云诊采购页面完成药师帮账号绑定（不可与码上放心发货单导入混用）。',
      '采购订单已同步到光谱云诊采购页面。',
    ],
    steps: [
      '在采购页面点击“立即绑定”完成药师帮绑定。',
      '等待采购订单同步后，找到对应订单并核对商品与库存资料的匹配关系。',
      '确认匹配无误后点击“入库”完成订单入库。',
    ],
    exceptions: [
      {
        symptom: /未匹配|没有匹配|怎么匹配|如何匹配/,
        label: '订单商品未匹配库存资料',
        guidance: '点击未匹配商品的药品框，搜索并选择对应的库存资料，或新建资料进行匹配后再入库。',
      },
      {
        symptom: /解绑|取消绑定|解除绑定/,
        label: '解除药师帮账号绑定',
        guidance: '需在药师帮APP内账号绑定处解除光谱云诊绑定，严禁索取客户药师帮账号密码。',
      },
      {
        symptom: /没同步|未同步|找不到订单|对不上|同步失败|报错|无法入库|入库失败/,
        label: '药师帮订单同步或入库异常',
        guidance: '订单未同步、明细对不上或入库报错需结合绑定与同步状态排查，建议转人工核实。',
        escalate: true,
      },
    ],
    requiredFacts: ['account'],
  },
  {
    workflowId: '采购入库纠错',
    module: '库存管理',
    relatedWorkflowIds: ['最小包装数量修改', '药品类型修改'],
    routingPatterns: [
      /(?:采购入库单|入库单|原单).{0,12}(?:填错|录错|写错|输错|修改|改错|数量|进价|有效期|效期|生产日期|供应商|修改按钮|灰色|没有修改)/,
      /(?:最小包装|拆零比例|药品类型).{0,8}(?:错|修改|调整)/,
    ],
    preconditions: [
      '确认为原采购入库单上的数量、进价、供应商、生产日期或有效期录错（非修改零售价）。',
      '已找到并打开对应的采购入库单详情页。',
      '单据状态允许修改且当前操作账号具备相应修改权限（页面右侧显示可点击的“修改”按钮）。',
    ],
    steps: [
      '进入【采购入库】页面，找到并打开对应的采购入库单详情页。',
      '查看右侧是否有“修改”按钮，点击后核对并修改数量、进价、供应商、生产日期或有效期。',
      '确认修改信息无误后点击保存。',
    ],
    exceptions: [
      {
        symptom: /没有修改|找不到修改|看不到修改|未显示|灰色|灰的|点不了|只有查看和打印|改不了/,
        label: '原单未显示修改按钮或按钮变灰',
        guidance: '先核实是否已打开单据详情页、单据当前状态（如已审核/已完成）与账号权限；未显示修改按钮时不可承诺可改，也不要建议盘点或删除档案，需转人工核实。',
        escalate: true,
      },
      {
        symptom: /撤销|冲销|作废|删除.{0,4}(?:入库单|原单)/,
        label: '要求撤销或作废原入库单',
        guidance: '标准流程不支持承诺直接删除或作废原入库单，需人工核实单据状态及处理方案。',
        escalate: true,
      },
      {
        symptom: /最小包装|拆零比例/,
        label: '最小包装数量修改限制',
        guidance: '最小包装数量不可直接在原单改数值；已售出需先将库存归零再删除档案重新入库，有过拆零记录须按专项说明谨慎处理。',
      },
      {
        symptom: /药品类型/,
        label: '药品类型修改限制',
        guidance: '药品类型选错不可承诺在原档案直接修改，需按仅建档或已入库有库存分别处理删除档案后重新建档。',
      },
    ],
    requiredFacts: ['terminal', 'orderOpened', 'orderStatus', 'account'],
  },
  {
    workflowId: '临时盘点',
    module: '库存管理',
    relatedWorkflowIds: ['账实不符盘点'],
    routingPatterns: [/临时盘点|账实不符|库存.{0,6}(?:对不上|不一致|不准)/],
    preconditions: [
      '确认为已有库存与实际清点数量不一致（非首次建库或新增进货），且药品种类不多。',
      '先核对对应药品是否已有采购入库记录，无采购入库记录不可用临时盘点代替入库。',
    ],
    steps: [
      '先在库存记录中核对对应药品的采购入库记录及出入库变动明细。',
      '确认有采购入库记录且属账实差异后，进入临时盘点选择对应药品。',
      '按实际清点数量录入并保存完成核对调整。',
    ],
    exceptions: [
      {
        symptom: /新到货|刚到货|补货|新进货|首次导入/,
        label: '新增货源误用盘点',
        guidance: '首次建库或新增到货必须走采购入库，不能用临时盘点代替入库。',
      },
      {
        symptom: /退费|退药|报损.*撤销|撤销.*报损/,
        label: '盘点不可替代退药或报损撤销',
        guidance: '不得把盘点当作退药未回库或撤销报损的替代手段，需先核实退药状态或由人工处理。',
        escalate: true,
      },
    ],
    requiredFacts: ['orderStatus'],
  },
  {
    workflowId: '全量盘点',
    module: '库存管理',
    routingPatterns: [/全量盘点|盘点表|批量盘点/],
    preconditions: [
      '适用于全店或大批量药品的集中清点核对。',
      '盘点表填写须区分实际包装数量与实际拆零数量，客服不代客户推断数量。',
    ],
    steps: [
      '在全量盘点中勾选本次盘点范围并确认。',
      '点击下载模板，选择按药品或按批次下载盘点表。',
      '按实物填写实际包装数量和实际拆零数量后导入提交。',
    ],
    exceptions: [
      {
        symptom: /导入失败|下载失败|报错|找不到模板|无法导入/,
        label: '盘点表下载或导入异常',
        guidance: '盘点表下载或导入报错需核对表格内容与报错提示，必要时转人工排查。',
        escalate: true,
      },
      {
        symptom: /拆零|包装数量|散装/,
        label: '包装数量与拆零数量区分',
        guidance: '填写盘点表时须分别填入实际包装数量和实际拆零数量，不可混填或由客服代算。',
      },
    ],
  },
  {
    workflowId: '报损出库',
    module: '库存管理',
    routingPatterns: [/报损|近效期.{0,6}处理/],
    preconditions: [
      '确认商品属于近效期、过期、破损等确需办理报损出库的场景。',
      '提交前务必核对商品、批次和报损数量（现有出库说明不提供报损撤销方式）。',
    ],
    steps: [
      '进入库存报损页面，点击新增报损。',
      '选择需要报损的商品及批次，填写报损数量和原因。',
      '核对无误后确认提交完成报损出库。',
    ],
    exceptions: [
      {
        symptom: /撤销|恢复|取消|退回|撤回|反悔|报损错|错报/,
        label: '报损纠错与撤销边界',
        guidance: '报损纠错涉及库存，现有出库说明无法证明可以撤销，不得建议用盘点代替撤销，需转人工核实处理。',
        escalate: true,
      },
      {
        symptom: /追溯码|码上放心/,
        label: '报损涉及追溯码核实',
        guidance: '报损出库涉及追溯码同步状态时需由人工进一步核查。',
        escalate: true,
      },
    ],
  },
  {
    workflowId: '收费与药房',
    module: '收费与药房',
    relatedWorkflowIds: ['收费后库存未变化', '有库存提示库存不足', '收费扫码识别药品', '药房分次发药'],
    routingPatterns: [
      /退费.{0,8}退药|退药|药房.*发药|分次发药|收费.{0,8}库存.{0,8}(?:没变|未减少|没扣|没回来)|有库存.*库存不足/,
    ],
    preconditions: [
      '明确单据的收费状态、是否已发药、是否已退药以及是否存在已执行的诊疗项目。',
      '核对收费设置中是否勾选了“退费同时进行退药”；有已执行诊疗项目时必须先撤销执行才能退费。',
    ],
    steps: [
      '方式一（已勾选“退费同时进行退药”）：在收费页面找到原收费单直接操作退费。',
      '方式二（未勾选同时退药且已发药）：先在药房点击退药并勾选需退药品确认，再回收费页面核对原单点击退费。',
      '若有已执行诊疗项目先撤销执行；核对库存变化时先看药房发药记录，再查库存信息变动记录。',
    ],
    exceptions: [
      {
        symptom: /库存.{0,8}(?:没回来|没恢复|没增加|没变|未减少|没扣)/,
        label: '退费或收费后库存未变化',
        guidance: '先核实是否只在收费页面退了费而未在药房退药（或尚未发药），并在药房发药记录与库存信息变动记录核对，不得断言系统漏扣或库存已恢复。',
      },
      {
        symptom: /已执行|撤销执行|执行状态/,
        label: '含已执行诊疗项目无法直接退费',
        guidance: '已执行的诊疗项目不能直接退费，需先核实执行状态并撤销执行后再操作退费。',
      },
      {
        symptom: /库存不足/,
        label: '有库存仍提示库存不足',
        guidance: '核对所选药品与库存有货档案的规格和生产厂家是否一致，不同规格或厂家系统会按两个档案区分。',
      },
      {
        symptom: /追溯码|追索码/,
        label: '退费退药涉及追溯码状态',
        guidance: '退费后需分别核实退药、库存和追溯码上传状态，建议转人工核查。',
        escalate: true,
      },
      {
        symptom: /实际到账|没到账|退款失败|退费失败|报错|无法退费/,
        label: '退费报错或到账核实',
        guidance: '涉及退费报错或资金到账核实，不可建议重复退费或承诺到账，需转人工排查。',
        escalate: true,
      },
    ],
    requiredFacts: ['orderStatus'],
  },
  {
    workflowId: '部分退费',
    module: '收费与药房',
    relatedWorkflowIds: ['部分收费后整单议价', '不能整单议价'],
    routingPatterns: [/部分退费|部分退|退一部分|只退一部分|整单议价/],
    preconditions: [
      '原收费单已收费，客户仅需退其中部分项目或部分数量（无需整单退费，也不要建议补齐费用）。',
      '无未撤销的已执行项目或医保/支付渠道限制报错。',
    ],
    steps: [
      '进入对应收费单的退费页面。',
      '勾选需要退费的项目，并填写对应的退费数量。',
      '核对项目与数量无误后确认部分退费（不承诺具体到账时间）。',
    ],
    exceptions: [
      {
        symptom: /议价|整单议价/,
        label: '整单议价前提条件',
        guidance: '需在管理-收费设置开启允许整单议价且单据未收取过部分费用；已收部分费用需先全部收费、退费后再点击重新收费进行整单议价。',
      },
      {
        symptom: /医保|微信|支付宝|到账|不能退|无法退|报错|失败/,
        label: '部分退费受限或报错',
        guidance: '涉及医保部分退费、第三方到账核实或退费报错，需转人工核查交易状态。',
        escalate: true,
      },
    ],
    requiredFacts: ['orderStatus'],
  },
  {
    workflowId: '重新收费',
    module: '收费与药房',
    relatedWorkflowIds: ['收费挂单操作', '零售选择接诊人'],
    routingPatterns: [/重新收费|重收|收费.*挂单|零售.*接诊人/],
    preconditions: [
      '仅适用于已完成退费的单据（原单状态须为已退费；若仅退药未退费，须先完成原单退费）。',
      '核对单据状态避免重复收费，且收费页面右下角“重新收费”按钮可正常点击。',
    ],
    steps: [
      '核对确认原收费单已完成退费。',
      '在收费页面右下角点击“重新收费”，核对项目金额后完成收费。',
    ],
    exceptions: [
      {
        symptom: /点不了|灰色|灰的|不显示|没有重新收费|无法重新收费|操作不了/,
        label: '重新收费按钮不可用',
        guidance: '先确认原单是否已处于“已退费”状态；若已退费但按钮变灰或未显示，需转人工核实单据状态与权限。',
        escalate: true,
      },
      {
        symptom: /还没退费|未退费|只退了药|药房.*退药/,
        label: '仅药房退药尚未退费',
        guidance: '不可直接重新收费，需先回到收费页面对原单完成退费后再操作。',
      },
    ],
    requiredFacts: ['orderStatus'],
  },
  {
    workflowId: '入库追溯码',
    module: '医保与追溯码',
    relatedWorkflowIds: ['追溯码一箱一码', '无需录入追溯码'],
    routingPatterns: [
      /(?:追溯码|追索码|追朔码).{0,12}(?:入库|采购|建档|批次|补录|补采|一箱|整箱|无需录入)/,
      /(?:入库|采购|批次|补录|补采).{0,12}(?:追溯码|追索码|追朔码)/,
    ],
    preconditions: [
      '仅成药和医疗器械支持录入追溯码（中药、普通商品无追溯码属正常提示）。',
      '区分建档时的“追溯码标识码”（用于扫码识别药品）与采购入库/批次信息中的“追溯码采集”。',
    ],
    steps: [
      '采购入库时同步采集药品追溯码；如已入库漏采，进入【库存】→【库存信息】点击对应药品。',
      '在【批次信息】的【追溯码】里补充采集追溯码。',
      '按每盒独立追溯码（一码一盒）或整箱单追溯码规则核对可用数量。',
    ],
    exceptions: [
      {
        symptom: /手机|移动端|安卓|iphone|app端/i,
        label: '电脑端与手机端路径区分',
        guidance: '注意区分操作终端，不能把电脑端菜单路径直接套用到手机端。',
      },
      {
        symptom: /无需录入追溯码|不用录追溯码|没有追溯码/,
        label: '非支持品类提示无需录入',
        guidance: '目前仅成药和医疗器械支持录入追溯码，商品、中药等品类无追溯码属正常提示。',
      },
      {
        symptom: /报错|失败|同步失败|上传失败/,
        label: '入库追溯码采集或同步报错',
        guidance: '采集或同步出现明确报错时，需收集报错提示后转人工排查。',
        escalate: true,
      },
    ],
    requiredFacts: ['terminal'],
  },
  {
    workflowId: '零售扫码',
    module: '医保与追溯码',
    relatedWorkflowIds: ['手机出库追溯码', '扫码提示不存在'],
    routingPatterns: [
      /(?:追溯码|追索码|追朔码|条形码).{0,12}(?:出库|发药|收费|零售|不存在|未绑定|识别不出)/,
      /(?:零售|收费|出库|发药).{0,12}(?:追溯码|追索码|追朔码)/,
    ],
    preconditions: [
      '明确操作终端（电脑端零售收费页面 vs 手机端收费单入口）。',
      '采购入库采集与零售收费出库属于不同环节，出库结算时仍需扫描追溯码。',
      '药品档案已维护对应条形码或追溯码标识码（前7位）。',
    ],
    steps: [
      '电脑端：在采购入库或库存批次信息采集追溯码后，在【零售收费】页面通过扫码入口扫描追溯码出库。',
      '手机端：在手机端收费单入口扫描追溯码出库（仅限资料说明的手机端入口）。',
    ],
    exceptions: [
      {
        symptom: /不存在|未绑定|识别不出|识别不了|扫不出|扫不到/,
        label: '扫码提示不存在或识别不出药品',
        guidance: '先进入库存信息核对药品档案的条形码或追溯码标识码（前7位），也可尝试输入药品名称查找；未核对档案前不得断言错绑或未建档。',
      },
      {
        symptom: /还要.*扫|再扫|需要.*扫|二次/,
        label: '入库已采集出库仍需扫码',
        guidance: '采购入库采集与零售收费出库是不同环节，出库结算时仍需在零售收费页面扫描追溯码。',
      },
      {
        symptom: /已经扫过|扫过了.*还提示|报错|失败/,
        label: '已扫码仍提示缺少追溯码或报错',
        guidance: '若已扫描当前药盒追溯码仍提示缺少或报错，需收集扫码后显示内容并转人工核查。',
        escalate: true,
      },
    ],
    requiredFacts: ['terminal'],
  },
  {
    workflowId: '码上放心发货单',
    module: '医保与追溯码',
    relatedWorkflowIds: ['码上放心一键入库', '码上放心绑定核对', '码上放心对接流程', '码上放心自动上传'],
    routingPatterns: [/码上放心|马上放心/],
    preconditions: [
      '已完成“入驻码上放心 → 审核后绑定API → 光谱云诊绑定”的完整对接顺序。',
      '供应商已在码上放心平台维护并上传对应批次药品的发货单。',
    ],
    steps: [
      '进入【库存】→【采购入库】→【码上放心入库】。',
      '点击【发货单导入】，拉取并导入供应商维护的采购记录。',
      '已完成入驻绑定并在入库和销售环节均采集追溯码后，系统自动同步上传至码上放心。',
    ],
    exceptions: [
      {
        symptom: /找不到|看不到|没有|不显示|没找到|查不到|缺少/,
        label: '发货单导入找不到药品或采购记录',
        guidance: '先和供应商核对这批药品发货单是否已在码上放心维护并上传；没有记录不能单独证明云诊绑定状态，也不要当作云诊登录问题。',
      },
      {
        symptom: /还是0|没同步|未同步|上传失败|报错|处理完了?吗|处理进度/,
        label: '追溯码未同步或审核进度查询',
        guidance: '同步异常、上传报错或查询对接进度需人工核查，不得承诺历史漏采数据自动补传或代办第三方审核。',
        escalate: true,
      },
      {
        symptom: /帮我查|帮忙查|帮我绑定|代办/,
        label: '需核实绑定状态或协助绑定',
        guidance: '核实具体客户实际绑定状态或协助绑定需转人工处理。',
        escalate: true,
      },
    ],
  },
  {
    workflowId: '处方医嘱打印',
    module: '管理菜单',
    relatedWorkflowIds: ['处方签名打印', '诊疗项目打印'],
    routingPatterns: [
      /(?:处方|病历).{0,10}(?:打印|打不出|医嘱|审核人|调配人|签名)/,
      /打印.{0,10}(?:处方|医嘱|诊疗项目|审核人|调配人|签名)/,
    ],
    preconditions: [
      '先确认打印机硬件正常（其他软件/文档可正常打印），问题仅限处方单内容显示或单据类型。',
      '区分普通处方/处方笺与其他单据（诊疗项目不属于处方内容）。',
    ],
    steps: [
      '处方不显示医嘱：确认处方内已录入医嘱后，在【打印设置】中勾选显示医嘱并保存。',
      '处方不显示审核/调配人员签名：先在【药房】菜单选择对应审核、调配人员后再打印。',
      '打印诊疗项目：请打印检验检查单、治疗理疗单、病历或收费单，而非普通处方单。',
    ],
    exceptions: [
      {
        symptom: /无法开机|开不了机|不通电|按电源键没反应|硬件.*坏/,
        label: '打印机硬件故障',
        guidance: '设备本身损坏或无法开机属于硬件故障，建议直接联系打印机厂家售后检查。',
      },
      {
        symptom: /没有打印预览|不弹出|空白|偏了|错位|乱码|报错|失败/,
        label: '打印预览缺失或排版报错',
        guidance: '核对云诊内是否可见打印预览及具体报错提示，必要时收集完整截图转人工排查。',
        escalate: true,
      },
    ],
    requiredFacts: ['terminal', 'preview'],
  },
  {
    workflowId: '收费打印纸张',
    module: '管理菜单',
    relatedWorkflowIds: ['医疗收费票据打印'],
    routingPatterns: [
      /(?:收费单|小票|医疗(?:收费)?票据).{0,10}(?:打印|纸张|纸型|尺寸|针式)/,
      /打印.{0,10}(?:收费单|小票|医疗(?:收费)?票据|纸张|纸型)/,
    ],
    preconditions: [
      '明确打印的单据类型（收费单/小票 vs 医疗收费票据）及默认打印机连接正常。',
      '医疗收费票据需专门票据纸和针式打印机，普通激光打印机无法打印。',
    ],
    steps: [
      '打印收费单或小票前，在打印设置中核对默认打印机与纸张规格设置并保存。',
      '打印医疗收费票据时，确认配合专用票据纸及针式打印机。',
    ],
    exceptions: [
      {
        symptom: /横向|横版.*纵向|竖版/,
        label: '按单据分别固定打印方向',
        guidance: '缺少按单据分别保存横纵向打印方向的正式依据，需转人工核实。',
        escalate: true,
      },
      {
        symptom: /没有打印预览|卡纸|驱动|连不上|偏了|乱码|报错|失败/,
        label: '打印偏移、驱动或预览异常',
        guidance: '核对打印机与纸张规格外，不得擅自推断驱动或设备问题，建议核实预览与报错后转人工排查。',
        escalate: true,
      },
    ],
    requiredFacts: ['terminal', 'preview'],
  },
  {
    workflowId: '打印机硬件故障',
    module: '管理菜单',
    routingPatterns: [
      /打印机.{0,12}(?:坏|故障|损坏|无法开机|开不了机|不能开机|不通电|通不了电|电源|没反应|打不了|打不出)/,
    ],
    preconditions: [
      '严格区分设备本身硬件损坏（无法开机、不通电、按电源键没反应）与软件设置或连接问题。',
      '若仅提示“打不了/没反应”或存在否定表达，不得直接按设备损坏处理。',
    ],
    steps: [
      '先确认打印机能否正常通电开机，以及电脑上其他软件或文档能否正常打印。',
      '明确设备本身损坏或无法开机时，建议联系打印机厂家售后检查硬件。',
      '若其他文档可正常打印、仅光谱云诊异常，则核对云诊打印预览、单据类型与打印设置。',
    ],
    exceptions: [
      {
        symptom: /其他软件|别的软件|其他文档|别的文档|能正常开机|能正常打印|打印机没坏|打印机是好的/,
        label: '非硬件故障（仅云诊打印异常）',
        guidance: '设备本身正常，不可按硬件故障处理，需核对云诊内打印预览、单据类型与打印设置。',
      },
    ],
    requiredFacts: ['preview'],
  },
  {
    workflowId: '医保对码入口',
    module: '医保与追溯码',
    relatedWorkflowIds: ['医保对码提醒'],
    routingPatterns: [/医保对码|医保.{0,6}对码|医保编码|医保代码|对码.{0,6}不合规/],
    preconditions: [
      '区分“医保对码（目录编码匹配）”与“药盒追溯码”两个不同业务。',
      '具体医保编码由客户按药品规格、生产厂家和当地两定平台信息自行核实，客服不替客户选码，也不对医保审核结果作承诺。',
    ],
    steps: [
      '进入医保对码操作页面，按药品名称、规格及生产厂家检索匹配项。',
      '对照两定信息核实规格与厂家一致后保存对码。',
    ],
    exceptions: [
      {
        symptom: /不合规|不一致|不匹配/,
        label: '医保对码不合规提醒',
        guidance: '引导核对药品规格、生产厂家与所选编码是否一致；仅解释软件提示和核对字段，不替客户选码或对医保审核结果作承诺。',
      },
      {
        symptom: /重新对码|重新匹配|过期|有效期|预结算|不走医保|当地|地区.*对接/,
        label: '对码状态、预结算或地区接入核实',
        guidance: '涉及医保对码有效性、预结算变更支付方式或当地医保支持范围，需转人工核实。',
        escalate: true,
      },
    ],
  },
  {
    workflowId: '处方模板设置',
    module: '问诊',
    relatedWorkflowIds: ['开处方搜不到药', '未收费不能改处方', '复诊未生成新记录'],
    routingPatterns: [
      /处方模板/,
      /(?:开处方|问诊|开药).{0,8}(?:搜不到|找不到|查不到)/,
      /(?:未收费|没收费).{0,8}(?:不能|无法|改不了).{0,4}处方/,
      /复诊.{0,10}(?:没生成|没有生成|新记录)/,
    ],
    preconditions: [
      '确认配置的是处方模板（区分病历模板、现病史模板或打印模板），并区分个人模板与通用模板。',
    ],
    steps: [
      '进入【管理】页面的【问诊设置】，选择对应处方模板分类点击新建并保存。',
      '开处方时若搜不到已入库药品，核对库存信息中的药品类型与所开处方类型（如成药处方）是否一致。',
    ],
    exceptions: [
      {
        symptom: /搜不到|找不到|查不到/,
        label: '开处方搜不到已入库药品',
        guidance: '引导核对库存信息中的药品类型与所开处方类型是否一致，不代替客户判断具体药品分类。',
      },
      {
        symptom: /未收费.*(?:不能|无法|改不了)|没收费.*改不了/,
        label: '未收费却不能修改处方',
        guidance: '若处方已经执行，即使未收费也需先撤销执行才能修改处方。',
      },
      {
        symptom: /复诊.*(?:没有生成|没生成|没新建|原记录)/,
        label: '复诊未生成新接诊记录',
        guidance: '右下角显示“保存”说明仍在编辑原处方，需先保存使按钮变为“编辑”后再点复诊才会生成新记录。',
      },
      {
        symptom: /现病史.*模板|报错|失败/,
        label: '非处方模板或模板设置报错',
        guidance: '未找到现病史字段独立模板说明不可套用处方模板；出现报错需转人工核查。',
        escalate: true,
      },
    ],
  },
  {
    workflowId: '已接诊记录删除',
    module: '问诊',
    relatedWorkflowIds: ['补录历史处方'],
    routingPatterns: [
      /(?:已.{0,2}接诊|接诊记录|就诊记录|病历).{0,8}(?:删|删除)/,
      /接诊(?:时间|日期).{0,6}改/,
      /补录.{0,8}处方/,
    ],
    preconditions: [
      '先核实记录是否已保存并完成接诊，以及要删的是整条就诊记录还是处方内的药品。',
      '系统边界：已接诊记录不能直接删除，接诊时间实时生成无法修改，也不能补录历史处方，严禁承诺后台代删。',
    ],
    steps: [
      '已接诊记录不可直接删除；如仅调整用药可删除处方内药品，若处于候诊未接诊状态可办理退号。',
      '接诊时间由系统实时生成不可手动修改，历史处方不支持补录。',
    ],
    exceptions: [
      {
        symptom: /后台.*删|帮我删|代删|强行删/,
        label: '要求后台代删接诊记录',
        guidance: '不得承诺后台代删就诊记录或病历，须明确说明系统边界，必要时转人工进一步解释。',
        escalate: true,
      },
      {
        symptom: /已收费|收费|退费|报错|失败/,
        label: '涉及已收费记录或删除报错',
        guidance: '涉及已收费就诊记录或报错异常，需核对收费与执行状态并转人工核实。',
        escalate: true,
      },
    ],
  },
];

const FACT_META: Record<
  RequiredDiagnosisFact,
  { label: string; confirmedValue: (state?: SessionDiagnosisState) => string | undefined }
> = {
  terminal: {
    label: '操作终端（电脑/手机/网页）',
    confirmedValue: (s) => (s?.terminal ? `终端=${s.terminal}` : undefined),
  },
  orderOpened: {
    label: '是否已打开对应原单详情页',
    confirmedValue: (s) => (s?.orderOpened ? '已打开原单' : undefined),
  },
  orderStatus: {
    label: '单据当前状态',
    confirmedValue: (s) => (s?.orderStatus ? `单据状态=${s.orderStatus}` : undefined),
  },
  account: {
    label: '当前登录账号类型/权限',
    confirmedValue: (s) => (s?.account ? `账号类型=${s.account}` : undefined),
  },
  preview: {
    label: '是否可见打印预览',
    confirmedValue: (s) => (s?.preview ? `打印预览=${s.preview}` : undefined),
  },
};

/**
 * 按已命中的 workflowIds 优先匹配业务流程骨架；若未提供或未命中，则按 routingText 兜底识别（最多返回 2 条）。
 */
export function findWorkflowSpecs(
  workflowIds: readonly string[] = [],
  routingText = '',
): WorkflowProcessSpec[] {
  const matched: WorkflowProcessSpec[] = [];
  const seen = new Set<string>();
  const add = (spec: WorkflowProcessSpec) => {
    if (!seen.has(spec.workflowId)) {
      seen.add(spec.workflowId);
      matched.push(spec);
    }
  };

  if (workflowIds.length > 0) {
    for (const id of workflowIds) {
      const exact = workflowSpecs.find((s) => s.workflowId === id);
      if (exact) {
        add(exact);
        continue;
      }
      const related = workflowSpecs.find((s) => s.relatedWorkflowIds?.includes(id));
      if (related) add(related);
    }
  }

  if (matched.length > 0) {
    return matched.slice(0, 3);
  }

  const clean = routingText.replace(/\s+/g, '');
  if (!clean) return [];

  for (const spec of workflowSpecs) {
    if (spec.excludeRoutingPattern?.test(clean)) continue;
    if (spec.routingPatterns?.some((re) => re.test(clean))) {
      add(spec);
      if (matched.length >= 2) break;
    }
  }

  return matched;
}

/**
 * 在已匹配的流程骨架中识别常见异常分支（优先匹配客户当前表述，其次结合 diagnosisState 已确认异常信号）。
 */
export function matchWorkflowException(
  specs: readonly WorkflowProcessSpec[],
  userText: string,
  diagnosisState?: SessionDiagnosisState,
): MatchedWorkflowException | undefined {
  if (!specs.length) return undefined;
  const cleanUser = userText.replace(/\s+/g, '');

  for (const spec of specs) {
    for (const ex of spec.exceptions) {
      if (cleanUser && ex.symptom.test(cleanUser)) {
        return {
          workflowId: spec.workflowId,
          module: spec.module,
          label: ex.label,
          guidance: ex.guidance,
          escalate: Boolean(ex.escalate),
        };
      }
    }
  }

  if (!diagnosisState) return undefined;
  const diagSignals: string[] = [];
  if (diagnosisState.editButton === '未显示') diagSignals.push('没有修改按钮未显示');
  else if (diagnosisState.editButton === '灰色') diagSignals.push('修改按钮灰色点不了');
  if (diagnosisState.preview === '未显示') diagSignals.push('没有打印预览');
  if (diagnosisState.errorText) diagSignals.push(diagnosisState.errorText.replace(/\s+/g, ''));
  const lastVisualErr = diagnosisState.visualTrail?.at(-1)?.errorText;
  if (lastVisualErr) diagSignals.push(lastVisualErr.replace(/\s+/g, ''));

  const signalText = diagSignals.join(' ');
  if (!signalText) return undefined;

  for (const spec of specs) {
    for (const ex of spec.exceptions) {
      if (ex.symptom.test(signalText)) {
        return {
          workflowId: spec.workflowId,
          module: spec.module,
          label: ex.label,
          guidance: ex.guidance,
          escalate: Boolean(ex.escalate),
        };
      }
    }
  }

  return undefined;
}

/**
 * 将匹配到的业务流程骨架格式化为简洁的 Prompt 上下文块：
 * - 明确标注仅作理解与核对指引，必须以正式知识库资料和业务核对要求为最终操作依据；
 * - 自动对照 diagnosisState，显式跳过已确认事实，避免重复追问客户。
 */
export function formatWorkflowSpecContext(
  specs: readonly WorkflowProcessSpec[],
  diagnosisState?: SessionDiagnosisState,
  matchedException?: MatchedWorkflowException,
): string | undefined {
  if (!specs.length) return undefined;

  const lines: string[] = [
    '【业务流程骨架（前置条件/操作步骤/异常处理）】仅用于辅助理解业务顺序与核对边界，严禁直接照搬此标题或编造下方正式资料中未出现的菜单、按钮、步骤或后台承诺；所有操作答复仍须严格以正式资料和业务核对要求为依据。',
  ];

  for (const spec of specs) {
    const blocks: string[] = [
      `流程：${spec.workflowId}（模块：${spec.module}）`,
      `前置条件：${spec.preconditions.join('；')}`,
      `操作步骤：${spec.steps.map((step, i) => `${i + 1}. ${step}`).join(' ')}`,
      `异常处理：${spec.exceptions.map((ex) => `${ex.label}→${ex.guidance}${ex.escalate ? '（必要时转人工）' : ''}`).join('；')}`,
    ];

    if (spec.requiredFacts?.length) {
      const confirmed: string[] = [];
      const pending: string[] = [];
      for (const fact of spec.requiredFacts) {
        const meta = FACT_META[fact];
        const value = meta.confirmedValue(diagnosisState);
        if (value) confirmed.push(value);
        else pending.push(meta.label);
      }
      if (confirmed.length > 0) {
        blocks.push(`已确认前提（跳过勿重复询问）：${confirmed.join('、')}`);
      }
      if (pending.length > 0) {
        blocks.push(`待核对前提：${pending.join('、')}`);
      } else if (confirmed.length > 0) {
        blocks.push('待核对前提：关键前提均已确认，勿再重复追问');
      }
    }

    lines.push(blocks.join('\n'));
  }

  if (matchedException) {
    lines.push(
      `当前命中异常分支：${matchedException.workflowId} · ${matchedException.label} → ${matchedException.guidance}${
        matchedException.escalate ? '（若正式资料无法支持或需核实后台状态，请只输出 [NEED_HANDOFF]）' : ''
      }`,
    );
  }

  return lines.join('\n\n');
}
