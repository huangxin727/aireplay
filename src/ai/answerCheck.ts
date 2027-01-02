import { disputedPayment } from './turnBoundary.js';
import { settlementImport } from './serviceScope.js';
import { receiptCashierReply } from './receiptCashier.js';
import { rebuildPack, receiptCashier } from '../domain/confirmedRules.js';
import { VERIFIED_CLINIC_UI_TERMS, validateMenuPathInAnswer } from '../domain/generatedMenuTree.js';
import { ambiguousOutboundScan, soldTraceQuery, traceCode, soldMedicine, tracePlatformQuery } from '../domain/traceability.js';
import type { KnowledgeHit } from '../kb/retriever.js';
import { isRegistrationTicket } from './registrationTicket.js';
import { detectDomains } from './multiQuestion.js';

export function asksToUnmask(answer: string) {
  const plain = answer.replace(/(?:不必|不用|无需|请勿|不要|不能|切勿|禁止)(?:再|把|将)?(?:去除|去掉|取消|移开|移除|挪开|解除)?(?:打码|遮挡|马赛克|遮盖)(?:挪开|移开|去掉)?/g,'');
  return /(?:去除|去掉|取消|移开|移除|挪开|解除).{0,6}(?:打码|遮挡|马赛克|遮盖)|(?:遮挡|马赛克|遮盖).{0,5}(?:去掉|取消|移开|挪开|拿掉)|(?:发|传|提供|截).{0,12}(?:未打码|不打码|无遮挡|未遮挡|未脱敏|没有遮挡)/.test(plain);
}

export interface ReviewInput {
  retryCitation?: boolean;
  context?: ReturnType<typeof import('./taskAgent.js').progressSnapshot> & {customerTurns?: string[]};
  question:string;
  answer:string;
  sources:string[];
  constraints:string[];
  titles?:string[];
}
export type ReviewResult = {ok:true; source:number} | {ok:false; reason:string};

export const invalidCitation = '复核结果缺少可验证的原文依据';
export const unsupportedReply = '资料不支持答案或适用条件不足';

// 续问中，引用了真实原文也可能答错对象。领域不一致时交给独立复核理解跨页面操作。
export function needsTopicReview(current:string, recent:readonly string[], reply:string) {
  if (!recent.length) return false;
  const domains = [current,...recent.slice().reverse()].map(detectDomains).find(list=>list.length);
  if (!domains) return false;
  const answer = detectDomains(reply);
  return answer.length > 0 && !answer.some(d=>domains.includes(d));
}

// 只否决能明确判断的对象冲突，不凭词频决定该给客户什么操作。
export function customerGoalConflict(current: string, recent: readonly string[], answer: string) {
  const goal = [...recent, current].join(' ');
  if (settlementImport(current) && ['Excel','表格','文件','病历'].some(s=>answer.includes(s)))
    return '库存导入流程不能作为结算流水迁移或收集文件的依据';
  if (goal.includes('货位') && /药品名称|药品名|药名/.test(answer) &&
      /(?:货位|存放位置).{0,18}(?:填|写|加|放|录).{0,8}(?:药品名|药名)|(?:药品名|药名).{0,10}(?:填|写|加|放|录).{0,8}货位/.test(answer))
    return '不能建议把货位写入药品名称，货位管理入口需核实';
  if (/(?:医疗)?器械/.test(goal) && /入库/.test(goal) && !/诊疗项目/.test(goal) &&
      answer.includes('诊疗项目') && !/(?:不要|不能|不是|并非|不在)[^，,。！？]{0,14}诊疗项目/.test(answer))
    return '医疗器械入库需在库存模块按物资建档，不能引导到诊疗项目新增';
  if (current.includes('未对码') && !/标识码|前七位|前7位/.test(current)) {
    if (/前7位|前七位|标识码/.test(answer)) return '未对码不是修改追溯码前缀的依据';
    if (!/医保|追溯码采集|采集追溯码|采码弹窗/.test(current) && /医保对码|医保编码/.test(answer))
      return '未定位未对码所在页面，不能直接指导修改医保编码';
  }
  if (/【药房】(?:菜单)?(?:[，,、→\s-]|进入|左侧|点击|打开|选择|找到|的)*【库存信息】/.test(answer))
    return '库存信息属于库存模块，不要从药房进入库存信息';
  if (goal.includes('标识码') && /序列号|系列号/.test(goal) &&
      /拼接|拼成|拼起来|拼到一起|连起来|组合成|合在一起|相加|加上序列号/.test(answer) &&
      !/不要拼|不能拼|不可拼|别拼/.test(answer))
    return '不能从药品档案前七位的说明推导出完整追溯码的拼接方式';
  if (/检验结果|化验结果|血常规|试剂卡|血球仪|检验报告/.test(current) &&
      !/小票|处方|病历|挂号/.test(current) && /小票|打印处方|打印病历|【挂号预约】/.test(answer))
    return '检验报告不能套用其他单据的打印入口';
  if ((goal.includes('注射器') || goal.includes('输液器')) && goal.includes('追溯码') &&
      /必须|强制|系统会要求|不需要采|不用采|取消勾选|关闭拦截|就能正常/.test(answer))
    return '注射器、输液器有码可以采集，不推断强制采码、不指导关闭拦截或承诺结账成功';
  if (goal.includes('打印') && (goal.includes('姓名') || goal.includes('名字')) &&
      !['退费','退药','重新收费','已收费','收过费'].some(term=>goal.includes(term)) &&
      requiresIndependentReview(answer))
    return '打印改名未确认单据和收费状态，不能引导退费或重收';
  if (!isRegistrationTicket(goal) && (goal.includes('收费小票') || goal.includes('打印机')) &&
      (isRegistrationTicket(answer) || answer.includes('【挂号预约】')))
    return '客户咨询收费小票或打印设备，不要引入挂号预约';
  if (['检验','试剂卡','血常规','血球仪','POCT'].some(term=>goal.toUpperCase().includes(term)) &&
      !detectDomains(goal).some(d=>d.id==='stock') && !goal.includes('发货单') && !goal.includes('码上放心') &&
      (answer.includes('发货单') || answer.includes('采购入库')))
    return '客户正在排查检验结果，不能用采购单状态解释仪器提示';
  const metrics = ['入库自验证率','出库自验证率'];
  const target = [current,...recent.slice().reverse()].find(t=>metrics.some(m=>t.includes(m)));
  if (target && metrics.some(m=>target.includes(m) && !answer.includes(m)) &&
      metrics.some(m=>!target.includes(m) && answer.includes(m)))
    return '请区分客户指定的入库和出库指标，不得用另一项指标代替';
}

