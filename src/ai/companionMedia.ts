import type { Workflow } from '../domain/workflows.js';
import type { KnowledgeHit } from '../kb/retriever.js';
import { withFieldImages } from '../learning/fieldGuides.js';
import { FOLLOW_UP_WINDOW_MS, type ChatMessage } from '../store/memoryStore.js';
import { sanitizeReplyForQiyu } from './llm.js';

export interface CompanionMediaInput {
  userText: string;
  replyText: string;
  hits: KnowledgeHit[];
  supportingIndex: number;
  allowImages: boolean;
  maxImages: number;
  hasExistingImages: boolean;
  /** 可选：当前会话最近已发过的链接集合，避免重复附带同一视频/文档 */
  recentSentUrls?: string[];
}

export interface CompanionMediaResult {
  images?: string[];
  link?: { label: '操作视频参考' | '操作文档参考'; url: string };
}

const WECHAT_VIDEO_URL_RE = /https:\/\/weixin\.qq\.com\/sph\/[A-Za-z0-9_-]+/i;
const YUQUE_DOC_URL_RE = /https:\/\/gpyzh\.yuque\.com\/[^\s)）\]】"'<>，。；！？]+/i;

const COMPANION_CONCEPT_GROUPS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'member_account', re: /添加操作员|新增操作员|操作员|邀请成员|成员管理|新增员工|添加员工|添加账号|新增账号|店员账号|医生账号|账号管理|移出成员|成员权限/ },
  { id: 'purchase_inbound', re: /采购入库|手动入库|拍单入库|excel入库|一键入库|新到货|进货入库|入库单/i },
  { id: 'refund_return', re: /退费|退药|部分退费|重新收费|退费同时退药/ },
  { id: 'print_prescription', re: /打印设置|处方笺|打印处方|打印收费单|打印小票|打印病历|排队小票|打印模板|打印医嘱|纸张规格|打印机/ },
  { id: 'mashang_trace', re: /码上放心|马上放心|追溯码|发货单导入|标识码|扫码出库/ },
  { id: 'medicare_mapping', re: /医保对码|医保编码|医保代码|医保结算|医保目录|不合规提醒/ },
  { id: 'inventory_count', re: /临时盘点|全量盘点|新增盘点|库存盘点|盘点表/ },
  { id: 'drug_catalog', re: /药品建档|新增建档|建档|药品类型|拆零|最小包装|库存预警/ },
  { id: 'yaoshibang', re: /药师帮/ },
  { id: 'registration', re: /挂号预约|预约挂号|现场挂号|医生排班|排班|退号/ },
  { id: 'prescription_template', re: /处方模板|病历模板|病历格式|用药信息|用法用量自定义/ },
  { id: 'retail_billing', re: /零售收费|组合收费|收费挂单|挂单|议价|收费设置/ },
  { id: 'loss_transfer', re: /报损|近效期|科室领用|领用/ },
  { id: 'member_card', re: /开通会员|会员抵扣|积分抵扣|次卡|开卡|卡项/ },
  { id: 'client_install', re: /下载.*客户端|安装.*客户端|客户端下载|苹果电脑|网页版|登录方式|修改密码|忘记密码/ },
  { id: 'poct_device', re: /poct|血球仪|检验设备|扫码枪/i },
  { id: 'statistics_report', re: /进销存|医生业绩|业绩统计|收费统计|门诊日志|统计报表/ },
  { id: 'gsp_acceptance', re: /gsp|验收记录/i },
];

const COMPANION_STOPWORDS = new Set([
  '老师', '您好', '你好', '请问', '如何', '怎么', '怎样', '什么', '操作', '问题',
  '常见', '回复', '图文', '光谱', '云诊', '光谱云诊', '系统', '手册', '使用', '流程',
  '方法', '可以', '需要', '进行', '查看', '处理', '设置', '管理', '功能', '模块',
  '页面', '资料', '内容', '说明', '注意', '提示', '显示', '点击', '选择', '进入',
  '以及', '或者', '应该', '一下', '这边', '我们', '你们', '他们', '这个', '那个',
  '哪里', '在哪', '不能', '无法', '没有', '支持', '是否', '为什么', '怎么办', '怎么弄',
  'docx', 'xlsx', 'playbook', '官方', '常用语', '知识库', '标准', '疑难', '补充',
  '会话', '高频', '客服', '对接', '培训', '相关', '情况', '方便', '麻烦', '一下',
]);

