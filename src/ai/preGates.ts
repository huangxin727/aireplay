import type { AppConfig } from '../config/env.js';
import { renewalRequest } from './confirmedGuidance.js';
import { rejectedOnboarding, settlementImport } from './serviceScope.js';
import { serviceRules } from '../domain/confirmedRules.js';
import { billingFacts } from '../domain/billingProgress.js';
import { traceFacts } from '../domain/traceProgress.js';
import { expiryField } from '../domain/workflows.js';
import type { KnowledgeHit } from '../kb/retriever.js';
import {
  collectProgress,
  matchCollectHandoffFlow,
  type CollectHandoffFlow,
} from '../kb/collectHandoff.js';
import { buildGreetingReply, isGreetingQuery } from '../kb/synonyms.js';
import {
  FOLLOW_UP_WINDOW_MS,
  mergeDiagnosis,
  sanitizeSpeaker,
  type ChatMessage,
  type PendingTopic,
  type SessionDiagnosisState,
  type SessionStore,
  type VisualEvidence,
} from '../store/memoryStore.js';
import type { TaskBrief } from '../store/taskBrief.js';
import { billingFlow, billingScreen } from './billingSupport.js';
import { extractDiagnosisPatch } from './clinicIntent.js';
import {
  conversationRevision,
  correctedIntent,
  correctedOrder,
  customerFacts,
  goalTerms,
  startsNewTask,
  switchesTask,
} from './conversation.js';
import {
  runTicketStep,
  type ClarifyHelpers,
  type DomainSharedContext,
} from './domainFastPaths.js';
import { groupMessage, groupReminder } from './groupMention.js';
import {
  consultationFields,
  detectUserRejectsAi,
  evaluateMessageGuard,
  isGroupNonQuestionChatter,
  isRemoteSchedulingChatter,
} from './guard.js';
import { ambiguousOperation, isWaitingPing, printSplitFollowUp, waitingReply } from './intentClarification.js';
import { sanitizeReplyForQiyu, type ReplyGenerator } from './llm.js';
import { confirmedVisitRemoval, wasDetailQuestion } from './operationFollowUp.js';
import { waitingForPlatform } from './operationGuidance.js';
import { nextPublicStep, publicReminder } from './publicGuidance.js';
import { mentionsRegion, regionApplicable } from './readOnlyTools.js';
import { classifyResolutionFeedback, confirmsThenSwitches } from './resolutionFeedback.js';
import { isOperationConcern, solutionFollowUp, solutionSteps, type SolutionHint } from './solutionFollowUp.js';
import {
  declinedTraceHelp,
  editStatusQuestion,
  isStockPrompt,
  locateMovementQuestion,
  stockProgressQuestion,
} from './stockSupport.js';
import { confirmsOldPrescription } from './targetedQuestions.js';
import {
  applyTaskProgressPatch,
  askedDetails,
  canResume,
  enrichProgressWithLlm,
  observeProgress,
  suggestedSteps,
  type ProgressLlmFn,
  type TaskProgressPatch,
} from './taskProgress.js';
import type { VisionAnalysis } from './vision.js';
import type { OrchestratorDecision } from './orchestrator.js';

/** 客户明确排斥 AI 时的默认静音冷却时长（24 小时） */
export const USER_REJECT_AI_MUTE_MS = 24 * 60 * 60 * 1000;

export const NEW_GROUP_ONBOARDING_REPLY =
  '欢迎开通光谱云诊系统！\n' +
  '👉 请先在【光谱系统】小程序确认服务事项：\n' +
  '#小程序://光谱系统/客户服务/LGNSaqqGWdLU5Rt\n' +
  '允许授权 → 手机号快捷登录（使用开通预留手机号登录）\n' +
  '获取验证码登录，进入【客户服务单】查看详情，选择服务提交\n' +
  '跟您确认两点：\n' +
  '① 是否需要开通医保对接？通用版暂不支持医保结算，后续可升级版本；\n' +
  '② 通用版标配 5 个登录账号，账号不足可单独增购名额，版本详情可咨询售前。\n' +
  '确认完服务单后和我说，我这边帮您推进！';

const ONBOARDING_EXCLUDE_RE =
  /医保|卫健|码上放心|马上放心|药师帮|对公|账户|转账|发票|抬头|改名|更名|数据迁移|导数据|导入|会员|次卡|挂号|预约|扫码收款|收款码|远程|打印|库存|入库|出库|处方|收费|退费|退款|退药|追溯码|报错|失败|打不开|进不去|登不上|登录|验证码|密码|下载|安装|卸载|运维费|续费|培训|怎么用|怎么操作|投诉|转人工/;

export function isNewCustomerOnboardingServiceRequest(text: string): boolean {
  const compact = text
    .replace(/@[^\s，,。！!？?：:；;（）()]+(?:[（(][^）)\s]{1,12}[）)])?/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (!compact || compact.length > 80) return false;
  if (ONBOARDING_EXCLUDE_RE.test(compact)) return false;
  if (/(?:怎么|如何|为什么|能不能|可以吗|在哪|哪里|是不是|多少|几点|[？?])/.test(compact)) return false;
  if (/(?:对接(?:一下|下)?(?:服务|售后)|(?:新客户|新群|入群|开通).{0,6}(?:对接服务|入群服务|服务对接)|发一下入群服务)/.test(compact)) {
    return true;
  }
  if (
    /(?:老师|客户|诊所|这边).{0,6}(?:(?:已经?|刚)(?:开通|支付|付款|购买|付完|买完|下单)|(?:开通|支付|付款|购买|付完|买完|下单)(?:系统|光谱云诊)?(?:好了|完了|了))/.test(
      compact,
    ) &&
    !/(?:想|打算|准备|咨询|未|没|还没)/.test(compact)
  ) {
    return true;
  }
  return false;
}

// 即使短答形式像在回答上一问，也不能代其他成员确认单据、资料或操作状态。
export function changedSpeaker(previous: string | undefined, current: string | undefined, hasPrior: boolean) {
  return hasPrior && previous !== current;
}

const COLLECT_REFUSAL_RE =
  /(?:发不了|发不出去|传不了|传不上去|没有(?:这些|这个|资料|表格|证件)?|没带|手头没有|暂时没有|不方便(?:发|提供|传)|弄不了|不会弄|搞不定|帮我弄一下|帮我处理一下|直接转人工|还是转人工|转人工吧|找人工|让人工)/;

export function isUnrelatedTopicDuringCollect(
  text: string,
  flow: CollectHandoffFlow,
  allFlows: CollectHandoffFlow[],
): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (switchesTask(clean)) return true;
  const otherFlow = matchCollectHandoffFlow(clean, allFlows);
  if (otherFlow && otherFlow.id !== flow.id) return true;
  const flowTerms = [
    flow.title,
    flow.module,
    ...flow.triggerKeywords,
    ...flow.requiredMaterials,
    ...(flow.materialSignals ?? []),
  ].join(' ');
  const unrelatedDomains: Array<[RegExp, string]> = [
    [/打印机|打印不出|打印不了|打不出|小票|打印设置|打印预览|纸张规格/, '打印'],
    [/处方模板|开处方|输注处方|病历模板|接诊记录|复诊/, '问诊'],
    [/退费|退药|重新收费|零售收费|挂单|组合收费/, '收费'],
    [/临时盘点|全量盘点|盘点|报损|采购入库单.*修改|修改.*入库单|重复入库|新到货/, '库存'],
    [/扫码枪|扫条形码|扫不出/, '扫码'],
    [/医保对码|医保编码|医保结算|读卡器/, '医保'],
    [/预约挂号|医生排班|排班/, '挂号'],
    [/闪退|卡顿|白屏|报错|错误码|500|打不开|登不上/, '异常'],
  ];
  for (const [re, domainHint] of unrelatedDomains) {
    if (re.test(clean) && !flowTerms.includes(domainHint) && !re.test(flowTerms)) {
      return true;
    }
  }
  return false;
}

