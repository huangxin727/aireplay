import { paymentBoundary } from './turnBoundary.js';
import { confirmedGuidance } from './confirmedGuidance.js';
import { confirmedEscalation } from './serviceScope.js';
import type { AppConfig } from '../config/env.js';
import type { MatchedWorkflowException, WorkflowProcessSpec } from '../domain/workflowSpecs.js';
import { loadCollectHandoffFlows, type CollectHandoffFlow } from '../kb/collectHandoff.js';
import type { KnowledgeBaseRetriever, KnowledgeHit } from '../kb/retriever.js';
import {
  FOLLOW_UP_WINDOW_MS,
  InMemorySessionStore,
  mergeDiagnosis,
  sanitizeSpeaker,
  type ChatMessage,
  type PendingTopic,
  type SessionStore,
} from '../store/memoryStore.js';
import type { TaskBrief } from '../store/taskBrief.js';
import { asksToUnmask } from './answerCheck.js';
import { extractDiagnosisPatch } from './clinicIntent.js';
import {
  attachReplyMedia,
  extractRecentAssistantUrls,
  isBriefAckOrThanks,
  pickCompanionMedia,
  type CompanionMediaInput,
  type CompanionMediaResult,
} from './companionMedia.js';
import { conversationRevision, correctedIntent, startsNewTask } from './conversation.js';
import {
  buildRagContextAndDraft,
  createClarifyHelpers,
  generateAndVerifyReply,
  prepareVisionTurn,
  runDomainFastPaths,
  runHybridRetrievalStage,
  runPostVisionDomainFastPaths,
  runPreVisionDomainFastPaths,
  type DomainSharedContext,
  type HandoffFn,
} from './domainFastPaths.js';
import type { EvidenceTrace } from './evidenceAgent.js';
import { assessFrustration, type FrustrationAssessment } from './frustration.js';
import { groupMessage, groupReminder } from './groupMention.js';
import { detectUserRejectsAi, evaluateMessageGuard } from './guard.js';
import {
  buildHandoffSummary,
  buildRepeatGuardHandoff,
  buildWarmHandoffNotice,
  createOrchestratorHandoffHelpers,
  formatCompactHandoffNote,
  inferSuggestedNextAction,
  type BuildHandoffSummaryExtras,
  type HandoffTicket,
  type WarmHandoffNoticeInput,
} from './handoffFormatter.js';
import { matchActiveIncidents, type ActiveIncident } from './incidents.js';
import { waitingReply } from './intentClarification.js';
import type { ReplyGenerator } from './llm.js';
import { primaryDomainLabel, selectTopic, splitMultiQuestions } from './multiQuestion.js';
import {
  changedSpeaker,
  commitExchangeToStore,
  composeMultiQuestionReply,
  isNewCustomerOnboardingServiceRequest,
  NEW_GROUP_ONBOARDING_REPLY,
  normalizeReplyForRepeatCheck,
  orderReplyFacts,
  prepareTurnContext,
  runPreGates,
  USER_REJECT_AI_MUTE_MS,
} from './preGates.js';
import type { ReadOnlyLookupTool } from './readOnlyTools.js';
import { isRegistrationTicket } from './registrationTicket.js';
import { confirmsThenSwitches } from './resolutionFeedback.js';
import { isOperationConcern, type SolutionHint } from './solutionFollowUp.js';
import {
  applyTaskProgressPatch,
  canResume,
  createDefaultProgressLlmFn,
  needsDifferentQuestion,
  nextProgressQuestion,
  observeProgress,
  requestedRepeat,
  type ProgressLlmFn,
  type TaskProgressPatch,
} from './taskProgress.js';
import type { VisionAnalysis, VisionAnalyzer } from './vision.js';

/** 多轮精准追问上限（保留同槽不复问约束，打破 1 轮硬熔断） */
export const MAX_CLARIFICATION_ROUNDS = 3;

export {
  FOLLOW_UP_WINDOW_MS,
  USER_REJECT_AI_MUTE_MS,
  NEW_GROUP_ONBOARDING_REPLY,
  isNewCustomerOnboardingServiceRequest,
  buildHandoffSummary,
  buildWarmHandoffNotice,
  formatCompactHandoffNote,
  inferSuggestedNextAction,
  isBriefAckOrThanks,
  pickCompanionMedia,
};
export type {
  HandoffTicket,
  BuildHandoffSummaryExtras,
  WarmHandoffNoticeInput,
  CompanionMediaInput,
  CompanionMediaResult,
};

export interface OrchestratorFeatureFlags {
  enableIncidentNotice?: boolean;
  enableFrustrationAutoHandoff?: boolean;
  /** Phase 2.1：按模块动态视觉检查清单开关（默认 true；false 时回退全量 Prompt） */
  visionDynamicChecklist?: boolean;
  /** Phase 2.3：任务进度通道 2 轻量 LLM 补抽开关（默认 false） */
  taskProgressLlmFallback?: boolean;
}