function isPureClarificationReply(replyText: string): boolean {
  const clean = replyText.trim();
  if (!clean) return true;
  const looksLikeQuestion =
    /[？?]\s*(?:[~～哦哈呀啊呢啦]*)$/.test(clean) ||
    /(?:请问|方便(?:说|告诉|发|提供|确认)|麻烦(?:说|告诉|发|提供|确认|看下)).{0,40}[？?吗呢呀]/.test(clean);
  if (!looksLikeQuestion) return false;
  const hasActionableGuidance =
    /(?:进入|点击|勾选|选择|打开|保存|提交|下载|访问|【[^】]{2,}】|「[^」]{2,}」|(?:^|\n)\s*[123][.、．]|操作步骤|直接.+即可|按以下|步骤如下)/.test(clean);
  return !hasActionableGuidance;
}

function extractTopicConcepts(text: string): Set<string> {
  const matched = new Set<string>();
  for (const g of COMPANION_CONCEPT_GROUPS) {
    if (g.re.test(text)) matched.add(g.id);
  }
  return matched;
}

function extractMeaningfulTerms(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\.docx|\.xlsx|\[[^\]]*\]/g, ' ');
  const terms = new Set<string>();
  const rawMatches = normalized.match(/[a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const seg of rawMatches) {
    if (/^[a-z0-9]+$/.test(seg)) {
      if (!COMPANION_STOPWORDS.has(seg)) terms.add(seg);
      continue;
    }
    if (seg.length <= 4) {
      if (!COMPANION_STOPWORDS.has(seg)) terms.add(seg);
    }
    for (let i = 0; i <= seg.length - 2; i += 1) {
      const bi = seg.slice(i, i + 2);
      if (!COMPANION_STOPWORDS.has(bi)) terms.add(bi);
    }
  }
  return terms;
}

export function computeTopicAffinity(
  anchorConcepts: Set<string>,
  anchorTerms: Set<string>,
  candidate: KnowledgeHit,
): { matched: boolean; affinity: number } {
  const candText = [
    candidate.item.question ?? '',
    candidate.item.source ?? '',
    ...(candidate.item.keywords ?? []),
  ]
    .filter(Boolean)
    .join(' ');
  const candConcepts = extractTopicConcepts(candText);
  let sharedConcepts = 0;
  for (const c of candConcepts) {
    if (anchorConcepts.has(c)) sharedConcepts += 1;
  }

  const candTerms = extractMeaningfulTerms(candText);
  let sharedTerms = 0;
  for (const t of candTerms) {
    if (anchorTerms.has(t)) sharedTerms += 1;
  }

  const matched = sharedConcepts >= 1 || sharedTerms >= 2;
  const affinity = sharedConcepts * 3 + Math.min(sharedTerms, 8) * 0.35 + candidate.score;
  return { matched, affinity };
}

export function extractOfficialTutorialLink(
  hit: KnowledgeHit,
): { label: '操作视频参考' | '操作文档参考'; url: string; priority: number } | undefined {
  const haystack = `${hit.item.answer ?? ''}\n${hit.item.content ?? ''}`;
  const videoMatch = haystack.match(WECHAT_VIDEO_URL_RE);
  if (videoMatch?.[0]) {
    return { label: '操作视频参考', url: videoMatch[0], priority: 2 };
  }
  const yuqueMatch = haystack.match(YUQUE_DOC_URL_RE);
  if (yuqueMatch?.[0]) {
    return { label: '操作文档参考', url: yuqueMatch[0], priority: 1 };
  }
  return undefined;
}

/** 判断客户本轮是否仅为简短确认/道谢（此类消息严禁再附带教学视频或操作配图） */
export function isBriefAckOrThanks(text: string): boolean {
  const clean = text
    .replace(/\[[^\]]{1,8}\]/g, '')
    .replace(/[\s，,。！!？?~～、；;👌👍🙏🌹😊🙂]+/gu, '')
    .trim();
  if (!clean || clean.length > 14) return false;
  if (/怎么|如何|为什么|为啥|不行|报错|找不到|看不到|哪里|在哪|吗|呢|\?|？/.test(clean)) return false;
  return /^(?:好[的哒嘞啊呀哦]?|我知道了|知道了|明白[了啦]?|了解[了啦]?|收到[了啦]?|行[的吧啊]?|可以[了啦]?|谢谢[您你老师]*|感谢[您你老师]*|多谢[您你老师]*|麻烦[您你了]*|辛苦[您你了]*|ok|okay|嗯+)+$/i.test(
    clean,
  );
}