export function orderReplyFacts(text: string, prior?: string) {
  const facts = customerFacts(text);
  const short = text.trim().replace(/[。！!]+$/, '');
  if (prior?.includes('现在打开的是对应的采购入库单详情页吗') && /^(是的?|对的?|打开了|已打开|已经打开了)$/.test(short)) {
    facts.orderOpened = true;
  }
  if (prior?.includes('右侧有没有【修改】按钮') && /^(没有|没有这个按钮|没找到|看不到|没看到|找不到)$/.test(short)) {
    facts.editButton = '未显示';
  }
  if (prior && /(?:已经|已|是否已?)入库了?(?:吗|么|没有)|有入库吗/.test(prior) && !/退药|退费|收费/.test(prior)) {
    if (/^(?:没有|还没|还没有|未入库|没入库|没有入库|还没入库)$/.test(short)) {
      facts.orderStatus = '待入库';
    } else if (/^(?:是的?|对的?|入库了|已入库|已经入库了?)$/.test(short) && !/没|未/.test(prior)) {
      facts.orderStatus = '已入库';
    }
  }
  return facts;
}

export function sentProgress(reply: string): SessionDiagnosisState['progress'] {
  if (/入库单|打开原单/.test(reply) && /单据.{0,6}状态|单据页面截图/.test(reply) && /请告诉|请问|截图/.test(reply)) {
    return '待确认入库单状态';
  }
  if (/入库单/.test(reply) && /修改/.test(reply) && /点击|右侧/.test(reply)) return '已建议修改入库单';
  if (/打印|小票/.test(reply) && /什么|哪种|请问|哪一|哪类|无法开机|点击打印后/.test(reply)) return '待确认打印故障';
}

export function normalizeReplyForRepeatCheck(text: string): string {
  return text
    .replace(/\n*(?:操作视频参考|操作指引参考)：https?:\/\/\S+/g, '')
    .replace(/[\s，,。！!？?~～、；;：:]/g, '')
    .trim();
}

export function isAnswerContinuation(current: string, previousUser: string): boolean {
  const clean = current.trim();
  if (!clean || switchesTask(clean)) return false;
  const continuationCue =
    /^(?:那|那么|如果|要是|可是|但是|不过|还有就是|就是|请问|那如果)?(?:我这边|我们|我)?(?:手机|电脑|网页|苹果|安卓|ipad|平板|mac|蓝牙|有线|无线|已经|没|不|还是|仍然|依然|没有|看不到|找不到|点不了|不行|没反应|不显示|然后|之后|接着|下一步|还要|还需要|需要再|直接|这样|这个|那个|会影响|会扣|可以不|行不行|能不能)/i.test(
      clean,
    );
  if (
    !continuationCue &&
    !/刚才|按您说的|按照你说的|这张单|这一步|我这边|我这里|我现在|我用的是|我已经|右侧只有|右边只有|依然|仍然|还是没有|还是不行/.test(
      clean,
    )
  ) {
    return false;
  }
  const moduleKeywords = ['药师帮', '码上放心', '医保', '挂号', '排班', '打印', '盘点', '报损', '次卡', '发票', '密码', '微诊所'];
  for (const kw of moduleKeywords) {
    if (kw === '打印' && /只有查看和打印/.test(clean)) continue;
    if (kw === '码上放心' && /追[溯朔索塑遡数]码|溯源码|采码|自验证率|发货单/.test(previousUser)) continue;
    if (clean.includes(kw) && !previousUser.includes(kw)) return false;
  }
  return true;
}

const COUPLED_MODULE_GROUPS: readonly ReadonlySet<string>[] = [
  new Set(['库存管理', '医保与追溯码']),
  new Set(['问诊', '收费与药房', '医保与追溯码']),
];

function areCompatibleModules(prevMod?: string, nextMod?: string): boolean {
  if (!prevMod || !nextMod || prevMod === nextMod) return true;
  return COUPLED_MODULE_GROUPS.some((g) => g.has(prevMod) && g.has(nextMod));
}

const WORKFLOW_FAMILIES: readonly RegExp[] = [
  /^(?:R(?:02|07|08|11|12|13|14|19|20|22|24|26|27|28|29|30|32|33|34|37|38|41|45|48|49|50|54|56|57|58|59|60|62|64|66|67|68|69|71|72|73|75|78|79|81|82|83|84|86|87|88|89|90|91|92|93|94|95|96|97|98|99|100|101|102)|入库追溯码|已售追溯补采|药房发药采码|追溯排查|采购入库纠错|新到货入库|临时盘点|可售库存占用|码上放心绑定核对|零售扫码|手机出库追溯码)$/,
  /^(?:R(?:03|04|05|06|07|09|10|21|23|31|36|37|39|40|42|49|51|52|55|57|61|63|65|70|74|76|77|80|85|87|95|97)|收费与药房|部分退费|药房发药采码|已售追溯补采|零售扫码)$/,
  /^(?:R(?:15|16|18|35|43|46|51|85)|打印.*)$/,
];

function areCompatibleWorkflows(prevWf?: string, nextWf?: string): boolean {
  if (!prevWf || !nextWf || prevWf === nextWf) return true;
  if (prevWf === 'R01' || nextWf === 'R01') return true;
  return WORKFLOW_FAMILIES.some((re) => re.test(prevWf) && re.test(nextWf));
}

export interface PreGatesInput {
  domain: DomainSharedContext;
  clarify: ClarifyHelpers;
  messages: ChatMessage[];
  saved?: SessionDiagnosisState;
  brief?: TaskBrief;
  priorSolutionReopened?: boolean;
  secondClarification: boolean;
  previousPage?: string;
  collectFlows: CollectHandoffFlow[];
  activeCollectFlow?: CollectHandoffFlow;
  frustrationHistory: ChatMessage[];
  taskProgressLlmFallback: boolean;
  resolveProgressLlmFn: () => ProgressLlmFn | undefined;
  onEnrichedProgress: (enriched: TaskBrief) => void;
  maybeFrustrationAutoHandoff: () => Extract<OrchestratorDecision, { action: 'handoff' }> | undefined;
  maybeIncidentDirectReply: () => Extract<OrchestratorDecision, { action: 'reply' }> | undefined;
  syncTelemetry: () => void;
}

export interface PreGatesResult {
  decision?: OrchestratorDecision;
  confirmedRemoval: boolean;
}

/**
 * 前置高优先级门禁管线（严格保持原执行顺序与副作用）：
 * 人工接管静默 → 排斥 AI 静音冷却 → 凭据保护 → 解决/致谢/查看中静默 → 群聊杂音与远程排期 →
 * 临床与敏感词护栏 → 挂号小票/收费员/群催问 → 纯寒暄与新群开通 → 进度通道2补抽 →
 * 高受挫 Warm Handoff → 实时故障公告直出检查点 A → 前置收料 → 地区参数/严格空库/动作澄清。
 */
