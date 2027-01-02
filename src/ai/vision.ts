import OpenAI from 'openai';
import type { AppConfig } from '../config/env.js';
import {
  COMPLEX_VISION_MODULES,
  CORE_VISION_PROMPT,
  MODULE_CHECKLISTS,
  buildLegacyVisionSystemPrompt,
  buildVisionSystemPrompt,
  predictVisionModule,
  registrationComparison,
  type ComplexVisionModule,
} from './visionChecklists.js';

export {
  COMPLEX_VISION_MODULES,
  CORE_VISION_PROMPT,
  MODULE_CHECKLISTS,
  buildLegacyVisionSystemPrompt,
  buildVisionSystemPrompt,
  predictVisionModule,
  type ComplexVisionModule,
};

import { mergeTraceEvidence, parseTraceEvidence, traceSchema, type TraceEvidence } from '../domain/traceEvidence.js';
import { conflictingBills, parseBill, type BillEvidence } from '../domain/billEvidence.js';
export type ClinicIssueType = 'user_operation' | 'system_bug' | 'need_more_info' | 'unknown';

export const pages = ['采购入库','库存信息','零售收费','收费单','药房','问诊','处方打印','打印设置','医保对码','码上放心','GSP验收记录','登录','未知'] as const;
export const terminals = ['手机','电脑','网页','未知'] as const;
export const actionLabels = ['修改','编辑','审核','反审核','保存','提交','打印','测试打印','预览','删除','作废','新增','入库','退货','扫码','收费','退费','查看','返回','确定','取消','绑定','同步','导出','打印报告','查看报告','查看检测','查看结果'] as const;
export const stepTransitions = ['same_page', 'next_step', 'switched_page', 'unrelated'] as const;

export interface PreviousVisualContext {
  page?: string;
  module?: string;
  terminal?: string;
  state?: string;
  focus?: string;
  errorText?: string;
  visibleActions?: string[];
}

export interface VisionInput {
  /** 同一任务已确认的排障类型，仅作检查清单选择，不向模型提供虚构的上轮画面。 */
  checklistHint?: ComplexVisionModule;
  images: string[];
  userText?: string;
  previousVisual?: PreviousVisualContext;
  /** 本轮是否启用动态检查清单（优先于 config.dynamicChecklist / config.visionDynamicChecklist，默认 true） */
  dynamicChecklist?: boolean;
}

export interface VisionAnalysis {
  trace?: TraceEvidence;
  bill?: BillEvidence;
  page?: typeof pages[number];
  /** 开放式页面标题/面包屑（不受 12 页面白名单限制，完整保留真实界面名） */
  pageTitle?: string;
  terminal?: typeof terminals[number];
  /** 截图中是否存在明显的报错弹窗、红色 Toast 或异常告警框 */
  hasErrorPopup?: boolean;
  state?: string;
  focus?: string;
  difference?: string;
  conflict?: boolean;
  /** 截图界面上明确可见的操作按钮/入口（受控白名单词，向下兼容） */
  visibleActions?: string[];
  /** 截图中明确可见的弹窗/Toast 报错完整文本（开放式提取） */
  popupErrorText?: string;
  /** 截图中灰置、禁用或明显缺失的关键按钮/控件（开放式提取） */
  disabledOrMissingControls?: string[];
  /** 表单异常/标红必填项/字段校验异常描述（开放式提取） */
  formAnomaly?: string;
  /** 结合上一轮视觉上下文时的步骤演进判定 */
  stepTransition?: typeof stepTransitions[number];
  /** 定位到的诊所系统模块名称 */
  module: string;
  /** 截图中识别出的报错弹窗/红字提示原文 */
  errorText: string;
  /** 问题初步定性：操作问题 / 疑似系统Bug / 信息不足 / 未知 */
  issueType: ClinicIssueType;
  /** 一句话现场描述（用于拼接知识库检索和控制台排查摘要） */
  summary: string;
  /** 给客服或研发的简短排查理由 */
  reason: string;
}

/** 按业务模块注册的结构化视觉检查清单（兼容视图，数据源与 visionChecklists.ts 对齐） */
export interface VisualChecklist {
  /** 标准光谱云诊模块名 */
  module: string;
  /** 模块别名或高频子页名称，用于容错匹配 */
  aliases: readonly string[];
  /** 检查清单标题 */
  title: string;
  /** 关联的已确认客服业务规则编号 */
  relatedRules: readonly string[];
  /** 针对该模块的细粒度视觉检查与禁推红线 */
  focusItems: readonly string[];
  /** Stage 2 重点补全或校对的结构化字段 */
  targetFields: readonly string[];
}