export function extractRecentAssistantUrls(messages: ChatMessage[], now = Date.now()): string[] {
  const urls = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    if (now - m.timestamp >= FOLLOW_UP_WINDOW_MS) continue;
    for (const match of m.content.matchAll(/https?:\/\/[^\s)）\]】"'<>，。；！？]+/gi)) {
      urls.add(match[0].replace(/[。，；！？、]+$/u, ''));
    }
  }
  return [...urls];
}

/**
 * 同主题自动配图 + 补附官方教学视频/文档链接：
 * - 仅在最终操作/解答回复时触发（纯追问句、简短确认/道谢句不发图不发链接）；
 * - 主命中已有图时保持原图不被覆盖；
 * - 主命中无图（如纯文字 Playbook/FAQ）时，严格按分数门槛 + 同主题重合度从同次 hits 中借用最匹配官方图文节截图；
 * - 若正文尚未含链接且同会话近期未发过该链接，优先从主命中、其次从严格同主题官方命中中补附最多 1 条微信视频号或语雀文档链接。
 */
export function pickCompanionMedia(input: CompanionMediaInput): CompanionMediaResult {
  const { userText, replyText, hits, supportingIndex, allowImages, maxImages, hasExistingImages, recentSentUrls } = input;
  if (!hits.length || isPureClarificationReply(replyText) || isBriefAckOrThanks(userText)) {
    return {};
  }
  const sentUrlSet = new Set(
    (recentSentUrls ?? []).map((u) => u.trim().replace(/[。，；！？、]+$/u, '')).filter(Boolean),
  );

  const primary = hits[supportingIndex];
  const primaryScore = primary?.score ?? 0;
  const anchorText = [userText, primary?.item.question ?? '', primary?.item.source ?? '']
    .filter(Boolean)
    .join(' ');
  const anchorConcepts = extractTopicConcepts(anchorText);
  const anchorTerms = extractMeaningfulTerms(anchorText);

  const eligibleCompanions: Array<{ hit: KnowledgeHit; affinity: number }> = [];
  for (let i = 0; i < hits.length; i += 1) {
    if (i === supportingIndex) continue;
    const hit = hits[i];
    if (!hit || hit.item.reviewedCase || hit.item.correction) continue;
    if (hit.score < 0.45 || hit.score < primaryScore * 0.65) continue;
    const { matched, affinity } = computeTopicAffinity(anchorConcepts, anchorTerms, hit);
    if (matched) {
      eligibleCompanions.push({ hit, affinity });
    }
  }
  eligibleCompanions.sort((a, b) => b.affinity - a.affinity);

  let images: string[] | undefined;
  if (allowImages && maxImages > 0 && !hasExistingImages) {
    const imgCandidate = eligibleCompanions.find(
      ({ hit }) => Array.isArray(hit.item.images) && hit.item.images.length > 0,
    );
    if (imgCandidate?.hit.item.images?.length) {
      images = imgCandidate.hit.item.images.slice(0, maxImages);
    }
  }

  let link: CompanionMediaResult['link'];
  if (!/https?:\/\//i.test(replyText)) {
    // 1. 优先检查主命中自身是否含官方教学视频/语雀链接（同会话已发过则不再重复）
    const primaryLink = primary && !primary.item.reviewedCase && !primary.item.correction
      ? extractOfficialTutorialLink(primary)
      : undefined;
    if (primaryLink && !sentUrlSet.has(primaryLink.url)) {
      link = { label: primaryLink.label, url: primaryLink.url };
    } else if (!primaryLink) {
      // 2. 其次在严格同主题候选中优先找官方视频号链接，再找官方语雀文档链接
      let bestLink: { label: '操作视频参考' | '操作文档参考'; url: string; priority: number; affinity: number } | undefined;
      for (const { hit, affinity } of eligibleCompanions) {
        const extracted = extractOfficialTutorialLink(hit);
        if (!extracted || sentUrlSet.has(extracted.url)) continue;
        if (
          !bestLink ||
          extracted.priority > bestLink.priority ||
          (extracted.priority === bestLink.priority && affinity > bestLink.affinity)
        ) {
          bestLink = { ...extracted, affinity };
        }
      }
      if (bestLink) {
        link = { label: bestLink.label, url: bestLink.url };
      }
    }
  }

  return {
    ...(images?.length ? { images } : {}),
    ...(link ? { link } : {}),
  };
}