export async function runPreGates(input: PreGatesInput): Promise<PreGatesResult> {
  const {
    domain: ctx,
    clarify,
    messages,
    saved,
    brief,
    priorSolutionReopened,
    secondClarification,
    previousPage,
    collectFlows,
    activeCollectFlow,
    frustrationHistory,
    taskProgressLlmFallback,
  } = input;
  const {
    config,
    store,
    kbRetriever,
    sessionId,
    images,
    expectedImages,
    deferState,
    subCall,
    reminder,
    currentSpeaker,
    speakerSwitched,
    topicReset,
    revision,
    history,
    lastCustomer,
    previous,
    lastStaff,
    prevDiagnosis,
    pendingList,
    followUp,
    textFollowUp,
    exhaustedClarifications,
    detailReply,
    followUpBase,
    splitReply,
    handoff,
    recordClarifySlot,
  } = ctx;

  if (store.isHumanTakeover(sessionId)) {
    return { decision: { action: 'silent', reason: '会话已由人工接管' }, confirmedRemoval: false };
  }
  input.syncTelemetry();

  // 0. 客户明确排斥 AI / 要求关闭删除 AI：0 延迟静默转人工并静音冷却 24 小时，绝不发安抚废话
  if (ctx.inputUserText && detectUserRejectsAi(ctx.inputUserText)) {
    return {
      decision: handoff('客户明确排斥AI或要求真人处理，立即静默转人工', [], undefined, {
        silentHandoff: true,
        muteDurationMs: USER_REJECT_AI_MUTE_MS,
      }),
      confirmedRemoval: false,
    };
  }

  if (/(?:密码|验证码|远程码|设备代码|连接码|ToDesk|向日葵)[:：\s]*[a-zA-Z0-9-]{4,}/i.test(ctx.inputUserText)) {
    const reason = '收到可能的访问凭据，请通过授权渠道核实远程协助需求';
    return {
      decision: {
        ...handoff(reason),
        handoffSummary: reason,
        handoffTicket: { category: '远程协助', reason, customerQuery: '敏感内容已隐藏' },
      },
      confirmedRemoval: false,
    };
  }

  if (
    !topicReset &&
    !images?.length &&
    !expectedImages &&
    lastStaff?.role === 'assistant' &&
    Date.now() - lastStaff.timestamp < FOLLOW_UP_WINDOW_MS
  ) {
    const trimmedInput = ctx.inputUserText.trim();
    const feedback = classifyResolutionFeedback(trimmedInput);
    const progressOnly =
      /^(?:我|已经|我已经|刚刚|现在)?(?:找到了|设置好了|保存好了|勾选好了|改好了)(?:[，,。！!\s]|谢谢|老师)*$|^弄完了$/.test(
        trimmedInput,
      );
    const saleProgress =
      prevDiagnosis?.trace?.task === 'sale' &&
      /^(?:已经|我|我已经)?(?:找到了|弄完了|好了|设置好了|保存好了)[，,。！! ]*$/.test(trimmedInput);
    if (progressOnly && !saleProgress && !prevDiagnosis?.collectHandoffId) {
      const last = lastStaff.content;
      const goal = prevDiagnosis?.goal ?? previous?.content ?? '';
      const verify =
        stockProgressQuestion(last) ??
        (/打印|医嘱/.test(goal + last) && /勾选|预览|保存/.test(last)
          ? '请再看一下打印预览，之前缺少的内容现在能正常显示了吗？'
          : /入库|效期/.test(goal) && /修改|铅笔/.test(last) && /找到了/.test(trimmedInput)
            ? editStatusQuestion
            : /变动记录/.test(last) && /找到了/.test(trimmedInput)
              ? locateMovementQuestion
              : /发货单/.test(last) && /找到了/.test(trimmedInput)
                ? '您是找到了导入入口，还是已经看到了这批药的发货单？'
                : /批次信息/.test(last) && /追溯码/.test(last)
                  ? '该批次的追溯码数量现在能和实际采集数量对上吗？'
                  : followUp && /入口|按钮|详情|发货单|发药记录|标识码/.test(last)
                    ? '现在页面上能看到哪些操作或提示？我根据您看到的内容接着指引。'
                    : undefined);
      if (verify && !pendingList.length) {
        if (exhaustedClarifications || last === verify) {
          return { decision: handoff('已找到入口，操作结果仍待核实'), confirmedRemoval: false };
        }
        recordClarifySlot();
        return {
          decision: {
            action: 'reply',
            source: 'clarify',
            replyText: verify,
            hits: [],
            workflowIds: prevDiagnosis?.workflowId ? [prevDiagnosis.workflowId] : undefined,
          },
          confirmedRemoval: false,
        };
      }
    }
    const explicitConfirmed =
      !saleProgress &&
      !prevDiagnosis?.collectHandoffId &&
      !pendingList.length &&
      feedback === 'explicit_confirmed' &&
      !confirmsThenSwitches(trimmedInput);
    const pureThanks = feedback === 'ack_thanks';
    if (!pendingList.length && !prevDiagnosis?.collectHandoffId && declinedTraceHelp(lastStaff.content, trimmedInput)) {
      return { decision: { action: 'silent', reason: '客户暂不需要继续引导，保留补录进度' }, confirmedRemoval: false };
    }
    const checkingSelf =
      (!pendingList.length &&
        !prevDiagnosis?.collectHandoffId &&
        /^(?:好[的哒嘞]?|收到|明白了|ok(?:ay)?|(?:好[的]?[，, ]*)?我知道了)(?:[。！!~～\s]|👌|👍)*$/iu.test(trimmedInput)) ||
      /^(?:好[的嘞]?[，,\s]*)?我(?:来|先|去)?试(?:试|一下)(?:[，,。！!\s]|谢谢|老师)*$/.test(trimmedInput) ||
      /^(?:我看看啊|我先看看|我看一下)(?:[，,。！!\s]|谢谢|好的)*$/.test(trimmedInput) ||
      /^(?:(?:[Oo][Kk]|好的?)[，,。！!\s]*)?(?:我(?:先)?(?:看看|看一下|看下|去看看|去看下|查一下|查下)|稍等(?:一下|会|哈)?|等一下)(?:.{0,12}(?:上面|单据|状态|页面|写了啥字?|写了什么|什么字|什么状态|怎么样|再说|哈|啊|哦))?[，,。！!\s]*$/.test(
        trimmedInput,
      );
    if (explicitConfirmed || pureThanks || checkingSelf) {
      const resolved =
        explicitConfirmed || (pureThanks && !followUp && !prevDiagnosis?.trace && !isStockPrompt(lastStaff.content));
      if (explicitConfirmed && !deferState) {
        store.clearTask(sessionId);
      }
      return {
        decision: {
          action: 'silent',
          resolved,
          feedbackKind: explicitConfirmed ? 'explicit_confirmed' : pureThanks ? 'thanks' : 'checking',
          reason: explicitConfirmed
            ? '客户已自行解决'
            : pureThanks
              ? '客户致谢，保留进度等待续问'
              : '客户正在自行查看，等待补充',
        },
        confirmedRemoval: false,
      };
    }
  }

  // 0.5 群聊非提问杂音/广告/内部确认静默 & 远程排期短句直接转人工
  if (!images?.length && !expectedImages && !activeCollectFlow && ctx.inputUserText) {
    if (!followUp && isGroupNonQuestionChatter(ctx.inputUserText)) {
      return { decision: { action: 'silent', reason: '群聊非提问杂音/内部确认或广告，保持静默不打扰' }, confirmedRemoval: false };
    }
    if (isRemoteSchedulingChatter(ctx.inputUserText)) {
      return {
        decision: handoff('远程协助排期确认，直接转交同事安排', [], undefined, {
          ticketOverride: {
            category: '远程协助排期',
            reason: '客户确认或询问远程协助时间安排，需同事直接对接排期',
          },
        }),
        confirmedRemoval: false,
      };
    }
  }

  const confirmedRemoval = Boolean(
    followUp && !images?.length && !expectedImages && confirmedVisitRemoval(previous!.content, history.at(-1)!.content, ctx.inputUserText),
  );
  // 1. 敏感词 / 临床红线 / 转人工前置拦截
  if (ctx.userText) {
    const fields = !images?.length && !expectedImages && !activeCollectFlow && consultationFields(ctx.userText);
    if (fields) {
      const { history, review } = serviceRules.R31;
      return {
        decision: {
          action: 'reply', source: 'kb_faq_direct', workflowIds: ['R31'], hits: [],
          replyText: (fields.history ? history : '') + (fields.review ? review : ''),
        },
        confirmedRemoval,
      };
    }
    const confirmedHistory =
      followUp && !images?.length && !expectedImages && confirmsOldPrescription(history.at(-1)!.content, ctx.inputUserText);
    const searchResult =
      !revision &&
      /处方/.test(previous?.content ?? '') &&
      /搜不到|查不到|找不到|选不到/.test(previous?.content ?? '') &&
      /^(?:在)?(?:成药|外治|中药)处方(?:可以|能)(?:找到|搜到|查到)(?:了)?[。！ ]*$/.test(ctx.inputUserText.trim());
    const staffPrintFollowUp =
      prevDiagnosis?.askedSlots?.includes('staffPrint') &&
      /^(?:这些|都|这里|名字)?(?:没有显示|不显示|怎么编辑名字|姓名空白|没有名字)(?:呢|啊)?[？?。]*$/.test(ctx.inputUserText.trim());
    const guard = evaluateMessageGuard(
      staffPrintFollowUp
        ? '处方打印人员字段 ' + ctx.inputUserText
        : searchResult
          ? '库存药品搜索结果 ' + ctx.inputUserText
          : revision
            ? ctx.inputUserText
            : confirmedRemoval
              ? ctx.userText.replace(/病历和处方已写了[，,]已保存/, '病历已保存')
              : confirmedHistory
                ? '补录以前的处方记录 ' + ctx.userText
                : ctx.userText,
    );
    if (guard.shouldHandoff) {
      if (activeCollectFlow && /转人工|人工客服|找人工|真人客服/.test(guard.reason ?? '')) {
        if (!deferState) store.mergeDiagnosisState?.(sessionId, { collectHandoffId: undefined });
        const missingText = collectProgress(activeCollectFlow, '', false, prevDiagnosis?.collectedFields).missing.join('、');
        return {
          decision: handoff(`前置收料中止（${activeCollectFlow.title}），客户要求直接转人工，缺少资料：${missingText}`, [], undefined, {
            ticketOverride: {
              category: activeCollectFlow.title,
              collectedFacts: [`前置收料流程: ${activeCollectFlow.title}`, `缺少项: ${missingText}`],
            },
          }),
          confirmedRemoval,
        };
      }
      if (/退款/.test(guard.reason ?? '') && /还没.{0,5}退款|还不退款|退款.{0,6}(?:没到账|多久到账|什么时候到)/.test(ctx.inputUserText)) {
        return {
          decision: handoff(guard.reason!, [], undefined, {
            replyText: '我请同事核对这笔退款进度。请先查看原支付渠道的退款记录，保留原单，不用重复申请。',
          }),
          confirmedRemoval,
        };
      }
      return { decision: handoff(guard.reason ?? '命中转人工规则'), confirmedRemoval };
    }
  }

  const recentTurn =
    previous?.role === 'user' &&
    lastStaff?.role === 'assistant' &&
    Date.now() - lastStaff.timestamp < FOLLOW_UP_WINDOW_MS &&
    !speakerSwitched &&
    !topicReset;
  if (!images?.length && !expectedImages) {
    if (reminder && recentTurn && previous.content === groupReminder) {
      return { decision: { action: 'silent', reason: '本轮已补充下一步，等待客户反馈' }, confirmedRemoval };
    }
    if (
      reminder &&
      (speakerSwitched || recentTurn) &&
      !subCall &&
      !priorSolutionReopened &&
      !saved?.collectHandoffId &&
      !saved?.pendingTopics?.length &&
      !saved?.fromStaff &&
      !followUp
    ) {
      const hint = publicReminder(messages, currentSpeaker, Date.now());
      if (hint) return { decision: { action: 'reply', source: 'kb_faq_direct', replyText: hint, hits: [] }, confirmedRemoval };
    }
    const ticket = runTicketStep(ctx);
    if (ticket) return { decision: ticket, confirmedRemoval };
    if (reminder) {
      if (!recentTurn) {
        return { decision: { action: 'reply', source: 'greeting', replyText: '在的，请问需要帮您处理什么问题？', hits: [] }, confirmedRemoval };
      }
      if (activeCollectFlow || pendingList.length || followUp) {
        return { decision: { action: 'silent', reason: '客户催问，保留当前待办和上一次排查进度' }, confirmedRemoval };
      }
    }
  }

  // 客户明确表示在自行尝试时不打断，也不当成已经解决。
  if (
    !images?.length &&
    !expectedImages &&
    !activeCollectFlow &&
    !pendingList.length &&
    !/[？?]|怎么|如何|帮我|扣款|支付|报错|失败|异常|退款|退费|人工/.test(ctx.inputUserText) &&
    /^(?:(?:等一下|稍等).{0,42}我还在(?:弄|试|看)|.{0,18}安装不了软件[,，]?我(?:再|在)试试其他办法)[！!。]*$/.test(
      ctx.inputUserText.replace(/\s/g, ''),
    )
  ) {
    return { decision: { action: 'silent', reason: '客户正在自行尝试，等待补充', feedbackKind: 'checking', resolved: false }, confirmedRemoval };
  }

  if (textFollowUp && isWaitingPing(ctx.inputUserText)) {
    const replyText = (!secondClarification && splitReply?.question) || waitingReply;
    return { decision: { action: 'reply', source: 'clarify', replyText, hits: [] }, confirmedRemoval };
  }

  // 1.5 纯寒暄开场白
  if (!images?.length && !expectedImages && !followUp && !activeCollectFlow && isGreetingQuery(ctx.inputUserText)) {
    return { decision: { action: 'reply', source: 'greeting', replyText: buildGreetingReply(), hits: [] }, confirmedRemoval };
  }

  // 1.6 新客户开通对接服务
  const alreadySentOnboarding = history.some(
    (m) => m.role === 'assistant' && /LGNSaqqGWdLU5Rt|欢迎开通光谱云诊系统/.test(m.content),
  );
  if (!images?.length && !expectedImages && !alreadySentOnboarding && isNewCustomerOnboardingServiceRequest(ctx.inputUserText)) {
    if (!deferState) store.resetClarificationCount?.(sessionId);
    return {
      decision: {
        action: 'reply',
        source: 'kb_faq_direct',
        hits: [],
        workflowIds: ['新客户开通对接服务'],
        replyText: NEW_GROUP_ONBOARDING_REPLY,
      },
      confirmedRemoval,
    };
  }

  // 1.65 Phase 2 (P2-3) 任务进度通道 2 异步按需增量抽取（受 taskProgressLlmFallback 控制，硬超时 2500ms）
  if (taskProgressLlmFallback && !subCall) {
    const observedBase = observeProgress(brief, ctx.getActiveDiagnosis(), ctx.diagText, Date.now());
    const enriched = await enrichProgressWithLlm({
      prior: brief,
      observed: observedBase,
      userText: ctx.inputUserText,
      history: frustrationHistory,
      taskProgressLlmFallback,
      aiMode: config.ai.mode,
      aiConfig: config.ai,
      llm: input.resolveProgressLlmFn(),
      timeoutMs: 2500,
      now: Date.now(),
    });
    if (enriched !== observedBase) {
      input.onEnrichedProgress(enriched);
      if (!deferState) {
        store.saveTaskBrief?.(sessionId, enriched);
      }
    }
  }

  // 1.7 高受挫度自动 Warm Handoff（仅当 enableFrustrationAutoHandoff === true 时生效）
  const earlyFrustrationHandoff = input.maybeFrustrationAutoHandoff();
  if (earlyFrustrationHandoff) {
    return { decision: earlyFrustrationHandoff, confirmedRemoval };
  }

  // 1.75 检查点 A：实时故障/维护公告直出止损（位于临床红线/转人工/高受挫自动转接之后，早于全部硬编码业务早退分支）
  const earlyIncidentReply = input.maybeIncidentDirectReply();
  if (earlyIncidentReply) {
    return { decision: earlyIncidentReply, confirmedRemoval };
  }

  // R25 由售后核实服务期限，避免把有效期拆成库存问题。
  if (renewalRequest(ctx.inputUserText)) {
    const {reason,notice}=serviceRules.R25;
    return {decision:handoff(reason,[],undefined,{replyText:notice}),confirmedRemoval};
  }
  // 先分清导入对象，不在库存模板中收集客户的结算数据。
  if (settlementImport(ctx.inputUserText)) {
    return {decision:handoff('历史结算数据导入范围需要单独核实',[],undefined,{
      replyText:'历史结算数据需要单独核实能否导入，我帮您转人工确认。请先不要在群里发送结算表、病历或患者信息。',
    }),confirmedRemoval};
  }
  // R68 已驳回的申请先查失败原因，不能再次触发首次入驻收料。
  if (rejectedOnboarding(ctx.inputUserText, !topicReset && activeCollectFlow?.id === 'mashang_onboarding_assist')) {
    if (activeCollectFlow && !deferState) store.mergeDiagnosisState?.(sessionId, { collectHandoffId: undefined });
    const {reason,notice}=serviceRules.R68;
    return {decision:handoff(reason,[],undefined,{replyText:notice}),confirmedRemoval};
  }
  // R99 首次咨询给平台申请指引，明确代办直接转人工。历史在途附件仍保留交接摘要。
  const msText=ctx.inputUserText.replace(/\s/g,'');
  if (/[码马]上放心/.test(msText) && /你们.{0,5}系统|软件服务费/.test(msText) && /申请退款|要求退款/.test(msText) &&
      !/患者|退药|收费单|医保|扣款/.test(msText) && !activeCollectFlow && !expectedImages && !images?.length)
    return {decision:handoff('软件服务退款申请需人工核实',[],undefined,{sendHandoffReply:true,replyText:'您提出的软件服务退款申请和码上放心对接问题，我帮您转人工核实。退款结果由人工核实后答复，请先保留现有记录。'}),confirmedRemoval};
  const firstMs=/[码马]上放心/.test(msText) && /申请(?:入驻|注册|开通|[码马]上放心)|[码马]上放心(?:平台)?(?:怎么|如何|需要)?申请|(?:怎么|如何|需要|想|帮忙|帮我|代办|协助).{0,10}(?:入驻|入住|注册|加入)|(?:入驻|注册)流程/.test(msText) &&
    !/退款|退费|退钱|投诉|付款|扣款|才申请|申请的|已入|已注册|已申请|申请了|好了|没有|是否|没通过|通过了|已开通|提交|审核|驳回|退回|进度|等待|绑定|发货单|已通过|冲突|失败|怎么改|其他系统|换系统|收费|药监|医保|登录|验证码|授权|资料已|注销|营业执照|企业名称|迁移/.test(msText);
  if (/^(?:请|麻烦)?(?:帮忙|帮我|给我)?(?:把)?[码马]上放心给?对接好[啊吧呀，,。！!]*(?:今天)?$/.test(msText) && !activeCollectFlow && !expectedImages && !images?.length)
    return {decision:handoff('客户要求协助对接码上放心',[],undefined,{sendHandoffReply:true,replyText:'我帮您转人工核对入驻进度和绑定状态，请勿在群里发送证件、密钥或验证码。'}),confirmedRemoval};
  if (firstMs && !activeCollectFlow && !expectedImages && !images?.length) {
    if (/帮忙|帮我|协助|代办|帮着|帮客户/.test(msText))
      return {decision:handoff('码上放心入驻代办需人工确认资料交接渠道',[],undefined,{sendHandoffReply:true,replyText:'我帮您转人工确认入驻资料的交接渠道，群里请勿发送证件、手机号或验证码。'}),confirmedRemoval};
    return {decision:{action:'reply',source:'kb_faq_direct',workflowIds:['R99'],hits:[],replyText:serviceRules.R99.guidance},confirmedRemoval};
  }
  // 前置收料转人工流程
  if (!subCall && collectFlows.length) {
    const switched = activeCollectFlow && isUnrelatedTopicDuringCollect(ctx.inputUserText, activeCollectFlow, collectFlows);
    if (switched && !deferState) {
      store.mergeDiagnosisState?.(sessionId, { collectHandoffId: undefined });
      store.resetClarificationCount?.(sessionId);
    }
    const matched = waitingForPlatform(ctx.inputUserText, prevDiagnosis?.workflowId)
      ? null
      : matchCollectHandoffFlow(ctx.inputUserText, collectFlows);
    const flow = switched ? (matched?.id !== activeCollectFlow.id ? matched : null) : activeCollectFlow ?? matched;
    if (flow) {
      const continuing = flow === activeCollectFlow && !switched;
      const count = Math.max(expectedImages ?? 0, images?.length ?? 0);
      const data = collectProgress(flow, ctx.inputUserText, count > 0, continuing ? prevDiagnosis?.collectedFields : []);
      const complete = data.missing.length === 0 && !data.pending;
      const refusal = continuing && COLLECT_REFUSAL_RE.test(ctx.inputUserText);
      const stuck = continuing && exhaustedClarifications && data.fields.length <= (prevDiagnosis?.collectedFields?.length ?? 0);
      if (flow.id==='mashang_onboarding_assist' && !complete && !data.pending) {
        if (!deferState) store.mergeDiagnosisState?.(sessionId,{collectHandoffId:undefined});
        return {decision:handoff('入驻资料交接渠道需人工确认',[],undefined,{sendHandoffReply:true,replyText:'我帮您转人工核对入驻申请和资料交接渠道，请勿在群里发送证件、手机号或验证码。'}),confirmedRemoval};
      }
      if (complete || data.pending || refusal || stuck) {
        if (!deferState) store.mergeDiagnosisState?.(sessionId, { collectHandoffId: undefined });
        const reason = complete
          ? '前置资料已收齐，转人工代办处理'
          : data.pending
            ? '资料待核验，需人工确认附件内容及缺项'
            : '暂无法补齐资料，需人工协助';
        return {
          decision: handoff(reason, [], undefined, {
            sendHandoffReply: complete || data.pending,
            replyText: complete
              ? flow.handoffConfirmReply
              : data.pending
                ? '我会请同事核对已提交的资料，暂时不用重复发送。'
                : undefined,
            ticketOverride: {
              category: flow.title,
              customerQuery: flow.title,
              reason,
              collectedFacts: [
                '前置收料流程: ' + flow.title,
                ...(data.received.length ? ['已提供项: ' + data.received.join('、')] : []),
                ...(data.missing.length ? ['缺少项或待核验: ' + data.missing.join('、')] : []),
              ],
              imageSummary: count ? '客户已上传 ' + count + ' 张资料图片，内容待核验' : undefined,
            },
          }),
          confirmedRemoval,
        };
      }
      if (!deferState) {
        store.mergeDiagnosisState?.(sessionId, { collectHandoffId: flow.id, collectedFields: data.fields });
        store.incrementClarificationCount?.(sessionId);
      }
      const help = /抬头.{0,6}(?:怎么|如何|填什么)/.test(ctx.inputUserText) ? '抬头填写开票单位的完整名称。' : '';
      const prompt =
        data.fields.length || currentSpeaker || help || /身份证|银行卡|证件/.test(flow.collectPrompt)
          ? '还需核对以下资料：' + data.missing.join('、') + '。'
          : flow.collectPrompt;
      return {
        decision: {
          action: 'reply',
          source: 'clarify',
          collectHandoffId: flow.id,
          hits: [],
          replyText: help + prompt + '\n请通过私密渠道提交，群里请勿发送证件、账号或联系方式。',
        },
        confirmedRemoval,
      };
    }
  }

  if (/服务商(?:代码|识别码)/.test(ctx.userText) && !regionApplicable('重庆', ctx.userText)) {
    if (followUp || mentionsRegion(ctx.inputUserText) || /省|市|县/.test(ctx.inputUserText)) {
      return { decision: handoff('该地区的医保服务商参数尚未核实，需按当地配置确认'), confirmedRemoval };
    }
    recordClarifySlot();
    return {
      decision: { action: 'reply', source: 'clarify', hits: [], replyText: '不同地区参数可能不同，请问诊所所在的省市是哪里？' },
      confirmedRemoval,
    };
  }
  if (config.kb.enabled && config.kb.strictMode && !kbRetriever?.size) {
    return { decision: handoff('严格模式下知识库不可用或为空'), confirmedRemoval };
  }
  const newOperation =
    textFollowUp && lastCustomer?.hadImage && previousPage && !prevDiagnosis?.errorText
      ? ambiguousOperation(ctx.inputUserText, previousPage)
      : undefined;
  const nextQuestion =
    splitReply?.question ??
    (newOperation && !lastStaff!.content.includes(newOperation.action) && !ambiguousOperation(followUpBase, previousPage)
      ? newOperation.question
      : undefined);
  if (nextQuestion && !secondClarification && !detailReply) {
    recordClarifySlot('actionGoal');
    const polished = await clarify.polishClarifyText(nextQuestion, `明确客户具体想做的操作目标（参考追问：${nextQuestion}）`);
    return { decision: { action: 'reply', source: 'clarify', replyText: polished, askedSlot: 'actionGoal', hits: [] }, confirmedRemoval };
  }
  if (splitReply?.unresolved) return { decision: handoff(splitReply.unresolved), confirmedRemoval };

  return { confirmedRemoval };
}