function splitChecklistLines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !line.startsWith('【'))
    .map((line) => line.replace(/^\d+\.\s*/, ''));
}

export const MODULE_VISUAL_CHECKLISTS: Readonly<Record<string, VisualChecklist>> = Object.freeze({
  收费与药房: {
    module: '收费与药房',
    aliases: ['收费', '药房', '收费单', '零售收费', '发药', '退费', '退药'],
    title: '收费、退费弹窗与药房发药精读清单',
    relatedRules: ['R01', 'R03', 'R04', 'R05', 'R06', 'R09', 'R10', 'R11', 'R18', 'R39', 'R42'],
    focusItems: splitChecklistLines(MODULE_CHECKLISTS['收费与药房']),
    targetFields: ['state', 'disabledOrMissingControls', 'formAnomaly', 'popupErrorText', 'visibleActions', 'errorText'],
  },
  库存管理: {
    module: '库存管理',
    aliases: ['库存', '采购入库', '库存信息', 'GSP验收记录', '盘点', '药品档案', '发货单'],
    title: '库存悬浮框、包装拆零与入库单精读清单',
    relatedRules: ['R01', 'R02', 'R11', 'R13', 'R14', 'R19', 'R20', 'R38'],
    focusItems: splitChecklistLines(MODULE_CHECKLISTS['库存管理']),
    targetFields: ['state', 'formAnomaly', 'errorText', 'popupErrorText', 'disabledOrMissingControls', 'visibleActions'],
  },
  医保与追溯码: {
    module: '医保与追溯码',
    aliases: ['医保', '追溯码', '码上放心', '医保对码', '追溯码采集'],
    title: '追溯码采集、上传状态与码上放心设置精读清单',
    relatedRules: ['R01', 'R07', 'R08', 'R11', 'R12', 'R13', 'R40', 'R41'],
    focusItems: splitChecklistLines(MODULE_CHECKLISTS['医保与追溯码']),
    targetFields: ['state', 'popupErrorText', 'errorText', 'formAnomaly', 'stepTransition', 'visibleActions'],
  },
  挂号预约: {
    module: '挂号预约',
    aliases: ['挂号', '排队小票', '挂号凭证', '门诊挂号凭证', '排班'],
    title: '挂号凭证实物照与挂号预约弹窗精读清单',
    relatedRules: ['R01', 'R16'],
    focusItems: splitChecklistLines(MODULE_CHECKLISTS['挂号预约']),
    targetFields: ['pageTitle', 'state', 'visibleActions', 'disabledOrMissingControls'],
  },
  问诊: {
    module: '问诊',
    aliases: ['接诊', '处方', '病历'],
    title: '问诊处方状态与多处方行精读清单',
    relatedRules: ['R01', 'R04', 'R42'],
    focusItems: [
      '问诊选中的处方类型（如中药饮片、西药处方、输液处方等）写入 state。',
      '若有多张处方或同名多行，在 state 中按画面顺序简记各处方编号、已退费标签、未见标签的行和明确的待收状态。未见标签不能推断未退、可编辑或已经重收。',
      '涉及挂单或处方修改时，仅根据当前画面标题与来源标注医生问诊处方，不推断未拍到的按钮或区域。',
    ],
    targetFields: ['state', 'visibleActions', 'disabledOrMissingControls', 'formAnomaly'],
  },
});

/** 根据模块名或高频别名动态获取对应的复杂排障模块检查清单；简单模块返回 undefined。 */
export function getModuleVisualChecklist(module?: string): VisualChecklist | undefined {
  const normalized = module?.trim();
  if (!normalized || normalized === '未知') return undefined;
  const direct = MODULE_VISUAL_CHECKLISTS[normalized];
  if (direct) return direct;
  for (const checklist of Object.values(MODULE_VISUAL_CHECKLISTS)) {
    if (checklist.aliases.some((alias) => normalized === alias || normalized.includes(alias))) {
      return checklist;
    }
  }
  return undefined;
}

