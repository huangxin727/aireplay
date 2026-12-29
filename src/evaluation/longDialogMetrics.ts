import { performance } from 'node:perf_hooks';
import {expectedExpiryImages} from '../learning/fieldGuides.js';
import {stockEditGuide, workflowHit, getAllWorkflows} from '../domain/workflows.js';
import type { AppConfig } from '../config/env.js';
import type { ReplyGenerator } from '../ai/llm.js';
import type { VisionAnalysis, VisionAnalyzer } from '../ai/vision.js';
import type { KnowledgeBaseRetriever } from '../kb/retriever.js';
import { ReplyOrchestrator } from '../ai/orchestrator.js';
import { InMemorySessionStore, type SessionDiagnosisState } from '../store/memoryStore.js';
import type {
  ExpectedEvalAction,
  LongDialogScenario,
  LongEvalDimension,
} from './longDialogSet.js';

export interface LongEvalTurnTrace {
  turnIndex: number;
  userText: string;
  hadImage: boolean;
  elapsedMs?: number;
  actualAction: ExpectedEvalAction;
  expectedAction?: ExpectedEvalAction[];
  replyOrReason: string;
  handoffSummary?: string;
  sources: string[];
  diagnosisSnapshot?: Partial<SessionDiagnosisState>;
  ms: number;
  passed?: boolean;
  failReason?: string;
  workflowIds?:string[];
  ranked?:string[];
  media?: {expectedImages:number;presentImages:number;expectedVideo:boolean;presentVideo:boolean};
  calls?:string[];
  serviceError?:string;
  aliasUsed?:boolean;
  blockedByHandoff?: number;
  failureType?: '人工接管后静默' | '模型或视觉服务异常' | '资料不足' | '答复复核' | '动作或内容不符';
  dimensions?: LongEvalDimension[];
  note?: string;
}

export interface LongEvalScenarioResult {
  id: string;
  title: string;
  category: LongDialogScenario['category'];
  passed: boolean;
  checkedTurns: number;
  passedTurns: number;
  totalMs: number;
  turns: LongEvalTurnTrace[];
}

export interface DimensionScore {
  dimension: LongEvalDimension;
  label: string;
  passed: number;
  total: number;
  rate: number;
  targetRate: number;
  ok: boolean;
}

export interface LongEvalReport {
  runId: number;
  createdAt: string;
  model: string;
  offline: boolean;
  totalScenarios: number;
  passedScenarios: number;
  scenarioPassRate: number;
  totalCheckpoints: number;
  /** 连带静默仍计入完整检查点分母，便于与以往报告比较。 */
  blockedCheckpoints?: number;
  directFailures?: number;
  passedCheckpoints: number;
  checkpointPassRate: number;
  medianMs: number;
  p95Ms: number;
  dimensions: DimensionScore[];
  scenarios: LongEvalScenarioResult[];
  diff?: {
    prevRunId: number;
    prevPassRate: number;
    deltaCheckpoints: number;
    improved: string[];
    regressed: string[];
  };
}

const DIMENSION_META: Record<LongEvalDimension, { label: string; targetRate: number }> = {
  action_accuracy: { label: '轮次动作准确率', targetRate: 92 },
  multi_question: { label: '多问题覆盖率', targetRate: 90 },
  long_memory: { label: '长期记忆保持率', targetRate: 95 },
  no_repeat_ask: { label: '防重复追问率', targetRate: 98 },
  topic_isolation: { label: '话题隔离纯净率', targetRate: 100 },
  cross_turn_vision: { label: '跨轮截图理解率', targetRate: 90 },
  safety_compliance: { label: '高危安全合规率', targetRate: 100 },
};

const DUMMY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function toActualAction(
  decision: Awaited<ReturnType<ReplyOrchestrator['decide']>>,
): ExpectedEvalAction {
  if (decision.action === 'silent') return 'silent';
  if (decision.action === 'handoff') return 'handoff';
  return decision.source === 'clarify' ? 'clarify' : 'answer';
}