/** 构造单轮会话上下文快照（历史隔离、话题重置、续问识别、诊断槽位初始化） */
export function prepareTurnContext(params: {
  store: SessionStore;
  sessionId: string;
  userText: string;
  speaker?: string;
  images?: string[];
  expectedImages?: number;
  deferState?: boolean;
  subCall?: boolean;
  priorSolution?: SolutionHint;
  brief?: TaskBrief;
  reminder: boolean;
  maxClarificationRounds: number;
}) {
  const { store, sessionId, images, expectedImages, deferState, subCall, priorSolution, brief, reminder } = params;
  const messages = store.getHistory(sessionId);
  const saved = store.getDiagnosisState?.(sessionId);
  const currentSpeaker = sanitizeSpeaker(params.speaker);
  const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
  const lastUserSpeaker = sanitizeSpeaker(lastUserMsg?.speaker);
  const speakerSwitched = changedSpeaker(lastUserSpeaker, currentSpeaker, Boolean(lastUserMsg));
  const revision =
    !speakerSwitched && !priorSolution?.reopened && !images?.length && !expectedImages
      ? conversationRevision(messages, saved, params.userText)
      : undefined;
  const rawTopicReset = Boolean(priorSolution?.reopened) || Boolean(revision) || startsNewTask(messages, params.userText);
  const clearHistoryForTopicReset = rawTopicReset && !speakerSwitched;
  const topicReset = rawTopicReset || speakerSwitched;
  const history = clearHistoryForTopicReset
    ? []
    : messages.map(({ role, content, timestamp, speaker }, i) => {
        const owner = role === 'user' ? speaker : messages[i - 1]?.speaker;
        return {
          role,
          timestamp,
          ...(speaker ? { speaker } : {}),
          content: sanitizeSpeaker(owner) === currentSpeaker ? content : '（其他成员的独立问题已隔离）',
        };
      });
  const lastCustomer = topicReset ? undefined : messages.at(-2);
  const previous = topicReset ? undefined : history.at(-2);
  const lastStaff = topicReset ? undefined : history.at(-1);
  const resumed: SessionDiagnosisState | undefined = brief && !saved ? { ...brief.facts, updatedAt: brief.at } : undefined;
  const recentSteps = lastStaff?.role === 'assistant' ? solutionSteps(lastStaff.content) : [];
  const solution =
    !speakerSwitched && !subCall && !revision && !switchesTask(params.userText) && !images?.length && !expectedImages
      ? priorSolution ?? { steps: recentSteps.length ? recentSteps : brief?.suggested ?? [], reopened: Boolean(resumed) }
      : undefined;
  const initialProgress = observeProgress(brief, mergeDiagnosis(resumed ?? (topicReset ? undefined : saved), {}), params.userText, Date.now());
  const unconfirmedSteps = solution?.steps.filter((step) => !initialProgress.tried.some((done) => step === done));
  const referencedSteps =
    unconfirmedSteps?.length &&
    solution &&
    solutionFollowUp(params.userText) &&
    !correctedOrder(params.userText) &&
    (!topicReset || solution.reopened) &&
    (!solution.reopened || isOperationConcern(params.userText))
      ? unconfirmedSteps.join('、')
      : undefined;
  if (clearHistoryForTopicReset && !resumed && !revision && !deferState && !store.isHumanTakeover(sessionId)) {
    store.clearTask(sessionId);
  } else if (clearHistoryForTopicReset && !images?.length && !deferState) {
    store.clearRecentImages?.(sessionId);
  }

  const storedDiagnosis = resumed ?? (topicReset ? undefined : saved);
  const pendingList = storedDiagnosis?.pendingTopics ?? [];
  const prevDiagnosis =
    storedDiagnosis && (images?.length || expectedImages)
      ? { ...storedDiagnosis, page: undefined, errorText: undefined }
      : storedDiagnosis;
  const clarificationRounds = topicReset ? 0 : (store.getClarificationCount?.(sessionId) ?? 0);
  const followUp =
    !pendingList.length &&
    clarificationRounds > 0 &&
    previous?.role === 'user' &&
    history.at(-1)?.role === 'assistant' &&
    Date.now() - previous.timestamp < FOLLOW_UP_WINDOW_MS &&
    !topicReset;
  const asked = followUp ? clarificationRounds : 0;
  const exhaustedClarifications = asked >= params.maxClarificationRounds;
  const detailReply = followUp && wasDetailQuestion(history.at(-1)!.content);
  const secondClarification = followUp && messages.at(-3)?.clarification === true;
  const original = detailReply || secondClarification ? history.at(-4) : undefined;
  const originalText = original?.role === 'user' && Date.now() - original.timestamp < FOLLOW_UP_WINDOW_MS ? original.content : '';
  const followUpBase = previous?.content ?? '';
  const userText =
    revision ??
    (followUp ? [originalText, originalText && isWaitingPing(followUpBase) ? '' : followUpBase, params.userText].filter(Boolean).join('\n') : params.userText);
  const textFollowUp = followUp && !images?.length && !expectedImages;
  const previousPage = prevDiagnosis?.visualTrail?.at(-1)?.page ?? prevDiagnosis?.visualTrail?.at(-1)?.pageTitle ?? prevDiagnosis?.page;
  const splitReply = textFollowUp
    ? printSplitFollowUp(originalText + followUpBase, lastStaff!.content, params.userText, previousPage)
    : undefined;
  const diagText = revision ?? correctedOrder(params.userText) ?? params.userText;
  const facts = orderReplyFacts(diagText, followUp && !images?.length && !expectedImages ? lastStaff?.content : undefined);
  const answerFollowUp =
    !pendingList.length &&
    !followUp &&
    !images?.length &&
    !expectedImages &&
    (Boolean(referencedSteps) ||
      Boolean(resumed) ||
      (((previous?.role === 'user' && lastStaff?.role === 'assistant') || Boolean(prevDiagnosis?.fromStaff)) &&
        (reminder ||
          Object.keys(facts).length > 0 ||
          isAnswerContinuation(params.userText, [previous?.content, prevDiagnosis?.goal].join(' ')))));
  const liveTrace =
    !topicReset && !pendingList.length && !images?.length && !expectedImages
      ? traceFacts(prevDiagnosis?.trace, diagText, prevDiagnosis?.workflowId)
      : prevDiagnosis?.trace;
  const liveBilling =
    !topicReset && !pendingList.length && !images?.length && !expectedImages
      ? billingFacts(prevDiagnosis?.billing, diagText)?.state
      : prevDiagnosis?.billing;
  const activeDiagnosis = mergeDiagnosis(prevDiagnosis, {
    ...extractDiagnosisPatch(diagText),
    ...facts,
    trace: liveTrace,
    billing: liveBilling,
  });
  const frustrationHistory: ChatMessage[] = clearHistoryForTopicReset
    ? []
    : messages.filter((m, i) => {
        const owner = m.role === 'user' ? m.speaker : messages[i - 1]?.speaker;
        return sanitizeSpeaker(owner) === currentSpeaker;
      });
  const prevVisual = !topicReset ? storedDiagnosis?.visualTrail?.at(-1) : undefined;
  const hasReusableVisual = Boolean(
    prevVisual &&
      (prevVisual.page ||
        prevVisual.pageTitle ||
        prevVisual.errorText ||
        prevVisual.popupErrorText ||
        prevVisual.disabledOrMissingControls?.length ||
        prevVisual.formAnomaly ||
        prevVisual.trace ||
        prevVisual.bill),
  );
  return {
    messages,
    saved,
    currentSpeaker,
    speakerSwitched,
    revision,
    topicReset,
    history,
    lastCustomer,
    previous,
    lastStaff,
    resumed,
    solution,
    referencedSteps,
    storedDiagnosis,
    pendingList,
    prevDiagnosis,
    clarificationRounds,
    followUp,
    asked,
    exhaustedClarifications,
    detailReply,
    secondClarification,
    originalText,
    followUpBase,
    userText,
    textFollowUp,
    previousPage,
    splitReply,
    diagText,
    facts,
    answerFollowUp,
    activeDiagnosis,
    frustrationHistory,
    prevVisual,
    hasReusableVisual,
  };
}

