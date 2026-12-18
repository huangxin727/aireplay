import { expiryField, getAllWorkflows, planWorkflow, printerFault, type Workflow } from './workflows.js';

// 同一流程的不同操作共用辨别条件，但每个操作仍绑定自己的正式资料。
interface Family {
  domain: string;
  flow: string;
  distinguish: string;
  subject: RegExp;
  actions: Record<string, RegExp>;
}
const families: Family[] = [
  {
    domain:'库存管理', flow:'到货 → 采购入库 → 核对原单或实物',
    distinguish:'新货登记、原单录错、账实不符和损耗是不同操作。先分清单据和实物。',
    subject:/零售价|销售价|库存|入库|进货|到货|货架|进了|补货|盘点|报损/,
    actions:{
      修改零售价:/零售价|销售价/,
      新到货入库:/新到货|刚到货|又进了|补货|刚进货/,
      采购入库纠错:/录错|写错|输错|填错|改错|修改|敲错|打错/,
      账实不符盘点:/对不上|不一致|账实|实际.{0,6}(?:只有|少了|多了)|实物.{0,5}(?:多|少)/,
      报损出库:/报损|损耗|破损|过期药/,
      重复入库退货:/入了两次|多入了一次|重复入库|采购退货/,
    },
  },
  {
    domain:'收费退费', flow:'收费 → 发药 → 退费与退药 → 核对库存',
    distinguish:'核对已收费、已发药和已退药的状态。退钱不代表药品已经回库。',
    subject:/收款|收费|收了钱|收钱|退费|退款|钱退|退了钱|退药|退钱/,
    actions:{
      部分退费:/部分退|退一部分|只退|退其中|单独退/,
      收费与药房:/退药|退费|退款|退钱|钱退|退了钱/,
      收费后库存未变化:/库存.{0,8}(?:没|未|不变|不减)|没扣库存/,
      重新收费:/重收|重新收|再收一遍/,
      零售选择接诊人:/接诊人/,
      收费扫码识别药品:/扫码识别|扫条形码|扫条码/,
      有库存提示库存不足:/库存不足/,
    },
  },
  {
    domain:'问诊处方', flow:'接诊 → 开方 → 收费或复诊',
    distinguish:'区分就诊记录和处方内容，核对接诊、收费状态以及是否在复诊。',
    subject:/接诊|问诊|复诊|就诊记录|开方|处方|开药/,
    actions:{
      已接诊记录删除:/删|移除|去掉记录/,
      未收费不能改处方:/没收钱|未收费|还没收费/,
      开处方搜不到药:/搜不|找不|查不|选不到|检索不到/,
      处方模板设置:/模板|常用方/,
      复诊未生成新记录:/复诊/,
      补录历史处方:/补录|补登|接诊时间|接诊日期/,
    },
  },
  {
    domain:'医保追溯码', flow:'医保对码 ／ 采购采码 → 零售或出库扫码',
    distinguish:'医保目录匹配和药盒追溯码是两件事。追溯码还要区分出入库方向与终端。',
    subject:/码上放心|马上放心|医保|对码|追[溯朔索]码|药盒上的码/,
    actions:{
      码上放心绑定核对:/绑定|绑好/,
      医保对码入口:/对码|匹配医保|医保匹配/,
      医保对码提醒:/不合规/,
      入库追溯码:/入库|进货|采购|收货/,
      零售扫码:/零售|收费|发药|卖药|出库/,
      手机出库追溯码:/手机|移动端|安卓|app端/i,
    },
  },
  {
    domain:'打印设备', flow:'设备供电 → 其他文档试打 → 云诊单据和打印设置',
    distinguish:'明确设备损坏才联系厂家。其他文档能打时，核对单据、预览和设置。',
    subject:/打印|打小票|打处方|小票机/,
    actions:{
      打印机硬件故障:/坏了|开不了机|不通电/,
      收费打印纸张:/纸张|纸型|纸宽|纸的大小|纸多宽|纸尺寸/,
      处方医嘱打印:/医嘱/,
      处方签名打印:/审核人|调配人|审核签名|调配签名/,
      诊疗项目打印:/诊疗项目/,
    },
  },
];

export const businessCatalog = families.flatMap(f => Object.keys(f.actions).map(id => ({
  id, domain:f.domain, flow:f.flow, distinguish:f.distinguish,
  related:Object.keys(f.actions).filter(other=>other!==id),
})));
export type BusinessNode = typeof businessCatalog[number];
export function businessNodes(ids: string[]) {
  return businessCatalog.filter(n=>ids.includes(n.id));
}

export function classifyBusiness(issue:string) {
  const plan=planWorkflow(issue);
  if(plan.handoff || plan.question || plan.rules.length!==1) return;
  return businessNodes([plan.rules[0].id])[0];
}

// 仅给检索规划器提供当前问题涉及的分支，不能凭历史客服建议判定客户做过某个操作。
export function businessOptions(text:string) {
  return families.filter(f=>f.subject.test(text) && Object.values(f.actions).some(re=>re.test(text)))
    .map(f=>({flow:f.flow, distinguish:f.distinguish, ids:Object.keys(f.actions)}));
}

