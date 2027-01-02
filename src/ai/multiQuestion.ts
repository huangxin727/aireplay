import type {PendingTopic} from '../store/memoryStore.js';
import { correctedOrder, rejectsScreenshot } from './conversation.js';

interface DomainTag {
  id: string;
  label: string;
  pattern: RegExp;
}

const CLINIC_DOMAINS: DomainTag[] = [
  { id: 'stock', label: '库存与入库', pattern: /入库|新到货|新货|库存|盘点|报损|药师帮|补货|效期|有效期|进价|建档/ },
  { id: 'print', label: '打印与小票', pattern: /打印|小票|处方单|纸张|驱动|蓝牙打印|模板/ },
  { id: 'medicare', label: '医保与追溯码', pattern: /医保|对码|追溯码|码上放心|国家医保|统筹/ },
  { id: 'billing', label: '收费与退费', pattern: /收费|退费|退药|挂单|结账|结算|次卡|发票|开票|收款/ },
  { id: 'clinical', label: '问诊与处方', pattern: /问诊|接诊|病历|处方|发药|医嘱|挂号|排班|预约/ },
  { id: 'device', label: '扫码枪设备', pattern: /扫[描码]枪|扫码不出|条形码/ },
  { id: 'account', label: '账号与权限', pattern: /账号|密码|权限|登录|店员|管理员|微诊所/ },
  { id: 'report', label: '统计与导出', pattern: /报表|导出|统计|营业额|明细表/ },
  { id: 'biz', label: '开通与商务', pattern: /开通|续费|费用|价格|合同|工单|对接|支持.*地区|当地.*支持/ },
];

export function detectDomains(text: string): DomainTag[] {
  return CLINIC_DOMAINS.filter((d) => d.pattern.test(text));
}

export function primaryDomainLabel(text: string): string {
  const hits = detectDomains(text);
  return hits[0]?.label ?? '其他问题';
}

export type TopicSelection =
  | {kind:'selected'; index:number; detail:string; completed?:number}
  | {kind:'ambiguous'}
  | {kind:'independent'};

/** 先定位题号，再用业务词消歧。没有明显关联时不能默认把新问题塞给唯一待答项。 */
export function selectTopic(topics:PendingTopic[], text:string, allowCompletion=true):TopicSelection {
  const current = text.trim();
  const completed=current.match(/^第([一二三123])(?:个问题|个|项|条|题|问)(?:已|已经)?(?:好了|解决了|解决|可以用了)[，,。！!\s]+(.+)$/);
  if (completed && allowCompletion) {
    const done=(Number(completed[1]) || '零一二三'.indexOf(completed[1]))-1;
    const next=selectTopic(topics,completed[2],false);
    if (topics[done] && next.kind==='selected' && next.index!==done) return {...next,completed:done};
    return {kind:'ambiguous'};
  }
  const ordinal = current.match(/^(?:那|再问下|我说的是|我问的是|刚才的?|上面的?|关于|还是|请问)?[，, ]*第([一二三四五六七八九\d])(?:个问题|个|项|条|题|问|点|件事|道题)(?![步页行列张次])/);
  if (ordinal) {
    const index = (Number(ordinal[1]) || '零一二三四五六七八九'.indexOf(ordinal[1]))-1;
    const rest = current.slice(ordinal[0].length).replace(/^[，,：:。？?\s]+/,'');
    if (!topics[index] || /第[一二三\d](?:个|项|题|问)/.test(rest)) return {kind:'ambiguous'};
    const detail = /^(?:的?问题)?(?:呢|啊|呀|怎么弄|怎么操作|怎么办|再说一下|麻烦帮我看看)?[?？。！!]*$/.test(rest) ? '' : rest;
    return {kind:'selected',index,detail};
  }
  const currentIds = detectDomains(current).map(d=>d.id);
  const candidates = topics.map((t,i)=>({t,i,score:detectDomains(t.query).filter(d=>currentIds.includes(d.id)).length}));
  const best = Math.max(...candidates.map(c=>c.score));
  const matches = candidates.filter(c=>c.score===best);
  const select = (index:number):TopicSelection=>({kind:'selected',index,detail:current});
  if (best>0) return matches.length===1 ? select(matches[0].i) : {kind:'ambiguous'};
  const refersBack = /^(?:(?:那|还是|上面|刚才|之前|刚刚|这个|那个|我这里|我这边|我现在|已经|现在|没有|找不到|看不到|其他文档|别的文档|其它文档|手机|电脑|网页|是的|不行|没|然后|对)|$)/.test(current);
  if ((!refersBack && currentIds.length) || /怎么|如何|哪里|另外|想问/.test(current) && (!refersBack || currentIds.length>0)) {
    return {kind:'independent'};
  }
  const active = topics.findIndex(t=>t.active);
  if (active>=0) return select(active);
  const open = candidates.filter(c=>c.t.status==='clarifying' || c.t.status==='handoff');
  if (open.length===1 && open[0].t.status==='clarifying' && !/^(?:那|刚才的?|上面的?)?(?:这个|那个)(?:呢|问题)?[？?。]*$/.test(current)) return select(open[0].i);
  return {kind:'ambiguous'};
}