export type OrchestratorDecision =
  | {
      action: 'silent';
      reason: string;
      resolved?: boolean;
      feedbackKind?: 'explicit_confirmed' | 'thanks' | 'checking';
      frustration?: FrustrationAssessment;
      matchedIncidents?: ActiveIncident[];
    }
  | {
      action: 'reply';
      replyText: string;
      workflowIds?: string[];
      pendingTopics?: PendingTopic[];
      guideScope?: string;
      askedSlot?: string;
      progressPatch?: TaskProgressPatch;
      collectHandoffId?: string;
      prevResolved?: boolean;
      replyImages?: string[];
      source: 'kb_faq_direct' | 'kb_rag_llm' | 'vision_rag_llm' | 'clarify' | 'greeting' | 'llm_general' | 'fallback';
      hits: KnowledgeHit[];
      vision?: VisionAnalysis;
      frustration?: FrustrationAssessment;
      matchedIncidents?: ActiveIncident[];
    }
  | {
      action: 'handoff';
      replyText: string;
      reason: string;
      prevResolved?: boolean;
      silentHandoff?: boolean;
      sendHandoffReply?: boolean;
      muteDurationMs?: number;
      handoffSummary?: string;
      handoffTicket?: HandoffTicket;
      hits: KnowledgeHit[];
      vision?: VisionAnalysis;
      frustration?: FrustrationAssessment;
      matchedIncidents?: ActiveIncident[];
    };

export interface OrchestratorDeps {
  config: AppConfig;
  store: SessionStore;
  replyGenerator: ReplyGenerator;
  kbRetriever?: KnowledgeBaseRetriever;
  getKbRetriever?: () => KnowledgeBaseRetriever | undefined;
  visionAnalyzer?: VisionAnalyzer;
  routePhrase?: (question: string, sessionId: string) => string | undefined;
  onPhrase?: () => void;
  onBusinessRanked?: (id: string) => void;
  onCaseIncluded?: (id: string) => void;
  onEvidenceSearch?: (trace: EvidenceTrace) => void;
  lookupTools?: ReadOnlyLookupTool[];
  collectHandoffFlows?: CollectHandoffFlow[];
  getActiveIncidents?: () => ActiveIncident[];
  getFeatureFlags?: () => OrchestratorFeatureFlags;
  progressLlmFn?: ProgressLlmFn;
}

interface DecideInput {
  priorSolution?: SolutionHint;
  sessionId: string;
  uid: string;
  userText: string;
  speaker?: string;
  images?: string[];
  expectedImages?: number;
  recordingOnly?: boolean;
  deferState?: boolean;
  subCall?: boolean;
  activeIncidents?: ActiveIncident[];
  featureFlags?: OrchestratorFeatureFlags;
}

interface TurnTelemetry {
  frustration?: FrustrationAssessment;
  matchedIncidents?: ActiveIncident[];
  progressPatch?: TaskProgressPatch;
}

/**
 * 统一 AI 回复与诊所排障决策编排器（顶层骨架）：
 * runPreGates(含检查点 A) → 多问题分治/待办续聊 → 视觉前业务早退 → 视觉分析+视觉后门禁(含检查点 B) →
 * 业务早退适配层(runDomainFastPaths) → 混合检索(runHybridRetrievalStage) → LLM 生成复核与同主题配图。
 */
export class ReplyOrchestrator {
  private readonly pendingImages = new WeakMap<VisionAnalysis, string[]>();
  private cachedCollectFlows?: CollectHandoffFlow[];
  private cachedDefaultProgressLlmFn?: ProgressLlmFn;
  private defaultProgressLlmResolved = false;

  constructor(private readonly deps: OrchestratorDeps) {}

  private resolveProgressLlmFn(): ProgressLlmFn | undefined {
    if (this.deps.progressLlmFn) return this.deps.progressLlmFn;
    if (!this.defaultProgressLlmResolved) {
      this.defaultProgressLlmResolved = true;
      this.cachedDefaultProgressLlmFn = createDefaultProgressLlmFn(this.deps.config.ai);
    }
    return this.cachedDefaultProgressLlmFn;
  }

  private getCollectHandoffFlows(): CollectHandoffFlow[] {
    if (this.deps.collectHandoffFlows !== undefined) {
      return this.deps.collectHandoffFlows;
    }
    if (!this.cachedCollectFlows) {
      this.cachedCollectFlows = this.deps.config.kb.enabled
        ? loadCollectHandoffFlows(this.deps.config.kb.dir)
        : [];
    }
    return this.cachedCollectFlows;
  }