/** 视觉返回 JSON Schema 模板（供核心协议与各模块清单共用） */
export const VISION_JSON_SCHEMA_PROMPT = [
  '以下是可用字段的含义，按核心协议省略无内容的字段。报错只写一次，弹窗用 popupErrorText。',
  '{',
  '  "module": "定位到的光谱云诊菜单或功能模块（从以下准确选择：安装和登录、管理菜单、库存管理、挂号预约、问诊、收费与药房、营销、统计、医保与追溯码；看不出填 未知。注意：码上放心属于医保与追溯码；门诊挂号凭证/排队小票实物照属于挂号预约）",',
  '  "pageTitle": "截图中真实可见的页面标题、弹窗标题、实体票种或菜单面包屑原文（不受固定列表限制，完整准确提取，看不出留空）",',
  '  "page": "优先从兼容字典匹配当前弹窗或子页面（不在以下列表则填 未知，真实标题请务必填在 pageTitle）：' + pages.join('、') + '",',
  '  "terminal": "只选截图中可确认的终端：' + terminals.join('、') + '",',
  '  "hasErrorPopup": false,',
  '  "state": "页面可见的单据状态或当前步骤，看不清留空",',
  '  "trace": "仅追溯相关截图输出对象。只读当前单、明确选中行或仅有的一行。'+traceSchema+'。未知字段省略，不填完整码、姓名、企业或单号。",',
  '  "bill": "仅收费单有退费行、退费诉求、追溯采集或空白草稿时输出对象，其他图省略。payment 仅整单：草稿/待收/已收/部分收费/欠费/已退费/退费中/未知；empty、paidListVisible 为布尔值，分别表示当前明细空白、左侧可见已收列表。rows 按行输出对象，每项 kind 为药品/项目/未知，refund 为已退费/未见标记/未退费/未知，medicine 为已发药/已退药/未发药/未知。无标签填未见标记。不要名称、金额或单号。",',
  '  "focus": "红框、箭头等明确标记所指控件，无标记留空",',
  '  "difference": "多张图按顺序描述可见差异，不推断因果，单张留空",',
  '  "conflict": false,',
  '  "visibleActions": ["只填本张截图中清晰可见的操作按钮名，从以下白名单选择：' + actionLabels.join('、') + '；看不清返回空数组"],',
  '  "popupErrorText": "截图中弹窗、红色 Toast 或告警框里的完整报错文字原文（保留错误码、业务提示和追溯码特征，没有留空）",',
  '  "disabledOrMissingControls": ["截图中显示为灰色不可点、禁用或当前操作区明显缺失的关键按钮/开关名，没有返回空数组"],',
  '  "formAnomaly": "截图中表单标红必填项、数值/规格不匹配或字段异常说明，没有留空",',
  '  "stepTransition": "若有上一轮截图参考，选 same_page(同一页面无变化) | next_step(已进入下一步/详情页/操作后新状态) | switched_page(切到其他功能页) | unrelated(无关页面)；首次发图（无上一轮截图参考）必须留空字符串",',
  '  "errorText": "截图中出现的报错弹窗、红色校验提示或异常提示文字原文（没有则留空字符串）",',
  '  "issueType": "user_operation | system_bug | need_more_info | unknown",',
  '  "summary": "用一句话概括客户在哪个页面遇到了什么现象（包含关键按钮/字段/报错词，便于检索操作手册）",',
  '  "reason": "只在系统异常且有补充依据时填写"',
  '}',
].join('\n');

/** 旧版全量单体系统提示词（供 visionDynamicChecklist === false 时秒级回滚） */
export const LEGACY_VISION_SYSTEM_PROMPT = buildLegacyVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT);

/** Stage 1 轻定位 Prompt（不含跨模块特例，聚焦快速识别 module/pageTitle/terminal/hasErrorPopup/issueType） */
export function buildStage1Prompt(): string {
  return buildVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT) +
    '\n若图中有明确的当前页、选中项、报错、可见操作和状态，一次读全。码上放心区分入库与出库自验证率，库存悬浮框区分禁售和锁定，打印设置保留当前勾选项。采购入库仅在真实药品明细行的编码显示未匹配时，state 写“药品行编码未匹配”，空表上方说明不算。有其他异常仍须分别记录。无关行请忽略。';
}

