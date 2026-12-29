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
  /** 只有本地公开速查表提供条目。后台探针和任意 lookup 函数不暴露给模型。 */
  references?: readonly LookupFact[];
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
      references: validRows.map(row => ({source:description, title:row.title, content:row.content})),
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

/**
 * Phase 3.2 后台只读诊断探针（审批通过后可直接对接主业务系统只读 API）：
 * - 严格只读（Read-Only），严禁写副作用；
 * - 内置隐私脱敏守卫：过滤患者姓名、手机号、身份证号、病历详情等敏感字段；
 * - 单探针独立超时控制，超时或异常时静默返回 undefined，平滑降级回多轮排查流程。
 */
export type BackendProbeId =
  | 'clinic_config_snapshot'
  | 'staff_role_permissions'
  | 'order_status_summary'
  | 'recent_error_logs';

export interface BackendProbeSpec {
  id: BackendProbeId;
  description: string;
  timeoutMs: number;
  defaultMatcher: (text: string) => boolean;
}

export const BACKEND_PROBE_SPECS: Readonly<Record<BackendProbeId, BackendProbeSpec>> = {
  clinic_config_snapshot: {
    id: 'clinic_config_snapshot',
    description: '诊所开关配置快照（同时发药、允许欠费、码上放心自动上传、医保对接地区开关）',
    timeoutMs: 2000,
    defaultMatcher: (text: string) =>
      /同时发药|退费同时退药|欠费|码上放心|自动上传|追溯码|医保.{0,6}(?:对接|开关|地区|开通)|诊所设置/.test(text),
  },
  staff_role_permissions: {
    id: 'staff_role_permissions',
    description: '当前登录账号角色（管理员/店员）及退费/修改/进价权限',
    timeoutMs: 1500,
    defaultMatcher: (text: string) =>
      /权限|管理员|店员|没有.{0,4}(?:修改|退费|删除)按钮|按钮.{0,4}(?:灰色|置灰|点不了)|看不到进价|进价/.test(text),
  },
  order_status_summary: {
    id: 'order_status_summary',
    description: '指定处方/收费/入库单实时状态与发药/退费/上传标记',
    timeoutMs: 2500,
    defaultMatcher: (text: string) =>
      /原单|处方单|收费单|入库单|退费|退药|发药|已审核|未发药|已发药|上传状态|上传记录/.test(text),
  },
  recent_error_logs: {
    id: 'recent_error_logs',
    description: '诊所近 10 分钟接口报错与医保/追溯平台原始返回码',
    timeoutMs: 2500,
    defaultMatcher: (text: string) =>
      /报错|错误码|返回码|异常|失败|超时|50[0234]|接口|医保.{0,6}(?:报错|失败)|上传失败|服务器/.test(text),
  },
};

const SENSITIVE_DIAGNOSTIC_KEY_RE =
  /^(?:patient|patient_?name|patient_?info|real_?name|user_?name|customer_?name|contact_?name|姓名|患者姓名|病人姓名|患者信息|联系人|phone|mobile|tel|telephone|cellphone|手机|手机号|联系电话|电话|id_?card|id_?no|id_?number|identity_?no|cert_?no|身份证|身份证号|证件号|medical_?record|emr|case_?detail|clinical_?note|chief_?complaint|present_?illness|past_?history|diagnosis_?detail|病历|病历详情|主诉|现病史|既往史|诊断详情|家庭住址|address|password|secret|token|cookie)$/i;

function redactDiagnosticString(text: string): string {
  return text
    .replace(/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, '[已脱敏身份证]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[已脱敏手机号]')
    .replace(/(?<!\d)0\d{2,3}-?\d{7,8}(?!\d)/g, '[已脱敏电话]')
    .replace(/((?:患者|病人|客户|联系人)(?:姓名)?\s*[:：=]\s*)[\u4e00-\u9fa5·]{2,6}/g, '$1[已脱敏]')
    .replace(/((?:病历详情|主诉|现病史|既往史|诊断详情)\s*[:：=]\s*)[^；;。\n\r,}]+/g, '$1[已脱敏]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function stripSensitiveFields(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    return redactDiagnosticString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    const cleaned = value
      .slice(0, 20)
      .map((item) => stripSensitiveFields(item, depth + 1))
      .filter((item) => item !== undefined && item !== '');
    return cleaned.length ? cleaned : undefined;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_DIAGNOSTIC_KEY_RE.test(k.trim())) continue;
      const cleanedVal = stripSensitiveFields(v, depth + 1);
      if (cleanedVal !== undefined && cleanedVal !== '') {
        out[k] = cleanedVal;
      }
    }
    return Object.keys(out).length ? out : undefined;
  }
  return undefined;
}

/**
 * 脱敏清洗后台只读诊断探针返回数据：
 * - 递归剔除患者姓名/手机号/身份证号/病历详情等敏感字段；
 * - 对字符串内容执行手机号、身份证号、姓名及病历文本脱敏；
 * - 限制输出长度在 600 字符内。
 */
export function sanitizeDiagnosticPayload(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') {
    return redactDiagnosticString(raw).slice(0, 600);
  }
  const cleaned = stripSensitiveFields(raw);
  if (cleaned === undefined) return '';
  if (typeof cleaned === 'string') return cleaned.slice(0, 600);
  try {
    return redactDiagnosticString(JSON.stringify(cleaned)).slice(0, 600);
  } catch {
    return '';
  }
}

export interface BackendProbeResult {
  title?: string;
  source?: string;
  data: unknown;
}

export interface CreateBackendDiagnosticProbeOptions {
  id: BackendProbeId;
  /** 严格只读查询函数；无数据返回 undefined */
  fetcher: (input: LookupInput) => Promise<BackendProbeResult | undefined>;
  matches?: (text: string) => boolean;
  timeoutMs?: number;
  description?: string;
}

/**
 * 创建符合安全与超时规范的后台只读诊断探针（ReadOnlyLookupTool）：
 * - 超时上限默认按 BACKEND_PROBE_SPECS 约束；
 * - 返回内容强制经过 sanitizeDiagnosticPayload 脱敏；
 * - 超时或抛错时静默返回 undefined，不影响主排障链路。
 */
export function createBackendDiagnosticProbe(
  options: CreateBackendDiagnosticProbeOptions,
): ReadOnlyLookupTool {
  const spec = BACKEND_PROBE_SPECS[options.id];
  const effectiveTimeout = Math.max(50, Math.min(options.timeoutMs ?? spec.timeoutMs, 5000));
  const description = options.description?.trim() || spec.description;

  return {
    id: spec.id,
    description,
    timeoutMs: effectiveTimeout,
    matches: (text: string) => {
      try {
        return options.matches ? options.matches(text) : spec.defaultMatcher(text);
      } catch {
        return false;
      }
    },
    async lookup(input: LookupInput): Promise<LookupFact | undefined> {
      try {
        const res = await withTimeout(
          Promise.resolve().then(() => options.fetcher(input)),
          effectiveTimeout,
        );
        if (!res) return undefined;
        const safeContent = sanitizeDiagnosticPayload(res.data);
        if (!safeContent) return undefined;
        return {
          source: (res.source?.trim() || spec.id).slice(0, 60),
          title: (res.title?.trim() || description).slice(0, 80),
          content: safeContent,
        };
      } catch {
        return undefined;
      }
    },
  };
}