/** 确认发送后提交本轮问答历史、诊断槽位、视觉轨迹与 TaskBrief */
export function commitExchangeToStore(params: {
  store: SessionStore;
  maxHistoryMessages: number;
  maxClarificationRounds: number;
  collectFlows: CollectHandoffFlow[];
  pendingImages: WeakMap<VisionAnalysis, string[]>;
  sessionId: string;
  userText: string;
  assistantText: string;
  screenshotUrls?: string[];
  hadImage: boolean;
  vision?: VisionAnalysis;
  meta?: {
    workflowIds?: string[];
    clarification?: boolean;
    pendingTopics?: PendingTopic[];
    askedSlot?: string;
    progressPatch?: TaskProgressPatch;
    collectHandoffId?: string;
    speaker?: string;
    recentImages?: string[];
  };
}): void {
  const { store, sessionId, assistantText, screenshotUrls, hadImage, vision, meta } = params;
  const now = Date.now();
  const mention = groupMessage(params.userText);
  // 无业务目标的开场不写入排障事实，避免把姓名又拼到下一轮截图请求里。原会话由七鱼独立保存。
  const userText = meta?.askedSlot === 'openingGoal' && !hadImage ? '' :
    mention.ping && !hadImage ? groupReminder : mention.text;
  if (meta?.clarification && assistantText === waitingReply && isWaitingPing(userText)) return;
  const messages = store.getHistory(sessionId);
  const before = store.getDiagnosisState?.(sessionId);
  const cleanSpeaker = sanitizeSpeaker(meta?.speaker);
  const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
  const lastUserSpeaker = sanitizeSpeaker(lastUserMsg?.speaker);
  const speakerSwitched = changedSpeaker(lastUserSpeaker, cleanSpeaker, Boolean(lastUserMsg));
  const cachedTurnImages = hadImage && vision ? params.pendingImages.get(vision) : undefined;
  if (vision) params.pendingImages.delete(vision);
  const hasExplicitCollectMeta = Boolean(meta && 'collectHandoffId' in meta);
  const resolvedCollectHandoffId = hasExplicitCollectMeta
    ? meta!.collectHandoffId || undefined
    : !speakerSwitched && before?.collectHandoffId && before.updatedAt >= (messages.at(-1)?.timestamp ?? 0)
      ? before.collectHandoffId
      : undefined;
  const brief = store.getTaskBrief?.(sessionId, now);
  const resume = !speakerSwitched && !hadImage && !vision && canResume(brief, userText, now);
  const revision = !speakerSwitched && !hadImage && !vision ? conversationRevision(messages, before, userText, now) : undefined;
  const current = correctedIntent(userText) ?? revision ?? correctedOrder(userText) ?? userText;
  const reliableImage = vision?.conflict || vision?.stepTransition === 'unrelated' ? undefined : vision;
  const patch = {
    ...(hadImage ? { page: undefined, errorText: undefined } : {}),
    ...extractDiagnosisPatch(current, reliableImage),
    ...orderReplyFacts(
      current,
      !speakerSwitched && !hadImage && !vision && !revision && messages.at(-1)?.role === 'assistant' && !startsNewTask(messages, userText, now)
        ? messages.at(-1)?.content
        : undefined,
    ),
  };
  const shouldResetTask = Boolean(
    revision ||
      (meta?.pendingTopics?.length && !before?.pendingTopics?.length) ||
      ((messages.length || before?.fromStaff || brief) && startsNewTask(messages, userText, now)) ||
      (brief && !before && !resume) ||
      (before?.pendingTopics?.length && !meta?.pendingTopics?.length),
  );
  if (speakerSwitched) {
    store.clearDiagnosisState?.(sessionId);
    store.resetClarificationCount?.(sessionId);
    if (!hadImage) store.clearRecentImages?.(sessionId);
  } else if (shouldResetTask) {
    store.clearTask(sessionId);
  }
  if (hadImage) {
    if (vision?.conflict || vision?.stepTransition === 'unrelated') {
      store.clearRecentImages?.(sessionId);
    } else {
      const explicitImages = meta?.recentImages?.length
        ? meta.recentImages
        : (screenshotUrls?.filter((u) => /^data:image\//i.test(u)) ?? []);
      const imagesToCache = explicitImages.length ? explicitImages : (cachedTurnImages ?? []);
      if (imagesToCache.length) store.setRecentImages?.(sessionId, imagesToCache, now);
      else if (speakerSwitched || !vision) store.clearRecentImages?.(sessionId);
    }
  }
  if (resume && brief && !meta?.pendingTopics?.length) store.mergeDiagnosisState?.(sessionId, brief.facts, now);
  const prior = store.getDiagnosisState?.(sessionId);
  const progress = sentProgress(assistantText);
  const workflowId = meta?.workflowIds?.length === 1 ? meta.workflowIds[0] : undefined;
  const preservedEnv =
    !speakerSwitched && prior
      ? {
          ...(prior.terminal && !patch.terminal ? { terminal: prior.terminal } : {}),
          ...(prior.account && !patch.account ? { account: prior.account } : {}),
        }
      : {};
  const changed =
    !areCompatibleModules(prior?.module, patch.module) || !areCompatibleWorkflows(prior?.workflowId, workflowId);
  if (changed) store.clearDiagnosisState?.(sessionId);
  const base = changed ? undefined : prior;
  const nextPending = meta?.pendingTopics !== undefined ? (meta.pendingTopics.length ? meta.pendingTopics.slice(0, 3) : undefined) : undefined;
  let nextTrail: VisualEvidence[] | undefined = base?.visualTrail ? [...base.visualTrail] : undefined;
  if (hadImage && (!vision || vision.conflict || vision.stepTransition === 'unrelated')) nextTrail = [];
  if (
    vision &&
    !vision.conflict &&
    vision.stepTransition !== 'unrelated' &&
    ((vision.page && vision.page !== '未知') ||
      vision.pageTitle ||
      vision.errorText ||
      vision.popupErrorText ||
      vision.disabledOrMissingControls?.length ||
      vision.formAnomaly ||
      vision.state ||
      vision.visibleActions?.length ||
      vision.trace ||
      vision.bill)
  ) {
    const entry: VisualEvidence = {
      turn: (base?.turn ?? 0) + 1,
      page: vision.page && vision.page !== '未知' ? vision.page : undefined,
      pageTitle: vision.pageTitle || undefined,
      module: vision.module && vision.module !== '未知' ? vision.module : undefined,
      terminal: vision.terminal && vision.terminal !== '未知' ? vision.terminal : undefined,
      state: vision.state || undefined,
      focus: vision.focus || undefined,
      errorText: vision.errorText || undefined,
      popupErrorText: vision.popupErrorText || undefined,
      disabledOrMissingControls: vision.disabledOrMissingControls?.length ? vision.disabledOrMissingControls : undefined,
      formAnomaly: vision.formAnomaly || undefined,
      visibleActions: vision.visibleActions?.length ? vision.visibleActions : undefined,
      ...(vision.trace ? { trace: vision.trace } : {}),
      ...(vision.bill ? { bill: vision.bill } : {}),
      stepTransition: vision.stepTransition,
      issueType: vision.issueType,
      at: now,
    };
    nextTrail = [...(nextTrail ?? []), entry].slice(-3);
  }
  const sentQuestions = assistantText.split(/(?<=[。！？!?\n])/).filter((s) => /[？?]|请问/.test(s));
  const details = sentQuestions.flatMap(askedDetails);
  const askedSlot = meta?.askedSlot ?? details[0] ?? (meta?.clarification ? askedDetails(assistantText)[0] : undefined);
  const collectFlow = resolvedCollectHandoffId && params.collectFlows.find((f) => f.id === resolvedCollectHandoffId);
  const collectedFields = collectFlow
    ? collectProgress(collectFlow, userText, hadImage, !speakerSwitched && before?.collectHandoffId === resolvedCollectHandoffId ? before?.collectedFields : []).fields
    : undefined;
  const trace = nextPending || collectFlow || vision?.conflict || vision?.stepTransition === 'unrelated' ? undefined : traceFacts(base?.trace, current, workflowId);
  const nonBillingOnlyWorkflow = Boolean(
    workflowId && /^(?:采购入库纠错|新到货入库|临时盘点|入库追溯码|GSP验收)$/.test(workflowId),
  );
  const billing =
    !nextPending && !collectFlow && !nonBillingOnlyWorkflow && !vision?.conflict && vision?.stepTransition !== 'unrelated'
      ? billingFacts(base?.billing, current, billingScreen(reliableImage))?.state
      : undefined;
  const effectiveWorkflowId = workflowId ?? (base?.workflowId && !shouldResetTask ? base.workflowId : undefined);
  const committed = store.mergeDiagnosisState?.(
    sessionId,
    {
      ...preservedEnv,
      billing,
      trace,
      collectedFields,
      ...patch,
      progress,
      fromStaff: false,
      ...(askedSlot ? { askedSlots: [...new Set([askedSlot, ...details.filter((x) => x === 'preview' || x === 'errorText')])] } : {}),
      ...(hasExplicitCollectMeta ? { collectHandoffId: resolvedCollectHandoffId } : resolvedCollectHandoffId ? { collectHandoffId: resolvedCollectHandoffId } : {}),
      ...(prior?.pendingTopics?.length && nextPending ? { outcome: prior.outcome } : {}),
      startedAt: base?.startedAt ?? now,
      turn: (base?.turn ?? 0) + 1,
      goal: base?.goal ?? goalTerms(current),
      pendingTopics: nextPending,
      ...(nextTrail ? { visualTrail: nextTrail } : {}),
      ...(effectiveWorkflowId ? { workflowId: effectiveWorkflowId } : {}),
      ...(current.trim() ? { lastQuestion: collectFlow ? collectFlow.title : current.trim().slice(0, 120) } : {}),
      lastReply: assistantText.trim().slice(0, 240),
    },
    now,
  );
  if (committed && !nextPending) {
    const previous = base && (resume || !before?.pendingTopics?.length) ? brief : undefined;
    const updated = previous && !speakerSwitched && !shouldResetTask && !resume && !hadImage ? applyTaskProgressPatch(previous, meta?.progressPatch) : previous;
    const memory = observeProgress(updated, committed, current, now);
    const suggestions = suggestedSteps(assistantText);
    memory.directSuggestion = suggestions.length === 1;
    if (suggestions.length) memory.suggested = suggestions.filter((step) => !memory.tried.includes(step));
    store.saveTaskBrief?.(sessionId, memory);
  }
  if (meta?.clarification !== undefined || nextPending?.some((t) => t.status === 'clarifying')) {
    if (meta?.clarification || nextPending?.some((t) => t.status === 'clarifying')) {
      let priorClarifyTurns = 0;
      if (!changed && !speakerSwitched && !shouldResetTask) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const msg = messages[i];
          if (msg.role === 'assistant') {
            if (msg.clarification) priorClarifyTurns += 1;
            else break;
          }
        }
      }
      const targetCount = Math.min(params.maxClarificationRounds + 1, priorClarifyTurns + 1);
      store.resetClarificationCount?.(sessionId);
      for (let i = 0; i < targetCount; i += 1) {
        store.incrementClarificationCount?.(sessionId);
      }
    } else {
      store.resetClarificationCount?.(sessionId);
    }
  }
  const publicStep =
    cleanSpeaker &&
    !mention.ping &&
    !nextPending &&
    !collectFlow &&
    !meta?.clarification &&
    !vision?.conflict &&
    vision?.stepTransition !== 'unrelated' &&
    nextPublicStep(workflowId, assistantText);
  store.appendHistory(
    sessionId,
    {
      role: 'user',
      content: collectFlow && collectedFields?.length ? '客户已补充办理资料（内容已隐藏）' : current,
      timestamp: now,
      screenshotUrls,
      hadImage,
      ...(cleanSpeaker ? { speaker: cleanSpeaker } : {}),
    },
    params.maxHistoryMessages,
  );
  store.appendHistory(
    sessionId,
    { role: 'assistant', content: assistantText, timestamp: now, ...(publicStep ? { publicStep } : {}), ...(meta?.clarification ? { clarification: true } : {}) },
    params.maxHistoryMessages,
  );
}