  async decide(input: DecideInput): Promise<OrchestratorDecision> {
    const mention = groupMessage(input.userText);
    const reminder = mention.ping && !input.images?.length && !input.expectedImages;
    input = { ...input, userText: reminder ? groupReminder : mention.text };
    const corrected = correctedIntent(input.userText);
    if (corrected && !evaluateMessageGuard(input.userText).shouldHandoff && !detectUserRejectsAi(input.userText)) {
      input = { ...input, userText: corrected, priorSolution: { steps: [], reopened: true } };
    }
    const messages = this.deps.store.getHistory(input.sessionId);
    const saved = this.deps.store.getDiagnosisState?.(input.sessionId);
    const currentSpeaker = sanitizeSpeaker(input.speaker);
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    const speakerSwitched = changedSpeaker(sanitizeSpeaker(lastUserMsg?.speaker), currentSpeaker, Boolean(lastUserMsg));
    const revision =
      !speakerSwitched && !input.images?.length && !input.expectedImages
        ? conversationRevision(messages, saved, input.userText)
        : undefined;
    const prevResolved =
      !speakerSwitched &&
      !input.priorSolution?.reopened &&
      !input.images?.length &&
      !input.expectedImages &&
      !revision &&
      startsNewTask(messages, input.userText) &&
      messages.at(-1)?.role === 'assistant' &&
      Date.now() - messages.at(-1)!.timestamp < FOLLOW_UP_WINDOW_MS &&
      confirmsThenSwitches(input.userText);
    const stored = this.deps.store.getTaskBrief?.(input.sessionId);
    const resume = !speakerSwitched && canResume(stored, input.userText, Date.now()) && !input.images?.length && !input.expectedImages;
    const brief =
      !speakerSwitched &&
      !input.subCall &&
      !input.priorSolution?.reopened &&
      !revision &&
      !saved?.pendingTopics?.length &&
      (resume || (saved && !startsNewTask(messages, input.userText)))
        ? stored
        : undefined;
    const telemetry: TurnTelemetry = {};
    const attachTelemetry = (d: OrchestratorDecision): OrchestratorDecision => ({
      ...d,
      ...(d.action === 'reply' && telemetry.progressPatch ? { progressPatch: telemetry.progressPatch } : {}),
      ...(telemetry.frustration ? { frustration: telemetry.frustration } : {}),
      ...(telemetry.matchedIncidents?.length ? { matchedIncidents: telemetry.matchedIncidents } : {}),
    });

    let decision = await this.decideInternal(input, brief, reminder, telemetry);
    // 纯催问没有提供新的配图依据。挂号凭证绝不搭配通用问诊、收费手册图。
    if (
      decision.action === 'reply' &&
      decision.replyImages?.length &&
      (reminder ||
        isRegistrationTicket(input.userText) ||
        isRegistrationTicket(decision.vision?.summary ?? '') ||
        decision.workflowIds?.includes('挂号小票'))
    ) {
      decision = { ...decision, replyImages: undefined };
    }
    // 统一检查规则、视觉和模型产生的问句。只读决策前的快照，不能把待发送问题当作已问。
    if (
      brief &&
      decision.action === 'reply' &&
      !decision.collectHandoffId &&
      !decision.pendingTopics?.length &&
      !decision.replyImages?.length &&
      !decision.guideScope &&
      !/https?:\/\//.test(decision.replyText) &&
      decision.source !== 'greeting' &&
      decision.replyText !== waitingReply &&
      !decision.vision?.conflict &&
      decision.vision?.stepTransition !== 'unrelated' &&
      !isOperationConcern(input.userText) &&
      !requestedRepeat.test(input.userText)
    ) {
      const patch = {
        ...extractDiagnosisPatch(input.userText, decision.vision),
        ...orderReplyFacts(input.userText, resume ? undefined : messages.at(-1)?.content),
      };
      const state = mergeDiagnosis(saved ?? { ...brief.facts, updatedAt: brief.at }, patch);
      const progress = observeProgress(applyTaskProgressPatch(brief, telemetry.progressPatch), state, input.userText, Date.now());
      const normalized = normalizeReplyForRepeatCheck(decision.replyText);
      const repeated =
        decision.source === 'clarify' &&
        !resume &&
        messages.some((m) => m.role === 'assistant' && m.clarification && normalizeReplyForRepeatCheck(m.content) === normalized);
      if (
        (!patch.module || !saved?.module || patch.module === saved.module) &&
        (repeated || (!(decision.workflowIds?.includes('R07') && decision.replyText.includes('原追溯码吗')) &&
          needsDifferentQuestion(decision.replyText, decision.source === 'clarify', state, progress)))
      ) {
        const next = nextProgressQuestion(state, progress);
        if (next) {
          decision = { action: 'reply', source: 'clarify', replyText: next.question, askedSlot: next.slot, hits: [], vision: decision.vision };
        } else {
          if (!input.deferState) this.deps.store.setHumanTakeover(input.sessionId, true);
          return attachTelemetry(
            buildRepeatGuardHandoff({
              inputUserText: input.userText,
              state,
              progress,
              frustration: telemetry.frustration,
              handoffReplyText: this.deps.config.session.handoffReplyText,
              hits: decision.hits,
              vision: decision.vision,
            }),
          );
        }
      }
    }
    // 自然追问也可能由视觉模型生成，最终发出前保留客户已有的隐私遮挡。
    if (decision.action === 'reply' && asksToUnmask(decision.replyText)) {
      decision = {
        action: 'reply',
        source: 'clarify',
        hits: [],
        vision: decision.vision,
        replyText: '请保留截图里的隐私遮挡，不用发原图。只需告诉我页面上的状态、报错文字或缺少的行数，单号和个人信息请略去。',
      };
    }
    if (prevResolved && (decision.action === 'reply' || decision.action === 'handoff')) {
      return attachTelemetry({ ...decision, prevResolved: true });
    }
    return attachTelemetry(decision);
  }

