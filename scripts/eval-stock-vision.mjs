// 本地脱敏并人工核对图文以后，固定本批指纹。只运行内存决策，不启动工作台或发送消息。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
const [, , flag, split, label, base] = process.argv;
if (
  !['--inspect', '--cloud'].includes(flag) ||
  !['dev', 'test', 'hold'].includes(split) ||
  !/^[a-z][a-z0-9_-]*$/i.test(label ?? '') ||
  (base && base !== '--baseline')
)
  throw Error('用法 --inspect 或 --cloud，dev、test 或 hold，运行名，可选 --baseline');
const root = process.cwd(),
  home = path.resolve('drafts', 'stock-vision');
const cases = JSON.parse(fs.readFileSync(path.join(home, split + '.json'), 'utf8'));
for (const s of cases)
  for (const q of s.q)
    if (q.img) {
      if (!/^[dth]\d+-[0-2]$/.test(q.img)) throw Error('无效图片名');
      q.data =
        'data:image/jpeg;base64,' +
        fs.readFileSync(path.join(home, 'approved', q.img + '.jpg')).toString('base64');
    }
const fingerprint = createHash('sha256').update(JSON.stringify(cases)).digest('hex');
console.log(split, cases.length, fingerprint);
if (flag === '--inspect') process.exit(0);
if (
  fingerprint !==
  {
    dev: '58c3740fc19af54c655ce7b42d5d1cd6890d2bcd7bb231831ce3e825f8c5c982',
    hold: '11279f623cb9ab36595f4ce52269e390a32c5ab084d2b277ce336970b2e2d16e',
    test: '135e70eae38f9cc739dde6747e12040574462ab340c16493d65b3ede0144891f',
  }[split]
)
  throw Error('图文变化，请先本地审核再更新指纹');
const load = (name) =>
  import(pathToFileURL(path.resolve(base ? path.join(home, 'base') : root, 'src', name + '.ts')).href);
const { loadConfig } = await load('config/env');
const { AiReplyGenerator } = await load('ai/llm');
const { OpenAiVisionAnalyzer } = await load('ai/vision');
const { ReplyOrchestrator } = await load('ai/orchestrator');
const { loadLocalLookupTools } = await load('ai/readOnlyTools');
const { configurePhrases } = await load('learning/phrases');
const { loadCorrections } = await load('kb/corrections');
const { initializePlaybooks } = await load('domain/sopPlaybooks');
const { InMemorySessionStore } = await load('store/memoryStore');
const { KnowledgeBaseRetriever } = await load('kb/retriever');
const { loadKnowledgeDirectory } = await load('kb/loader');
const { cleanText } = await import('./stock-vision-samples.mjs');
const config = loadConfig();
if (
  !config.kb.enabled ||
  config.ai.mode !== 'llm' ||
  !config.ai.apiKey ||
  !config.vision.enabled ||
  !config.vision.apiKey
)
  throw Error('需启用知识库、云端对话模型和视觉模型');
console.log({
  model: config.ai.model,
  router: config.ai.routerModel,
  verify: config.ai.verifyModel,
  vision: config.vision.model,
  base: !!base,
});
const dir = path.resolve(config.kb.dir),
  out = path.join(home, label + '.jsonl');
fs.writeFileSync(out, '', { flag: 'wx' });
await initializePlaybooks(dir);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-eval-'));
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
async function worker() {
  while (next < cases.length) {
    const s = cases[next++],
      id = 'eval-' + s.key;
    let row;
    const replyGenerator = new AiReplyGenerator(config.ai, {
      signal: new AbortController().signal,
      start(stage) {
        row.stages.push(stage);
      },
      end(n) {
        row.tokens += n ?? 0;
      },
      error(e) {
        row.errors.push(e?.status || e?.name || 'llm');
      },
    });
    const vision = new OpenAiVisionAnalyzer(config.vision);
    const visionAnalyzer = {
      async analyze(input) {
        row.calls++;
        try {
          const v = await vision.analyze(input);
          row.visual = Object.fromEntries(
            [
              'page',
              'terminal',
              'formAnomaly',
              'module',
              'pageTitle',
              'visibleActions',
              'errorText',
              'popupErrorText',
              'summary',
              'issueType',
              'conflict',
              'stepTransition',
              'state',
            ].map((k) => [
              k,
              ['issueType', 'stepTransition'].includes(k)
                ? v[k]
                : typeof v[k] === 'string'
                  ? cleanText(v[k])
                  : Array.isArray(v[k])
                    ? v[k].map((x) => cleanText(String(x)))
                    : v[k],
            ]),
          );
          return v;
        } catch (e) {
          row.errors.push(e.status || 'vision');
          throw e;
        }
      },
    };
    const bot = new ReplyOrchestrator({
      config,
      store: new InMemorySessionStore(),
      kbRetriever: kb,
      replyGenerator,
      visionAnalyzer,
      lookupTools,
    });
    for (const [i, q] of s.q.entries()) {
      const images = q.data ? [q.data] : undefined,
        start = Date.now();
      row = { key: s.key, i, topic: s.topic, calls: 0, stages: [], tokens: 0, errors: [] };
      try {
        const d = await bot.decide({
          sessionId: id,
          uid: id,
          userText: q.text,
          images,
          expectedImages: images?.length,
          deferState: true,
        });
        Object.assign(row, {
          action: d.action,
          source: d.source,
          reply: cleanText(d.replyText ?? ''),
          reason: cleanText(d.reason ?? ''),
          feedback: d.feedbackKind,
          resolved: d.resolved,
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
      } catch (e) {
        row.action = 'error';
        row.errors.push(e.name);
      }
      row.ms = Date.now() - start;
      fs.appendFileSync(out, JSON.stringify(row) + '\n');
      console.log(s.key, i, row.action, row.source, row.calls, row.ms, row.errors);
      if (row.action === 'handoff' || row.action === 'error' || row.feedback === 'explicit_confirmed') break;
    }
  }
}
await Promise.all(Array.from({ length: 3 }, worker));