/** Stage 2 按模块精读 Prompt（附带 Stage 1 定位锚点与命中模块专属检查清单） */
export function buildStage2Prompt(checklist: VisualChecklist, stage1: VisionAnalysis): string {
  const stage1Anchor = JSON.stringify({
    module: stage1.module,
    page: stage1.page,
    pageTitle: stage1.pageTitle ?? '',
    terminal: stage1.terminal,
    hasErrorPopup: stage1.hasErrorPopup ?? Boolean(stage1.popupErrorText || stage1.errorText),
    issueType: stage1.issueType,
  });
  const complexModule = COMPLEX_VISION_MODULES.has(checklist.module)
    ? (checklist.module as ComplexVisionModule)
    : undefined;
  const header = [
    `当前为【Stage 2 模块精读：${checklist.module}（${checklist.title}）】阶段。`,
    `Stage 1 初步定位参考：${stage1Anchor}`,
    `重点核对字段：${checklist.targetFields.join('、')}`,
  ].join('\n');
  if (complexModule) {
    return `${header}\n\n${buildVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT, complexModule)}`;
  }
  return [
    header,
    '',
    buildVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT),
    '',
    `【${checklist.module}核对清单】`,
    ...checklist.focusItems.map((item, idx) => `${idx + 1}. ${item}`),
  ].join('\n');
}

const STATIC_ILLUSTRATION_RE = /(?:操作手册|教学图|教程截图|宣传海报|功能介绍图|公众号推文|二维码海报)/;

function resolveComplexModuleFromStage1(stage1: VisionAnalysis): ComplexVisionModule | undefined {
  if (COMPLEX_VISION_MODULES.has(stage1.module)) {
    return stage1.module as ComplexVisionModule;
  }
  const byModule = getModuleVisualChecklist(stage1.module);
  if (byModule && COMPLEX_VISION_MODULES.has(byModule.module)) {
    return byModule.module as ComplexVisionModule;
  }
  const byPage = getModuleVisualChecklist(stage1.page);
  if (byPage && COMPLEX_VISION_MODULES.has(byPage.module)) {
    return byPage.module as ComplexVisionModule;
  }
  const byTitle = getModuleVisualChecklist(stage1.pageTitle);
  if (byTitle && COMPLEX_VISION_MODULES.has(byTitle.module)) {
    return byTitle.module as ComplexVisionModule;
  }
  return undefined;
}

/** 判断 Stage 1 结果是否需要发起 Stage 2 模块专属精读（仅复杂排障模块且非 need_more_info / 静态说明图时触发） */
export function shouldRunStage2Vision(
  stage1: VisionAnalysis,
  checklist?: VisualChecklist,
  userText = '',
): boolean {
  const effectiveChecklist =
    checklist ??
    (() => {
      const mod = resolveComplexModuleFromStage1(stage1);
      return mod ? MODULE_VISUAL_CHECKLISTS[mod] : undefined;
    })();
  if (!effectiveChecklist) return false;
  if (!COMPLEX_VISION_MODULES.has(effectiveChecklist.module)) return false;
  if (stage1.issueType === 'need_more_info') return false;
  // 设置页不需要精读收费单。画面有报错、冲突、异常字段或交易明细时仍保留复核。
  const noAlert = ['user_operation','unknown'].includes(stage1.issueType) && !stage1.conflict && !stage1.hasErrorPopup &&
      !stage1.errorText && !stage1.popupErrorText && !stage1.disabledOrMissingControls?.length &&
      stage1.stepTransition !== 'unrelated';
  const clearScreen = noAlert && !stage1.formAnomaly;
  // 只给明确存在的药品行指路。其他字段、提交状态或异常必须继续精读。
  if (noAlert && !userText.trim() && !stage1.bill && !stage1.stepTransition && !stage1.focus &&
      stage1.issueType === 'user_operation' && stage1.module === '库存管理' && stage1.page === '采购入库' &&
      stage1.state === '药品行编码未匹配' &&
      (!stage1.formAnomaly || ['编码未匹配','药品编码未匹配','药品行编码未匹配'].includes(stage1.formAnomaly)) &&
      !/暂无数据|为空|必填|报错|医保|提示语|提交|已入库/.test(stage1.summary)) return false;
  if (clearScreen && stage1.page === '打印设置' && !stage1.bill && effectiveChecklist.module === '收费与药房') return false;
  if (clearScreen && !stage1.bill && registrationComparison(userText,stage1)) return false;
  if (clearScreen && stage1.state && stage1.pageTitle) {
    // 已经定位到空白草稿时，是否看得见左侧列表只影响指路用语，不需要再上传一次。
    if (stage1.issueType === 'user_operation' && stage1.bill?.payment === '草稿' &&
        stage1.bill.empty && !stage1.bill.rows.length &&
        (stage1.page==='收费单' || stage1.page==='零售收费' || stage1.pageTitle==='收费')) return false;
    if (stage1.page === '码上放心' && !stage1.bill &&
        /入库自验证率[：:\s]*\d+(?:\.\d+)?%/.test(stage1.state) &&
        /出库自验证率[：:\s]*\d+(?:\.\d+)?%/.test(stage1.state)) return false;
  }
  const isStaticGuide =
    STATIC_ILLUSTRATION_RE.test(`${stage1.pageTitle ?? ''} ${stage1.summary}`) &&
    !stage1.hasErrorPopup &&
    !stage1.errorText &&
    !stage1.popupErrorText &&
    !(stage1.disabledOrMissingControls?.length);
  if (isStaticGuide) return false;
  return true;
}

