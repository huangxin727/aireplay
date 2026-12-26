// npm run eval:stock -- [含 src 的基线目录]。仅输出汇总，不将客户原话、图片或标识写盘。
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { loadKnowledgeDirectory } from '../src/kb/loader.ts';
import { loadConfig } from '../src/config/env.ts';
import { sanitizeCaseText } from '../src/learning/cases.ts';
import fs from 'node:fs';
import {stockSamples} from './stock-samples.mjs';
const {samples,files,rows,unique} = stockSamples();

const root = process.cwd(),
  dir = path.resolve('knowledge');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-eval-'));
const config = loadConfig();
config.kb.dir = dir;
config.ai.mode = 'llm';
config.kb.enabled = true;
config.kb.strictMode = true;
config.kb.catalogRoutingEnabled = false;
config.kb.minScore = 0.3;
config.kb.topK = 6;
config.vision.enabled = false;
const items = await (async () => {
  try {
    process.chdir(tmp);
    return await loadKnowledgeDirectory(dir);
  } finally {
    process.chdir(root);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();

const criteria = {
  delivery: /发货单.*(?:供应商|上传|码上放心|药师帮)|供应商.*上传|码上放心.*发货单/,
  scan: /入库.*(?:收费|出库|发药)|标识码|前\s*7\s*位|没反应.*提示|扫码枪/,
  supplement: /批次信息|在库.*(?:发药|出库|销售)|已销售.*漏采/,
  shortage: /规格.*厂家|厂家.*规格/,
  stock: /发药记录|变动记录/,
  sync: /入驻.*绑定|绑定.*采集|码上放心.*医保|上传流水|平台.*回执/,
};
async function run(base) {
  const load = (name) => import(pathToFileURL(path.join(base, 'src', name + '.ts')).href);
  const { ReplyOrchestrator } = await load('ai/orchestrator');
  const { loadLocalLookupTools } = await load('ai/readOnlyTools');
  const { InMemorySessionStore } = await load('store/memoryStore');
  const { KnowledgeBaseRetriever } = await load('kb/retriever');
  const { initializePlaybooks } = await load('domain/sopPlaybooks');
  await initializePlaybooks(dir);
  const kb = new KnowledgeBaseRetriever(items);
  const lookupTools = await loadLocalLookupTools(dir);
  const catalog = kb.buildCatalogSummary(260, '采购入库追溯码', kb.search('采购入库追溯码', 20, 0.3));
  const visible = items.filter((i) => catalog.includes('[' + i.id + '] '));
  const stats = {};
  const result = [];
  for (const { cat, text, prev } of samples) {
    let model = false;
    const store = new InMemorySessionStore();
    const bot = new ReplyOrchestrator({
      store,
      config,
      kbRetriever: kb,
      lookupTools,
      replyGenerator: {
        async generateReply() {
          model = true;
          return '[NEED_HANDOFF]';
        },
        async verifyReply() {
          model = true;
          return { ok: false, reason: '离线不模拟复核' };
        },
      },
    });
    if (prev.length)
      bot.recordExchange(
        'test',
        sanitizeCaseText(prev[0].text),
        sanitizeCaseText(prev[1].text),
        undefined,
        false,
        undefined,
        { clarification: /[?？]|是否|请问/.test(prev[1].text) },
      );
    const d = await bot.decide({
      sessionId: 'test',
      uid: 'test',
      userText: sanitizeCaseText(text),
      deferState: true,
    });
    const output = d.action === 'reply' ? d.replyText : d.reason;
    const kind = model
      ? 'model'
      : d.action === 'reply'
        ? d.source === 'clarify'
          ? 'clarify'
          : 'answer'
        : d.action;
    const covered = !model && d.action !== 'silent' && criteria[cat].test(output);
    result.push(covered);
    for (const group of ['all', cat, ...(prev.length ? ['withHistory'] : [])]) {
      const s = (stats[group] ??= {
        n: 0,
        answer: 0,
        clarify: 0,
        handoff: 0,
        silent: 0,
        model: 0,
        covered: 0,
        replyCovered: 0,
      });
      s.n++;
      s[kind]++;
      s.covered += Number(covered);
      s.replyCovered += Number(covered && d.action === 'reply');
    }
  }
  console.log(
    JSON.stringify(
      {
        catalog: {
          size: visible.length,
          manual: visible.filter((i) => i.source.startsWith('光谱云诊系统操作手册')).length,
          playbooks: visible.filter((i) => i.source.startsWith('Playbook(')).length,
        },
        stats,
      },
      null,
      2,
    ),
  );
  return result;
}
if (!samples.length) throw Error('未找到可回放的历史会话');
console.log({ files: files.length, rows, unique, selected: samples.length });
const baseline = process.argv[2] ? await run(path.resolve(process.argv[2])) : undefined;
const current = await run(root);
if (baseline)
  console.log({
    gained: current.filter((v, i) => v && !baseline[i]).length,
    lost: current.filter((v, i) => !v && baseline[i]).length,
  });
