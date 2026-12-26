// 仅在显式传入 --cloud 时运行。沿用工作台模型与路由配置，独立内存会话，不启动 RPA 或消息发送。
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { stockSamples } from './stock-samples.mjs';
import { loadConfig } from '../src/config/env.ts';
import { AiReplyGenerator } from '../src/ai/llm.ts';
import { ReplyOrchestrator } from '../src/ai/orchestrator.ts';
import { loadLocalLookupTools } from '../src/ai/readOnlyTools.ts';
import { configurePhrases } from '../src/learning/phrases.ts';
import { loadCorrections } from '../src/kb/corrections.ts';
import { initializePlaybooks } from '../src/domain/sopPlaybooks.ts';
import { InMemorySessionStore } from '../src/store/memoryStore.ts';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.ts';
import { loadKnowledgeDirectory } from '../src/kb/loader.ts';
import { redactSensitiveText } from '../src/learning/handoffLearner.ts';
import { sanitizeCaseText } from '../src/learning/cases.ts';
import { createHash } from 'node:crypto';
function clean(t) {
  return redactSensitiveText(sanitizeCaseText(t))
    .replace(
      /那这个.{2,4}的为什么就发出去了[\s\S]*?也不是全部都有库存/g,
      '有两张单，第一张能发药，第二张发不出去，第一张也不是全部都有库存',
    )
    .replace(/[\u4e00-\u9fa5]{4}的发货单为什么/g, '该供应商的发货单为什么')
    .replace(/[\u4e00-\u9fa5]{2,3}的(氯化钠|替硝唑)/g, '某单的$1')
    .replace(
      /(?:密码|身份证|手机号码|验证码|联系人|微信号|远程码|账号|电话号码|患者姓名|病人姓名|住址)[^\n。]*/g,
      '[隐去]',
    )
    .replace(/\d{4,}|[a-z0-9_-]{8,}/gi, '[编号]');
}
const config = loadConfig();
const [, , flag, label] = process.argv;
if (flag !== '--cloud' || !/^[a-z][a-z0-9_-]*$/i.test(label ?? ''))
  throw Error('请指定 --cloud 和本次运行名称');
if (!config.kb.enabled || config.ai.mode !== 'llm' || !config.ai.apiKey) throw Error('缺少知识库或模型配置');
const { samples } = stockSamples();
const cases = samples.map(({ cat, text, prev }, i) => ({
  i,
  cat,
  q: clean(text),
  history: prev.map((m) => clean(m.text)),
}));
const hash = createHash('sha256').update(JSON.stringify(cases)).digest('hex');
console.log({
  samples: cases.length,
  hash,
  model: config.ai.model,
  router: config.ai.routerModel,
  verify: config.ai.verifyModel,
});
if (hash !== '3ed7bda37c7c202ea9adfca407c62c6e8f54f4c3907beb1fdabe3f1684852a5f')
  throw Error('输入变化，请先本地检查脱敏情况，再更新本批次指纹');
const root = process.cwd(),
  dir = path.resolve(config.kb.dir);
const out = path.resolve('drafts', 'stock-cloud', label + '.jsonl');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, '', { flag: 'wx' });
await initializePlaybooks(dir);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-cloud-'));
const items = await (async () => {
  try {
    process.chdir(tmp);
    return await loadKnowledgeDirectory(dir);
  } finally {
    process.chdir(root);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
const kb = new KnowledgeBaseRetriever(items);
await configurePhrases(config, kb, await loadCorrections(dir));
const lookupTools = await loadLocalLookupTools(dir);
let next = 0;
const results = [];
async function worker() {
  while (next < cases.length) {
    const { i, cat, q, history } = cases[next++];
    const stages = [],
      errors = [];
    let tokens = 0;
    const generator = new AiReplyGenerator(config.ai, {
      signal: new AbortController().signal,
      start(stage) {
        stages.push(stage);
      },
      end(n) {
        tokens += n ?? 0;
      },
      error(e) {
        errors.push(e);
      },
    });
    const bot = new ReplyOrchestrator({
      store: new InMemorySessionStore(),
      config,
      replyGenerator: generator,
      kbRetriever: kb,
      lookupTools,
    });
    const id = 'eval-' + i;
    if (history.length)
      bot.recordExchange(id, history[0], history[1], undefined, false, undefined, {
        clarification: /[?？]|是否|请问/.test(history[1]),
      });
    const start = Date.now();
    let row;
    try {
      const d = await bot.decide({ sessionId: id, uid: id, userText: q, deferState: true });
      row = {
        i,
        cat,
        history: !!history.length,
        kind: d.action === 'reply' ? (d.source === 'clarify' ? 'clarify' : 'answer') : d.action,
        source: d.source,
        reply: clean(d.replyText ?? ''),
        reason: clean(d.reason ?? ''),
        workflows: d.workflowIds,
        stages,
        tokens,
        errors,
        ms: Date.now() - start,
      };
    } catch (e) {
      row = {
        i,
        cat,
        history: !!history.length,
        kind: 'error',
        errors: [...errors, e.name],
        stages,
        tokens,
        ms: Date.now() - start,
      };
    }
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    results.push(row);
    if (results.length % 20 === 0 || row.errors.length)
      console.log(results.length, '/', cases.length, row.errors);
    if (row.errors.some((e) => /^HTTP (401|403|402)$/.test(e))) throw Error('模型鉴权或额度异常，停止回放');
  }
}
await Promise.all(Array.from({ length: 3 }, () => worker()));
const by = (arr, key) =>
  Object.fromEntries([...new Set(arr.map(key))].map((k) => [k, arr.filter((r) => key(r) === k).length]));
console.log({
  totals: by(results, (r) => r.kind),
  cloud: by(
    results.filter((r) => r.stages.length),
    (r) => r.kind,
  ),
  errors: results.filter((r) => r.errors.length).length,
  tokens: results.reduce((s, r) => s + r.tokens, 0),
});
