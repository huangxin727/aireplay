import { ambiguousOutboundScan, soldTraceQuery, traceCode, soldMedicine, tracePlatformQuery } from '../domain/traceability.js';
import type { KnowledgeHit } from '../kb/retriever.js';

export function asksToUnmask(answer: string) {
  const plain = answer.replace(/(?:不必|不用|无需|请勿|不要|不能|切勿|禁止)(?:再|把|将)?(?:去除|去掉|取消|移开|移除|挪开|解除)?(?:打码|遮挡|马赛克|遮盖)(?:挪开|移开|去掉)?/g,'');
  return /(?:去除|去掉|取消|移开|移除|挪开|解除).{0,6}(?:打码|遮挡|马赛克|遮盖)|(?:遮挡|马赛克|遮盖).{0,5}(?:去掉|取消|移开|挪开|拿掉)|(?:发|传|提供|截).{0,12}(?:未打码|不打码|无遮挡|未遮挡|未脱敏|没有遮挡)/.test(plain);
}

export interface ReviewInput {
  question:string;
  answer:string;
  sources:string[];
  constraints:string[];
  titles?:string[];
}
export type ReviewResult = {ok:true; source:number} | {ok:false; reason:string};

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
    const index=value.source-1;
    const quote=typeof value.quote==='string'?value.quote.trim():'';
    const normQuote = normalizeForQuoteMatch(quote);
    if (value.ok===true && Number.isInteger(value.source) && index>=0 && index<sources.length
      && quote.length>=4 && normQuote.length>=4
      && normalizeForQuoteMatch(sources[index]).includes(normQuote)) {
      return {ok:true,source:index};
    }
    if(value.ok===false)return {ok:false,reason:'资料不支持答案或适用条件不足'};
  } catch { /* malformed output is never approval */ }
  return {ok:false,reason:'复核结果缺少可验证的原文依据'};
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

