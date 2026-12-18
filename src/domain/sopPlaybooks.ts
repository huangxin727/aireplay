import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateMessageGuard } from '../ai/guard.js';
import { unsafe } from '../learning/cases.js';
import { workflows, setExternalWorkflows, type Workflow } from './workflows.js';

export interface SopPlaybookRecord {
  id: string;
  enabled: boolean;
  /** 全部需命中的词组（每项可用 | 表示或，例如 "扫码枪|扫描枪"） */
  matchAll: string[];
  /** 命中任一词组即排除触发（例如 ["报错", "失败"]） */
  exclude?: string[];
  /** 正式知识库条目完整标题 */
  title: string;
  /** 可选，指定来源文件（留空默认标准常见回复库） */
  source?: string;
  /** 正文必须包含的证据关键词（用 | 分隔或单个关键词，防只匹配标题） */
  evidence: string;
  /** 业务核对边界说明 */
  boundary: string;
  /** 可选，缺失前提条件时的追问（仅当客户未提及排除词时触发） */
  ask?: string;
  updatedAt: number;
}

const FILE_NAME = '.sop-playbooks.json';
const SAFE_PATTERN = /^[\u4e00-\u9fa5a-zA-Z0-9_|·\-（）()]+$/;

function escapeLiteral(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildGroupRegex(group: string): RegExp {
  const parts = group
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(escapeLiteral);
  return new RegExp(parts.join('|'), 'i');
}

export function validatePlaybook(row: SopPlaybookRecord, lockedIds: ReadonlySet<string>): string | undefined {
  if (!row || typeof row !== 'object') return '剧本格式无效。';
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  if (id.length < 2 || id.length > 32) return '剧本名称需为 2–32 个字符。';
  if (lockedIds.has(id) || id === '新到货入库') return `不能覆盖内置规则：${id}`;
  if (typeof row.enabled !== 'boolean') return '请明确启用状态。';

  if (!Array.isArray(row.matchAll) || row.matchAll.length === 0 || row.matchAll.length > 5) {
    return '触发词组（matchAll）需配置 1–5 组。';
  }
  for (const g of row.matchAll) {
    if (typeof g !== 'string' || !g.trim() || g.length > 60 || !SAFE_PATTERN.test(g.trim()) || !g.replaceAll('|','').trim()) {
      return `触发词组格式不合法：${String(g)}`;
    }
  }
  if (row.exclude !== undefined) {
    if (!Array.isArray(row.exclude) || row.exclude.length > 10) return '排除词组最多 10 项。';
    for (const e of row.exclude) {
      if (typeof e !== 'string' || !e.trim() || e.length > 40 || !SAFE_PATTERN.test(e.trim())) {
        return `排除词格式不合法：${String(e)}`;
      }
    }
  }

  const title = typeof row.title === 'string' ? row.title.trim() : '';
  const evidence = typeof row.evidence === 'string' ? row.evidence.trim() : '';
  const boundary = typeof row.boundary === 'string' ? row.boundary.trim() : '';
  if (title.length < 4 || title.length > 180) return '正式资料标题需为 4–180 个字符。';
  if (evidence.length < 2 || evidence.length > 80 || !SAFE_PATTERN.test(evidence) || !evidence.replaceAll('|','')) {
    return '正文证据词需为 2–80 个安全字符（可用 | 分隔）。';
  }
  if (boundary.length < 4 || boundary.length > 240) return '业务核对边界需为 4–240 个字符。';
  if (row.source !== undefined && (typeof row.source !== 'string' || row.source.length > 120)) {
    return '资料来源文件名格式不合法。';
  }
  if (row.ask !== undefined && (typeof row.ask !== 'string' || row.ask.length > 120)) {
    return '追问话术最多 120 个字符。';
  }

  for (const [label, text] of [
    ['剧本名称', id],
    ['资料标题', title],
    ['业务边界', boundary],
    ...(row.ask ? [['追问话术', row.ask]] : []),
  ]) {
    const guard = evaluateMessageGuard(text);
    if (guard.shouldHandoff) return `${label}触发高风险拦截：${guard.reason}`;
    if (unsafe(text)) return `${label}包含隐私、链接或受限内容，请去除后重试。`;
  }
  return undefined;
}

export function compilePlaybook(row: SopPlaybookRecord): Workflow {
  const mustMatch = row.matchAll.map(buildGroupRegex);
  const mustExclude = (row.exclude ?? []).map(buildGroupRegex);
  const evidenceRe = buildGroupRegex(row.evidence);
  return {
    id: row.id.trim(),
    matches: (text: string) =>
      mustMatch.every((re) => re.test(text)) && !mustExclude.some((re) => re.test(text)),
    title: row.title.trim(),
    source: row.source?.trim() || undefined,
    evidence: evidenceRe,
    boundary: row.boundary.trim(),
    ask: row.ask?.trim() ? () => row.ask!.trim() : undefined,
  };
}

export async function loadPlaybooks(kbDir: string, lockedIds: ReadonlySet<string>): Promise<SopPlaybookRecord[]> {
  const file = path.join(kbDir, FILE_NAME);
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(raw)) return [];
    const valid: SopPlaybookRecord[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (validatePlaybook(item, lockedIds) === undefined && !seen.has(item.id.trim())) {
        seen.add(item.id.trim());
        valid.push(item);
      }
    }
    return valid.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  } catch {
    return [];
  }
}

export async function savePlaybook(
  kbDir: string,
  row: SopPlaybookRecord,
  lockedIds: ReadonlySet<string>,
): Promise<SopPlaybookRecord[]> {
  const error = validatePlaybook(row, lockedIds);
  if (error) throw new Error(error);
  await fs.mkdir(kbDir, { recursive: true });
  const existing = await loadPlaybooks(kbDir, lockedIds);
  const normalized: SopPlaybookRecord = {
    id: row.id.trim(),
    enabled: row.enabled,
    matchAll: row.matchAll.map((s) => s.trim()).filter(Boolean),
    exclude: row.exclude?.map((s) => s.trim()).filter(Boolean),
    title: row.title.trim(),
    source: row.source?.trim() || undefined,
    evidence: row.evidence.trim(),
    boundary: row.boundary.trim(),
    ask: row.ask?.trim() || undefined,
    updatedAt: Date.now(),
  };
  const next = [normalized, ...existing.filter((x) => x.id !== normalized.id)];
  const file = path.join(kbDir, FILE_NAME);
  const temp = `${file}.${randomUUID()}`;
  await fs.writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx' });
  await fs.rename(temp, file);
  return next;
}

export async function initializePlaybooks(dir:string){
  const records=await loadPlaybooks(dir,new Set(workflows.map(w=>w.id)));
  const enabled=records.filter(p=>p.enabled).map(compilePlaybook);
  setExternalWorkflows(enabled);
  return enabled.length;
}