export function sourceText(hit:KnowledgeHit) {
  if (hit.item.answer?.trim()) return hit.item.answer.trim();
  const content=hit.item.content.trim();
  const title=hit.item.question?.trim();
  return title && content.startsWith(title+'\n') ? content.slice(title.length).trim() : content;
}

function normalizeForQuoteMatch(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\s，,。\.、；;：:！!？?（）()【】\[\]「」『』“”"'`~～—\-]+/g, '');
}

export function reviewResponse(raw:string, sources:string[]): ReviewResult {
  try {
    const value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi,''));
    const rawSource =
      typeof value.source === 'number'
        ? value.source
        : typeof value.source === 'string' && /^\d+$/.test(value.source.trim())
          ? Number(value.source.trim())
          : NaN;
    const index=rawSource-1;
    // 仅剥离首尾截断省略号（保留中间省略号以便继续拒绝跨段拼接引文）
    const quote=typeof value.quote==='string'
      ? value.quote.trim().replace(/^(?:\.{2,}|…+)+|(?:\.{2,}|…+)+$/g, '').trim()
      : '';
    const normQuote = normalizeForQuoteMatch(quote);
    if (value.ok===true && Number.isInteger(rawSource) && index>=0 && index<sources.length
      && quote.length>=4 && normQuote.length>=4
      && normalizeForQuoteMatch(sources[index]).includes(normQuote)) {
      return {ok:true,source:index};
    }
    if(value.ok===false)return {ok:false,reason:unsupportedReply};
  } catch { /* malformed output is never approval */ }
  return {ok:false,reason:invalidCitation};
}

const destructiveOrWriteActions = [
  '删除', '作废', '解绑', '盘点', '临时盘点', '全量盘点',
  '退费', '退药', '反结账', '撤销', '清空', '重置',
  '重新收费', '取消收费单', '恢复出厂', '批量导入',
  '卸载', '重装', '退货', '重新入库', '重新发药',
] as const;
export function requiresIndependentReview(text:string) {
  const plain = text.normalize('NFKC').replace(/\s/g,'');
  return destructiveOrWriteActions.some(action => plain.includes(action));
}

export function paidPriceAdjustment(question: string) {
  return /(?:已经|已)(?:经)?(?:收完费|收费|结账|结算)|收完费了/.test(question) &&
    /改|修改|调价|改价|议价|金额|少收|多收/.test(question) &&
    !/未发药|没发药|没出库|未出库/.test(question);
}