/** 安全合并 Stage 1 轻定位与 Stage 2 模块精读结果；若 Stage 2 解析为空则无损回退到 Stage 1 */
export function mergeVisionStageResults(stage1: VisionAnalysis, stage2: VisionAnalysis): VisionAnalysis {
  const stage2HasPayload = Boolean(
    stage2.trace || stage2.bill || stage2.summary ||
      stage2.state ||
      stage2.errorText ||
      stage2.popupErrorText ||
      stage2.formAnomaly ||
      stage2.disabledOrMissingControls?.length ||
      stage2.visibleActions?.length ||
      stage2.issueType !== 'unknown',
  );
  if (!stage2HasPayload) return stage1;

  const mergedActions = Array.from(
    new Set([...(stage2.visibleActions ?? []), ...(stage1.visibleActions ?? [])]),
  ).slice(0, 8);
  const mergedDisabled = Array.from(
    new Set([...(stage2.disabledOrMissingControls ?? []), ...(stage1.disabledOrMissingControls ?? [])]),
  ).slice(0, 8);
  const traces = mergeTraceEvidence(stage1.trace,stage2.trace);
  const pageTitle = stage2.pageTitle || stage1.pageTitle;
  const trace = visibleTrace(traces.trace, stage2.state || stage1.state || '', stage2.errorText || stage1.errorText || '',pageTitle);
  const popupErrorText = stage2.popupErrorText || stage1.popupErrorText;
  const formAnomaly = stage2.formAnomaly || stage1.formAnomaly;
  const stepTransition = stage2.stepTransition || stage1.stepTransition;
  const hasErrorPopup = stage2.hasErrorPopup ?? stage1.hasErrorPopup;

  return {
    ...(trace ? {trace} : {}),
    ...(stage2.bill || stage1.bill ? {bill:stage2.bill ?? stage1.bill} : {}),
    issueType: stage2.issueType !== 'unknown' ? stage2.issueType : stage1.issueType,
    page: stage2.page && stage2.page !== '未知' ? stage2.page : stage1.page,
    ...(pageTitle ? { pageTitle } : {}),
    terminal: stage2.terminal && stage2.terminal !== '未知' ? stage2.terminal : stage1.terminal,
    ...(hasErrorPopup !== undefined ? { hasErrorPopup } : {}),
    state: stage2.state || stage1.state,
    focus: stage2.focus || stage1.focus,
    difference: stage2.difference || stage1.difference,
    conflict: Boolean(stage2.conflict || stage1.conflict || traces.conflict || conflictingBills(stage1.bill,stage2.bill)),
    ...(mergedActions.length ? { visibleActions: mergedActions } : {}),
    ...(popupErrorText ? { popupErrorText } : {}),
    ...(mergedDisabled.length ? { disabledOrMissingControls: mergedDisabled } : {}),
    ...(formAnomaly ? { formAnomaly } : {}),
    ...(stepTransition ? { stepTransition } : {}),
    module: stage2.module && stage2.module !== '未知' ? stage2.module : stage1.module,
    errorText: stage2.errorText || stage1.errorText || popupErrorText || '',
    summary: stage2.summary || stage1.summary,
    reason: stage2.reason || stage1.reason,
  };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface VisionAnalyzer {
  analyze(input: VisionInput): Promise<VisionAnalysis>;
}

export type VisionCompletionFn = (params: {
  stage: 1 | 2;
  systemPrompt: string;
  userContent: OpenAI.Chat.Completions.ChatCompletionContentPart[];
  timeoutMs: number;
  maxTokens?: number;
}) => Promise<string>;

function extraBodyForVision(baseUrl: string, model: string): Record<string, unknown> {
  if (!/(?:dashscope|maas)\.aliyuncs\.com/i.test(baseUrl)) return {};
  if (/^(?:qwen[34]|deepseek-v4)/i.test(model)) return { enable_thinking: false };
  return {};
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Vision stage timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class OpenAiVisionAnalyzer implements VisionAnalyzer {
  private readonly openai?: OpenAI;

  constructor(
    private readonly config: AppConfig['vision'],
    private readonly completionFn?: VisionCompletionFn,
  ) {
    if (!completionFn && config.enabled && config.apiKey) {
      this.openai = new OpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
        timeout: config.timeoutMs,
        maxRetries: 0,
      });
    }
  }

  private async runCompletion(
    stage: 1 | 2,
    systemPrompt: string,
    userContent: OpenAI.Chat.Completions.ChatCompletionContentPart[],
    timeoutMs: number,
    maxTokens?: number,
  ): Promise<string> {
    if (this.completionFn) {
      return withTimeout(
        this.completionFn({ stage, systemPrompt, userContent, timeoutMs, maxTokens }),
        timeoutMs,
      );
    }
    if (!this.openai) {
      throw new Error('视觉模型未启用或缺少 VISION_API_KEY');
    }
    const completion = await this.openai.chat.completions.create(
      {
        model: this.config.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        temperature: 0,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        ...extraBodyForVision(this.config.baseUrl, this.config.model),
      },
      { timeout: timeoutMs },
    );
    return completion.choices[0]?.message?.content?.trim() ?? '';
  }

  async analyze(input: VisionInput): Promise<VisionAnalysis> {
    if (!this.completionFn && !this.openai) {
      throw new Error('视觉模型未启用或缺少 VISION_API_KEY');
    }

    const prevHint = input.previousVisual
      ? `\n【上一轮截图受控记录（仅用于判断本张图是否为下一步进展或页面切换，绝不可当作本张图的画面内容）】${JSON.stringify(input.previousVisual)}`
      : '';
    const imageParts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = input.images
      .slice(0, 3)
      .map((url) => ({
        type: 'image_url' as const,
        image_url: { url },
      }));

    const userContent: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
      {
        type: 'text',
        text:
          (input.userText
            ? `客户文字描述：“${input.userText}”。请结合以下截图做模块定位与问题定性（严格返回 JSON）：`
            : '客户仅发送了以下系统截图，请识别所在模块、报错文字并做问题定性（严格返回 JSON）：') +
          prevHint,
      },
      ...imageParts,
    ];

    const baseTimeout = Math.max(100, this.config.timeoutMs || 15_000);
    const useDynamicChecklist =
      input.dynamicChecklist ??
      this.config.dynamicChecklist ??
      this.config.visionDynamicChecklist ??
      true;

    let result: VisionAnalysis;

    if (!useDynamicChecklist) {
      // 回滚开关关闭动态清单：单次调用旧版全量单体 Prompt
      const raw = await this.runCompletion(1, LEGACY_VISION_SYSTEM_PROMPT, userContent, baseTimeout);
      result = parseVision(raw, input.images.length);
    } else {
      // 快路径（覆盖 ~80% 场景）：前置预测命中 4 个复杂模块时仅拼装该模块清单执行 1 次调用
      const predicted = predictVisionModule(input.userText, input.previousVisual) ?? input.checklistHint;
      if (predicted || input.images.length > 1) {
        // 多图同时对照时一次提供跨页核对项，避免整批图片再次上传和重复解码。
        const fastPrompt = predicted ? buildVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT, predicted) : LEGACY_VISION_SYSTEM_PROMPT;
        const fastRaw = await this.runCompletion(1, fastPrompt, userContent, baseTimeout);
        result = parseVision(fastRaw, input.images.length);
      } else {
        // 两阶段兜底（仅纯发图无文字且无上轮复杂模块时触发）：Stage 1 轻定位 -> 命中复杂模块再跑 Stage 2 精读
        const started = Date.now();
        const stage1Raw = await this.runCompletion(
          1,
          buildStage1Prompt(),
          userContent,
          baseTimeout,
          280,
        );
        result = parseVision(stage1Raw, input.images.length);

        const matchedComplex = resolveComplexModuleFromStage1(result);
        const checklist = matchedComplex ? MODULE_VISUAL_CHECKLISTS[matchedComplex] : undefined;
        const remaining = baseTimeout - (Date.now() - started);
        if (checklist && remaining > 0 && shouldRunStage2Vision(result, checklist, input.userText)) {
          const stage2Content: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
            {
              type: 'text',
              text:
                (input.userText
                  ? `客户文字描述：“${input.userText}”。请严格按照【${checklist.module}】模块检查清单复核并补全截图细节（严格返回 JSON）：`
                  : `请严格按照【${checklist.module}】模块检查清单复核并补全截图细节（严格返回 JSON）：`) +
                prevHint,
            },
            ...imageParts,
          ];
          try {
            const stage2Raw = await this.runCompletion(
              2,
              buildStage2Prompt(checklist, result),
              stage2Content,
              remaining,
            );
            const stage2Parsed = parseVision(stage2Raw, input.images.length);
            result = mergeVisionStageResults(result, stage2Parsed);
          } catch {
            // Stage 2 失败或超时时安全降级保留 Stage 1 结果
          }
        }
      }
    }

    if (!input.previousVisual && result.stepTransition === 'unrelated') {
      const { stepTransition: _drop, ...rest } = result;
      return rest;
    }
    return result;
  }
}

