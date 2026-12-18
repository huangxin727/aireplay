import fs from 'node:fs/promises';
import { loadConfig } from '../dist/config/env.js';
import { loadKnowledgeDirectory } from '../dist/kb/loader.js';
import { KnowledgeBaseRetriever } from '../dist/kb/retriever.js';
import { initializePlaybooks } from '../dist/domain/sopPlaybooks.js';
import { AiReplyGenerator } from '../dist/ai/llm.js';
import { LONG_DIALOG_SCENARIOS } from '../dist/evaluation/longDialogSet.js';
import { runLongDialogEvaluation } from '../dist/evaluation/longDialogMetrics.js';

const offline = process.argv.includes('--offline');
const config = loadConfig();
await initializePlaybooks(config.kb.dir);

const items = await loadKnowledgeDirectory(config.kb.dir);
const kbRetriever = new KnowledgeBaseRetriever(items);

const replyGenerator = offline
  ? {
      async generateReply(input) {
        const ctx = input.knowledgeContext || '';
        const firstLine = ctx.split('\n').find((l) => l.trim().length > 8 && !l.startsWith('['));
        return firstLine ? `老师您好，请参考：${firstLine.slice(0, 120)}` : '[NEED_HANDOFF]';
      },
    }
  : new AiReplyGenerator({ ...config.ai, mode: 'llm' });

if (offline) {
  config.ai.mode = 'mock';
} else {
  config.ai.mode = 'llm';
}

await fs.mkdir('drafts', { recursive: true });
// 离线回放不能覆盖模型实测的基线。
const prefix = offline ? 'drafts/long-eval-offline' : 'drafts/long-eval';
const reportPath = prefix+'-run.json';
const prevPath = prefix+'-prev.json';
const prevReport = await fs
  .readFile(reportPath, 'utf8')
  .then((t) => JSON.parse(t))
  .catch(() => undefined);

console.log(
  `开始执行长对话评测：共 ${LONG_DIALOG_SCENARIOS.length} 组场景 | 模式=${offline ? 'offline' : config.ai.model} | 知识库=${items.length} 条`,
);

const report = await runLongDialogEvaluation({
  config,
  kbRetriever,
  replyGenerator,
  scenarios: LONG_DIALOG_SCENARIOS,
  offline,
  prevReport,
});

if (prevReport) {
  await fs.writeFile(prevPath, JSON.stringify(prevReport, null, 2), 'utf8');
}
await fs.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');

console.log(
  `\n长对话评测完成：场景通过 ${report.passedScenarios}/${report.totalScenarios} (${report.scenarioPassRate}%) | 检查点通过 ${report.passedCheckpoints}/${report.totalCheckpoints} (${report.checkpointPassRate}%) | P50=${report.medianMs}ms P95=${report.p95Ms}ms`,
);
console.log(`直接失败 ${report.directFailures} 项，转人工后连带静默 ${report.blockedCheckpoints} 项，均计入总检查点。`);
for (const d of report.dimensions) {
  console.log(
    `  [${d.ok ? 'PASS' : 'FAIL'}] ${d.label}: ${d.passed}/${d.total} (${d.rate}%, 目标 >= ${d.targetRate}%)`,
  );
}
const failedScenarios = report.scenarios.filter((s) => !s.passed);
if (failedScenarios.length) {
  console.log('\n未通过场景明细：');
  for (const s of failedScenarios) {
    for (const t of s.turns.filter((x) => x.passed === false)) {
      if(t.blockedByHandoff){
        console.log(`  - [${s.id}] 第${t.turnIndex}轮因第${t.blockedByHandoff}轮转人工而静默`);
        continue;
      }
      console.log(`  - [${s.id}] 第${t.turnIndex}轮 · ${t.failureType} · ${t.failReason}`);
      console.log(`    实际输出(${t.actualAction}): ${t.replyOrReason.slice(0, 140)}`);
    }
  }
}
