import fs from 'node:fs/promises';
import path from 'node:path';
import type { KnowledgeItem } from './loader.js';

export type CodeFactCategory =
  | 'error_prompt'
  | 'ui_disabled'
  | 'print_constraint'
  | 'terminal_boundary';

export type CodeFactActionRisk =
  | 'read_only'
  | 'write_normal'
  | 'write_high_impact'
  | 'handoff_only';

export interface CodeFactSourceTrace {
  repo: string;
  file: string;
  line?: number;
  commit?: string;
}

export interface CodeFactRecord {
  id: string;
  category: CodeFactCategory;
  module: string;
  terminal?: '通用' | '电脑端' | '手机/平板端';
  title: string;
  /** 真实报错原句或典型控件/口语触发信号（挂入 similarQuestions，不污染高权重 keywords） */
  triggerSignals?: string[];
  menuPath?: string;
  /** 脱敏后的系统底层真实规则/前置条件说明 */
  systemFact: string;
  /** 经业务确认的对客操作引导或解释话术 */
  customerGuidance: string;
  actionRisk?: CodeFactActionRisk;
  /** 何时必须停止自助排查并转人工 */
  handoffCondition?: string;
  /** 若与现有 R01–R53 对应，标注规则编号以便发版回归对齐 */
  alignedRuleId?: string;
  /** 仅用于离线工程溯源与发版 Git Diff 比对，严禁拼入给大模型的正文 */
  sourceTrace?: CodeFactSourceTrace;
  approved: boolean;
  approvedBy?: string;
  reviewNote?: string;
}

/** 允许在对客卡片中出现的常见产品/硬件英文词汇白名单 */
const ALLOWED_ENGLISH_TERMS = new Set([
  'app', 'ipad', 'iphone', 'ios', 'android', 'mac', 'macbook', 'windows',
  'chrome', 'edge', 'excel', 'wps', 'pdf', 'pos', 'poct', 'gsp', 'his',
  'api', 'usb', 'wifi', 'harmonyos', 'saa', 'crp', 'ai', 'mm', 'pc', 'id',
]);

const UNREPLACED_PLACEHOLDER_RE = /%[sdif]\b|\{\d+\}|\$\{[^}]*\}|\{\{[^}]*\}\}/;
const CODE_ARTIFACT_RE =
  /\b(?:ServiceImpl|Controller|Mapper|Repository|BusinessException|BaseErrorCodeException|AssertUtils|CmsErrorCode|USER_ACK|menuCodeSet|getCheckboxProps|formDisabled)\b|\bMENU_[A-Z0-9_]+\b|\/api\/[a-zA-Z0-9/_-]+|\.(?:java|tsx?|vue|sql)\b/i;
const CAMEL_IDENTIFIER_RE = /\b[a-z]{2,}[A-Z][A-Za-z0-9]{2,}\b/g;
const UNSAFE_BYPASS_RE = /(?:关闭|取消|跳过|绕过).{0,6}(?:强制)?(?:采码)?拦截|直接修改数据库|后台代删/;

/**
 * 代码事实卡硬脱敏与安全门禁：
 * - 拦截未替换的格式化占位符（`%s`、`{0}`、`${...}`）；
 * - 拦截 Java/TS 类名、方法名、权限常量（`MENU_*`）、驼峰变量名、源码后缀与内部接口路径；
 * - 拦截违规绕过指令（如指导关闭强制拦截、后台代删）；
 * - `requireApproved=true` 时强制要求 `approved === true` 方可进入线上知识库。
 */