function cleanSegment(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:第[一二三四五12345][个条点步]?[：:、,，.\s]*|[\(（]?[1-5][\)）]?[、.．:：\s]+)/, '')
    .replace(/^(?:然后|还有就是|还有一个问题[是：:，,\s]*|另外(?:想?问(?:一?下)?|再问(?:一?下)?|还有)?[：:，,\s]*|顺便(?:想?问(?:一?下)?|帮我(?:查一下|看看)?)?[：:，,\s]*|再问(?:一?下|一个)?[：:，,\s]*|同时(?:想?问(?:一?下)?)?[：:，,\s]*)/, '')
    .replace(/^[，,、；;：:\s]+/, '')
    .trim();
}

function isSubstantiveQuestion(seg: string): boolean {
  const clean = seg.replace(/[\s，,。！!？?~～、；;：:]/g, '');
  if (clean.length < 4) return false;
  if (/^(?:老师)?(?:你好|您好|在吗|在不在|请问|麻烦问下|谢谢|感谢|辛苦了|好的|好了|明白了|知道了|已解决|解决了)(?:谢谢|感谢|辛苦了)?$/.test(clean)) {
    return false;
  }
  return true;
}

/**
 * 识别客户单条/连发消息中是否同时包含 2~3 个独立子问题。
 * - 保守原则：同一业务场景下的多句因果/条件补充绝不误拆；
 * - 只有显式编号、显式并列换题词，或跨不同业务域的多个独立问句才拆分。
 */