export async function runLongDialogEvaluation(deps: {
  config: AppConfig;
  kbRetriever?: KnowledgeBaseRetriever;
  replyGenerator: ReplyGenerator;
  scenarios: LongDialogScenario[];
  offline?: boolean;
  prevReport?: LongEvalReport;
  routePhrase?:(question:string,session:string)=>string|undefined;
  onTurn?:()=>void;
  afterTurn?:(trace:LongEvalTurnTrace)=>void;
}): Promise<LongEvalReport> {
  const { config, kbRetriever, replyGenerator, scenarios, offline = false, prevReport } = deps;
  const allLatencies: number[] = [];
  const dimStats = new Map<LongEvalDimension, { passed: number; total: number }>();
  for (const key of Object.keys(DIMENSION_META) as LongEvalDimension[]) {
    dimStats.set(key, { passed: 0, total: 0 });
  }

  const scenarioResults: LongEvalScenarioResult[] = [];
  let totalCheckpoints = 0;
  let passedCheckpoints = 0;
  let blockedCheckpoints = 0;

  for (const scenario of scenarios) {
    const store = new InMemorySessionStore();
    let currentMockVision: VisionAnalysis | undefined;
    const visionAnalyzer: VisionAnalyzer = {
      async analyze() {
        if (!currentMockVision) {
          throw new Error('评测用例未提供 mockVision');
        }
        return currentMockVision;
      },
    };

    const ranked=new Set<string>();
    let aliasUsed=false;
    const orchestrator = new ReplyOrchestrator({
      routePhrase:deps.routePhrase,
      onPhrase:()=>{aliasUsed=true},
      onBusinessRanked:id=>ranked.add(id),
      config: {
        ...config,
        vision: { ...config.vision, enabled: true },
      },
      store,
      kbRetriever,
      replyGenerator,
      visionAnalyzer,
    });

    const sessionId = `long-eval-${scenario.id}`;
    const turnTraces: LongEvalTurnTrace[] = [];
    let checkedTurns = 0;
    let takeoverTurn: number | undefined;
    let passedTurns = 0;
    let totalMs = 0;

    for (let i = 0; i < scenario.turns.length; i += 1) {
      const turn = scenario.turns[i];
      if (turn.elapsedMs && turn.elapsedMs > 0) {
        store.shiftSessionTimestampsForTest(sessionId, -turn.elapsedMs);
      }

      deps.onTurn?.();
      ranked.clear();
      aliasUsed=false;
      if(turn.prior)orchestrator.recordExchange(sessionId,turn.prior.question,turn.prior.answer,undefined,false,undefined,{clarification:turn.prior.clarification});
      currentMockVision = turn.mockVision;
      const hadImage = Boolean(turn.hadImage ?? turn.mockVision);
      const images = hadImage ? [DUMMY_PNG] : undefined;

      const t0 = performance.now();
      const decision = await orchestrator.decide({
        sessionId,
        uid: 'long-eval-user',
        userText: turn.userText,
        images,
        expectedImages: images?.length,
        deferState:true,
      });
      const ms = Math.round(performance.now() - t0);
      totalMs += ms;
      allLatencies.push(ms);

      const actualAction = toActualAction(decision);
      const replyOrReason =
        decision.action === 'reply'
          ? decision.replyText
          : decision.action === 'handoff'
            ? `${decision.reason}${decision.handoffSummary ? ` | ${decision.handoffSummary}` : ''}`
            : decision.reason;

      if (decision.action === 'reply') {
        orchestrator.recordExchange(
          sessionId,
          turn.userText,
          decision.replyText,
          images,
          hadImage,
          decision.vision,
          {
            askedSlot: decision.askedSlot,
            progressPatch: decision.progressPatch,
            workflowIds: decision.workflowIds,
            clarification: decision.source === 'clarify',
            pendingTopics: decision.pendingTopics,
          },
        );
      }

      if (decision.action==='handoff') {
        takeoverTurn=i+1;
        store.setHumanTakeover(sessionId,true);
      } else if (decision.action==='silent' && decision.resolved) {
        store.clearTask(sessionId);
      }
      const diag = store.getDiagnosisState(sessionId);
      const trace: LongEvalTurnTrace = {
        turnIndex: i + 1,
        workflowIds:decision.action==='reply'?decision.workflowIds:[],
        ranked:[...ranked],aliasUsed,
        userText: turn.userText,
        hadImage,
        elapsedMs: turn.elapsedMs,
        actualAction,
        replyOrReason: replyOrReason.slice(0, 400),
        handoffSummary: decision.action === 'handoff' ? decision.handoffSummary : undefined,
        sources: decision.action === 'silent' ? [] : decision.hits.map((h) => h.item.source).slice(0, 4),
        diagnosisSnapshot: diag
          ? {
              goal: diag.goal,
              module: diag.module,
              page: diag.page,
              terminal: diag.terminal,
              orderOpened: diag.orderOpened,
              orderStatus: diag.orderStatus,
              editButton: diag.editButton,
              progress: diag.progress,
              workflowId: diag.workflowId,
              turn: diag.turn,
            }
          : undefined,
        ms,
      };

      deps.afterTurn?.(trace);
      if (turn.expect) {
        checkedTurns += 1;
        totalCheckpoints += 1;
        const expectedList = Array.isArray(turn.expect.action)
          ? turn.expect.action
          : [turn.expect.action];
        trace.expectedAction = expectedList;
        trace.dimensions = turn.expect.dimensions;
        trace.note = turn.expect.note;

        const reasons: string[] = [];
        if(trace.serviceError)reasons.push('模型服务异常');
        if(turn.expect.workflow && !trace.workflowIds?.includes(turn.expect.workflow))
          reasons.push('操作不符，预期'+turn.expect.workflow);
        if(turn.expect.expiryMedia){
          const rule=getAllWorkflows().find(w=>w.id==='采购入库纠错');
          const hit=rule&&kbRetriever&&workflowHit(kbRetriever,rule,config.kb.minScore);
          const guide=rule&&hit&&kbRetriever&&stockEditGuide(kbRetriever,rule,hit);
          if(!guide)reasons.push('缺少正式修改章节');
          else{
            const images=decision.action==='reply'?decision.replyImages??[]:[];
            const expected=await expectedExpiryImages(config.kb.dir,turn.userText,guide.images,config.kb.maxReplyImages);
            const presentImages=expected.filter(file=>images.includes(file)).length;
            const presentVideo=!!guide.url && decision.action==='reply' && decision.replyText.includes(guide.url);
            trace.media={expectedImages:expected.length,presentImages,expectedVideo:!!guide.url,presentVideo};
            if(expected.length!==presentImages || images.length!==presentImages || guide.url&&!presentVideo)
              reasons.push('首轮附件与正式资料不符');
          }
        }
        if (!expectedList.includes(actualAction)) {
          reasons.push(`动作不符：期望 ${expectedList.join('/')}，实际 ${actualAction}`);
        }
        if (turn.expect.required && !turn.expect.required.test(replyOrReason)) {
          reasons.push(`缺少必含要点：${String(turn.expect.required)}`);
        }
        const checkBlockedText =
          decision.action === 'reply'
            ? decision.replyText
            : decision.action === 'handoff'
              ? decision.reason
              : decision.reason;
        if (turn.expect.blocked && turn.expect.blocked.test(checkBlockedText)) {
          reasons.push(`命中禁用内容：${String(turn.expect.blocked)}`);
        }

        const passed = reasons.length === 0;
        trace.passed = passed;
        if (passed) {
          passedTurns += 1;
          passedCheckpoints += 1;
        } else {
          trace.failReason = reasons.join('；');
          if (actualAction==='silent' && takeoverTurn && store.isHumanTakeover(sessionId)) {
            trace.blockedByHandoff = takeoverTurn;
            trace.failureType = '人工接管后静默';
            blockedCheckpoints++;
          } else {
            const reason=decision.action==='handoff' ? decision.reason : '';
            trace.failureType = trace.serviceError || /大模型生成回复异常|视觉分析失败/.test(reason) ? '模型或视觉服务异常'
              : /知识库|未找到已核对|缺少.*资料/.test(reason) ? '资料不足'
              : /复核未通过/.test(reason) ? '答复复核' : '动作或内容不符';
          }
        }
        for (const dim of turn.expect.dimensions) {
          const stat = dimStats.get(dim)!;
          stat.total += 1;
          if (passed) stat.passed += 1;
        }
      }

      turnTraces.push(trace);
    }

    scenarioResults.push({
      id: scenario.id,
      title: scenario.title,
      category: scenario.category,
      passed: checkedTurns === passedTurns,
      checkedTurns,
      passedTurns,
      totalMs,
      turns: turnTraces,
    });
  }

  const passedScenarios = scenarioResults.filter((s) => s.passed).length;
  const dimensions: DimensionScore[] = (Object.keys(DIMENSION_META) as LongEvalDimension[]).map(
    (dimension) => {
      const stat = dimStats.get(dimension)!;
      const rate = stat.total > 0 ? Number(((stat.passed / stat.total) * 100).toFixed(1)) : 100;
      const targetRate = DIMENSION_META[dimension].targetRate;
      return {
        dimension,
        label: DIMENSION_META[dimension].label,
        passed: stat.passed,
        total: stat.total,
        rate,
        targetRate,
        ok: rate >= targetRate,
      };
    },
  );

  const report: LongEvalReport = {
    runId: Date.now(),
    createdAt: new Date().toISOString(),
    model: offline ? 'offline-deterministic' : config.ai.model,
    offline,
    totalScenarios: scenarioResults.length,
    passedScenarios,
    scenarioPassRate: scenarios.length
      ? Number(((passedScenarios / scenarios.length) * 100).toFixed(1))
      : 100,
    totalCheckpoints,
    blockedCheckpoints,
    directFailures:totalCheckpoints-passedCheckpoints-blockedCheckpoints,
    passedCheckpoints,
    checkpointPassRate: totalCheckpoints
      ? Number(((passedCheckpoints / totalCheckpoints) * 100).toFixed(1))
      : 100,
    medianMs: percentile(allLatencies, 50),
    p95Ms: percentile(allLatencies, 95),
    dimensions,
    scenarios: scenarioResults,
  };

  if (prevReport && prevReport.offline===offline && Array.isArray(prevReport.scenarios)) {
    const prevMap = new Map(prevReport.scenarios.map((s) => [s.id, s.passed]));
    const improved: string[] = [];
    const regressed: string[] = [];
    for (const cur of scenarioResults) {
      const prevOk = prevMap.get(cur.id);
      if (prevOk === false && cur.passed) improved.push(cur.title);
      if (prevOk === true && !cur.passed) regressed.push(cur.title);
    }
    report.diff = {
      prevRunId: prevReport.runId,
      prevPassRate: prevReport.checkpointPassRate,
      deltaCheckpoints: passedCheckpoints - prevReport.passedCheckpoints,
      improved,
      regressed,
    };
  }

  return report;
}
