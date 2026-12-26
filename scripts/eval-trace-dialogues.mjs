// 只在本地审阅图文并固定指纹后运行。全程隔离于客服收发和业务接口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stockEvidence } from '../src/ai/stockEvidence.ts';
import { stockSamples } from './stock-samples.mjs';
import { cleanText } from './stock-vision-samples.mjs';
import { loadConfig } from '../src/config/env.ts';
import { AiReplyGenerator, HANDOFF_MARKER, supportsMultimodalModel } from '../src/ai/llm.ts';
import { OpenAiVisionAnalyzer } from '../src/ai/vision.ts';
import { ReplyOrchestrator } from '../src/ai/orchestrator.ts';
import { loadLocalLookupTools } from '../src/ai/readOnlyTools.ts';
import { configurePhrases } from '../src/learning/phrases.ts';
import { loadCorrections } from '../src/kb/corrections.ts';
import { initializePlaybooks } from '../src/domain/sopPlaybooks.ts';
import { InMemorySessionStore } from '../src/store/memoryStore.ts';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.ts';
import { loadKnowledgeDirectory } from '../src/kb/loader.ts';

const root = process.cwd(),
  home = path.resolve('drafts', 'trace13');
const [, , flag, run, mode] = process.argv;
if (mode && mode !== '--priority-sold') throw Error('未知模式');
const prioritize = mode === '--priority-sold';
if (!['--inspect', '--cloud'].includes(flag) || !/^[a-z0-9_-]+$/i.test(run ?? ''))
  throw Error('指定 --inspect 或 --cloud 和运行名');
const config = loadConfig(),
  dir = path.resolve(config.kb.dir);
// 只取同一问题的客户续问。20、116 在换题前截断，80 在远程核查前停止。
const sizes = { 11: 3, 20: 4, 22: 2, 34: 3, 36: 2, 41: 1, 44: 2, 49: 2, 80: 3, 85: 1, 90: 1, 99: 4, 116: 5 };
const selections = [];
stockSamples((_id, turns, index) => {
  const n = selections.length;
  selections.push(sizes[n] ? turns.slice(index, index + sizes[n] * 2).filter((t) => t.who) : null);
});
const topics = Object.keys(sizes).map(Number);
const cases = topics.map((n) => {
  const selected = selections[n];
  if (selected?.length !== sizes[n]) throw Error('样本变化 ' + n);
  return {
    n,
    turns: selected.map((t, j) => {
      const pics = n === 80 && j === 1 ? [1, 2] : n === 80 && j === 2 ? [3] : [];
      if (t.pic !== Boolean(pics.length)) throw Error('需要再次检查附件');
      return { text: cleanText(t.text), pics };
    }),
  };
});
const pictures = [1, 2, 3].map((i) => fs.readFileSync(path.join(home, 'pic' + i + 'safe.jpg')));
const digest = createHash('sha256').update(JSON.stringify(cases));
for (const buf of pictures) digest.update(buf);
const hash = digest.digest('hex');
console.log({
  hash,
  model: config.ai.model,
  verify: config.ai.verifyModel,
  router: config.ai.routerModel,
  vision: config.vision.model,
  visionChat: supportsMultimodalModel(config.ai.model),
});
if (flag === '--inspect') {
  console.log(JSON.stringify(cases));
  process.exit(0);
}
if (hash !== '0d4f03d502ab8d1a9f04337b6e0230986618b7491575012ab64a65686f34a7d9')
  throw Error('必须先审核脱敏图文');
if (
  !config.kb.enabled ||
  config.ai.mode !== 'llm' ||
  !config.ai.apiKey ||
  !config.vision.enabled ||
  !config.vision.apiKey
)
  throw Error('需启用知识库、对话及视觉模型');