export function splitMultiQuestions(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length < 12) return [trimmed];
  // R81 第二问的“开通这个”仍指上文平台，切开会丢失采集与上传的区别。
  if (/[码马]上放心.{0,6}[?？]\s*(?:如果)?开通.{0,13}自动扫描追[溯朔]码[吗呢?？。]*$/.test(trimmed) &&
      !/另外|顺便|还有|退货|失败|报错|医保|退款|\n/.test(trimmed)) return [trimmed];
  // R93 “不用扫吗？会自动带码吗？”是同一张发货单的连续追问。
  if (/[码马]上放心.{0,8}入库.{0,8}(?:不用|不需要)扫.{0,5}[?？].{0,4}自动(?:有|带出|带入)追溯码(?:吗|呢)?[?？。]*$/.test(trimmed) &&
      !/另外|顺便|还有|退货|销售|出库|补采|收费|失败|报错|\n/.test(trimmed)) return [trimmed];
  if (correctedOrder(trimmed)) return [trimmed];
  if (rejectsScreenshot(trimmed)) return [trimmed];

  // 1. 优先按显式编号拆分（1、... 2、... / (1)... (2)... / 第一... 第二...）
  let rawParts: string[] = [];
  const hasExplicitNumbering = /(?:^|[\n\s，,。？?！!])(?:[\(（]?[1-3][\)）]?[、.．:：]|第[一二三][个条点]?[、：:，,\s])/.test(trimmed);
  if (hasExplicitNumbering) {
    rawParts = trimmed
      .split(/(?=(?:^|[\n\s，,。？?！!])(?:[\(（]?[1-5][\)）]?[、.．:：]|第[一二三四五][个条点]?[、：:，,\s]))/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // 2. 其次按显式跨题并列连接词拆分（另外问下 / 顺便问下 / 还有一个问题 / 再问一下）
  if (rawParts.length < 2) {
    const connectorSplit = trimmed
      .split(/(?:[。？?！!\n；;，,]\s*|\s+)(?=(?:另外(?:想?问|再问|还有|帮我|请问)?|顺便(?:想?问|帮我|查一下|咨询)?|还有一个问题|再问(?:一?个|一?下)|同时(?:想?问|请问)))/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (connectorSplit.length >= 2) {
      rawParts = connectorSplit;
    }
  }

  // 3. 再次按换行或多问号拆分（需严格要求属于不同业务域）
  if (rawParts.length < 2) {
    // 发药扫码与紧随其后的自动匹配问题共用发药场景，拆开会误答成入库绑定。
    if (/发药.{0,12}扫(?:码|追溯码).{0,5}[?？]\s*(?:能不能|能否|可以|是否|会不会)?自动(?:匹配|带出|关联)追溯码(?:吗|呢)?[?？。]*$/.test(trimmed))
      return [trimmed];
    const lineOrQSplit = trimmed
      .split(/(?:\n+|(?<=[？?])\s*)/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lineOrQSplit.length >= 2) {
      rawParts = lineOrQSplit;
    }
  }

  // 清理寒暄前缀（如“老师你好，”落在独立第一段时合并掉而非当作子问题）
  const cleaned = rawParts.map(cleanSegment).filter(isSubstantiveQuestion);
  if (cleaned.length < 2) return [trimmed];

  // 同域因果保护：如果所有分段都落在完全相同的单一业务域（且无显式编号/跨题连接词），视为同一个问题的补充描述，不拆！
  const segDomains = cleaned.map((seg) => new Set(detectDomains(seg).map((d) => d.id)));
  const unionDomains = new Set<string>();
  for (const s of segDomains) {
    for (const id of s) unionDomains.add(id);
  }

  // “有效期”也可能指服务期限。只有明确库存语境或显式分题时才单独拆成库存业务。
  const hasExplicitConnector = /(?:另外(?:想?问|再问|还有)|顺便(?:想?问|帮我|查一下)|还有一个问题|再问一个)/.test(trimmed);
  if (!hasExplicitNumbering && !hasExplicitConnector && unionDomains.size===2 &&
      unionDomains.has('biz') && unionDomains.has('stock') && trimmed.includes('续费') &&
      trimmed.includes('有效期') && !detectDomains(trimmed.replaceAll('有效期','')).some(d=>d.id==='stock') &&
      !trimmed.includes('药')) return [trimmed];
  // 进货方式、库存现象与收费结果常分几个气泡发送。合在一起才能判断实际发生的环节。
  if (!hasExplicitNumbering && !hasExplicitConnector && !/顺便|另外|再问|还有个|同时想|打印|退款|退费|退药|开票|医保|登录|安装|账号|挂号|药师帮|权限/.test(trimmed)) {
    const compact = trimmed.replace(/\s/g,'');
    const stockChain = /库存不足/.test(compact) && /发药记录|影响收费|发不了|发出去|发不出去|扫码发药|没有库存|显示是0|开不了/.test(compact)
      || /库存.{0,5}(?:没减|没有扣|没扣|没变)/.test(compact) && /收费|发药|销售/.test(compact)
      || /码上放心|马上放心|发货单/.test(compact) && /单据|导入|未验证|扫不|识别不到|上传|发货单|查不到|看不到/.test(compact)
      || /追[溯索朔]码/.test(compact) && /未绑定|未关联|扫不|识别不|没有扫|没扫|录不|码.{0,3}错|自动上传|自动采集/.test(compact);
    const separateDeviceQuestion=/扫码枪/.test(compact) && /买|安装|连接|连电脑/.test(compact);
    if (!separateDeviceQuestion && stockChain && cleaned.every(s=>!/怎么|如何|哪里|能不能|请问/.test(s) || /发药|收费|开方|库存|入库|出库|追[溯索朔]码|扫|发货单|码上放心|绑定|上传|单据/.test(s) || /^(?:你看看)?怎么操作[？?]?$/.test(s))) return [trimmed];
  }
  if (unionDomains.size <= 1 && !hasExplicitNumbering) {
    return [trimmed];
  }
  // 即使带编号/连接词，如果第二句明显在补充第一句的条件或现象（如“而且我现在打开原单看不到按钮”），也不拆
  if (
    cleaned.length === 2 &&
    !hasExplicitNumbering &&
    !hasExplicitConnector &&
    /^(?:而且|但是|可是|结果|然后|现在|刚才|上面|这个|这张|我这边|还是|仍然)/.test(cleaned[1])
  ) {
    return [trimmed];
  }

  // 无显式编号也无显式跨题连接词（仅靠换行/多问号拆分）时，严防同一事件/群聊接力/泛化“其他问题”误拆：
  // 1. 含群聊接力/收尾寒暄线索的不拆；
  // 2. 任一分段未命中明确业务域（会导致产生“其他问题”桶）或不是独立疑问句的不拆；
  // 3. 出现重复主业务标签（如两个“库存与入库”）的不拆。
  if (!hasExplicitNumbering && !hasExplicitConnector) {
    if (/(?:[陈王张李刘赵孙周吴郑冯黄杨朱胡林郭何高罗]老师|已经发你|\[玫瑰\]|\[握手\]|\[抱拳\]|哦[，,]?我看看)/.test(trimmed)) {
      return [trimmed];
    }
    const questionCue = /[？?]|怎么|如何|哪里|哪儿|在哪|能否|能不能|可以吗|行不行|为什么|咋|支持吗|有没有/;
    if (cleaned.some((seg, i) => segDomains[i].size === 0 || !questionCue.test(seg))) {
      return [trimmed];
    }
    const primaryLabels = cleaned.map((seg) => primaryDomainLabel(seg));
    if (new Set(primaryLabels).size < primaryLabels.length) {
      return [trimmed];
    }
  } else {
    // 即使带编号或跨题连接词，也要剔除未命中任何业务域且不是独立提问的碎片，避免产出“其他问题”桶
    const filtered = cleaned.filter((seg, i) => {
      if (segDomains[i].size > 0) return true;
      return /[？?]|怎么|如何|哪里|哪儿|在哪|能否|能不能|可以吗|为什么|支持吗/.test(seg) && seg.length >= 8;
    });
    if (filtered.length < 2) return [trimmed];
    if (!hasExplicitNumbering) {
      const filteredLabels = filtered.map((seg) => primaryDomainLabel(seg));
      if (filteredLabels.includes('其他问题') || new Set(filteredLabels).size < filteredLabels.length) {
        return [trimmed];
      }
    }
    return filtered.slice(0, 3);
  }

  // 检查是否至少有 2 个分段具备不同的核心业务域
  const distinctSignatures = new Set(
    segDomains.map((set) => [...set].sort().join('+')).filter(Boolean),
  );
  if (distinctSignatures.size < 2) {
    return [trimmed];
  }

  return cleaned.slice(0, 3);
}
