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
  { id: 'billing', label: '收费与退费', pattern: /收费|退费|退药|挂单|结账|结算|次卡|发票|收款/ },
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
  return hits[0]?.label ?? text.replace(/[？?！!。，,\s]+/g, '').slice(0, 12);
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

  const hasExplicitConnector = /(?:另外(?:想?问|再问|还有)|顺便(?:想?问|帮我|查一下)|还有一个问题|再问一个)/.test(trimmed);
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

  // 检查是否至少有 2 个分段具备不同的核心业务域（或至少一个独立业务域 + 一个明显独立疑问句）
  const distinctSignatures = new Set(
    segDomains.map((set, idx) => (set.size > 0 ? [...set].sort().join('+') : `other-${idx}`)),
  );
  if (distinctSignatures.size < 2) {
    return [trimmed];
  }

  return cleaned.slice(0, 3);
}