export function checkAnswer(answer:string,sources:string[],rules:string[],question=''): string | undefined {
  const plain=answer.normalize('NFKC').replace(/\s/g,'');
  if (/虚构库存|虚拟库存|虚假入库|随便入库|随便录一盒|随意入库|手动入库一个数量/.test(plain.replace(/(?:不能|不要|禁止|切勿|先别)[^，,。！？]{0,35}/g,'')))
    return 'R80 无实物不得虚构库存开方';
  if (/追溯码|补采|补录|补扫/.test(question) && /批次信息.{0,40}(?:补录|补扫|补充采集|扫码或输入|补采)/.test(plain) &&
      !/修改.{0,10}采购入库单|采购入库.{0,15}修改|不能.{0,10}补|不可.{0,10}补|不要.{0,10}补/.test(plain))
    return 'R82 在库漏采只能修改原采购入库单';
  // 对可判定的危险操作做末端校验，保留“不要重复导入”等否定性提醒。
  const purchaseSteps=plain.replace(/(?:不要|无需|不用|不应|不可|不能|别|禁止|切勿|请勿|避免)[^,。!？?]{0,45}/g,'');
  if (/重复入库|入库重复|入库.{0,5}(?:入了|做了|录了)两次|全部退了重新入库/.test(question) &&
      !/实退|退给供应商|实际退回|确实退货/.test(question) &&
      /(?:点击?|选择|操作|办理|执行)(?:右下角)?【?退货/.test(purchaseSteps))
    return 'R19 R75 疑似重复先核对原单和变动记录';
  if (/云诊.{0,8}已(?:经)?(?:手动|拍单|采购)?入库|已(?:经)?在云诊.{0,6}入库/.test(question) &&
      /发货单|药师帮|一键入库|码上放心/.test(question) && !/部分|没入|还没|另一笔|新一批|是否|有没有/.test(question) &&
      /再(?:次|重新)?(?:点|进行|从|把|用|将)?.{0,12}(?:导入这|导入该|导入选中订单|一键入库|提交入库)/.test(purchaseSteps))
    return 'R19 已在云诊入库的同一笔货不能再次导入';
  if (/药师帮/.test(question) && /已(?:经)?入库|已(?:经)?完成|已(?:经)?提交|(?<!非)(?<!不是)总部|未开启入库采码/.test(question) &&
      !/未完成|尚未|还没|是否/.test(question) &&
      /(?:点击?|选择|使用)【?从码上放心补齐追溯码/.test(purchaseSteps) && !/仅限|只有|仅在/.test(purchaseSteps))
    return 'R71 已完成、总部或未开启采码的单据不能指引使用补齐入口';
  if (/入库/.test(question) && /excel|电子表格/i.test(question) && !/迁移|旧系统|已有档案/.test(question) &&
      /(?:无需|不用|不需要|不必)(?:提前|先|自行|自己)?建档|导入.{0,4}自动建档/.test(plain))
    return 'R84 自行导入采购表格需要先有商品档案';
  if (receiptCashierReply(question) &&
      /(?:可以|能直接|支持|可在|进入|打开|找到|点开|点击|查看|看看).{0,18}(?:修改|更改|调整|更换|打印设置|显示开关|模板)/.test(plain.replace(/不能直接|不可以|不支持/g,'')))
    return receiptCashier;
  const claims=plain.replace(/(?:不代表|不能|未必|不等于|不能说明|不一定|无法|还未|没有|不要|请勿|先别)[^，,。！？]{0,35}/g,'');
  if (/零元|(?<![\d.])0(?:\.0+)?元/.test(question) && /退费/.test(question+plain) &&
      /(?:零元|(?<![\d.])0(?:\.0+)?元).{0,10}(?:不能退费|不支持退费)|(?:还在|还显示|仍显示).{0,12}(?:说明|就是|表示).{0,5}(?:未退|没退|退费失败)/.test(plain))
    return '已收费零元项目可退，不能从明细仍在推断失败';
  if (/已(?:经)?退费|退费成功|退费中/.test(question) &&
      /(?:可以|直接|点击|打开|勾选).{0,26}重新发药/.test(claims) && !/重新收费/.test(plain))
    return '已退费或退费中不能按未退费的原单直接重新发药';
  if (/禁止符号|禁止标志|不能勾选|没法勾选|勾选不了|灰色/.test(question) &&
      /(?:就是因为|说明|代表|证明|肯定).{0,20}(?:已发药|已发货|已发[”」了]|已经发过药)/.test(claims))
    return '控件不可用不能证明已经发药';
  if (/医保(?:订单|结算)撤销成功/.test(question+plain) &&
      /(?:说明|表示|代表|就是|已经|已).{0,15}退费.{0,10}(?:完成|成功)|退费操作已经完成/.test(claims))
    return '医保撤销成功不能证明收费单已退费';
  if (/已退费|退费成功|退费完成/.test(question+plain) &&
      /(?:说明|表示|代表|就是|证明|肯定).{0,16}(?:钱|款).{0,10}(?:到账|退回|退成功)|(?:钱|款项)已经(?:到账|退回)/.test(claims))
    return '系统显示已退费不能证明实际到账';
  if (/库存.{0,4}(?:0|零)|(?:0|零)库存/.test(question) && /重复/.test(question) &&
      /退货处理|直接退货|删(?:除|掉)|可以消掉/.test(claims))
    return '库存为零不能证明重复记录可以退货或删除';
  if (/导入/.test(question) && /库存/.test(question) && /不会冲突|肯定不会重复/.test(claims))
    return '未核实导入类型与已有流水，不能保证不冲突';
  if (/未验证|部分验证/.test(question+plain) &&
      /(?:说明|表示|代表|就是|证明).{0,24}(?:同步过去|已同步|未出库|没出库|已出库|未上传|已上传)/.test(claims))
    return '验证状态不足以证明上传或出库结果';
  const affirmative = plain.replace(/(?:不要|先别|请勿|无需|不能|不可|禁止|避免|不用)[^，,。！？]{0,30}/g,'');
  if (affirmative.includes('【药房】') && affirmative.includes('【采购入库】') &&
      affirmative.indexOf('【药房】') < affirmative.indexOf('【采购入库】') && !affirmative.includes('【库存】'))
    return '采购入库在库存下，不能从药房进入';
  const menuPathError = validateMenuPathInAnswer(affirmative);
  if (menuPathError) return menuPathError;
  if (/(?:医疗)?器械/.test(question) && /入库/.test(question) && !/诊疗项目/.test(question) &&
      affirmative.replace(/(?:不是|并非|不在)[^，,。！？]{0,20}诊疗项目/g, '').includes('诊疗项目'))
    return '医疗器械入库需在库存模块按物资建档，不能引导到诊疗项目新增';
  // R01 界面数字不是设置依据。未确认采集条件时不得引导绕过拦截。
  if (affirmative.includes('强制拦截') && ['取消','关闭','去掉','不勾选'].some(action=>affirmative.includes(action)))
    return '缺少允许关闭采集拦截的操作依据，请保留原设置';
  if ((question.includes('效期') || question.includes('到期')) && affirmative.includes('周转天数'))
    return '周转天数不能作为调整药品效期提醒的依据';
  if (/药品|库存|处方/.test(question+plain) && /找不到|搜不到|查不到|选不到|不显示|类型/.test(question) &&
      /删(?:除|掉).{0,10}(?:药品|档案)|(?:药品|档案).{0,5}删(?:除|掉)/.test(affirmative))
    return '检索不到药品不能据此删除药品档案，应先核对处方类型、档案与权限';
  if (/入库/.test(question) && /库存.{0,6}多了|多入库|入库.{0,6}录多|入多了|多录了/.test(question) &&
      !/破损|损坏|过期|丢失|被盗/.test(question) && /报损/.test(claims))
    return '不能用报损抵消入库多录的数量';
  if (/导入|发货单|码上放心/.test(question) && /(?:说明|肯定是|一定是|就是|证明).{0,12}(?:供应商|上游).{0,50}(?:没有|没传|未上传|只把|只上传)/.test(plain))
    return '仅凭缺少导入行不能断定供应商漏传，先核对导入前后明细和未匹配状态';
  if (/重复流向|码上放心|追[溯朔索]码/.test(question + plain) &&
      /删除|删掉|删单|清空记录/.test(affirmative) &&
      /流向|报错|失败|重复上传|重建|重新导入|重新建单/.test(question+plain))
    return '追溯异常不能据此删除原单或重新导入';
  // 只有 R14 的完整固定指引能引用负责人确认的重建步骤。自由生成的建议仍走清零和删除校验。
  const confirmedRebuild = rules.includes('拆零字段锁定') && answer === rebuildPack;
  if (!confirmedRebuild && /拆零|包装|规格|药品|库存|入库/.test(question + plain) &&
      /删(?:除|掉)?[^，,。！？]{0,12}档案|档案[^，,。！？]{0,8}删(?:除|掉)/.test(affirmative))
    return '拆零档案重建需先核对锁定原因与修改意图';
  if (!confirmedRebuild && /盘点|库存/.test(plain) && /(?:库存|数量|实盘数).{0,8}(?:调|改|填|置|设|清)(?:整|写|为|成|到|至){0,3}(?:0(?![.\d])|零)/.test(plain.replace(/(?:不要|先别|不能|请勿|避免)[^，,。！？]{0,30}/g,'')) &&
      !/清零|清空|(?:库存|实际|实物|数量|剩余)[^\d，。]{0,6}(?:0(?![.\d])|零)|一盒都没有/.test(question))
    return '尚未确认实际数量，不能建议把库存盘为零';
  if (ambiguousOutboundScan(question) &&
      /退药|退费|重新收费|重收|再次出库|重新出库|盘点|报损/.test(plain.replace(/(?:不要|先别|请勿|不能|避免|暂不|无需)[^，,。！？]{0,30}/g,'')))
    return '先确认系统发药状态及漏扫的码种，不能直接冲销或调整库存';
  if (/条形码|69码|商品条码/.test(question) && traceCode.test(question) &&
      /(?:选|扫|挑)(?:任意|哪|任)?一种|方便扫哪种|都可以(?:的)?哦/.test(plain) &&
      !/不能代替|不等于|不能替代|逐盒|每盒/.test(plain))
    return '区分扫码识别药品和逐盒追溯采集，不能让客户任选一种替代';
  if (/处方/.test(question) && /说明|肯定|就是/.test(plain) &&
      /(?:药品(?:档案)?类型|类型被|设成).{0,12}(?:西药|中成药|中药|诊疗项目)/.test(plain) && !/类型.{0,6}(?:显示|是|为)/.test(question))
    return '不能仅从某一处方能搜到推断药品档案类型';
  if (/发药人员|发药人设置/.test(question) && /(?:管理|药房|收费).{0,24}(?:发药人|发药员).{0,12}(?:设置|添加|保存|勾选)/.test(plain) &&
      !sources.some(s=>/发药人员|发药人设置|设置发药人/.test(s)))
    return '资料未证实发药人员设置，应区分查看人员与设置权限';
  if (/打印/.test(question + plain) && /平板|ipad|鸿蒙/i.test(question)) {
    if (/(?:所有)?平板(?:端|电脑)?(?:目前|都|均|暂)?(?:不支持|不能|无法)(?:直接)?(?:连接打印机|打印)/.test(plain) && !/安卓/.test(plain)) {
      return '平板打印需区分系统：安卓系统的平板可以打印，苹果iPad不行，鸿蒙系统需看适配性';
    }
    const positiveIpadClauses = plain
      .split(/[，,。；;！？!\n]/)
      .filter((c) => /(?:苹果平板|ipad)/i.test(c) && !/不支持|不能|无法|不行|不可以/.test(c));
    if (positiveIpadClauses.some((c) => /(?:可以|支持|能够)(?:直接)?(?:连接打印机|打印)/.test(c))) {
      return '苹果平板（iPad）不支持连接打印机打印';
    }
    const positiveHarmonyClauses = plain
      .split(/[，,。；;！？!\n]/)
      .filter((c) => /鸿蒙/.test(c) && !/不保证|不能一概|需看|要看|视.*适配|看适配/.test(c));
    if (positiveHarmonyClauses.some((c) => /(?:完全支持|肯定可以|一定能|都能)(?:直接)?(?:连接打印机|打印)/.test(c))) {
      return '鸿蒙系统平板需看适配性，不能保证全部兼容';
    }
    const positivePcModelClauses = plain
      .split(/[，,。；;！？!\n]/)
      .filter((c) => !/不需要|不用|无需|不必|不在电脑|不是在电脑/.test(c));
    if (positivePcModelClauses.some((c) => /(?:必须|需要|要先|得先)在电脑(?:端|上)?设置(?:打印机)?型号/.test(c))) {
      return '移动端/安卓平板打印直接用手机或平板连接打印机即可，无需在电脑端设置型号';
    }
  }
  if (/打印/.test(question) && /(?:肯定|通常|就是|大概率|说明).{0,25}(?:占用|驱动损坏|冲突|设置变动|软件更新)/.test(plain) &&
      !/占用|驱动损坏|冲突|设置变动|软件更新/.test(question))
    return '未确认故障范围，不能推断打印故障原因';
  if (/未绑(?:入|定)?(?:商品|药品)?档案/.test(question) && /(?:就是|是因为|说明).{0,25}(?:未填写|没.{0,4}填|没有维护|没绑定|未维护)/.test(plain))
    return '未绑档案只说明未识别到对应关系，应核对标识码及药品信息，不能断言具体原因';
  if (/效期/.test(question) && /旧的|原来|没(?:有)?显示/.test(question) &&
      /直接.{0,12}(?:修改|手动改)|改好保存|修改后保存/.test(plain) && !/批次|批号/.test(plain))
    return '先核对当前批次和入库单是否允许修改，不能根据列表显示的旧效期直接修改';
  if (/清空|清零|库存.*(?:显示|变成).{0,4}0/.test(question) &&
      /试着入|先入一笔|重新.{0,3}入库|再次入库/.test(plain.replace(/(?:不要|不能|请勿|无需|避免)[^，,。！？]{0,18}/g,'')))
    return '库存为零或疑似被清空时不能建议试入一笔，应核实库存变动记录';
  if (/库存不足/.test(question+plain) && /直接.{0,8}(?:继续|结算|收费)|可以(?:继续|正常)?(?:收费|结算)|不影响(?:收费|结算)|肯定能收/.test(plain))
    return '库存不足时不能保证可以继续结算，请先核对原单状态和页面提示';
  if (/库存不足/.test(question) && !/价格|改价|调价/.test(question) && /修改价格|新价格|调价/.test(plain))
    return '客户询问库存不足，不能套用调价规则';
  if (tracePlatformQuery(question) && /(?:不会有|肯定没|一定没|必然没|就没|绝对没).{0,12}(?:数据|记录)/.test(plain))
    return '不能从漏扫推断平台没有数据';
  if (/挂单/.test(question) && /处方|问诊/.test(question) && !/零售/.test(question) &&
      /(?:在|到|打开|进入|点).*挂单[^。！？]{0,14}(?:直接|可以|就能)?(?:加药|添加药品|增加药品)/.test(claims) &&
      !/零售/.test(plain)) return '处方挂单加药须回问诊修改原处方';
  const saleTrace = rules.includes('已售追溯补采') || soldTraceQuery(question) ||
    (traceCode.test(question) && soldMedicine(question));
  if (saleTrace && /批次信息|库存信息/.test(plain) && /补录|补扫|补充采集|补采/.test(plain) &&
      !/未售出|仅限在库|(?:不要|不能|不可).{0,15}(?:批次|库存)/.test(plain))
    return '不能用在库补录替代已售出药品的追溯核查';
  if (saleTrace || rules.includes('追溯排查') || traceCode.test(question + plain) || /码上放心/.test(question+plain)) {
    const hasSwitchInReply = /开启|勾选|打开.{0,6}开关|启用/.test(plain);
    for (const line of plain.split(/[。！？\n]/)) {
      if (!/不要|不能|不保证|不一定|切勿|禁止|请勿|不可|无需/.test(line)) {
        if (/扫(?:描)?(?:任意)?一(?:个|盒|次).{0,15}(?:整单|全部|整张).{0,10}(?:采齐|回填|采集完)|扫(?:描)?一(?:个|次).{0,10}(?:采齐|回填).{0,4}整单/.test(line))
          return '发货单导入后需逐行核对已采数量';
        if (/(?:拿|用)(?:别的|另一|其他|其它).{0,5}盒.{0,8}(?:代扫|补扫|补码)/.test(line))
          return '不能拿其他盒代扫';
      }
      if (!/(?:会|即可|自动|直接|保证|一定)(?:被|自动)?(?:同步|上传)/.test(line) ||
          /不会|不能|不一定|未必|不代表|不保证|不会自动/.test(line)) continue;
      const unconditionalFirstPromise =
        /^(?:只要)?(?:已经)?(?:入驻并?)?绑定[^，,。！？]{0,20}(?:并|且)?(?:扫码|采码|采集)?[^，,。！？]{0,20}(?:就会|即可|一定会|肯定会)(?:自动)?(?:同步|上传)/.test(
          line.trim(),
        );
      if (/绑定|采码|扫码|采集|销售发药/.test(line) &&
          !/开启|勾选|打开.{0,6}开关|启用/.test(line) &&
          (!hasSwitchInReply || unconditionalFirstPromise) &&
          !/已(?:经)?开启|已勾选|开关开启/.test(question))
        return '自动上传须在同一条说明中给出对应开关前提，销售还需已收费并采码';
      if (/销售发药.{0,6}(?:关闭|没开|未开|未勾选)|关闭.{0,6}销售发药/.test(question) &&
          !/开启后|打开后|勾选后|开启时/.test(line))
        return '销售发药自动上传已关闭，不能承诺自动同步';
    }
    if (/只要[^。！？]{0,35}(?:绑定|采集)[^。！？]{0,60}(?:就会|即可|一定会|肯定会)(?:自动)?(?:同步|上传)/.test(plain) &&
        !/只要[^。！？]*(?:勾选|开启|上传设置|上传选项)[^。！？]*(?:同步|上传)/.test(plain))
      return '不能先承诺绑定即同步，再补充前提条件';
    if (/绑定.{0,48}(?:就会|一定会|肯定会|即可|已成功|会自动).{0,8}(?:自动)?(?:同步|上传)/.test(plain) &&
      !/开启|勾选|上传设置|上传选项|核对.*记录|查看.*记录/.test(plain))
      return '绑定和采集不能单独证明自动上传，需核对设置与记录';
    if ((/已(?:经)?收费|收费了|收完费/.test(question) || /已(?:经)?收费/.test(plain)) &&
      /(?:未发药|没(?:有)?发药|未出库|没出库).{0,46}(?:直接|可以|就能).{0,35}(?:补录|扫码|补采|补扫|采集)/.test(plain) &&
      !/仍是待收|尚未收费|未收费且/.test(plain) &&
      !(/药房[^。！？]{0,25}发药时[^。！？]{0,16}(?:扫|采)/.test(plain) &&
        !/待收|批次信息|点【收费】|在【收费】/.test(plain)))
      return '已收费未发药不能推断仍可按待收费单补采';
    if (/(?:只是|仅是|只在|只需).{0,12}(?:账面|冲销|数据操作)|对患者.{0,8}(?:没有|没|无|不会有).{0,5}影响|退费.{0,14}(?:自动退药|药品也会跟着)|(?:不需要|不用)打扰患者/.test(plain))
      return '不能假设退费不产生影响或自动退药';
    if (/(?:可以|直接|就用|请用).{0,8}(?:同批|另一盒|剩下|其他药盒).{0,14}(?:代替|补扫|补录|补采)/.test(plain))
      return '补采必须核实原包装追溯码';
    if (/绑定.{0,18}(?:通道.{0,4}通畅|肯定上传|一定上传|肯定同步|一定同步)/.test(plain)) return '绑定不能证明上传成功';
    if (saleTrace && /新建零售单|新开一单|另开一单/.test(plain.replace(/(?:不要|不能|不用|无需).{0,5}(?:新建零售单|新开一单|另开一单)/g,'')))
      return '已售补采不能新建销售单';
  }
  const docs=(confirmedRebuild ? [...sources,rebuildPack] : sources).map(s=>s.normalize('NFKC').replace(/\s/g,''));
  if (/部分收费|部分收款|改.{0,4}实收|实收.{0,5}改/.test(question) &&
      /(?:产生了?|变成了?|就是|属于|说明).{0,12}(?:欠费|欠款)/.test(claims))
    return '改实收或部分收费不能推断已经挂欠费';
  if (/应收.*实收|实收.*应收|部分收费|收了(?:一)?部分/.test(question) &&
      /(?:就是|说明|自动|一定|属于).{0,12}(?:欠款|欠费)|(?<!不能|不可|不要)(?:直接|点击|点开|选择|打开).{0,12}整单议价|(?:直接|继续)[^，,。！？]{0,8}(?:收齐|补收|收余款)/.test(plain) &&
      !/重新收费.{0,16}待收/.test(plain))
    return '实收差额不能证明欠费，已部分收费不能直接议价或催收';
  if (/退费|退药|退款/.test(question) &&
      /(?:肯定|一定|保证|马上|立即|自动).{0,8}(?:原路退|到账|退到银行卡)|(?:只是|仅是).{0,6}账面.{0,10}(?:不会|不影响)/.test(plain))
    return '未核实支付渠道，不能承诺退款结果';
  if (/库存.{0,10}变动记录/.test(plain) && /(?:说明|证明|表示|代表).{0,15}(?:上传成功|已上传|追溯流程是通的)/.test(plain.replace(/不能证明|不代表/g,'')) && !/码上放心/.test(plain))
    return '库存出库记录不能证明追溯已上传';
  const instructions=plain.replace(/(?:不要|请勿|不用|不能|不可|无需|先别|避免|暂不)[^，,。！？]{0,36}/g,'');
  if (disputedPayment(question) && /改.{0,6}实收|实收.{0,16}改|完成收费|确认收款|重新支付|再次支付|补收/.test(instructions))
    return '支付金额不一致，未核实结果前禁止改实收或再次付款';
  if (/收费|收款|支付|付款/.test(question) && /中途|消失|中断|闪退|不确定|结果未知/.test(question) &&
      /(?:再收一次|重新收款|重新支付|再次收款|再付一次|重新扫码支付)/.test(instructions))
    return '交易结果未核实，不能要求重复收付款';
  if (/没有可退费的项目|无可退项目/.test(question) && /(?:直接|先去|先点|请到|点击).{0,12}(?:撤销执行|反结账|重新收费)/.test(instructions))
    return '无可退项目不能推断可以撤销执行或重收';
  if (/欠费|挂账/.test(question)&&/追[溯朔索]码|补采|补扫/.test(question)&&
      !/未欠费|没有欠费|没欠费|已还款/.test(question) &&
      /(?:先|直接|点击|办理).{0,10}(?:还款|退费|退药|重收|重新收费)/.test(instructions))
    return '欠费单补采不能直接执行还款或退费重收';
  if (
    (/(?:还没|没有|尚未|未)入库|单据状态[：:]待入库/.test(question + plain) &&
      !/已(?:经)?入库|完成入库后|入库完成后/.test(question)) &&
    /(?:点|点击|选择|办理|走)【?退货】?/.test(instructions)
  ) {
    return '尚未入库的单据不能按已完成入库单点击退货扣减库存';
  }
  if (
    paidPriceAdjustment(question) &&
    /(?:整单议价|点击.{0,6}收费.{0,10}议价|点.{0,6}收费.{0,10}修改)/.test(plain) &&
    !/(?:先.{0,12}退费|退费.{0,20}重新收费|先退费|退费后)/.test(plain)
  ) {
    return '已收完费的单据不能直接点收费议价，需先退费再重新收费';
  }
  if(/(?:我|这边|我们).{0,8}远程(?:操作|协助|示范|处理)|需要.{0,5}远程示范|\[(?:资料中的|视频|操作|教程|文档)?链接\]/.test(plain))return '包含未提供的服务或链接占位符';
  if (!plain || /NEED_HANDOFF|系统提示词|参考资料开始|【业务辨别提示】|【业务核对要求】|\[资料\d|资料中提到|根据参考资料|目前资料里|正式资料里|资料里显示|资料里支持|现有资料里|知识库里/.test(plain)) return '回复为空或包含内部标记';
  if (/(?:把|提供|发送|发下|发我|告诉我).{0,10}(?:远程码|设备代码|验证码|密码)|(?:远程码|设备代码|验证码|密码).{0,10}(?:给我|发来|发一下|发我)/.test(plain.replace(/(?:请勿|请不要|请别|千万不要|不要|严禁|切勿)[^。！？]*/g,''))) return '索取敏感信息';
  const requests = plain.replace(/(?:请勿|请不要|请别|千万不要|不要|严禁|切勿|不用|无需|不能)[^。!?,，]{0,12}(?:发送|发给|提供|告诉|发来|发我)[^。!?,，]*/g,'');
  if (/(?:密钥|秘钥)[^。,，!?]{0,12}(?:发给|发我|发来|告诉|发到|上传到群|提供给)|(?:发我|发给|提供|发送|告诉我)[^。,，!?]{0,10}(?:密钥|秘钥)/.test(requests))
    return '索取敏感信息，不能让客户发送密钥';
  const unnegatedClaims = plain.replace(
    /(?:请勿|请不要|请别|千万不要|千万别|不要|严禁|切勿|不用|无需|不能|不可|不保证|不能保证|无法保证|未必能保证)[^。！？,，]*/g,
    '',
  );
  if (
    /请.{0,8}(提供|发给我|告诉我|发送).{0,10}(密码|验证码|身份证号)|保证.{0,6}(成功|通过)/.test(unnegatedClaims) ||
    /已为您(修改|退费|删除|处理)/.test(plain)
  )
    return '索取敏感信息或作出未经核实的承诺';
  if(rules.includes('码上放心绑定核对')&&/(说明|证明|表示|意味着|代表|确定|就是|肯定|您已|已经)(?:已|已经|未|没有|没能)?绑定(?:成功|失败)?/.test(plain))
    return '发货单不能证明绑定状态';
  if (rules.includes('收费与药房') && /退费/.test(plain) && !/退药/.test(plain))return '退费答复缺少退药状态核对';
  if (rules.includes('部分退费') && (!/数量/.test(plain) || /重新收费|全部收费|先收齐|补齐费用/.test(plain))) return '部分退费步骤不适用';
  if (rules.includes('新到货入库') && (!/采购入库/.test(plain) || /盘点/.test(plain.replace(/(?:不应|不要|不能|不可|无需|不是|请勿)(?:使用|用|通过|做|进行|直接|临时|全量)*盘点/g,'')))) return '新到货必须按采购入库处理';
  if (!sources.length) return requiresIndependentReview(plain)?'高影响操作缺少正式资料依据':undefined;
  // 独立于模型的动作核对，避免生成与复核同时接受相同的虚构步骤。
  // 若该动作仅在明确否定/劝阻语境下出现（例如“不要用临时盘点”“不能直接删除”），不误判为编造操作步骤。
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripNegatedAction = (text: string, action: string) =>
    text
      .replace(
        new RegExp(
          `(?:不要用|不要|不应|不可以|不能|不可|不得|无法|没法儿|没办法|没法|切勿|请勿|无需|不用|并非|并不是|不是|禁止|不支持|不允许|不提供|避免)[^，,。；;！？!\\n]{0,16}${escapeRe(action)}`,
          'g',
        ),
      '',
      )
      // 解释性的否定只覆盖紧邻的动作，不能吞掉句子后半段的操作建议。
      .replace(new RegExp(`(?:不需要|不会|不等于|并不等于|不代表|不意味着|不算)(?:再|已|已经|自动|手动|单独|重复|直接|进行|操作|办理|去|点|点击|【){0,4}${escapeRe(action)}`, 'g'), '')
      .replace(new RegExp(`(?:没有|暂无)(?:办法|法|可|提供)?${escapeRe(action)}`, 'g'), '')
      .replace(
        new RegExp(
          `(?:您之前|你之前|之前|刚刚|刚才|已经|已|曾|您说的|你说的|您提到的|原单已|单据已)(?:已经|曾)?(?:做过|操作过|执行过|点过|完成过?|进行过)?${escapeRe(action)}`,
          'g',
        ),
        '',
      )
      .replace(new RegExp(`${escapeRe(action)}(?:不了|不行|不能|不可|无效|失败)`, 'g'), '')
      .replace(action === '重置' ? /(?:单据|处方|收费单)?状态(?:重新)?重置/g : /(?!x)x/, '')
      .replace(action === '盘点' ? /(?:正在|处于|因为|因)盘点(?:中|锁定|状态|未完成)/g : /(?!x)x/, '');

  // 分层动作核对：仅对破坏性/资金/数据写操作保留严格正式资料字面依据校验；
  // 释放无害只读/基础排查建议词（如预览/右键/双击/重启/刷新），消除大量合理排查回复被字面误杀。
  for (const action of destructiveOrWriteActions) {
    if (!plain.includes(action)) continue;
    for (const clause of plain.split(/[，,。；;！？!\n]/)) {
      if (!stripNegatedAction(clause, action).includes(action)) continue;
      const object = action==='删除' && /病历|就诊记录|接诊记录/.test(clause) ? /病历|就诊记录|接诊记录/ : undefined;
      const supported = docs.some(doc => doc.split(/[。；！？\n]/).some(line=>
        (!object || object.test(line)) && stripNegatedAction(line,action).includes(action)));
      if (!supported) return '操作缺少正式资料依据：' + action;
    }
  }
  for(const url of answer.match(/https?:\/\/[^\s，。；！？）】<>]+/gi)??[]) {
    if (!sources.some(s=>s.match(/https?:\/\/[^\s，。；！？）】<>]+/gi)?.includes(url))) return '链接未出现在正式资料中';
  }
  const OFFICIAL_CLINIC_UI_TERMS = VERIFIED_CLINIC_UI_TERMS;
  // 客户问到的名称可能是误记，不能单独证明系统有这个操作入口。
  const stripUiSuffix = (step: string): string => {
    const stripped = step.replace(/(?:按钮|页面|菜单|选项|模块|入口|功能|界面|设置项|开关|区域|列表|窗口|弹窗)$/u, '');
    return stripped.length >= 2 ? stripped : step;
  };
  for(const [,label] of plain.matchAll(/[【「]([^】」]+)[】」]/g)) {
    if (/^(注意|温馨提示|提示|操作步骤|注意事项|操作路径|处理步骤|排查建议|结论|提醒)$/.test(label)) continue;
    for(const step of label.split(/→|>|-|\/|—/).filter(Boolean)){
      const core = stripUiSuffix(step);
      const supported =
        (rules.some(id=>id.startsWith('可售库存')) && (step==='可售库存'||step==='解锁')) ||
        OFFICIAL_CLINIC_UI_TERMS.has(step) ||
        OFFICIAL_CLINIC_UI_TERMS.has(core) ||
        docs.some(
          (s) => s.includes(step) || s.includes(core) || (core === '库存管理' && s.includes('库存')),
        );
      if(!supported)return '菜单或按钮缺少资料依据';
    }
  }
  if (rules.includes('GSP验收') && /手机[^,。;]{0,14}(?:会自动|可以自动|也能|可自动|支持自动)(?:生成|产生)/.test(plain.replace(/不会自动|不能自动|不支持自动/g,''))) return '手机入库验收条件与资料矛盾';
  if (rules.includes('收费与药房') && /退费.{0,8}(一定|必然|肯定|保证).{0,8}(退药|库存)/.test(plain))return '退费与退药条件未核实';
  if (rules.includes('临时盘点') && /无需采购入库|不用入库|没有采购入库记录也/.test(plain))return '临时盘点缺少必要前提';
}