/**
 * 精准脱敏视觉文本：仅脱敏 URL、邮箱、11 位手机号、18/15 位身份证号、座机及明确患者姓名；
 * 严格保留 20 位药品追溯码（如 8 开头的 20 位码）、错误码与短单据特征码，避免排障关键信息被抹掉。
 */
export function sanitizeVisionText(raw: string, max = 160): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(
      /https?:\/\/\S+|[\w.+-]+@[\w.-]+|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dxX](?!\d)|(?<!\d)[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}(?!\d)|(?<!\d)0\d{2,3}-\d{7,8}(?!\d)/gi,
      '[已遮盖]',
    )
    .replace(/((?:患者|病人|就诊人|患者姓名|姓名|医生姓名|已选医生)\s*[:：]\s*)[\u4e00-\u9fa5·]{2,6}/g, '$1[已遮盖]')
    .trim()
    .slice(0, max);
}

/** 将视觉分析结果格式化为完整且安全的高价值摘要（含开放式页面/弹窗报错/禁用控件/表单异常），供检索与推理使用 */
export function formatImageSummary(v: VisionAnalysis): string {
  const displayPage = v.pageTitle?.trim() || (v.page && v.page !== '未知' ? v.page : '');
  const parts = [
    displayPage ? `页面:${displayPage}` : '',
    v.module && v.module !== '未知' ? `模块:${v.module}` : '',
    v.terminal && v.terminal !== '未知' ? `终端:${v.terminal}` : '',
    v.state ? `状态:${v.state}` : '',
    v.popupErrorText ? `弹窗报错:${v.popupErrorText}` : v.errorText ? `报错:${v.errorText}` : '',
    v.disabledOrMissingControls?.length ? `灰置/缺失控件:${v.disabledOrMissingControls.join('、')}` : '',
    v.formAnomaly ? `表单异常:${v.formAnomaly}` : '',
    v.visibleActions?.length ? `可见按钮:${v.visibleActions.join('、')}` : '',
    v.trace ? `追溯字段:${Object.values(v.trace).join('、')}` : '',
    v.summary ? `现象:${v.summary}` : '',
  ].filter(Boolean);
  return parts.join(' | ');
}