export interface AttachReplyMediaInput {
  inputUserText: string;
  routingText: string;
  userText: string;
  replyText: string;
  draft?: string;
  hits: KnowledgeHit[];
  supportingIndex: number;
  hasVision: boolean;
  complex: boolean;
  workflowRulesCount: number;
  maxReplyImages: number;
  inlineVerified: boolean;
  hasVerifyReply: boolean;
  isLlmMode: boolean;
  isFollowUpTurn: boolean;
  recentSentUrls: string[];
  rankedBusiness?: { rule: Workflow; hit: KnowledgeHit };
  approved?: { rule: { scope: string }; images: string[]; urls: string[] };
  fieldGuide?: { draft: string; refs: string[]; scope: string };
  editGuide?: { images: string[]; url?: string };
  appendOfficialGuide: (text: string, confirmedRule?: Workflow) => string;
}

/** 统一后置配图、官方教程链接附带与七鱼纯文本清洗 */
export function attachReplyMedia(input: AttachReplyMediaInput): {
  finalReplyText: string;
  replyImages?: string[];
  guideScope?: string;
} {
  const {
    hits,
    supportingIndex,
    rankedBusiness,
    inlineVerified,
    isLlmMode,
    hasVerifyReply,
    hasVision,
    complex,
    workflowRulesCount,
    approved,
    fieldGuide,
    editGuide,
    replyText,
    recentSentUrls,
  } = input;
  const selectedRule =
    rankedBusiness &&
    hits[supportingIndex]?.item.id === rankedBusiness.hit.item.id &&
    (inlineVerified || (isLlmMode && hasVerifyReply))
      ? rankedBusiness.rule
      : undefined;
  const supportingImages = hits[supportingIndex]?.item.images;
  const maxImgs = Math.max(0, input.maxReplyImages);
  const allowImages =
    !hasVision && maxImgs > 0 && supportingImages && supportingImages.length > 0 && (!complex || workflowRulesCount === 1 || Boolean(selectedRule));
  const allowCompanionImages =
    !hasVision &&
    maxImgs > 0 &&
    (!complex ||
      workflowRulesCount === 1 ||
      Boolean(selectedRule) ||
      inlineVerified ||
      Boolean(hits[supportingIndex]?.item.source?.startsWith('Playbook(')) ||
      (isLlmMode && hasVerifyReply));
  const officialText = input.appendOfficialGuide(replyText, selectedRule);
  const approvedText = approved
    ? [officialText, ...approved.urls.filter((url) => !officialText.includes(url)).map((url) => '操作视频参考：' + url)].join('\n')
    : undefined;
  const baseReplyText = approvedText ?? officialText;
  const selectedImages = approved?.images.slice(0, maxImgs);
  const attachField = Boolean(fieldGuide && replyText === fieldGuide.draft);
  const fieldImages = attachField
    ? editGuide
      ? withFieldImages(editGuide.images, fieldGuide!.refs, maxImgs)
      : [...fieldGuide!.refs, ...(supportingImages ?? [])].slice(0, maxImgs)
    : undefined;
  const baseReplyImages =
    fieldImages ??
    (approved
      ? selectedImages?.length
        ? selectedImages
        : undefined
      : editGuide
        ? editGuide.images.length
          ? editGuide.images
          : undefined
        : allowImages
          ? supportingImages.slice(0, maxImgs)
          : undefined);

  const companion =
    isBriefAckOrThanks(input.inputUserText) || hits[supportingIndex]?.item.id.startsWith('rule:')
      ? {}
      : pickCompanionMedia({
          userText: input.routingText || input.userText,
          replyText: baseReplyText,
          hits,
          supportingIndex,
          allowImages: allowCompanionImages,
          maxImages: maxImgs,
          hasExistingImages: Boolean(baseReplyImages?.length),
          recentSentUrls,
        });
  const replyImages = baseReplyImages ?? companion.images;
  const mergedReplyText =
    companion.link && !baseReplyText.includes(companion.link.url)
      ? `${baseReplyText}\n${companion.link.label}：${companion.link.url}`
      : baseReplyText;
  const finalReplyText =
    input.draft !== undefined
      ? sanitizeReplyForQiyu(mergedReplyText, { isFollowUp: false, recentSentUrls })
      : sanitizeReplyForQiyu(mergedReplyText, { isFollowUp: input.isFollowUpTurn, recentSentUrls });

  return {
    finalReplyText,
    replyImages,
    guideScope: attachField ? fieldGuide!.scope : approved?.rule.scope,
  };
}
