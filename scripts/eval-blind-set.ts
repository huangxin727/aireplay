import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config/env.js';
import { initializePlaybooks } from '../src/domain/sopPlaybooks.js';
import { loadKnowledgeDirectory } from '../src/kb/loader.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { loadLocalLookupTools, type ReadOnlyLookupTool } from '../src/ai/readOnlyTools.js';
import { AiReplyGenerator, type CatalogRouteInput, type ReplyGenerator } from '../src/ai/llm.js';
import { ReplyOrchestrator, type HandoffTicket } from '../src/ai/orchestrator.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';

interface BlindSample {
  id: string;
  stratum: string;
  sessionHash?: string;
  sourceFile?: string;
  query: string;
  imageCount?: number;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  staffReference?: string;
}

interface BlindEvalFile {
  version?: number;
  seed?: string;
  totalSamples?: number;
  samples: BlindSample[];
}

interface SampleEvalResult {
  id: string;
  stratum: string;
  query: string;
  hadImageInOriginal: boolean;
  historyTurns: number;
  action: 'reply' | 'handoff' | 'silent';
  outcome: 'answer' | 'clarify' | 'handoff' | 'silent';
  source?: string;
  hitSources: string[];
  catalogRoutedIds: string[];
  lookupTriggered: boolean;
  lookupSources: string[];
  latencyMs: number;
  replyText: string;
  handoffReason?: string;
  silentHandoff?: boolean;
  handoffTicket?: HandoffTicket;
  staffReference?: string;
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
  await fs.rename(tmp, file);
}