function visibleTrace(raw:unknown,state:string,errorText:string,pageTitle?:string) {
  const parsed = parseTraceEvidence(raw);
  const evidence: TraceEvidence = parsed ? {...parsed} : {};
  const cleanTitle = (pageTitle ?? '').trim();
  if (!evidence.view && /^码上放心(?:对接)?设置$/.test(cleanTitle)) {
    evidence.view = '绑定设置';
  }
  if (!evidence.receipt && /发货单已完成导入[，,\s]*暂未提交入库/.test(state)) {
    evidence.receipt = '待入库';
  }
  if (
    /(?:入库|出库)?(?:比例|自?验证率|扫码率|采集率)|未验证|合规率|提醒函?/.test(cleanTitle + ' ' + state) &&
    !/上传成功|上传失败|处理中|最终处理结果/.test(state + errorText)
  ) {
    delete evidence.upload;
  }
  if (/勾选|开关/.test(state) && !/已绑定|未绑定/.test(state)) delete evidence.binding;
  // 避免日期、批次、整零数量或相邻两行被误配成应采和已采。
  if (evidence.collection?.startsWith('应采')) {
    const amount=/^(?:追溯码[：:]?\s*)?应采(?:集)?(?:数量)?[：:\s]*(\d+(?:\.\d+)?)\s*(盒|支|片|瓶|袋|个)?[，,、\s]+已采(?:集)?(?:数量)?[：:\s]*(\d+(?:\.\d+)?)\s*(盒|支|片|瓶|袋|个)?[。]?$/.exec(state.trim());
    if (!amount || amount[2]!==amount[4] || (Number(amount[1])===Number(amount[3]))!==(evidence.collection==='应采已采一致')) delete evidence.collection;
  }
  if (evidence.upload && /自验证结果|筛选条件|查询条件/.test((pageTitle??'')+state) && !/上传成功|上传失败|处理中|最终处理结果/.test(errorText)) delete evidence.upload;
  if (evidence.upload && /处理中/.test(state) && /上传成功/.test(state)) delete evidence.upload;
  if (evidence.collection==='未录入' && !/未录入|未采集/.test(state+errorText)) delete evidence.collection;
  if (evidence.view==='发货单导入' && /^新增采购入库单?$/.test(pageTitle ?? '')) {
    delete evidence.view;
    delete evidence.list;
  }
  return Object.keys(evidence).length ? evidence : undefined;
}

