import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 只读业务查询工具抽象层（P2 扩展点）：
 * - 严格只读（Read-Only），无任何写副作用，带独立超时保护；
 * - 未来接入诊所 CRM / 工单 / 医保支持地区表 / 账号到期状态等内部只读 API 时，
 *   只需实现 ReadOnlyLookupTool 并注册到 OrchestratorDeps.lookupTools，
 *   查询结果会自动以只读事实注入 RAG 与后置核验，无需改动编排器核心逻辑。
 */
export interface LookupInput {
  sessionId: string;
  uid: string;
  userText: string;
  module?: string;
}

export interface LookupFact {
  source: string;
  title: string;
  content: string;
}

export interface ReadOnlyLookupTool {
  id: string;
  description: string;
  /** 快速判断是否需要触发本次只读查询 */
  matches: (text: string) => boolean;
  /** 超时毫秒数（默认 2500ms） */
  timeoutMs?: number;
  /** 只读查询实现；未查到或无需补充时返回 undefined */
  lookup: (input: LookupInput) => Promise<LookupFact | undefined>;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]);
}

export async function runReadOnlyLookups(
  tools: readonly ReadOnlyLookupTool[] | undefined,
  input: LookupInput,
): Promise<LookupFact[]> {
  if (!tools?.length) return [];
  const matched = tools.filter((t) => {
    try {
      return t.matches(input.userText);
    } catch {
      return false;
    }
  });
  if (!matched.length) return [];

  const results = await Promise.all(
    matched.slice(0, 3).map(async (tool) => {
      try {
        const res = await withTimeout(tool.lookup(input), Math.min(tool.timeoutMs ?? 2500, 5000));
        if (!res || !res.content?.trim()) return undefined;
        return {
          source: `只读查询:${res.source || tool.id}`.slice(0, 60),
          title: (res.title || tool.description).slice(0, 80),
          content: res.content.trim().slice(0, 600),
        };
      } catch {
        return undefined;
      }
    }),
  );

  return results.filter((r): r is LookupFact => Boolean(r));
}

// 地区专用参数不允许由“服务商代码”等通用词单独触发。
export function regionApplicable(title: string, text: string) {
  const region = title.match(/^(重庆|惠州)/)?.[1];
  if (!region) return true;
  const positive = text.replace(/(?:不是|并非|不在|不属于|不是在|非)(?:重庆|惠州)/g, '');
  if (!positive.includes(region)) return false;
  const rest = positive.replaceAll(region,'');
  return !mentionsRegion(region==='惠州' ? rest.replaceAll('广东','') : rest);
}

export function mentionsRegion(text:string) {
  return /(?:四川|广东|北京|上海|浙江|江苏|湖南|湖北|山东|河北|河南|贵州|云南|陕西|广西|福建|江西|安徽|新疆|甘肃|海南|辽宁|山西|吉林|黑龙江|青海|宁夏|内蒙古|天津|西藏|重庆|惠州)/.test(text);
}

export interface LocalLookupRow {
  /** 触发匹配关键词（命中任一即命中该行，如 ["重庆", "开州"] 或 ["ERR_501"]） */
  keys: string[];
  title: string;
  content: string;
}

export interface LocalLookupTable {
  id: string;
  description: string;
  /** 可选：前置领域关键词（如 ["医保", "对接", "开通", "支持"]），用于快速过滤无关消息 */
  triggerKeywords?: string[];
  rows: LocalLookupRow[];
}

/**
 * 从知识库目录加载可选的本地只读查表配置（`.lookup-tables.json`），
 * 例如《医保已支持地区表》《常见错误码表》等；文件不存在时静默返回空数组。
 */
export async function loadLocalLookupTools(kbDir: string): Promise<ReadOnlyLookupTool[]> {
  const filePath = path.join(kbDir, '.lookup-tables.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];

  const tools: ReadOnlyLookupTool[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const table = item as Partial<LocalLookupTable>;
    if (typeof table.id !== 'string' || !table.id.trim() || !Array.isArray(table.rows) || !table.rows.length) {
      continue;
    }
    const validRows = table.rows.filter(
      (r): r is LocalLookupRow =>
        Boolean(r) &&
        Array.isArray(r.keys) &&
        r.keys.some((k) => typeof k === 'string' && k.trim().length > 0) &&
        typeof r.title === 'string' &&
        typeof r.content === 'string' &&
        r.content.trim().length > 0,
    );
    if (!validRows.length) continue;

    const triggers = (table.triggerKeywords ?? [])
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .map((t) => t.trim().toLowerCase());
    const id = table.id.trim();
    const description = (typeof table.description === 'string' && table.description.trim()) || id;

    tools.push({
      id,
      description,
      matches: (text: string) => {
        const lower = text.toLowerCase();
        if (triggers.length > 0 && !triggers.some((t) => lower.includes(t))) {
          return false;
        }
        return validRows.some((row) => regionApplicable(row.title, text) &&
          row.keys.some((k) => k.trim() && lower.includes(k.trim().toLowerCase())),
        );
      },
      async lookup(input: LookupInput) {
        const lower = input.userText.toLowerCase();
        const hit = validRows.find((row) => regionApplicable(row.title, input.userText) &&
          row.keys.some((k) => k.trim() && lower.includes(k.trim().toLowerCase())),
        );
        if (!hit) return undefined;
        return {
          source: description,
          title: hit.title,
          content: hit.content,
        };
      },
    });
  }
  return tools;
}