  private async decideInternal(
    input: DecideInput,
    brief?: TaskBrief,
    reminder = false,
    telemetry?: TurnTelemetry,
  ): Promise<OrchestratorDecision> {
    const { config, store, replyGenerator, visionAnalyzer } = this.deps;
    const kbRetriever = this.deps.getKbRetriever ? this.deps.getKbRetriever() : this.deps.kbRetriever;
    const { sessionId, uid, images } = input;

    const turn = prepareTurnContext({
      store,
      sessionId,
      userText: input.userText,
      speaker: input.speaker,
      images,
      expectedImages: input.expectedImages,
      deferState: input.deferState,
      subCall: input.subCall,
      priorSolution: input.priorSolution,
      brief,
      reminder,
      maxClarificationRounds: MAX_CLARIFICATION_ROUNDS,
    });
    const {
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
      frustrationHistory,
      prevVisual,
      hasReusableVisual,
    } = turn;
    let activeDiagnosis = turn.activeDiagnosis;

    const featureFlags: OrchestratorFeatureFlags = {
      ...(this.deps.getFeatureFlags?.() ?? {}),
      ...(input.featureFlags ?? {}),
    };
    const incidentNoticeEnabled = featureFlags.enableIncidentNotice !== false;
    const configVisionDynamic =
      (config.vision as { dynamicChecklist?: boolean; visionDynamicChecklist?: boolean }).visionDynamicChecklist ??
      (config.vision as { dynamicChecklist?: boolean }).dynamicChecklist ??
      (config.ai as { visionDynamicChecklist?: boolean }).visionDynamicChecklist;
    const visionDynamicChecklist = featureFlags.visionDynamicChecklist ?? configVisionDynamic ?? true;
    const taskProgressLlmFallback = featureFlags.taskProgressLlmFallback === true;
    const rawIncidents: ActiveIncident[] = incidentNoticeEnabled
      ? (input.activeIncidents ?? this.deps.getActiveIncidents?.() ?? [])
      : [];
    let enrichedProgress: TaskBrief | undefined;
    const currentProgress = () => enrichedProgress ?? observeProgress(brief, activeDiagnosis, diagText, Date.now());
    const computeFrustration = (v?: VisionAnalysis): FrustrationAssessment => {
      const diagForScore = v ? mergeDiagnosis(activeDiagnosis, extractDiagnosisPatch(diagText, v)) : activeDiagnosis;
      const progForScore = observeProgress(enrichedProgress ?? brief, diagForScore, diagText, Date.now());
      return assessFrustration({
        userText: input.userText,
        history: frustrationHistory,
        diagnosis: diagForScore,
        brief: progForScore,
        vision: v,
        clarificationRounds,
      });
    };
    const computeMatchedIncidents = (v?: VisionAnalysis): ActiveIncident[] => {
      if (!rawIncidents.length) return [];
      const mod =
        (v?.module && v.module !== '未知' ? v.module : undefined) ??
        activeDiagnosis?.module ??
        primaryDomainLabel(input.userText || userText);
      const matchText = [input.userText, userText, v?.errorText, v?.popupErrorText, v?.summary].filter(Boolean).join(' ');
      return matchActiveIncidents(rawIncidents, { userText: matchText, module: mod });
    };
    let currentFrustration: FrustrationAssessment = computeFrustration();
    let currentMatchedIncidents: ActiveIncident[] = computeMatchedIncidents();
    const syncTelemetry = () => {
      if (!telemetry) return;
      telemetry.frustration = currentFrustration;
      telemetry.matchedIncidents = currentMatchedIncidents.length ? currentMatchedIncidents : undefined;
    };

    let matchedWorkflowSpecs: WorkflowProcessSpec[] = [];
    let matchedWorkflowEx: MatchedWorkflowException | undefined;
    const { handoff, maybeFrustrationAutoHandoff, maybeIncidentDirectReply } = createOrchestratorHandoffHelpers({
      store,
      sessionId,
      deferState: input.deferState,
      subCall: input.subCall,
      handoffReplyText: config.session.handoffReplyText,
      featureFlags,
      inputUserText: input.userText,
      userText,
      diagText,
      images,
      history,
      referencedSteps,
      followUp,
      detailReply,
      secondClarification,
      followUpBase,
      splitRoute: splitReply?.route,
      getBrief: () => brief,
      getEnrichedProgress: () => enrichedProgress,
      getActiveDiagnosis: () => activeDiagnosis,
      getCurrentProgress: currentProgress,
      getCurrentFrustration: () => currentFrustration,
      getCurrentMatchedIncidents: () => currentMatchedIncidents,
      getMatchedWorkflowSpecs: () => matchedWorkflowSpecs,
      getMatchedWorkflowEx: () => matchedWorkflowEx,
    });

    const recentSentUrls = extractRecentAssistantUrls(messages);
    const isFollowUpTurn = !topicReset && history.some((m) => m.role === 'assistant');
    const recordClarifySlot = (slot?: string) => {
      if (!input.deferState) {
        store.incrementClarificationCount?.(sessionId);
        if (slot) store.mergeDiagnosisState?.(sessionId, { askedSlots: [slot] });
      }
    };
    const collectFlows = !input.subCall ? this.getCollectHandoffFlows() : [];
    const activeCollectFlow = prevDiagnosis?.collectHandoffId
      ? collectFlows.find((f) => f.id === prevDiagnosis.collectHandoffId)
      : undefined;

    let vision: VisionAnalysis | undefined;
    const domainCtx: DomainSharedContext = {
      config,
      store,
      replyGenerator,
      kbRetriever,
      visionAnalyzer,
      lookupTools: this.deps.lookupTools,
      routePhrase: this.deps.routePhrase,
      onPhrase: this.deps.onPhrase,
      onEvidenceSearch: this.deps.onEvidenceSearch,
      sessionId,
      inputUserText: input.userText,
      userText,
      diagText,
      images,
      expectedImages: input.expectedImages,
      recordingOnly: input.recordingOnly,
      deferState: input.deferState,
      subCall: input.subCall,
      reminder,
      currentSpeaker,
      speakerSwitched,
      topicReset,
      revision,
      resumed,
      history,
      lastCustomer,
      previous,
      lastStaff,
      storedDiagnosis,
      prevDiagnosis,
      prevVisual,
      hasReusableVisual,
      pendingList,
      followUp,
      textFollowUp,
      answerFollowUp,
      asked,
      exhaustedClarifications,
      detailReply,
      originalText,
      followUpBase,
      splitReply,
      solution,
      referencedSteps,
      facts,
      getActiveDiagnosis: () => activeDiagnosis,
      setActiveDiagnosis: (next) => {
        activeDiagnosis = next;
      },
      getCurrentProgress: currentProgress,
      getCurrentFrustration: () => currentFrustration,
      getCurrentMatchedIncidents: () => currentMatchedIncidents,
      getActiveCollectFlowPresent: () => Boolean(activeCollectFlow),
      handoff,
      recordClarifySlot,
      setPendingImages: (v, imgs) => this.pendingImages.set(v, imgs),
    };
    const clarify = createClarifyHelpers(domainCtx, () => vision);

    // 阶段 1：高优先级前置门禁管线（含临床红线、排斥 AI、高受挫 Warm Handoff、实时公告检查点 A 与前置收料）
    const preGateRes = await runPreGates({
      domain: domainCtx,
      clarify,
      messages,
      saved,
      brief,
      priorSolutionReopened: input.priorSolution?.reopened,
      secondClarification,
      previousPage,
      collectFlows,
      activeCollectFlow,
      frustrationHistory,
      taskProgressLlmFallback,
      resolveProgressLlmFn: () => this.resolveProgressLlmFn(),
      onEnrichedProgress: (enriched) => {
        enrichedProgress = enriched;
        currentFrustration = computeFrustration();
        syncTelemetry();
      },
      maybeFrustrationAutoHandoff,
      maybeIncidentDirectReply,
      syncTelemetry,
    });
    if (preGateRes.decision) return preGateRes.decision;
    if (config.kb.enabled && !images?.length && !input.expectedImages && /盘点|盘亏|盘盈/.test(input.userText)) {
      const count=confirmedGuidance({text:input.userText});
      if (count?.id==='R100' && 'text' in count) return {action:'reply',source:'kb_faq_direct',replyText:count.text,workflowIds:['R100'],hits:[]};
    }
    const dispute = paymentBoundary(input.userText, !topicReset && !prevDiagnosis?.fromStaff ? lastStaff?.content : undefined);
    if (dispute) {
      if (dispute.reason) return handoff(dispute.reason, [], undefined, {replyText:dispute.notice});
      if (dispute.question && !images?.length && !input.expectedImages) {
        recordClarifySlot('paymentContext');
        return {action:'reply',source:'clarify',askedSlot:'paymentContext',replyText:dispute.question,hits:[]};
      }
    }

    // 只对文字已明确要求人工核查的情况提前结束，不上传无助于判断的附件。
    if (config.kb.enabled && images?.length && !input.subCall) {
      const escalation = confirmedEscalation({text:input.userText});
      if (escalation)
        return handoff(escalation.reason, [], undefined, {replyText:escalation.notice});
    }

    // 阶段 2：复合多问题分治与挂起子主题续聊
    if (!input.subCall && !images?.length && !input.expectedImages) {
      const subQuestions = splitMultiQuestions(input.userText);
      if (subQuestions.length >= 2) {
        return this.decideMultiQuestions({
          sessionId,
          uid,
          originalUserText: input.userText,
          subQuestions,
          history,
          speaker: currentSpeaker,
          recentSentUrls,
          isFollowUpTurn,
          deferState: Boolean(input.deferState),
          handoff,
        });
      }
    }
    if (!input.subCall && pendingList.length) {
      const pendingDecision = await this.handlePendingTopics(input, pendingList, handoff);
      if (pendingDecision) return pendingDecision;
    }

    // 阶段 3：视觉前文本业务早退与风险防线
    const preVisionRes = await runPreVisionDomainFastPaths(domainCtx, brief, (patch) => {
      if (telemetry) telemetry.progressPatch = patch;
    });
    if (preVisionRes.updatedBrief !== brief) brief = preVisionRes.updatedBrief;
    if (preVisionRes.decision) return preVisionRes.decision;

    // 阶段 4：多模态视觉分析 + 视觉后门禁（含高受挫 Warm Handoff & 实时公告检查点 B）+ 视觉业务早退
    const hasImages = Boolean(images?.length);
    const cachedRecentImages = !hasImages && !input.expectedImages && !topicReset ? (store.getRecentImages?.(sessionId) ?? []) : [];
    const visionPrep = prepareVisionTurn(domainCtx, clarify);
    if (visionPrep.earlyDecision) return visionPrep.earlyDecision;
    const { unavailable, checkingEdit, visionText, visualFollowUpQuery } = visionPrep;

    if (!unavailable && images && images.length > 0 && config.vision.enabled && visionAnalyzer) {
      const previousVisual = prevVisual
        ? {
            page: prevVisual.page ?? prevVisual.pageTitle,
            module: prevVisual.module,
            terminal: prevVisual.terminal,
            state: prevVisual.state,
            focus: prevVisual.focus,
            errorText: prevVisual.popupErrorText ?? prevVisual.errorText,
            visibleActions: prevVisual.visibleActions,
          }
        : undefined;
      try {
        vision = await visionAnalyzer.analyze({
          images,
          userText:
            input.recordingOnly && images.length > 1
              ? '这是同一段录屏的先后画面。只用最后一帧的选中项判断当前状态，不把不同处方或不同帧的状态合并。前后切换单据请在差异中说明。\n' + visionText
              : visionText,
          previousVisual,
          ...(!topicReset && !speakerSwitched && !prevDiagnosis?.fromStaff && !prevVisual && images.length===1 &&
              prevDiagnosis?.workflowId==='R34' ? {checklistHint:'医保与追溯码' as const} : {}),
          dynamicChecklist: visionDynamicChecklist,
        });
      } catch (err) {
        return handoff(`截图视觉分析失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      // 远程控制界面不能进入知识检索、附件复用或后续模型。交接时只说明风险。
      const screen = [vision.pageTitle, vision.state, vision.summary, vision.errorText, vision.popupErrorText].join(' ');
      if (/ToDesk|向日葵|远程控制/i.test(screen) && /临时密码|设备代码|识别码|远程控制|连接码/.test(screen)) {
        return handoff('检测到远程控制画面，已隐藏访问凭据，请通过授权渠道核实', [], undefined, {
          replyText: '请先隐藏远程码和密码，不要在群里发送。我请售后通过私密渠道协助核对。',
        });
      }
      currentFrustration = computeFrustration(vision);
      currentMatchedIncidents = computeMatchedIncidents(vision);
      syncTelemetry();
      const postVisionFrustrationHandoff = maybeFrustrationAutoHandoff(vision);
      if (postVisionFrustrationHandoff) return postVisionFrustrationHandoff;
      // 检查点 B：纯发截图在视觉识别出模块/报错后命中实时故障公告，立即止损不走误判早退分支
      const postVisionIncidentReply = maybeIncidentDirectReply(vision);
      if (postVisionIncidentReply) return postVisionIncidentReply;
    }

    const postVisionRes = await runPostVisionDomainFastPaths(domainCtx, clarify, { vision, unavailable, checkingEdit });
    vision = postVisionRes.vision;
    const visual = postVisionRes.visual;
    if (postVisionRes.decision) return postVisionRes.decision;

    // 阶段 5：业务早退适配层与工作流规划
    const fastPathRes = await runDomainFastPaths(domainCtx, clarify, {
      vision,
      visual,
      visualFollowUpQuery,
      confirmedRemoval: preGateRes.confirmedRemoval,
    });
    if (fastPathRes.decision) return fastPathRes.decision;
    const fastState = fastPathRes.state!;

    // 阶段 6：混合检索、只读查表、evidenceAgent、目录路由与 FAQ 直出
    const retrievalRes = await runHybridRetrievalStage(domainCtx, clarify, {
      uid,
      vision,
      visualFollowUpQuery,
      brief,
      hasProgressPatch: Boolean(telemetry?.progressPatch),
      fastState,
      onBusinessRanked: this.deps.onBusinessRanked,
      onMatchedWorkflows: (specs, ex) => {
        matchedWorkflowSpecs = specs;
        matchedWorkflowEx = ex;
      },
    });
    if (retrievalRes.decision) return retrievalRes.decision;
    const stage = retrievalRes.stage!;

    // 阶段 7：组装 RAG 上下文、LLM 生成、后置核验与同主题配图
    const { knowledgeContext, draft, evidenceDraft } = await buildRagContextAndDraft(domainCtx, {
      vision,
      visualFollowUpQuery,
      effectiveVisionSummary: stage.effectiveVisionSummary,
      hits: stage.hits,
      sources: stage.sources,
      selectedEvidence: stage.selectedEvidence,
      exactAnswers: stage.exactAnswers,
      fieldGuide: stage.fieldGuide,
      ruleIds: stage.ruleIds,
      constraints: stage.constraints,
      businessIds: stage.businessIds,
      matchedWorkflowSpecs: stage.matchedWorkflowSpecs,
      matchedWorkflowEx: stage.matchedWorkflowEx,
      complex: stage.complex,
      queriesSize: stage.queriesSize,
      task: stage.task,
      routingText: fastState.routingText,
      searchQuery: stage.searchQuery,
      guided: fastState.guided,
      continuation: fastState.continuation,
      scoped: fastState.scoped,
      workflow: fastState.workflow,
      confirmedScene: fastState.confirmedScene,
      phraseMatched: fastState.phraseMatched,
      quantityCorrection: fastState.quantityCorrection,
      stockFollowUp: fastState.stockFollowUp,
      short: fastState.short,
      onCaseIncluded: this.deps.onCaseIncluded,
    });

    const genRes = await generateAndVerifyReply(domainCtx, clarify, {
      uid,
      vision,
      cachedRecentImages,
      knowledgeContext,
      draft,
      hits: stage.hits,
      sources: stage.sources,
      constraints: stage.constraints,
      reviewIds: stage.reviewIds,
      workflowRulesCount: fastState.workflow.rules.length,
      reject: stage.reject,
    });
    if (genRes.decision) return genRes.decision;

    const media = attachReplyMedia({
      inputUserText: input.userText,
      routingText: fastState.routingText,
      userText,
      replyText: genRes.replyText!,
      draft,
      hits: stage.hits,
      supportingIndex: genRes.supportingIndex!,
      hasVision: Boolean(vision),
      complex: stage.complex,
      workflowRulesCount: fastState.workflow.rules.length,
      maxReplyImages: config.kb.maxReplyImages,
      inlineVerified: genRes.inlineVerifiedSource !== undefined,
      hasVerifyReply: Boolean(replyGenerator.verifyReply),
      isLlmMode: config.ai.mode === 'llm',
      isFollowUpTurn,
      recentSentUrls,
      rankedBusiness: stage.rankedBusiness,
      approved: stage.approved,
      fieldGuide: stage.fieldGuide,
      editGuide: stage.editGuide,
      appendOfficialGuide: stage.appendOfficialGuide,
    });

    if (!input.deferState) store.resetClarificationCount?.(sessionId);

    return {
      action: 'reply',
      replyText: media.finalReplyText,
      guideScope: media.guideScope,
      workflowIds: draft === evidenceDraft && draft && stage.topHit?.item.id === 'rule:R02' ? ['可售库存占用'] : stage.ruleIds,
      replyImages: media.replyImages,
      source: vision ? 'vision_rag_llm' : knowledgeContext ? 'kb_rag_llm' : 'llm_general',
      hits: stage.hits,
      vision,
    };
  }

  recordExchange(
    sessionId: string,
    userText: string,
    assistantText: string,
    screenshotUrls?: string[],
    hadImage = Boolean(screenshotUrls?.length),
    vision?: VisionAnalysis,
    meta?: {
      workflowIds?: string[];
      clarification?: boolean;
      pendingTopics?: PendingTopic[];
      askedSlot?: string;
      progressPatch?: TaskProgressPatch;
      collectHandoffId?: string;
      speaker?: string;
      recentImages?: string[];
    },
  ): void {
    commitExchangeToStore({
      store: this.deps.store,
      maxHistoryMessages: this.deps.config.session.maxHistoryMessages,
      maxClarificationRounds: MAX_CLARIFICATION_ROUNDS,
      collectFlows: this.getCollectHandoffFlows(),
      pendingImages: this.pendingImages,
      sessionId,
      userText,
      assistantText,
      screenshotUrls,
      hadImage,
      vision,
      meta,
    });
  }

  private async handlePendingTopics(
    input: DecideInput,
    pendingList: PendingTopic[],
    handoff: HandoffFn,
  ): Promise<OrchestratorDecision | undefined> {
    const { store } = this.deps;
    const { sessionId, images } = input;
    const selection = selectTopic(pendingList, input.userText);
    if (selection.kind === 'ambiguous' && !images?.length && !input.expectedImages) {
      const options = pendingList.map((t, i) => i + 1 + '、' + primaryDomainLabel(t.query)).join('，');
      return {
        action: 'reply',
        source: 'clarify',
        hits: [],
        pendingTopics: pendingList,
        replyText: '老师您好，您想继续看哪一项呢？' + options + '。告诉我序号或具体问题就可以。',
      };
    }
    const index = selection.kind === 'selected' ? selection.index : -1;
    const topics =
      selection.kind === 'selected' && selection.completed !== undefined
        ? pendingList.map((t, i): PendingTopic => (i === selection.completed ? { ...t, status: 'resolved', active: false } : t))
        : pendingList;
    const topic = topics[index];
    const detail = selection.kind === 'selected' ? selection.detail : input.userText;
    if (topic && !images?.length && !input.expectedImages && /^(?:已|已经)?(?:好了|解决了|解决|可以用了)[！!。 ]*$/.test(detail)) {
      const remaining = topics.map((t, i) => ({ t, i })).filter(({ t, i }) => i !== index && t.status !== 'resolved');
      if (!remaining.length) {
        if (!input.deferState) store.clearTask(sessionId);
        return { action: 'silent', resolved: true, reason: '客户已确认各项问题解决' };
      }
      const options = remaining.map(({ t, i }) => i + 1 + '、' + primaryDomainLabel(t.query)).join('，');
      return {
        action: 'reply',
        source: 'clarify',
        hits: [],
        replyText: '好的，第' + (index + 1) + '项已解决。' + options + '，还需要继续帮您看吗？',
        pendingTopics: topics.map((t, i) => ({ ...t, active: false, status: i === index ? 'resolved' : t.status })),
      };
    }
    if (topic?.status === 'handoff') {
      return handoff('客户继续跟进待人工核实问题：' + primaryDomainLabel(topic.query) + '，' + topic.query.slice(0, 100));
    }
    const childStore = new InMemorySessionStore();
    const child = new ReplyOrchestrator({ ...this.deps, store: childStore });
    const repeat = topic && !detail && !images?.length && !input.expectedImages;
    if (topic && !repeat) {
      child.recordExchange(sessionId, topic.query, topic.reply ?? '', undefined, false, undefined, {
        workflowIds: topic.workflowId ? [topic.workflowId] : undefined,
      });
      for (const item of topic.recent ?? []) {
        child.recordExchange(sessionId, item.question, item.answer, undefined, Boolean(item.vision), item.vision);
      }
      if (topic.status === 'clarifying') childStore.incrementClarificationCount(sessionId);
    }
    const result = await child.decide({ ...input, userText: repeat ? topic.query : detail, subCall: true, deferState: true });
    if (result.action === 'handoff' && !input.deferState) store.setHumanTakeover(sessionId, true);
    if (result.action !== 'reply') return result;
    if (!input.deferState) {
      store.resetClarificationCount?.(sessionId);
      if (result.source === 'clarify') store.incrementClarificationCount?.(sessionId);
    }
    if (!topic) return result;
    const next = topics.map((item, i): PendingTopic =>
      i !== index
        ? { ...item, active: false }
        : {
            ...item,
            active: true,
            status: result.source === 'clarify' ? 'clarifying' : 'answered',
            workflowId: result.workflowIds?.[0] ?? item.workflowId,
            recent: [...(item.recent ?? []), { question: repeat ? topic.query : detail, answer: result.replyText, vision: result.vision }].slice(-3),
          },
    );
    return { ...result, pendingTopics: next };
  }

  private async decideMultiQuestions(params: {
    sessionId: string;
    uid: string;
    originalUserText: string;
    subQuestions: string[];
    history: ChatMessage[];
    speaker?: string;
    recentSentUrls: string[];
    isFollowUpTurn: boolean;
    deferState: boolean;
    handoff: HandoffFn;
  }): Promise<OrchestratorDecision> {
    const { sessionId, uid, originalUserText, subQuestions, history, speaker, recentSentUrls, isFollowUpTurn, deferState, handoff } = params;
    for (const subQ of subQuestions) {
      const subGuard = evaluateMessageGuard(subQ);
      if (subGuard.shouldHandoff) return handoff(subGuard.reason ?? '命中转人工规则');
    }

    const subResults: Array<{ subQ: string; label: string; decision: OrchestratorDecision }> = [];
    for (let i = 0; i < subQuestions.length; i += 1) {
      const subQ = subQuestions[i];
      const subBot = new ReplyOrchestrator({ ...this.deps, store: new InMemorySessionStore() });
      const decision = await subBot.decide({ sessionId: `${sessionId}#sub${i + 1}`, uid, userText: subQ, deferState: true, subCall: true });
      subResults.push({ subQ, label: primaryDomainLabel(subQ), decision });
    }

    return composeMultiQuestionReply({
      config: this.deps.config,
      store: this.deps.store,
      replyGenerator: this.deps.replyGenerator,
      sessionId,
      originalUserText,
      subResults,
      history,
      speaker,
      recentSentUrls,
      isFollowUpTurn,
      deferState,
      handoff,
    });
  }
}