export function parseVision(raw: string, count = 1): VisionAnalysis {
  const data = extractJsonObject(raw) ?? {};
  const field = (key: string, max = 100) => {
    const value = data[key];
    if (typeof value !== 'string') return '';
    return sanitizeVisionText(value, max);
  };
  const type = data.issueType;
  const issueType = type === 'user_operation' || type === 'system_bug' || type === 'need_more_info' ? type : 'unknown';
  const rawActions = Array.isArray(data.visibleActions) ? data.visibleActions : [];
  const allowedActions = new Set<string>(actionLabels);
  const visibleActions = Array.from(
    new Set(
      rawActions
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter((x) => allowedActions.has(x)),
    ),
  ).slice(0, 8);
  const rawDisabled = Array.isArray(data.disabledOrMissingControls) ? data.disabledOrMissingControls : [];
  const disabledOrMissingControls = Array.from(
    new Set(
      rawDisabled
        .filter((x): x is string => typeof x === 'string')
        .map((x) => sanitizeVisionText(x, 30))
        .filter((x) => x.length > 0 && x !== '[已遮盖]'),
    ),
  ).slice(0, 8);
  const matchedPage = pages.find(p => p === data.page) ?? '未知';
  const rawPageTitle = field('pageTitle', 50);
  const fallbackPageTitle =
    !rawPageTitle && typeof data.page === 'string' && data.page.trim() && data.page.trim() !== '未知' && matchedPage === '未知'
      ? sanitizeVisionText(data.page, 50)
      : '';
  const pageTitle = rawPageTitle || fallbackPageTitle || undefined;
  const popupErrorText = field('popupErrorText', 200) || undefined;
  const formAnomaly = field('formAnomaly', 120) || undefined;
  const errorText = field('errorText', 180) || popupErrorText || '';
  const stepTransition = stepTransitions.find((t) => t === data.stepTransition);
  const hasErrorPopup = typeof data.hasErrorPopup === 'boolean' ? data.hasErrorPopup : undefined;
  const state = field('state',100);
  const summary = field('summary',180);
  const trace = visibleTrace(data.trace,state,errorText,pageTitle);
  const bill = parseBill(data.bill);
  const rawTerminal = terminals.find(t=>t===data.terminal) ?? '未知';
  const terminal =
    rawTerminal === '手机' &&
    /进入【库存】[-→]【采购入库】打开单据后补充|前往网页端.{0,8}任务中心.{0,12}客户端/.test(errorText) &&
    !/手机|移动端|app|小程序/i.test((pageTitle ?? '') + ' ' + summary)
      ? '未知'
      : rawTerminal;
  return {
    ...(trace ? {trace} : {}),
    ...(bill ? {bill} : {}),
    issueType,
    page: matchedPage,
    ...(pageTitle ? { pageTitle } : {}),
    terminal,
    ...(hasErrorPopup !== undefined ? { hasErrorPopup } : {}),
    // 录屏常先描述选中行，再写处方状态，40 字容易把“已退费”或后面的例外截断。
    state, focus: field('focus',40),
    difference: count > 1 ? field('difference') : '',
    conflict: data.conflict !== undefined && data.conflict !== false,
    ...(visibleActions.length ? { visibleActions } : {}),
    ...(popupErrorText ? { popupErrorText } : {}),
    ...(disabledOrMissingControls.length ? { disabledOrMissingControls } : {}),
    ...(formAnomaly ? { formAnomaly } : {}),
    ...(stepTransition ? { stepTransition } : {}),
    module: field('module',30) || '未知',
    errorText,
    summary,
    reason: field('reason'),
  };
}