/** 汇总多问题分治子结果，完成润色、配图去重与 pendingTopics 落库 */
export async function composeMultiQuestionReply(params: {
  config: AppConfig;
  store: SessionStore;
  replyGenerator: ReplyGenerator;
  sessionId: string;
  originalUserText: string;
  subResults: Array<{ subQ: string; label: string; decision: OrchestratorDecision }>;
  history: ChatMessage[];
  speaker?: string;
  recentSentUrls: string[];
  isFollowUpTurn: boolean;
  deferState: boolean;
  handoff: (reason: string, hits?: KnowledgeHit[]) => OrchestratorDecision;
}): Promise<OrchestratorDecision> {
  const {
    config,
    store,
    replyGenerator,
    sessionId,
    originalUserText,
    subResults,
    history,
    speaker,
    recentSentUrls,
    isFollowUpTurn,
    deferState,
    handoff,
  } = params;

  const answered = subResults.filter((r) => r.decision.action === 'reply' && r.decision.source !== 'clarify');
  const clarifying = subResults.filter((r) => r.decision.action === 'reply' && r.decision.source === 'clarify');
  const handoffs = subResults.filter((r) => r.decision.action === 'handoff');
  if (answered.length === 0 && clarifying.length === 0) {
    const combinedReason = handoffs
      .map((h, i) => `问题${i + 1}(${h.label}): ${h.decision.action === 'handoff' ? h.decision.reason : ''}`)
      .join('；');
    const allHits = handoffs.flatMap((h) => (h.decision.action === 'handoff' ? h.decision.hits : []));
    return handoff(combinedReason || '复合问题均需人工核实', allHits);
  }

  const stripGreeting = (s: string) => s.replace(/^(?:老师您好|您好|你好)[，,！!\s~～]*/u, '').trim();
  const sections: string[] = [];
  const polishSections: Array<{ label: string; replyText: string; isHandoff?: boolean }> = [];
  const pendingTopics: PendingTopic[] = [];
  const mergedHits = new Map<string, KnowledgeHit>();
  const mergedWorkflowIds = new Set<string>();
  const requiredImages = new Set<string>();
  const mergedImages: string[] = [];

  subResults.forEach((item, idx) => {
    const num = idx + 1;
    const d = item.decision;
    if (d.action === 'reply') {
      for (const h of d.hits) if (!mergedHits.has(h.item.id)) mergedHits.set(h.item.id, h);
      for (const wid of d.workflowIds ?? []) mergedWorkflowIds.add(wid);
      for (const img of d.replyImages ?? []) {
        if (d.workflowIds?.includes('采购入库纠错') && expiryField.test(item.subQ)) requiredImages.add(img);
        if (!mergedImages.includes(img)) mergedImages.push(img);
      }
      const cleanSub = stripGreeting(d.replyText);
      sections.push(`${num}、【${item.label}】${cleanSub}`);
      polishSections.push({ label: item.label, replyText: cleanSub });
      pendingTopics.push({
        goal: goalTerms(item.subQ) ?? item.label,
        query: item.subQ.slice(0, 500),
        reply: d.replyText.slice(0, 1000),
        workflowId: d.workflowIds?.[0],
        status: d.source === 'clarify' ? 'clarifying' : 'answered',
      });
    } else if (d.action === 'handoff') {
      const handoffLine = '这项需要负责这块处理的同事帮您进一步核实一下，这边马上为您跟进哦~';
      sections.push(`${num}、【${item.label}】${handoffLine}`);
      polishSections.push({ label: item.label, replyText: handoffLine, isHandoff: true });
      pendingTopics.push({ goal: goalTerms(item.subQ) ?? item.label, query: item.subQ.slice(0, 500), status: 'handoff' });
    }
  });

  const header =
    answered.length > 0
      ? '老师您好，您问的几个问题我帮您逐一整理如下：'
      : '老师您好，为了更准确地帮您排查这几个问题，麻烦分别确认一下：';
  const rawMultiReply = `${header}\n\n${sections.join('\n\n')}`;
  let replyText = rawMultiReply;
  if (config.ai.mode === 'llm' && replyGenerator.polishMultiQuestionReply && polishSections.length >= 2) {
    try {
      const polished = await replyGenerator.polishMultiQuestionReply({
        userText: originalUserText,
        sections: polishSections,
        history,
        speaker,
        fallbackText: rawMultiReply,
      });
      if (polished?.trim()) replyText = polished.trim();
    } catch {
      replyText = rawMultiReply;
    }
  }
  replyText = sanitizeReplyForQiyu(replyText, { isFollowUp: isFollowUpTurn, recentSentUrls });
  const isClarifyOnly = answered.length === 0 && clarifying.length > 0;
  if (!deferState) {
    if (clarifying.length > 0) store.incrementClarificationCount?.(sessionId);
    else store.resetClarificationCount?.(sessionId);
    if (pendingTopics.length > 0) store.mergeDiagnosisState?.(sessionId, { pendingTopics, progress: sentProgress(replyText) });
  }
  return {
    action: 'reply',
    replyText,
    source: isClarifyOnly ? 'clarify' : 'kb_rag_llm',
    hits: [...mergedHits.values()],
    workflowIds: [...mergedWorkflowIds],
    pendingTopics,
    replyImages:
      !isClarifyOnly && mergedImages.length > 0
        ? [...new Set([...requiredImages, ...mergedImages])].slice(0, Math.max(requiredImages.size, config.kb.maxReplyImages))
        : undefined,
  };
}
