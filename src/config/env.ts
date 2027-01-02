import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  qiyu: {
    baseUrl: string;
    appKey: string;
    appSecret: string;
    msgSecret: string;
    checksumAlgorithm: 0 | 1;
    aiStaffId: string;
    debugWebhook: boolean;
    skipWebhookVerify: boolean;
  };
  ai: {
    mode: 'echo' | 'llm';
    baseUrl: string;
    apiKey: string;
    model: string;
    /** 可选：独立质检复核模型（留空则复用 model） */
    verifyModel?: string;
    /** 路由/目录直选/改写轻量模型（默认 LLM_ROUTER_MODEL || LLM_VERIFY_MODEL || qwen3.8-flash） */
    routerModel: string;
    /** 生成解码温度（默认 0 以保证相同问题与相同依据的回复一致性） */
    temperature?: number;
    timeoutMs: number;
    systemPrompt: string;
    /** 是否启用单次结构化生成+引证 */
    inlineVerify?: boolean;
    /** 是否启用按模块动态视觉检查清单（从 VISION_DYNAMIC_CHECKLIST 读取，默认 true） */
    visionDynamicChecklist?: boolean;
  };
  vision: {
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
    /** 可选：独立质检复核与分流改写模型（实现异构双模型交叉质检；留空则复用 model） */
    verifyModel?: string;
    timeoutMs: number;
    /** 是否启用按模块动态检查清单（前置路由 + 纯图两阶段兜底，默认 true） */
    dynamicChecklist?: boolean;
    /** 与 dynamicChecklist 同源的兼容配置名（从 VISION_DYNAMIC_CHECKLIST 读取，默认 true） */
    visionDynamicChecklist?: boolean;
  };
  asr: {
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
  };
  kb: {
    enabled: boolean;
    dir: string;
    topK: number;
    minScore: number;
    directFaqThreshold: number;
    strictMode: boolean;
    maxReplyImages: number;
    vectorEnabled: boolean;
    /** 是否启用云端知识目录直选路由（非向量云端模式默认开启） */
    catalogRoutingEnabled: boolean;
    evidenceToolsEnabled?: boolean;
    embeddingBaseUrl: string;
    embeddingApiKey: string;
    embeddingModel: string;
  };
  rpa: {
    workbenchUrl: string;
    userDataDir: string;
    browserChannel: string;
    headless: boolean;
    viewportWidth: number;
    viewportHeight: number;
    lowMemory: boolean;
    pollIntervalMs: number;
    dryRun: boolean;
    sendHandoffMessage: boolean;
    autoTransfer: boolean;
    transferTarget: string;
    autoLogin: boolean;
    loginUsername: string;
    loginPassword: string;
    autoOnline: boolean;
  };
  console: {
    authUsername: string;
    authPassword: string;
    allowRemote: boolean;
    stateFile: string;
    metricsFile: string;
    dbFile: string;
    runtimeConfigFile: string;
    enableCaseDesk: boolean;
    alertWebhookUrl: string;
    alertCooldownMs: number;
  };
  session: {
    debounceMs: number;
    maxHistoryMessages: number;
    handoffReplyText: string;
    fallbackReplyText: string;
  };
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  return value.toLowerCase() === 'true' || value === '1';
}

