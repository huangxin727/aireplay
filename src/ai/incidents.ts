/**
 * 实时线上故障 / 维护公告板（零循环依赖独立模块）：
 * - 用于在地区医保维护、第三方平台抖动或已知发版异常期间，置顶注入对客止损口径；
 * - 优先级高于普通 FAQ 与视觉 user_operation 判定，避免误导客户反复自查。
 */

export interface ActiveIncident {
  id: string;
  title: string;
  modules: string[];
  keywords: string[];
  customerGuidance: string;
  expiresAt: number;
}

export interface IncidentMatchInput {
  userText: string;
  module?: string;
  now?: number;
}

/** 判断单条公告在指定时间戳是否仍然有效（未过期） */
export function isIncidentActive(incident: ActiveIncident, now = Date.now()): boolean {
  if (!incident || typeof incident.expiresAt !== 'number' || !Number.isFinite(incident.expiresAt)) {
    return false;
  }
  return incident.expiresAt > now;
}

/**
 * 按模块或关键词匹配当前未过期的实时故障/维护公告：
 * - 自动过滤已过期公告；
 * - 支持模块通配符 `*` / `全部`，以及模块精确/包含匹配或关键词不区分大小写命中；
 * - 按传入顺序去重返回。
 */
export function matchActiveIncidents(
  incidents: readonly ActiveIncident[],
  input: IncidentMatchInput,
): ActiveIncident[] {
  if (!incidents?.length) return [];
  const now = input.now ?? Date.now();
  const normText = (input.userText ?? '').trim().toLowerCase();
  const normModule = (input.module ?? '').trim().toLowerCase();
  const hasValidModule = Boolean(normModule && normModule !== '未知');

  const seen = new Set<string>();
  const matched: ActiveIncident[] = [];

  for (const incident of incidents) {
    if (!incident || !isIncidentActive(incident, now)) continue;
    if (seen.has(incident.id)) continue;

    const modules = Array.isArray(incident.modules) ? incident.modules : [];
    const keywords = Array.isArray(incident.keywords) ? incident.keywords : [];

    const globalMatch = modules.some((m) => {
      const clean = m.trim().toLowerCase();
      return clean === '*' || clean === '全部';
    });

    const moduleMatch =
      !globalMatch &&
      modules.some((m) => {
        const clean = m.trim().toLowerCase();
        if (!clean) return false;
        if (hasValidModule && (clean === normModule || normModule.includes(clean) || clean.includes(normModule))) {
          return true;
        }
        return clean.length >= 2 && normText.includes(clean);
      });

    const keywordMatch =
      !globalMatch &&
      !moduleMatch &&
      Boolean(normText) &&
      keywords.some((k) => {
        const clean = k.trim().toLowerCase();
        return clean.length > 0 && normText.includes(clean);
      });

    if (globalMatch || moduleMatch || keywordMatch) {
      seen.add(incident.id);
      matched.push(incident);
    }
  }

  return matched;
}

/**
 * 将命中的未过期公告格式化为高优先级 RAG 上下文片段（用于置顶注入 contextParts）。
 */
export function formatIncidentContext(incidents: readonly ActiveIncident[]): string {
  if (!incidents?.length) return '';
  const lines: string[] = [
    '【实时线上故障/维护公告（最高优先级，优先于普通FAQ与客户操作失误判定）】',
  ];
  incidents.forEach((inc, idx) => {
    const modDesc = inc.modules?.length ? `（影响范围：${inc.modules.join('、')}）` : '';
    lines.push(`${idx + 1}. ${inc.title.trim()}${modDesc}`);
    lines.push(`   对客口径与止损指引：${inc.customerGuidance.trim()}`);
  });
  lines.push(
    '请优先依据上述实时公告直接向客户说明当前维护或已知异常情况并按指引安抚止损，切勿误判为客户操作失误或引导客户反复自查、重绑参数。',
  );
  return lines.join('\n');
}

/**
 * 将命中的实时故障/维护公告直接组织为对客止损话术（优先于硬编码业务早退分支）。
 */
export function formatIncidentDirectReply(
  incidents: readonly ActiveIncident[],
  options?: { isFollowUp?: boolean },
): string {
  if (!incidents?.length) return '';
  const lead = options?.isFollowUp
    ? '老师您好，目前系统这边有最新的维护/异常同步：'
    : '老师您好，先跟您同步一个当前系统的最新情况：';
  const body = incidents
    .slice(0, 2)
    .map((inc) => `${inc.title.trim()}。${inc.customerGuidance.trim()}`)
    .join('\n');
  return `${lead}\n${body}`;
}
