import { parseChoice, type BusinessChoice } from '../domain/business.js';
import {bindingCheck,expiryField} from '../domain/workflows.js';
import { buildClarifyingQuestion, isVagueUserQuery } from '../kb/synonyms.js';
import type { DiagnosisActionGoal } from '../store/memoryStore.js';
import {missingSavedPrescription} from './targetedQuestions.js';

const drugSearch = /(?:药.*(?:搜不到|找不到|查不到|搜索不到)|(?:搜不到|找不到|查不到|搜索不到).*药)/;
const stockReturn = /退费|钱.*退|退了钱|退过钱|退了款/;

// 两个软件页面的包装数量对照，不据此推算疗程或用药剂量。
export function comparesBillQuantity(text: string): boolean {
  if (!text.includes('处方') || !text.includes('收费') || /给(?:病人|患者)|该发|能发|拿几|开几|打几|治疗|诊断|医嘱/.test(text)) return false;
  if (/剂量|用药|用法|用量|怎么开|吃|服用|注射|几次|几天|能用|能开|该开|应该开|合理吗|过敏|禁忌|相互作用|不良反应/.test(text)) return false;
  const packs = text.match(/[零一二两三四五六七八九十百\d]+(?:瓶|盒|袋|支|包|板)/g);
  return /数量.{0,5}(?:不对|不一致|对不上|多了|重复)|多出一行|多了一行/.test(text) ||
    (!!packs && packs.length >= 2 && /显示|变成|变为|多收|多了|重复/.test(text));
}

export function isSoftwarePrescription(text: string): boolean {
  return /处方/.test(text) && (
    missingSavedPrescription(text) ||
    /(?:补录|补登|补写)(?:以前|之前|昨天|过去|历史|前几天)的?处方|(?:以前|之前|昨天|过去|历史)的?处方(?:记录)?(?:可以|能|怎么|如何)?补录/.test(text) ||
    /打印|模板|字体|纸张|页边距|预览|打不出|分次发药|分批发药|修改处方|改处方/.test(text) ||
    /删(?:除|掉)?处方|处方.{0,4}(?:删|收费|退费|退药|发药|挂单|议价|审核|调配|签名|撤销|执行|保存|编辑|复制|导入|导出|显示|状态|类型|历史|记录|作废|找不到|改不了|不能改)|(?:删|退费|退药|发药|挂单|审核|调配|撤销|执行|保存|编辑|复制|导入|导出|未收费|已收费|已执行|改不了|不能改).{0,4}处方/.test(text) ||
    drugSearch.test(text)
  );
}

const PAGE_WHITELIST_PATTERNS: Array<[string, RegExp]> = [
  ['发货单导入', /发货单导入/],
  ['码上放心入库', /码上放心入库/],
  ['采购入库', /采购入库/],
  ['库存信息', /库存信息/],
  ['临时盘点', /临时盘点/],
  ['全量盘点', /全量盘点/],
  ['报损出库', /报损出库|新增报损/],
  ['零售收费', /零售收费/],
  ['医保对码', /医保对码/],
  ['打印设置', /打印设置/],
  ['问诊设置', /问诊设置/],
  ['收费设置', /收费设置/],
  ['数据权限', /数据权限/],
  ['GSP验收记录', /gsp.*验收|验收记录/i],
  ['患者管理', /患者管理/],
  ['预约挂号', /预约挂号/],
  ['卡项管理', /卡项管理/],
  ['药房', /(?:在|进|进入|到)药房|药房(?:页面|菜单|里)/],
];

