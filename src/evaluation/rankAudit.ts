import { planWorkflow, workflowHit } from '../domain/workflows.js';
import { analyzeClinicTurn } from '../ai/clinicIntent.js';
import { loadConfig } from '../config/env.js';
import { loadKnowledgeDirectory } from '../kb/loader.js';
import { KnowledgeBaseRetriever, type KnowledgeHit } from '../kb/retriever.js';
import { rankCandidates } from '../kb/rerank.js';

// 仅比较同一组候选的首位资料是否含目标操作。开发样例，不用于推断线上准确率。
const fixtures: [string,RegExp][] = [
  ['怎么打印病历',/填写完病历.*保存.*打印/],
  ['怎么采集入库追溯码',/批次信息.*追溯码/],
  ['手机出库扫追溯码',/收费单.*点击.*追溯码/],
  ['收费小票怎么设置打印机',/打印机.*纸张规格/],
  ['怎么修改药品有效期',/采购入库单.*修改/],
  ['盘点表如何填写',/实际包装数量.*实际拆零数量/],
  ['怎么设置退费同时退药',/收费设置.*退费同时/],
  ['手机端入库验收记录',/手机端入库不会/],
  ['药品进价不让别人看',/数据权限.*管理员/],
  ['已经发药如何退药',/药房.*退药.*勾选/],
  ['如何修改药品类型',/药品类型.*发药.*盘点/],
  ['码上放心发货单导入',/发货单导入.*供应商/],

  ['药品库存变动记录',/库存信息.*变动记录/],
  ['医保对码提示不合规',/规格.*厂家/],
];
if (!analyzeClinicTurn('医保编码去哪里找').question) throw Error('未对医保编码类型进行追问');
console.log('另测歧义问题：医保编码去哪里找 → 先确认编码类型');
const {kb}=loadConfig();
const index=new KnowledgeBaseRetriever(await loadKnowledgeDirectory(kb.dir));
const report=fixtures.map(([query,pattern])=>{
  const pool=index.search(query,Math.max(20,kb.topK),kb.minScore);
  const ranked=rankCandidates(query,pool,kb.topK);
  const support=(h?:KnowledgeHit)=>!!h && pattern.test(h.item.content.replace(/\s+/g,''));
  return {问题:query,候选:pool.length,原首位:support(pool[0]),精排首位:support(ranked[0])};
});
console.table(report);
for (const row of report.filter(r=>!r.精排首位)) {
  const plan=planWorkflow(row.问题);
  const rule=plan.rules[0];
  const hit=rule && workflowHit(index,rule,kb.minScore);
  console.log('独立核对专项规则',row.问题,rule?.id,hit?.item.question??'无匹配');
}
console.log({total:report.length,before:report.filter(r=>r.原首位).length,after:report.filter(r=>r.精排首位).length});
if(report.some(r=>r.原首位&&!r.精排首位))process.exitCode=1;