/** 均匀按分层轮询抽样（如 5 类各取 2 条凑齐 10 条） */
function selectStratified(samples: BlindSample[], limit: number): BlindSample[] {
  const byStratum = new Map<string, BlindSample[]>();
  for (const s of samples) {
    const key = s.stratum || 'unknown';
    const arr = byStratum.get(key) ?? [];
    arr.push(s);
    byStratum.set(key, arr);
  }
  const strata = [...byStratum.keys()];
  const picked: BlindSample[] = [];
  let round = 0;
  while (picked.length < limit) {
    let added = false;
    for (const key of strata) {
      const list = byStratum.get(key)!;
      if (round < list.length) {
        picked.push(list[round]);
        added = true;
        if (picked.length >= limit) break;
      }
    }
    if (!added) break;
    round += 1;
  }
  return picked;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      in: { type: 'string', default: './drafts/blind-eval-100.json' },
      out: { type: 'string', default: './drafts/blind-eval-smoke-report.json' },
      limit: { type: 'string', default: '10' },
      concurrency: { type: 'string', default: '2' },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const inPath = path.resolve(process.cwd(), values.in!);
  const outPath = path.resolve(process.cwd(), values.out!);
  const limit = Math.max(1, Number.parseInt(values.limit!, 10) || 10);
  const concurrency = Math.max(1, Math.min(6, Number.parseInt(values.concurrency!, 10) || 2));
  const dryRun = Boolean(values['dry-run']);

  const rawFile = JSON.parse(await fs.readFile(inPath, 'utf8')) as BlindEvalFile;
  const selected = selectStratified(rawFile.samples ?? [], limit);

  const config = loadConfig();
  console.log(
    `[eval-blind-set] 样本=${selected.length}/${rawFile.samples?.length ?? 0} | LLM=${config.ai.model} | Router=${config.ai.routerModel} | inlineVerify=${config.ai.inlineVerify} | catalogRouting=${config.kb.catalogRoutingEnabled} | minScore=${config.kb.minScore} | topK=${config.kb.topK}`,
  );

  if (dryRun) {
    for (const s of selected) {
      console.log(`- [${s.id} | ${s.stratum}${s.imageCount ? ` | 图${s.imageCount}` : ''}] ${s.query}`);
    }
    return;
  }

  const kbDir = path.resolve(process.cwd(), config.kb.dir);
  await initializePlaybooks(config.kb.dir);
  const kbItems = await loadKnowledgeDirectory(kbDir);
  const kbRetriever = new KnowledgeBaseRetriever(kbItems);
  const baseLookupTools = await loadLocalLookupTools(kbDir);
  const baseGenerator = new AiReplyGenerator(config.ai);

  console.log(
    `[eval-blind-set] 知识库已加载: ${kbRetriever.size} 条 | 只读查表工具: ${baseLookupTools.length} 个 (${baseLookupTools.map((t) => t.id).join(', ') || '无'})`,
  );

  const results: SampleEvalResult[] = new Array(selected.length);
  let nextIdx = 0;

  const runOne = async (sample: BlindSample, idx: number): Promise<void> => {
    const store = new InMemorySessionStore();
    const sessionId = `blind-${sample.id}`;
    const routedIdsCollector: string[] = [];
    const lookupSourcesCollector: string[] = [];

    const instrumentedTools: ReadOnlyLookupTool[] = baseLookupTools.map((tool) => ({
      ...tool,
      async lookup(input) {
        const res = await tool.lookup(input);
        if (res) lookupSourcesCollector.push(`${res.source || tool.id}:${res.title}`);
        return res;
      },
    }));

    const instrumentedGenerator: ReplyGenerator = {
      generateReply: (input) => baseGenerator.generateReply(input),
      generateVerifiedReply: (input) => baseGenerator.generateVerifiedReply(input),
      verifyReply: (input) => baseGenerator.verifyReply(input),
      planSearch: (input) => baseGenerator.planSearch(input),
      rewriteQuery: (input) => baseGenerator.rewriteQuery(input),
      generateClarification: (input) => baseGenerator.generateClarification(input),
      async routeKnowledgeCatalog(input: CatalogRouteInput) {
        const ids = await baseGenerator.routeKnowledgeCatalog(input);
        routedIdsCollector.push(...ids);
        return ids;
      },
    };

    const orchestrator = new ReplyOrchestrator({
      config,
      store,
      replyGenerator: instrumentedGenerator,
      kbRetriever,
      lookupTools: instrumentedTools,
    });

    // 若为多轮样本，先将历史轮次写入隔离会话（保留真实上下文与追问识别）
    const hist = sample.history ?? [];
    for (let i = 0; i < hist.length; i += 1) {
      const curr = hist[i];
      const next = hist[i + 1];
      if (curr.role === 'user' && next?.role === 'assistant') {
        const isClarify = /[？?]|请问|方便|麻烦.*确认|是.*还是/.test(next.content);
        orchestrator.recordExchange(sessionId, curr.content, next.content, undefined, false, undefined, {
          clarification: isClarify,
        });
        i += 1;
      } else {
        store.appendHistory(
          sessionId,
          { role: curr.role, content: curr.content, timestamp: Date.now() - (hist.length - i) * 30_000 },
          config.session.maxHistoryMessages,
        );
      }
    }

    const start = Date.now();
    const decision = await orchestrator.decide({
      sessionId,
      uid: `u-${sample.id}`,
      userText: sample.query,
    });
    const latencyMs = Date.now() - start;

    const outcome: SampleEvalResult['outcome'] =
      decision.action === 'silent'
        ? 'silent'
        : decision.action === 'handoff'
          ? 'handoff'
          : decision.source === 'clarify'
            ? 'clarify'
            : 'answer';

    const hitSources =
      decision.action === 'silent'
        ? []
        : decision.hits.map((h) => `${h.item.source}${h.item.question ? ` (${h.item.question.slice(0, 36)})` : ''} [${h.score}]`);

    const row: SampleEvalResult = {
      id: sample.id,
      stratum: sample.stratum,
      query: sample.query,
      hadImageInOriginal: (sample.imageCount ?? 0) > 0,
      historyTurns: hist.length,
      action: decision.action,
      outcome,
      source: decision.action === 'reply' ? decision.source : undefined,
      hitSources,
      catalogRoutedIds: [...new Set(routedIdsCollector)],
      lookupTriggered: lookupSourcesCollector.length > 0,
      lookupSources: [...new Set(lookupSourcesCollector)],
      latencyMs,
      replyText: decision.action === 'silent' ? '' : decision.replyText,
      handoffReason: decision.action === 'handoff' ? decision.reason : undefined,
      silentHandoff: decision.action === 'handoff' ? decision.silentHandoff : undefined,
      handoffTicket: decision.action === 'handoff' ? decision.handoffTicket : undefined,
      staffReference: sample.staffReference,
    };

    results[idx] = row;
    console.log(
      `  [${idx + 1}/${selected.length}] ${sample.id}(${sample.stratum}) -> ${outcome}${row.source ? `/${row.source}` : ''} | ${latencyMs}ms | route=${row.catalogRoutedIds.length} | lookup=${row.lookupTriggered ? 'Y' : 'N'} | Q="${sample.query.slice(0, 32)}"`,
    );
  };

  const worker = async () => {
    while (true) {
      const idx = nextIdx;
      if (idx >= selected.length) return;
      nextIdx += 1;
      await runOne(selected[idx], idx);
    }
  };

  const startedAt = Date.now();
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
  const totalMs = Date.now() - startedAt;

  const outcomeCounts: Record<string, number> = { answer: 0, clarify: 0, handoff: 0, silent: 0 };
  const byStratum: Record<string, Record<string, number>> = {};
  let catalogHitCount = 0;
  let lookupHitCount = 0;
  let sumLatency = 0;

  for (const r of results) {
    outcomeCounts[r.outcome] = (outcomeCounts[r.outcome] ?? 0) + 1;
    byStratum[r.stratum] ??= { answer: 0, clarify: 0, handoff: 0, silent: 0 };
    byStratum[r.stratum][r.outcome] = (byStratum[r.stratum][r.outcome] ?? 0) + 1;
    if (r.catalogRoutedIds.length > 0) catalogHitCount += 1;
    if (r.lookupTriggered) lookupHitCount += 1;
    sumLatency += r.latencyMs;
  }

  const report = {
    generatedAt: new Date().toISOString(),
    inputFile: inPath,
    config: {
      model: config.ai.model,
      routerModel: config.ai.routerModel,
      verifyModel: config.ai.verifyModel,
      inlineVerify: config.ai.inlineVerify,
      catalogRoutingEnabled: config.kb.catalogRoutingEnabled,
      minScore: config.kb.minScore,
      topK: config.kb.topK,
      kbSize: kbRetriever.size,
      lookupTools: baseLookupTools.map((t) => t.id),
    },
    summary: {
      total: results.length,
      outcomeCounts,
      catalogHitCount,
      lookupHitCount,
      avgLatencyMs: results.length ? Math.round(sumLatency / results.length) : 0,
      wallTimeMs: totalMs,
      byStratum,
    },
    results,
  };

  await atomicWrite(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`\n[eval-blind-set] 完成！总耗时 ${(totalMs / 1000).toFixed(1)}s | 均耗时 ${report.summary.avgLatencyMs}ms`);
  console.log(
    `[eval-blind-set] 分布: answer=${outcomeCounts.answer}, clarify=${outcomeCounts.clarify}, handoff=${outcomeCounts.handoff}, silent=${outcomeCounts.silent} | 目录路由命中=${catalogHitCount}/${results.length} | 只读查表命中=${lookupHitCount}/${results.length}`,
  );
  console.log(`[eval-blind-set] 报告已写入: ${outPath}`);
}

main().catch((err) => {
  console.error('[eval-blind-set] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