function extractSafeQuotedError(text: string): string | undefined {
  const m = text.match(/(?:提示|报错|显示错误|弹出)(?:了|为|内容为)?[：:\s]*[“"「『]([^”"」』\r\n]{2,50})[”"」』]/)
    ?? text.match(/(?:报错|错误提示|错误码)[：:]\s*([^\r\n，,。！？?!]{2,50})/);
  const candidate = m?.[1]?.trim();
  if (!candidate) return undefined;
  // 过滤手机号、身份证号、链接与邮箱，避免隐私进入诊断槽
  if (/1[3-9]\d{9}|\d{15,18}[xX]?|https?:\/\/|\S+@\S+\.\S+/.test(candidate)) return undefined;
  return candidate.slice(0, 60);
}

/** 从本轮客户文本和视觉识别结果中提取可确认的结构化诊断槽位 */
export function extractDiagnosisPatch(
  text: string,
  vision?: { module?: string; page?: string; terminal?: string; errorText?: string },
): {
  terminal?: '电脑' | '手机' | '网页';
  module?: string;
  page?: string;
  errorText?: string;
  actionGoal?: DiagnosisActionGoal;
} {
  const compact = text.replace(/\s/g, '');
  const patch: {
    terminal?: '电脑' | '手机' | '网页';
    module?: string;
    page?: string;
    errorText?: string;
    actionGoal?: DiagnosisActionGoal;
  } = {};

  const isGsp = /验收记录|gsp/i.test(compact) || vision?.page === 'GSP验收记录';
  // 明确纠正终端时以肯定的后半句为准，保留全文用于业务和安全判断。
  const terminalText = compact.replace(/(?:不是|不用|并非)(?:用的?)?(?:手机|电脑|网页|客户端|移动端|安卓|苹果手机|浏览器|pc端|iphone|app端)(?:端|版)?[，,。]*(?=(?:而?是|我用|现在用|用的|在)?(?:手机|电脑|网页|客户端|移动端|安卓|苹果手机|浏览器|pc端|iphone|app端))/ig,'');
  const mentionsMobile = /手机|移动端|安卓|iphone|app端/i.test(terminalText);
  const mentionsDesktop = /电脑|pc端|windows|客户端/i.test(terminalText);
  const mentionsWeb = /网页(?:版|端)|浏览器|mac电脑|mac系统|苹果电脑/i.test(terminalText);
  if (mentionsMobile && !mentionsDesktop && !mentionsWeb) patch.terminal = '手机';
  else if (mentionsDesktop && !mentionsMobile && !mentionsWeb) patch.terminal = '电脑';
  else if (mentionsWeb && !mentionsMobile && !mentionsDesktop) patch.terminal = '网页';
  else if (!isGsp && (vision?.terminal === '电脑' || vision?.terminal === '手机' || vision?.terminal === '网页')) {
    patch.terminal = vision.terminal;
  }

  if (vision?.module && vision.module !== '未知') {
    patch.module = vision.module;
  } else {
    const modulePatterns: Array<[string, RegExp]> = [
      ['医保与追溯码', /码上放心|追溯码|医保对码|医保编码|医保代码/],
      ['库存管理', /采购入库|库存信息|临时盘点|全量盘点|盘点|报损|验收记录/],
      ['收费与药房', /零售收费|收费单|退费|退药|药房|重新收费/],
      ['问诊', /接诊|处方模板|开处方|输注处方|病历/],
      ['管理菜单', /打印设置|数据权限|收费设置|问诊设置/],
    ];
    for (const [mod, re] of modulePatterns) {
      if (re.test(compact)) {
        patch.module = mod;
        break;
      }
    }
  }

  if (vision?.page && vision.page !== '未知') {
    patch.page = vision.page;
  } else {
    for (const [pageName, re] of PAGE_WHITELIST_PATTERNS) {
      if (re.test(compact)) {
        patch.page = pageName;
        break;
      }
    }
  }

  if (vision?.errorText?.trim()) {
    patch.errorText = vision.errorText.trim().slice(0, 120);
  } else {
    const quotedErr = extractSafeQuotedError(text);
    if (quotedErr) patch.errorText = quotedErr;
  }

  const goalMatches: Array<[DiagnosisActionGoal, RegExp]> = [
    ['重新收费', /重新收费|重收/],
    ['退费', /退费|部分退/],
    ['退药', /退药/],
    ['修改原单', /(?:采购入库单|入库单|原单).{0,10}(?:修改|填错|录错|写错|输错|改错)/],
    ['新增入库', /(?:新到货|刚到货|补货|新进货).{0,8}入库|手动入库|一键入库/],
    ['盘点核对', /临时盘点|全量盘点|盘点/],
    ['删除', /删(?:除|掉)?(?:接诊|就诊|病历|处方|档案)/],
    ['打印', /打印|打不出/],
    ['扫码', /扫码|扫追溯码|扫条形码|扫条码/],
    ['绑定', /绑定(?:码上放心|药师帮)|(?:码上放心|药师帮).{0,6}绑定/],
  ];
  for (const [goal, re] of goalMatches) {
    if (re.test(compact)) {
      patch.actionGoal = goal;
      break;
    }
  }

  return patch;
}

// 场景词只参与召回，不作为客户事实或操作依据。
export function analyzeClinicTurn(text: string, followUp = false) {
  const compact = text.replace(/\s/g, '');
  const queries: string[] = [];
  let question: string | undefined;
  if(!followUp && /^(我想|请问|怎么|如何|想)?(设置打印|打印设置|打印不出来了?)[吗呢？?。]*$/.test(compact)){
    question='老师您好，请问您是要打印处方、收费单还是其他单据呀？您是想调整打印设置，还是点打印后没有出纸呢？';
  } else if (!followUp && /打印机.{0,5}(打不开|开不了|没反应)/.test(compact) && !/指示灯|电源|开机|连接|报错/.test(compact)) {
    question='老师您好，别急哈，请问打印机现在是无法开机，还是能正常开机、但点打印后没反应呢？如果有报错提示，方便直接发张完整截图或提示文字给我看看~';
  } else if (!followUp && /处方|病历|小票|收费单|打印机/.test(compact) && /打印不出|打印不了|点打印.{0,8}没反应/.test(compact) && !/医嘱|签名|调配|审核|诊疗项目|不显示|提示|报错|没反应了|有反应|空白|预览|驱动/.test(compact)) {
    question='老师您好，请问点击打印后是完全没反应、弹出了报错，还是已经出纸但内容不完整呀？方便说一下具体表现，或者发张完整的报错截图给我看看~';
  } else if (/扫码枪/.test(compact)&&/连|安装/.test(compact)&&!/有线|无线|蓝牙|USB|已经连接/.test(compact)) {
    question='老师您好，请问您用的是有线扫码枪还是无线扫码枪呀？我按对应方式给您说步骤~';
  } else if (!followUp && /库存.{0,6}(不对|对不上|不一致)/.test(compact) && /录入|录进去|导入|增加/.test(compact) && !/一直不对|盘点|退费|发药|新到货/.test(compact)) {
    question='老师您好，想确认一下您是首次把库存导入系统，还是已有库存和实际数量对不上、需要盘点核对呢？';
  } else if (/改库存|库存数(?:量)?.{0,5}(改|调|增加)|调整库存|加库存/.test(compact) && !/入库|账实|实际|对不上|盘点|差异|退药|退费|发药|出库|不一致|不对|进货|补货/.test(compact)) {
    question='老师您好，麻烦确认一下：您是店里新到货需要采购入库，还是系统库存和实际数量对不上需要调整呀？';
  } else if (/码上放心|马上放心/.test(compact) && /怎么做|怎么弄|怎么操作|怎么用/.test(compact) && !/入驻|绑定|登录|导入|上传|入库|出库|发货|追溯|采集/.test(compact)) {
    question='老师您好，请问您现在是要操作码上放心的入驻绑定、采购入库，还是出库上传呀？告诉我具体哪一步，我马上发您操作指引~';
  } else if (/系统|软件/.test(compact)&&/卡顿|很慢|有点慢|特别慢/.test(compact)&&!/功能|页面|入库|打印|问诊|收费|都慢|都要慢/.test(compact)) {
    question='老师抱歉影响您使用了，请问是哪一个页面或哪一步操作比较慢呀？其他功能打开速度还正常吗？';
  } else if (/上传失败|上传不了/.test(compact)&&!/报错|提示|错误码/.test(compact)) {
    question='老师您好，上传失败时页面上弹出什么提示了呀？麻烦把报错文字告诉我，或者直接发一张完整的报错截图，我马上帮您看~';
  } else if (/已.{0,4}收费/.test(compact)&&/删除/.test(compact)&&!/病历|处方|记录|药品|单据|患者|项目/.test(compact)) {
    question='老师您好，想跟您确认一下具体要删除哪一项呀？是收费单、问诊记录，还是单据里的某个项目呢？';
  } else if (/医保编?码|医保代码/.test(compact) && /哪里找|在哪|怎么查|哪里查|怎么找/.test(compact)
      && !/医生|医师|药品|药物|药材|诊疗|项目|机构|护士|对码|两定|D开头/i.test(compact)) {
    question = '老师您好，请问您要查的是医生的医保代码，还是药品或诊疗项目的医保编码呀？';
  } else if (/医保编码|医保代码/.test(compact) && /医生|医师|D开头/i.test(compact)) {
    queries.push('医保编码去哪里找');
  } else if (/医保编码|医保代码/.test(compact) && /药品|药物|药材/.test(compact)) {
    queries.push('医保对码的操作流程');
  } else if (stockReturn.test(compact) && /库存|数量|没回来/.test(compact)) {
    queries.push('收费设置 退费同时退药', '药房 退药', '库存信息 变动记录');
    if (!/退药|药房|只.{0,4}退.{0,2}费|只退了钱/.test(compact)) question = '老师您好，麻烦核对一下：您当时是只在收费页面退了费，还是也在药房操作了退药呀？';
  } else if (drugSearch.test(compact)) {
    if (!/处方|问诊|库存|零售|入库|药房|收费/.test(compact) || (/库存.{0,3}有/.test(compact) && !/处方|问诊|零售|收费/.test(compact))) {
      question = '老师您好，请问您是在开处方时搜不到这个药，还是在库存信息里也搜不到呀？';
    }
    if (/处方|问诊/.test(compact)) queries.push('问诊 开处方 搜不到药品');
    if (/库存|入库/.test(compact) && !/库存.{0,3}有/.test(compact)) queries.push('库存信息 搜不到药品');
  } else if (/打印|打不出/.test(compact)) {
    if (!followUp && /没反应|打印不了|打不出|打不了|打印不出|打印空白/.test(compact) &&
        !/纸张|尺寸|规格|横向|竖向|医嘱|签名|诊疗|预览|报错|提示|其他软件|别的软件|其他文档|别的文档|蓝牙|有线|驱动|模板|无法开机|开不了机|不通电|坏了/.test(compact)) {
      question = '老师您好，请问打印时是其他软件也打不了，还是只有光谱云诊点击打印没反应呀？点打印后能看到打印预览或提示吗？';
    } else if (/处方|病历|小票|检验|收费单/.test(compact)) {
      queries.push('打印设置 ' + compact.slice(0, 60));
    } else if (/打印不了|打不出|打印不出|打印空白/.test(compact)) {
      question = buildClarifyingQuestion('打印不了');
    }
  } else if (/追溯码/.test(compact) && !/入库|出库|发药|收费|码上放心/.test(compact) && /扫|采集/.test(compact)) {
    question = '老师您好，请问您是在采购入库还是收费发药时扫追溯码呀？目前用的是手机还是电脑呢？';
  }
  if (!question && !queries.length && isVagueUserQuery(text)) question = buildClarifyingQuestion(text);
  return { question, queries, contextual: followUp || queries.length > 0 || isSoftwarePrescription(text) };
}

const prompts = {
  terminal: '老师您好，请问您是在电脑客户端、网页版还是手机 App 上操作的呀？',
  page: '老师您好，方便说一下您是在哪个页面操作的、点了哪个按钮吗？也可以直接发张完整截图给我看看~',
  status: '老师您好，麻烦看下这笔单据目前显示是什么状态呀？方便的话也可以发张完整的页面截图给我~',
  error: '老师您好，操作后页面上有什么提示呀？麻烦发一下报错文字，或者直接发张完整的报错截图给我看看~',
  document: '老师您好，请问涉及的是哪一种单据呀（比如处方单、收费单、采购入库单或病历）？',
  action: '老师您好，想确认一下您这边具体想完成什么操作呢？比如新增录入、修改原单还是退费退药呀？',
};
export type SearchPlanMissing = keyof typeof prompts;
export type SearchPlan = {
  business?: BusinessChoice;
  queries: string[];
  question?: string;
  missing?: SearchPlanMissing;
  escalate?: boolean;
};

// 模型只能选择预设问题，不能将自由生成的文本直接发给客户。
export function parseSearchPlan(raw: string): SearchPlan | undefined {
  try {
    const data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
    if (data.action === 'handoff') return { queries: [], escalate: true };
    if (data.action === 'ask' && typeof data.missing === 'string' && Object.hasOwn(prompts, data.missing)) {
      const missing = data.missing as SearchPlanMissing;
      return { queries: [], question: prompts[missing], missing };
    }
    if (data.action !== 'search' || !Array.isArray(data.queries)) return;
    const queries = data.queries.filter((q: unknown) =>
      typeof q === 'string' && q.trim().length >= 2 && q.length <= 60 && !/[\r\n<>]/.test(q)).slice(0, 3);
    const business=parseChoice(data.business);
    if (queries.length || business) return business ? { queries, business } : { queries };
  } catch {
    // 本地小模型可能返回非 JSON，保留原问题检索结果。
  }
}

/** 避免把需要核实现场状态的业务问题套用到相似菜单。 */
export function checkOperationContext(text:string):{ask?:string;reason?:string}{
  const q=text.replace(/\s/g,'');
  if(/没入库|未入库/.test(q)&&/已经用|已用|已经贴|己经贴|已售|已卖/.test(q))
    return {reason:'已使用但未入库的商品需核对实际业务记录'};
  if(/收费码|收款码/.test(q)&&/下载|在哪|哪里|怎么弄/.test(q))
    return {ask:'老师您好，请问您是想开通扫码收款，还是已经开通好了、想下载收款二维码呀？'};
  if(/手机|苹果|安卓/.test(q)&&!/平板|ipad/i.test(q)&&/打印/.test(q)&&/支持|能用|可以|能不能/.test(q)&&!/连接|型号|蓝牙|找不到|报错|不出/.test(q))
    return {ask:'老师您好，方便告诉我一下是哪款打印机吗？手机准备通过蓝牙还是同一个网络连接呢？'};
  if(/接诊人/.test(q)&&/固定|默认/.test(q)&&!/零售|挂号|问诊|接诊页面/.test(q))
    return {ask:'老师您好，您想固定的是零售收费页面的接诊人，还是挂号、问诊时的接诊人呀？'};
  if(/苹果|iPhone|iOS/i.test(q)&&!/平板|ipad/i.test(q)&&/打印/.test(q)&&/找不到|没有入口|不能打印|不支持|无法打印/.test(q))
    return {reason:'苹果端打印入口需按应用版本和设备核实，现有资料未说明适用范围'};
  if(/现病史/.test(q)&&/模板/.test(q)&&!/导入/.test(q))
    return {reason:'未找到现病史字段独立模板的版本说明，不能套用处方模板'};
  if(/药师帮/.test(q)&&/码上放心|马上放心/.test(q)&&/两个平台|两边|两套/.test(q)&&/入出库|出入库|都要/.test(q))
    return {reason:'发货单导入依据不足以确认跨平台操作要求，需核实双方业务流程'};
  if(/打印机/.test(q)&&/支持什么|支持哪|兼容什么|兼容哪/.test(q)&&!/型号|手机|电脑|蓝牙|安卓|苹果|票据/.test(q))
    return {ask:'老师您好，请问您准备在手机还是电脑上打印呀？主要是用来打印小票、处方还是医疗收费票据呢？'};
  if(/统计表|报表/.test(q)&&/加个|增加|新增/.test(q)&&/分类/.test(q)&&!/收费统计|库存统计|进销存统计/.test(q))
    return {ask:'老师您好，方便告诉我您现在看的是哪张报表吗？是希望按药品分类汇总数量金额，还是查看明细呢？'};
  if(/批号/.test(q)&&/批号列表|列表.*批号|加上批号/.test(q)&&!/扣减|退药|撤销/.test(q))
    return {ask:'老师您好，请问您是想在库存列表里直接看到批号，还是要核对出库时扣减了哪个批次呀？'};
  if(/盖章|公章/.test(q)&&/发给|发你|上传|寄|提交|打印/.test(q))
    return {ask:'老师您好，请问需要提交的是哪份材料、要交给哪个平台或部门呀？不同材料的盖章要求不太一样，我确认好再答复您~'};
  if(/预结算/.test(q)&&/不刷|不走医保|改自费|取消|退出/.test(q))
    return {reason:'预结算后变更支付方式需核对交易状态，不能用药品对码设置替代'};
  if(/^(不想|不|暂不|先不|暂时不)开通医保(结算)?[了。！!]*$/.test(q))
    return {ask:'老师您好，确认一下您是暂时不办理医保接入，还是已经开通了、只是这一笔想用自费结算呀？'};
  if(/医保/.test(q)&&/重新对码|重新匹配|对码.{0,6}(过期|有效期)|医保码.{0,10}(有效期|过期)/.test(q))
    return {reason:'医保对码状态和有效性需核实，不能根据一般操作说明判断'};
  if(/医保码|医保编码|医保代码/.test(q)&&/找不到|搜不到|查不到|没有对应/.test(q)&&/药|中成/.test(q))
    return {ask:'老师您好，请问是在药品档案里查不到医保编码，还是进入医保对码页面后找不到匹配项呀？方便的话也可以发张完整截图给我看看~'};
  if(/退费|退药/.test(q)&&/追溯码|追索码/.test(q)&&/上传|退回|重扫|再扫|退了/.test(q))
    return {reason:'退费后需分别核实退药、库存和追溯码上传状态'};
  if(/入库/.test(q)&&/没收到货|尚未收货|货还没到|未到货/.test(q))
    return {ask:'老师您好，请问您看到的是供应商平台上的发货单，还是光谱云诊里已经完成的采购入库单呀？'};
  if(/打印机|打印/.test(q)&&/其他软件|别的软件|其他地方|别的地方|文档能打|打印机没坏|打印机是好的/.test(q)&&/云诊|光谱|系统/.test(q)&&/打不了|不能打|打印不了|打不出|打印不出|没反应/.test(q)&&!/医嘱|签名|纸张|模板|诊疗项目/.test(q))
    return {ask:'老师您好，请问在光谱云诊里打印的是处方、收费单还是其他单据呀？点击打印后能看到预览或者报错提示吗？方便的话发张完整截图给我看看~'};
  if(/打印机/.test(q)&&/不管用|用不了|坏了/.test(q)&&!/开机|提示|报错|连接|卡纸/.test(q))
    return {ask:'老师您好，别急哈，请问是打印机无法开机，还是开机后点打印没有反应呀？如果页面有提示，也可以发张完整的报错截图给我看看~'};
  if(/采购|入库/.test(q)&&expiryField.test(q)&&/找不到修改|没有修改|看不到修改|修改按钮.*(?:灰|点不了|不显示)|无法修改|不能修改|改不了/.test(q))
    return {ask:'老师您好，麻烦看下您现在打开的是对应的采购入库单吗？请告诉我单据显示的状态，或者直接发一张完整的单据页面截图给我看看~'};
  if(/码上放心|马上放心/.test(q)&&/帮我查|帮忙查|帮我确认|帮忙确认|查一下我们|我这边.*成功了吗/.test(q)&&/绑定|绑好|绑上/.test(q))
    return {reason:'需要核实客户实际绑定状态'};
  if(!bindingCheck(q)&&/码上放心|马上放心/.test(q)&&/帮忙绑定|帮我绑定|关联了吗|绑定了吗|绑定了没/.test(q))
    return {ask:'老师您好，请问您目前是否已经入驻码上放心了呀？现在是准备首次绑定，还是要核实已有的绑定状态呢？'};
  if(/模板/.test(q)&&/帮我|帮忙|给我/.test(q)&&!/处方|病历|打印|收费|药品|医嘱/.test(q))
    return {ask:'老师您好，请问您说的是处方模板、病历模板，还是打印模板呀？'};
  if(/病历|接诊记录/.test(q)&&/删除|怎么删/.test(q)&&!/(?:不是|并非|不想|不要|无需|不用).{0,5}删/.test(q)&&!/已保存|已经保存|已完成|已接诊|已经接诊|已完诊/.test(q))
    return {ask:'老师您好，请问这份病历是否已经保存并完成接诊了呀？您想删除的是整条就诊记录，还是里面的处方内容呢？'};
  return {};
}