export function checkAnswer(answer:string,sources:string[],rules:string[],question=''): string | undefined {
  const plain=answer.normalize('NFKC').replace(/\s/g,'');
  if (/药品|库存|处方/.test(question+plain) && /找不到|搜不到|查不到|选不到|不显示|类型/.test(question) &&
      /删(?:除|掉).{0,10}(?:药品|档案)|(?:药品|档案).{0,5}删(?:除|掉)/.test(plain.replace(/(?:不要|先别|请勿|无需|不能|不可|禁止|避免|不用)[^，,。！？]{0,30}/g,'')))
    return '检索不到药品不能据此删除药品档案，应先核对处方类型、档案与权限';
  if (/导入|发货单/.test(question) && /(?:说明|肯定是|一定是|就是|证明).{0,12}(?:供应商|上游).{0,50}(?:没有|没传|未上传|只把|只上传)/.test(plain))
    return '仅凭缺少导入行不能断定供应商漏传，先核对导入前后明细和未匹配状态';
  if (/重复流向|码上放心|追[溯朔索]码/.test(question + plain) &&
      /删除|删掉|删单|清空记录/.test(plain.replace(/(?:不要|先别|请勿|无需|不能|不可|禁止|避免|不用)[^，,。！？]{0,30}/g,'')) &&
      /流向|报错|失败|重复上传|重建|重新导入|重新建单/.test(question+plain))
    return '追溯异常不能据此删除原单或重新导入';
  if (/盘点|库存/.test(plain) && /(?:库存|数量|实盘数).{0,8}(?:调|改|填|置|设|清)(?:整|写|为|成|到|至){0,3}(?:0(?![.\d])|零)/.test(plain.replace(/(?:不要|先别|不能|请勿|避免)[^，,。！？]{0,30}/g,'')) &&
      !/清零|清空|(?:库存|实际|实物|数量|剩余)[^\d，。]{0,6}(?:0(?![.\d])|零)|一盒都没有/.test(question))
    return '尚未确认实际数量，不能建议把库存盘为零';
  if (ambiguousOutboundScan(question) &&
      /退药|退费|重新收费|重收|再次出库|重新出库|盘点|报损/.test(plain.replace(/(?:不要|先别|请勿|不能|避免|暂不|无需)[^，,。！？]{0,30}/g,'')))
    return '先确认系统发药状态及漏扫的码种，不能直接冲销或调整库存';
  if (/条形码|69码|商品条码/.test(question) && traceCode.test(question) &&
      /(?:选|扫|挑)(?:任意|哪|任)?一种|方便扫哪种|都可以(?:的)?哦/.test(plain) &&
      !/不能代替|不等于|不能替代|逐盒|每盒/.test(plain))
    return '区分扫码识别药品和逐盒追溯采集，不能让客户任选一种替代';
  if (/库存不足/.test(question+plain) && /直接.{0,8}(?:继续|结算|收费)|可以(?:继续|正常)?(?:收费|结算)|不影响(?:收费|结算)|肯定能收/.test(plain))
    return '库存不足时不能保证可以继续结算，请先核对原单状态和页面提示';
  if (/库存不足/.test(question) && !/价格|改价|调价/.test(question) && /修改价格|新价格|调价/.test(plain))
    return '客户询问库存不足，不能套用调价规则';
  if (tracePlatformQuery(question) && /(?:不会有|肯定没|一定没|必然没|就没|绝对没).{0,12}(?:数据|记录)/.test(plain))
    return '不能从漏扫推断平台没有数据';
  const saleTrace = rules.includes('已售追溯补采') || soldTraceQuery(question) ||
    (traceCode.test(question) && soldMedicine(question));
  if (saleTrace && /批次信息|库存信息/.test(plain) && /补录|补扫|补充采集|补采/.test(plain) &&
      !/未售出|仅限在库|(?:不要|不能|不可).{0,15}(?:批次|库存)/.test(plain))
    return '不能用在库补录替代已售出药品的追溯核查';
  if (saleTrace || rules.includes('追溯排查') || traceCode.test(question + plain)) {
    if (/只要[^。！？]{0,15}绑定[^。！？]{0,48}(?:就会|即可|一定会|肯定会)(?:自动)?(?:同步|上传)/.test(plain) &&
        !/只要[^。！？]*(?:勾选|开启|上传设置|上传选项)[^。！？]*(?:同步|上传)/.test(plain))
      return '不能先承诺绑定即同步，再补充前提条件';
    if (/绑定.{0,48}(?:就会|一定会|肯定会|即可|已成功|会自动).{0,8}(?:自动)?(?:同步|上传)/.test(plain) &&
      !/开启|勾选|上传设置|上传选项|核对.*记录|查看.*记录/.test(plain))
      return '绑定和采集不能单独证明自动上传，需核对设置与记录';
    if ((/已(?:经)?收费|收费了|收完费/.test(question) || /已(?:经)?收费/.test(plain)) &&
      /(?:未发药|没(?:有)?发药|未出库|没出库).{0,46}(?:直接|可以|就能).{0,35}(?:补录|扫码|补采|补扫|采集)/.test(plain) &&
      !/仍是待收|尚未收费|未收费且/.test(plain))
      return '已收费未发药不能推断仍可按待收费单补采';
    if (/(?:只是|仅是|只在|只需).{0,12}(?:账面|冲销|数据操作)|对患者.{0,8}(?:没有|没|无|不会有).{0,5}影响|退费.{0,14}(?:自动退药|药品也会跟着)|(?:不需要|不用)打扰患者/.test(plain))
      return '不能假设退费不产生影响或自动退药';
    if (/(?:可以|直接|就用|请用).{0,8}(?:同批|另一盒|剩下|其他药盒).{0,14}(?:代替|补扫|补录|补采)/.test(plain))
      return '补采必须核实原包装追溯码';
    if (/绑定.{0,18}(?:通道.{0,4}通畅|肯定上传|一定上传|肯定同步|一定同步)/.test(plain)) return '绑定不能证明上传成功';
    if (saleTrace && /新建零售单|新开一单|另开一单/.test(plain.replace(/(?:不要|不能|不用|无需).{0,5}(?:新建零售单|新开一单|另开一单)/g,'')))
      return '已售补采不能新建销售单';
  }
  const docs=sources.map(s=>s.normalize('NFKC').replace(/\s/g,''));
  const paidPriceAdjustQuery =
    /(?:已经|已)(?:经)?(?:收完费|收费|结账|结算)|收完费了/.test(question) &&
    /改|修改|调价|改价|议价|金额|少收|多收/.test(question) &&
    !/未发药|没发药|没出库|未出库/.test(question);
  if (
    paidPriceAdjustQuery &&
    /(?:整单议价|点击.{0,6}收费.{0,10}议价|点.{0,6}收费.{0,10}修改)/.test(plain) &&
    !/(?:先.{0,12}退费|退费.{0,20}重新收费|先退费|退费后)/.test(plain)
  ) {
    return '已收完费的单据不能直接点收费议价，需先退费再重新收费';
  }
  if(/(?:我|这边|我们).{0,8}远程(?:操作|协助|示范|处理)|需要.{0,5}远程示范|\[资料中的链接\]/.test(plain))return '包含未提供的服务或链接占位符';
  if (!plain || /NEED_HANDOFF|系统提示词|参考资料开始|【业务辨别提示】|【业务核对要求】|\[资料\d|资料中提到|根据参考资料|目前资料里|正式资料里|资料里显示|资料里支持|现有资料里|知识库里/.test(plain)) return '回复为空或包含内部标记';
  if (/(?:把|提供|发送|发下|发我|告诉我).{0,10}(?:远程码|设备代码|验证码|密码)|(?:远程码|设备代码|验证码|密码).{0,10}(?:给我|发来|发一下|发我)/.test(plain.replace(/(?:请勿|不要|严禁|切勿)[^。！？]*/g,''))) return '索取敏感信息';
  if (/请.{0,8}(提供|发给我|告诉我|发送).{0,10}(密码|验证码|身份证号)|已为您(修改|退费|删除|处理)|保证.{0,6}(成功|通过)/.test(plain)) return '索取敏感信息或作出未经核实的承诺';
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
      .replace(new RegExp(`(?:没有|暂无)(?:办法|法|可|提供)?${escapeRe(action)}`, 'g'), '')
      .replace(
        new RegExp(
          `(?:您之前|你之前|之前|刚刚|刚才|已经|已|曾|您说的|你说的|您提到的|原单已|单据已)(?:已经|曾)?(?:做过|操作过|执行过|点过|完成过?|进行过)?${escapeRe(action)}`,
          'g',
        ),
        '',
      )
      .replace(new RegExp(`${escapeRe(action)}(?:不了|不行|不能|不可|无效|失败)`, 'g'), '');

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
  const stripUiSuffix = (step: string): string => {
    const stripped = step.replace(/(?:按钮|页面|菜单|选项|模块|入口|功能|界面)$/u, '');
    return stripped.length >= 2 ? stripped : step;
  };
  for(const [,label] of plain.matchAll(/[【「]([^】」]+)[】」]/g)) {
    if (/^(注意|温馨提示|提示|操作步骤|注意事项|操作路径|处理步骤|排查建议|结论|提醒)$/.test(label)) continue;
    for(const step of label.split(/→|>|-|\/|—/).filter(Boolean)){
      const core = stripUiSuffix(step);
      const supported = docs.some(
        (s) => s.includes(step) || s.includes(core) || (core === '库存管理' && s.includes('库存')),
      );
      if(!supported)return '菜单或按钮缺少资料依据';
    }
  }
  if (rules.includes('GSP验收') && /手机[^,。;]{0,14}(?:会自动|可以自动|也能|可自动|支持自动)(?:生成|产生)/.test(plain.replace(/不会自动|不能自动|不支持自动/g,''))) return '手机入库验收条件与资料矛盾';
  if (rules.includes('收费与药房') && /退费.{0,8}(一定|必然|肯定|保证).{0,8}(退药|库存)/.test(plain))return '退费与退药条件未核实';
  if (rules.includes('临时盘点') && /无需采购入库|不用入库|没有采购入库记录也/.test(plain))return '临时盘点缺少必要前提';
}