export function validateCodeFactCard(
  raw: unknown,
  options?: { requireApproved?: boolean },
): { ok: true; record: CodeFactRecord } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: '条目不是有效对象' };
  }
  const card = raw as Partial<CodeFactRecord>;
  const id = typeof card.id === 'string' ? card.id.trim() : '';
  const title = typeof card.title === 'string' ? card.title.trim() : '';
  const mod = typeof card.module === 'string' ? card.module.trim() : '';
  const systemFact = typeof card.systemFact === 'string' ? card.systemFact.trim() : '';
  const customerGuidance = typeof card.customerGuidance === 'string' ? card.customerGuidance.trim() : '';

  if (!id || !title || !mod || !systemFact || !customerGuidance) {
    return { ok: false, reason: '缺少必填字段（id/module/title/systemFact/customerGuidance）' };
  }
  if (options?.requireApproved && card.approved !== true) {
    return { ok: false, reason: '未经人工审核通过（approved !== true）' };
  }

  const signals = (card.triggerSignals ?? [])
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim());
  const menuPath = typeof card.menuPath === 'string' ? card.menuPath.trim() : '';
  const handoffCondition = typeof card.handoffCondition === 'string' ? card.handoffCondition.trim() : '';

  const customerFacingFields = [title, menuPath, systemFact, customerGuidance, handoffCondition, ...signals].filter(Boolean);
  for (const field of customerFacingFields) {
    if (UNREPLACED_PLACEHOLDER_RE.test(field)) {
      return { ok: false, reason: `包含未替换的代码占位符: ${field.slice(0, 40)}` };
    }
    if (CODE_ARTIFACT_RE.test(field)) {
      return { ok: false, reason: `包含内部类名/常量/文件路径: ${field.slice(0, 40)}` };
    }
    const camelMatches = field.match(CAMEL_IDENTIFIER_RE) ?? [];
    for (const token of camelMatches) {
      if (!ALLOWED_ENGLISH_TERMS.has(token.toLowerCase())) {
        return { ok: false, reason: `包含内部驼峰变量名(${token})` };
      }
    }
  }

  for (const guidanceField of [customerGuidance, handoffCondition].filter(Boolean)) {
    const affirmative = guidanceField.replace(/(?:不要|不能|不可|请勿|切勿|严禁|不支持)[^，,。；;！？!\n]{0,20}/g, '');
    if (UNSAFE_BYPASS_RE.test(affirmative)) {
      return { ok: false, reason: '包含违规绕过拦截或后台改库指引' };
    }
  }

  const category: CodeFactCategory =
    card.category === 'error_prompt' ||
    card.category === 'ui_disabled' ||
    card.category === 'print_constraint' ||
    card.category === 'terminal_boundary'
      ? card.category
      : 'error_prompt';

  return {
    ok: true,
    record: {
      id: id.startsWith('code:') ? id : `code:${id}`,
      category,
      module: mod,
      terminal: card.terminal,
      title,
      triggerSignals: signals.length > 0 ? signals : undefined,
      menuPath: menuPath || undefined,
      systemFact,
      customerGuidance,
      actionRisk: card.actionRisk,
      handoffCondition: handoffCondition || undefined,
      alignedRuleId: typeof card.alignedRuleId === 'string' && card.alignedRuleId.trim() ? card.alignedRuleId.trim() : undefined,
      sourceTrace: card.sourceTrace,
      approved: card.approved === true,
      approvedBy: typeof card.approvedBy === 'string' ? card.approvedBy.trim() : undefined,
      reviewNote: typeof card.reviewNote === 'string' ? card.reviewNote.trim() : undefined,
    },
  };
}

/**
 * 将单张已审代码事实卡转为在线检索条目（`isFaq: false`）：
 * - 绝不触发 `kb_faq_direct` 直出，仅供云端 `evidenceAgent` 检索与大模型生成、`quote` 引证复核；
 * - 彻底剥离 `sourceTrace`（仓库路径、Java/TS 文件名、Commit 号不进入 `content`）。
 */
export function codeFactToKnowledgeItem(card: CodeFactRecord): KnowledgeItem {
  const termSuffix = card.terminal && card.terminal !== '通用' ? `（${card.terminal}）` : '';
  const lines: string[] = [`[${card.module}] ${card.title}${termSuffix}`];
  if (card.menuPath) {
    lines.push(`界面路径：${card.menuPath}`);
  }
  if (card.triggerSignals?.length) {
    lines.push(`常见提示/现象：${card.triggerSignals.join('；')}`);
  }
  lines.push(`系统规则说明：${card.systemFact}`);
  lines.push(`操作与处理指引：${card.customerGuidance}`);
  if (card.handoffCondition) {
    lines.push(`转人工边界：${card.handoffCondition}`);
  }

  const keywords = Array.from(
    new Set([
      card.module,
      ...(card.triggerSignals ?? []).filter((s) => s.length >= 2 && s.length <= 18).slice(0, 3),
    ]),
  );
  const similarQuestions = (card.triggerSignals ?? []).filter((s) => s.length >= 4);

  return {
    id: card.id,
    source: `代码核实规则(${card.module}) > ${card.title}`,
    isFaq: false,
    question: `[${card.module}] ${card.title}`,
    keywords,
    similarQuestions: similarQuestions.length > 0 ? similarQuestions : undefined,
    content: lines.join('\n'),
  };
}

/**
 * 从知识库目录加载人工审核通过的代码事实卡（`knowledge/.code-facts.approved.json`）。
 * 文件不存在时静默返回空数组；任何未审核或未通过硬脱敏门禁的条目均被自动跳过。
 */
export async function loadApprovedCodeFacts(kbDir: string): Promise<KnowledgeItem[]> {
  const filePath = path.join(kbDir, '.code-facts.approved.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return [];
  }
  const rows: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { facts?: unknown[] }).facts)
      ? (parsed as { facts: unknown[] }).facts
      : [];

  const items: KnowledgeItem[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const checked = validateCodeFactCard(raw, { requireApproved: true });
    if (!checked.ok) continue;
    if (seen.has(checked.record.id)) continue;
    seen.add(checked.record.id);
    items.push(codeFactToKnowledgeItem(checked.record));
  }
  return items;
}