function parseIntSafe(value: string | undefined, defaultValue: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function parseFloatSafe(value: string | undefined, defaultValue: number): number {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

const RUNTIME_CONFIG_KEYS = new Set([
  'LLM_MODEL',
  'LLM_VERIFY_MODEL',
  'LLM_ROUTER_MODEL',
  'LLM_INLINE_VERIFY',
  'VISION_MODEL',
  'VISION_DYNAMIC_CHECKLIST',
  'ASR_MODEL',
  'LLM_SYSTEM_PROMPT',
  'KB_TOP_K',
  'KB_MIN_SCORE',
  'KB_DIRECT_FAQ_THRESHOLD',
  'KB_STRICT_MODE',
  'KB_CATALOG_ROUTING_ENABLED',
  'KB_MAX_REPLY_IMAGES',
  'RPA_SEND_HANDOFF_MESSAGE',
  'RPA_AUTO_TRANSFER',
  'RPA_TRANSFER_TARGET',
  'RPA_AUTO_LOGIN',
  'DEBOUNCE_MS',
  'HANDOFF_REPLY_TEXT',
  'FALLBACK_REPLY_TEXT',
  'ALERT_WEBHOOK_URL',
]);

function readRuntimeConfigOverlay(filePath: string): Record<string, string> {
  if (!filePath) return {};
  try {
    const resolved = path.resolve(process.cwd(), filePath);
    if (!fs.existsSync(resolved)) return {};
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as Record<string, unknown>;
    const overlay: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (RUNTIME_CONFIG_KEYS.has(k) && typeof v === 'string') {
        overlay[k] = v;
      }
    }
    return overlay;
  } catch {
    return {};
  }
}

const DEFAULT_HANDOFF_REPLY_TEXT =
  '老师您好，您说的情况我记下来了，这边马上帮您转给负责这块处理的同事跟进，麻烦稍等一下哦~';

const DEFAULT_FALLBACK_REPLY_TEXT =
  '老师实在不好意思久等了，刚刚咨询的老师比较多，这边马上请同事过来帮您一起看看，麻烦稍等一下哦~';

const DEFAULT_SYSTEM_PROMPT =
  '你是光谱云诊资深真人在线售后同事，说话温和利落、有人情味。严格依据提供的参考资料作答：先给直接结论，再给最贴合当前卡点的 2~3 步最短路径，末尾最多补 1 句关键防坑或确认；首轮可简短称呼（如“老师您好”），多轮续问不要重复“老师您好”；纯文本输出，严禁 Markdown 星号加粗或标题，严禁自称 AI/机器人或提及“转人工/人工客服”，严禁编造医疗建议或价格库存承诺；资料无法支持时只输出 [NEED_HANDOFF]。';

const LEGACY_HANDOFF_REPLY_PATTERNS = [
  /为您转接专属人工客服跟进/,
  /人工老师接入后能更快帮您看/,
];

const LEGACY_FALLBACK_REPLY_PATTERNS = [
  /马上安排人工客服为您跟进处理/,
];

const LEGACY_SYSTEM_PROMPT_EXACTS = new Set([
  '你是一位专业、温和、有人情味的光谱云诊资深在线客服。请严格依据提供的企业知识库资料，用亲切自然的口吻简洁准确地解答老师的问题；严禁编造药品用法用量、医疗诊断、价格或库存承诺；如果参考资料中找不到确切答案，请只回复 [NEED_HANDOFF]。',
  '你是一位专业、温和、有人情味的光谱云诊资深在线客服。请严格依据提供的企业知识库资料，用亲切自然的真人同事口吻简洁准确地解答老师的问题；严禁自称AI、机器人或智能客服，也不要说“人工客服/转人工”等生硬机器话术；严禁编造药品用法用量、医疗诊断、价格或库存承诺；如果参考资料中找不到确切答案，请只回复 [NEED_HANDOFF]。',
]);

function migrateLegacyDefaultReply(
  raw: string | undefined,
  nextDefault: string,
  legacyPatterns: RegExp[],
): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return nextDefault;
  if (legacyPatterns.some((re) => re.test(trimmed))) return nextDefault;
  return trimmed;
}