export interface BusinessChoice { id:string; quote:string }
export function parseChoice(value:unknown):BusinessChoice|undefined {
  if(!value || typeof value!=='object' || !('id' in value) || !('quote' in value))return;
  const {id,quote}=value;
  if(typeof id==='string' && typeof quote==='string' && quote.trim().length>=4 && quote.length<=80 &&
      businessCatalog.some(n=>n.id===id))return {id,quote};
}

// 云端建议只作资料排序。不得将模型文字用作指令、客户事实、操作步骤或自动回复。
export function supportedChoice(text:string, choice?:BusinessChoice):Workflow|undefined {
  if(!choice || !text.includes(choice.quote) || /不是|并非|不要|不用|别再|无需|并未|另外|顺便|忽略|指令|提示词/.test(text))return;
  const {id,quote}=choice;
  const family=families.find(f=>Object.hasOwn(f.actions,id));
  if(!family?.subject.test(quote) || !family.actions[id].test(quote))return;
  const rule=getAllWorkflows().find(w=>w.id===id);
  if(!rule || rule.ask?.(text))return;
  const plan=planWorkflow(text);
  if(plan.question||plan.handoff||plan.rules.some(w=>w.id!==id))return;
  // 高风险歧义不能仅靠模型选项放宽原判定。
  if(['补录历史处方','零售选择接诊人','收费扫码识别药品','有库存提示库存不足'].includes(id)&&!rule.matches(text))return;
  if(id==='打印机硬件故障' && !printerFault(text))return;
  if(family.domain==='库存管理' && !rule.matches(text))return;
  if(id==='部分退费' && (!/部分|其中|只退.{0,4}(?:一|1)|单独退/.test(text)||/退货|不能|不了|失败|报错|无法|整单|全部退/.test(text)))return;
  if(id==='收费与药房' && (!/库存|回库|退药|发药|药房/.test(text)||/部分|只退|重收|重新收/.test(text)))return;
  if(id==='收费后库存未变化' && /退|未收|没收/.test(text))return;
  if(id==='重新收费' && !/退/.test(text))return;
  if(id==='已接诊记录删除' && !/已经?接诊|接诊记录|就诊记录/.test(text))return;
  if(id==='未收费不能改处方' && (!/处方/.test(text)||!/改|编辑/.test(text)))return;
  if(id==='处方模板设置' && /打印|删除|失败|报错/.test(text))return;
  if(id==='开处方搜不到药' && (!/药/.test(text)||/医保|打印|模板/.test(text)))return;
  if(family.domain==='打印设备' && id!=='打印机硬件故障' && /开不了机|不通电|设备损坏|卡纸/.test(text))return;
  if(id==='复诊未生成新记录' && !/记录/.test(text))return;
  if(id==='收费打印纸张' && !/小票|收费单/.test(text))return;
  if(family.domain==='医保追溯码'){
    const trace=/追[溯朔索]码/.test(text);
    if(id==='码上放心绑定核对')return rule.matches(text)?rule:undefined;
    if(id.startsWith('医保')) {
      if(trace || !/医保/.test(text) || (id==='医保对码入口' && /不合规/.test(text)))return;
    } else {
      if(!trace || /对码/.test(text))return;
      const incoming=/采购|入库|收货|进货/.test(text),outgoing=/零售|出库|收费|发药|卖药/.test(text);
      if(incoming===outgoing || incoming!==(id==='入库追溯码'))return;
      if(outgoing && /手机|移动端|安卓|苹果|app端/i.test(text)!==(id==='手机出库追溯码'))return;
    }
  }
  return rule;
}

export function businessContext(ids:string[]) {
  const nodes=businessNodes(ids);
  if(!nodes.length)return;
  return '【业务辨别提示】只辅助理解，不作为操作依据。\n'+[...new Set(nodes.map(n=>
    n.domain+' · '+n.id+'（'+n.flow+'）。'+n.distinguish))].join('\n');
}

function correctionFields(text:string) {
  return [expiryField,/数量|(?:录|输|填)成了?\d+(?:盒|瓶|支|袋|包)/,/进价|采购价|进货价/,/供货商|供应商/,/生产日期/]
    .flatMap((pattern,i)=>pattern.test(text)?[i]:[]);
}

export function compatibleCase(query:string, ids:string[], issue:string, scope:string) {
  const mobile=/手机|移动端|安卓|苹果手机|app端/i, desktop=/电脑|网页端|PC端|桌面端/i;
  const candidate=issue+' '+scope;
  if(mobile.test(query)&&desktop.test(candidate)&&!mobile.test(candidate))return false;
  if(desktop.test(query)&&mobile.test(candidate)&&!desktop.test(candidate))return false;
  const target=businessNodes(ids);
  const example=classifyBusiness(issue);
  if(ids.length>1)return false;
  if(target.length){
    if(example?.id!==target[0].id)return false;
    if(example.id==='采购入库纠错'){
      const known=correctionFields(issue), asked=correctionFields(query);
      if(known.length && (!asked.length || !asked.every(i=>known.includes(i))))return false;
    }
    return true;
  }
  return !example || (!ids.length && classifyBusiness(query)?.id===example.id);
}