const out = path.join(home, run + '.jsonl');
fs.writeFileSync(out, '', { flag: 'wx' });
await initializePlaybooks(dir);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-trace-'));
let items;
try {
  process.chdir(tmp);
  items = await loadKnowledgeDirectory(dir);
} finally {
  process.chdir(root);
  fs.rmSync(tmp, { recursive: true, force: true });
}
const kb = new KnowledgeBaseRetriever(items);
await configurePhrases(config, kb, await loadCorrections(dir));
const lookupTools = await loadLocalLookupTools(dir);
let next = 0;
async function dialog({ n, turns }, arm) {
  let row;
  const id = arm + '-' + n;
  const gen = new AiReplyGenerator(config.ai, {
    signal: new AbortController().signal,
    start(stage) {
      row.stages.push(stage);
    },
    end(tokens) {
      row.tokens += tokens ?? 0;
    },
    error(e) {
      row.errors.push(String(e).slice(0, 30));
    },
  });
  const vision = new OpenAiVisionAnalyzer(config.vision);
  const bot = new ReplyOrchestrator({
    config,
    store: new InMemorySessionStore(),
    kbRetriever: kb,
    replyGenerator: gen,
    lookupTools,
    visionAnalyzer: {
      async analyze(input) {
        row.stages.push('视觉');
        const v = await vision.analyze(input);
        row.page = v.page;
        return v;
      },
    },
  });
  const history = [];
  for (const [j, q] of turns.entries()) {
    const start = Date.now();
    const images = q.pics.length
      ? q.pics.map((i) => 'data:image/jpeg;base64,' + pictures[i - 1].toString('base64'))
      : undefined;
    row = { arm, n, j, q: q.text, pics: q.pics, stages: [], errors: [], tokens: 0 };
    try {
      if (arm === 'service') {
        const d = await bot.decide({
          sessionId: id,
          uid: id,
          userText: q.text,
          images,
          expectedImages: images?.length,
          deferState: true,
        });
        Object.assign(row, {
          reply: d.replyText ?? '',
          action: d.action,
          source: d.source,
          reason: d.reason,
          feedback: d.feedbackKind,
          workflows: d.workflowIds,
        });
        if (d.action === 'reply')
          bot.recordExchange(id, q.text, d.replyText, undefined, !!images, d.vision, {
            workflowIds: d.workflowIds,
            clarification: d.source === 'clarify',
            askedSlot: d.askedSlot,
            pendingTopics: d.pendingTopics,
            collectHandoffId: d.collectHandoffId,
            recentImages: images,
          });
      } else {
        // 独立生成对照，不传另一路答案或任何人工回复。检索只用本题首句和当轮。
        const query = j ? turns[0].text + ' ' + q.text : q.text;
        let hits = kb.search(query, config.kb.topK, config.kb.minScore);
        if (prioritize) {
          const official = stockEvidence(kb, '已售追溯补采', config.kb.minScore);
          if (!official) throw Error('缺少已售补采资料');
          hits = [official, ...hits.filter((h) => h.item.id !== official.item.id)].slice(0, config.kb.topK);
        }
        row.titles = hits.map((h) => h.item.question);
        const context = hits
          .map(
            ({ item, score }, k) =>
              '[资料' + (k + 1) + ' | 来源:' + item.source + ' | 相关度:' + score + ']\n' + item.content,
          )
          .join('\n\n');
        const userText = q.text || '（客户只发了截图）';
        const answer = await gen.generateReply({
          sessionId: id,
          uid: id,
          userText,
          history,
          knowledgeContext: context,
          imageDataUrls: images,
        });
        row.reply = answer;
        row.action = answer.includes(HANDOFF_MARKER) ? 'handoff' : 'reply';
        history.push(
          { role: 'user', content: userText, timestamp: start },
          { role: 'assistant', content: answer, timestamp: Date.now() },
        );
      }
    } catch (e) {
      row.action = 'error';
      row.errors.push(e.status || e.name);
    }
    row.ms = Date.now() - start;
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    console.log(arm, n, j, row.action, row.source ?? '', row.stages.join('/'), row.errors);
    if (row.action === 'handoff' || row.action === 'error' || row.feedback === 'explicit_confirmed') break;
  }
}
// 仅对明确已售出或已出库的四组问题做知识检索对照。
const tasks = prioritize
  ? cases.filter((s) => [11, 20, 34, 49].includes(s.n)).map((s) => [s, 'model'])
  : cases.flatMap((s) => ['service', 'model'].map((arm) => [s, arm]));
async function worker() {
  while (next < tasks.length) await dialog(...tasks[next++]);
}
await Promise.all(Array.from({ length: 3 }, worker));