export function loadConfig(): AppConfig {
  const runtimeConfigFile = (process.env.RUNTIME_CONFIG_PATH ?? '').trim();
  const overlay = readRuntimeConfigOverlay(runtimeConfigFile);
  const env = (key: string): string | undefined =>
    overlay[key] !== undefined ? overlay[key] : process.env[key];

  const appSecret = env('QIYU_APP_SECRET') ?? '';
  const msgSecret = env('QIYU_MSG_SECRET') || appSecret;
  const checksumAlg = env('QIYU_CHECKSUM_ALGORITHM') === '1' ? 1 : 0;
  const aiMode = env('AI_MODE') === 'llm' ? 'llm' : 'echo';

  const embeddingBaseUrl =
    env('KB_EMBEDDING_BASE_URL') ||
    env('LLM_BASE_URL') ||
    'http://127.0.0.1:11434';
  const isLocalOllamaEmbedding = /^https?:\/\/(?:127\.0\.0\.1|localhost|ollama)(?::11434)?(?:\/|$)/i.test(
    embeddingBaseUrl,
  );
  const consoleAuthPassword = (env('CONSOLE_AUTH_PASSWORD') ?? '').trim();

  return {
    port: parseIntSafe(env('PORT'), 3000),
    host: env('HOST') || '0.0.0.0',
    logLevel: env('LOG_LEVEL') || 'info',
    qiyu: {
      baseUrl: (env('QIYU_BASE_URL') || 'https://qiyukf.com').replace(/\/+$/, ''),
      appKey: env('QIYU_APP_KEY') ?? '',
      appSecret,
      msgSecret,
      checksumAlgorithm: checksumAlg,
      aiStaffId: (env('QIYU_AI_STAFF_ID') ?? '').trim(),
      debugWebhook: parseBool(env('QIYU_DEBUG_WEBHOOK'), true),
      skipWebhookVerify: parseBool(env('QIYU_SKIP_WEBHOOK_VERIFY'), false),
    },
    ai: {
      mode: aiMode,
      baseUrl: env('LLM_BASE_URL') || 'https://api.deepseek.com/v1',
      apiKey: env('LLM_API_KEY') ?? '',
      model: env('LLM_MODEL') || 'deepseek-chat',
      verifyModel: (env('LLM_VERIFY_MODEL') ?? '').trim() || undefined,
      routerModel:
        (env('LLM_ROUTER_MODEL') ?? '').trim() ||
        (env('LLM_VERIFY_MODEL') ?? '').trim() ||
        'qwen3.8-flash',
      temperature: Math.max(0, Math.min(1, parseFloatSafe(env('LLM_TEMPERATURE'), 0))),
      timeoutMs: parseIntSafe(env('LLM_TIMEOUT_MS'), 25000),
      systemPrompt:
        !env('LLM_SYSTEM_PROMPT') || LEGACY_SYSTEM_PROMPT_EXACTS.has(env('LLM_SYSTEM_PROMPT')!.trim())
          ? DEFAULT_SYSTEM_PROMPT
          : env('LLM_SYSTEM_PROMPT')!,
      inlineVerify: parseBool(env('LLM_INLINE_VERIFY'), false),
      visionDynamicChecklist: parseBool(env('VISION_DYNAMIC_CHECKLIST'), true),
    },
    vision: {
      enabled: parseBool(env('VISION_ENABLED'), true),
      baseUrl: env('VISION_BASE_URL') || env('LLM_BASE_URL') || 'http://127.0.0.1:11434/v1',
      apiKey: env('VISION_API_KEY') || env('LLM_API_KEY') || 'ollama',
      model: env('VISION_MODEL') || 'qwen2.5vl:7b',
      timeoutMs: parseIntSafe(env('VISION_TIMEOUT_MS'), 45000),
      dynamicChecklist: parseBool(env('VISION_DYNAMIC_CHECKLIST'), true),
      visionDynamicChecklist: parseBool(env('VISION_DYNAMIC_CHECKLIST'), true),
    },
    asr: {
      enabled: parseBool(env('ASR_ENABLED'), Boolean((env('ASR_API_KEY') || env('LLM_API_KEY') || '').trim())),
      baseUrl: env('ASR_BASE_URL') || env('LLM_BASE_URL') || 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      apiKey: (env('ASR_API_KEY') || env('LLM_API_KEY') || '').trim(),
      model: (env('ASR_MODEL') ?? '').trim() || 'qwen-audio-3.0-asr-flash',
      timeoutMs: parseIntSafe(env('ASR_TIMEOUT_MS'), 20000),
    },
    kb: (() => {
      const vectorEnabled = parseBool(env('KB_VECTOR_ENABLED'), true);
      return {
        enabled: parseBool(env('KB_ENABLED'), true),
        dir: env('KB_DIR') || './knowledge',
        topK: parseIntSafe(env('KB_TOP_K'), 4),
        minScore: parseFloatSafe(env('KB_MIN_SCORE'), 0.28),
        directFaqThreshold: parseFloatSafe(env('KB_DIRECT_FAQ_THRESHOLD'), 0.85),
        strictMode: parseBool(env('KB_STRICT_MODE'), true),
        maxReplyImages: parseIntSafe(env('KB_MAX_REPLY_IMAGES'), 3),
        vectorEnabled,
        catalogRoutingEnabled: parseBool(env('KB_CATALOG_ROUTING_ENABLED'), !vectorEnabled),
        evidenceToolsEnabled: parseBool(env('KB_EVIDENCE_TOOLS_ENABLED'), true),
        embeddingBaseUrl,
        embeddingApiKey:
          (env('KB_EMBEDDING_API_KEY') ?? '').trim() ||
          (isLocalOllamaEmbedding ? '' : (env('LLM_API_KEY') ?? '').trim()),
        embeddingModel: env('KB_EMBEDDING_MODEL') || 'bge-m3',
      };
    })(),
    rpa: {
      workbenchUrl: env('RPA_WORKBENCH_URL') || 'https://qiyukf.com/',
      userDataDir: env('RPA_USER_DATA_DIR') || './.rpa-profile',
      browserChannel:
        env('RPA_BROWSER_CHANNEL') !== undefined
          ? (env('RPA_BROWSER_CHANNEL') ?? '').trim()
          : process.platform === 'linux'
            ? ''
            : 'msedge',
      headless: parseBool(env('RPA_HEADLESS'), false),
      viewportWidth: parseIntSafe(env('RPA_VIEWPORT_WIDTH'), 1440),
      viewportHeight: parseIntSafe(env('RPA_VIEWPORT_HEIGHT'), 900),
      lowMemory: parseBool(env('RPA_LOW_MEMORY'), process.platform === 'linux'),
      pollIntervalMs: parseIntSafe(env('RPA_POLL_INTERVAL_MS'), 1500),
      dryRun: parseBool(env('RPA_DRY_RUN'), true),
      sendHandoffMessage: parseBool(env('RPA_SEND_HANDOFF_MESSAGE'), false),
      autoTransfer: parseBool(env('RPA_AUTO_TRANSFER'), true),
      transferTarget: (env('RPA_TRANSFER_TARGET') || '光谱云诊/客服组').trim(),
      autoLogin: parseBool(env('RPA_AUTO_LOGIN'), true),
      loginUsername: (env('RPA_LOGIN_USERNAME') ?? '').trim(),
      loginPassword: env('RPA_LOGIN_PASSWORD') ?? '',
      autoOnline: parseBool(env('RPA_AUTO_ONLINE'), true),
    },
    console: {
      authUsername: (env('CONSOLE_AUTH_USER') || 'admin').trim(),
      authPassword: consoleAuthPassword,
      allowRemote: parseBool(env('CONSOLE_ALLOW_REMOTE'), Boolean(consoleAuthPassword)),
      stateFile: (env('STATE_FILE_PATH') ?? '').trim(),
      metricsFile:
        (env('METRICS_FILE_PATH') ?? '').trim() ||
        ((env('STATE_FILE_PATH') ?? '').trim()
          ? path.join(path.dirname((env('STATE_FILE_PATH') ?? '').trim()), 'metrics-daily.json')
          : ''),
      dbFile:
        (env('CONSOLE_DB_PATH') ?? '').trim() ||
        ((env('STATE_FILE_PATH') ?? '').trim()
          ? path.join(path.dirname((env('STATE_FILE_PATH') ?? '').trim()), 'console-records.db')
          : (env('METRICS_FILE_PATH') ?? '').trim()
            ? path.join(path.dirname((env('METRICS_FILE_PATH') ?? '').trim()), 'console-records.db')
            : ''),
      runtimeConfigFile,
      enableCaseDesk: parseBool(env('ENABLE_CASE_DESK'), true),
      alertWebhookUrl: (env('ALERT_WEBHOOK_URL') ?? '').trim(),
      alertCooldownMs: parseIntSafe(env('ALERT_COOLDOWN_MS'), 10 * 60 * 1000),
    },
    session: {
      debounceMs: parseIntSafe(env('DEBOUNCE_MS'), 4000),
      maxHistoryMessages: parseIntSafe(env('MAX_HISTORY_MESSAGES'), 16),
      handoffReplyText: migrateLegacyDefaultReply(
        env('HANDOFF_REPLY_TEXT'),
        DEFAULT_HANDOFF_REPLY_TEXT,
        LEGACY_HANDOFF_REPLY_PATTERNS,
      ),
      fallbackReplyText: migrateLegacyDefaultReply(
        env('FALLBACK_REPLY_TEXT'),
        DEFAULT_FALLBACK_REPLY_TEXT,
        LEGACY_FALLBACK_REPLY_PATTERNS,
      ),
    },
  };
}
