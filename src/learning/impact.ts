import path from 'node:path';
import {loadConfig} from '../config/env.js';
import {loadKnowledgeDirectory,reviewedItem,type KnowledgeItem} from '../kb/loader.js';
import {KnowledgeBaseRetriever} from '../kb/retriever.js';
import {ReplyOrchestrator} from '../ai/orchestrator.js';
import {AiReplyGenerator} from '../ai/llm.js';
import {InMemorySessionStore} from '../store/memoryStore.js';
import {initializePlaybooks} from '../domain/sopPlaybooks.js';
import {hash,loadReplayData} from '../evaluation/replayData.js';
import {labels} from '../evaluation/replaySet.js';
import {summarize} from '../evaluation/replayMetrics.js';
import {atomicWrite,type Queue} from './queue.js';
import {validCase} from './cases.js';

type Point={key:string;action:string;text:string;ms:number;used?:string;failure:boolean;reason?:string};
export function metrics(rows:{before:string;after:string;follow:boolean}[]){
 const count=(k:'before'|'after')=>({
  handoff:rows.filter(x=>x[k]==='handoff').length,
  clarify:rows.filter(x=>x[k]==='clarify').length,
  repeat:rows.filter(x=>x.follow&&x[k]==='clarify').length
 });
 return {total:rows.length,before:count('before'),after:count('after')};
}
export const fingerprint=(docs:KnowledgeItem[])=>hash(JSON.stringify(docs.map(x=>[x.id,x.content,x.question,x.answer,x.keywords])));
export async function impact(kbDir:string,folder:string,cases:Queue['cases'],preview:boolean){
 const config=loadConfig();
 const data=await loadReplayData();
 if(hash(JSON.stringify(data))!=='9b79ea124d4a17f0752b8f62a6f2b3020dd7defa2b36c4e02419ee26c5a36a14')throw Error('冻结样本已变更');
 const isLocalOllama=/127\.0\.0\.1:11434|localhost:11434/i.test(config.ai.baseUrl)||!config.ai.apiKey;
 const ollamaRoot=config.ai.baseUrl.replace(/\/+$/,'').replace(/\/v1$/i,'')||'http://127.0.0.1:11434';
 if(isLocalOllama){
  const models=await (await fetch(ollamaRoot+'/api/tags',{redirect:'error',signal:AbortSignal.timeout(4000)})).json();
  if(!models.models.some((m:{name:string})=>m.name===config.ai.model))throw Error('模型未就绪');
 }
 await initializePlaybooks(kbDir);
 const docs=await loadKnowledgeDirectory(kbDir);
 const version=fingerprint(docs);
 const baseline=docs.filter(x=>!x.correction&&(preview||!x.reviewedCase));
 const added=preview?cases.filter(c=>c.priority===0).map(c=>({id:c.id,status:'approved',...c.hint})).flatMap(row=>validCase(row)?[reviewedItem(row)]:[])
   :docs.filter(x=>x.reviewedCase);
 if(!added.length)throw Error('没有可对比的案例');
 const canon=(s:string)=>s.replace(/[\s，。？！,?!]/g,'');
 const queries=new Set(data.map(t=>canon(t.at(-1)!)));
 for(const d of baseline)if(d.keywords)d.keywords=d.keywords.filter(k=>!queries.has(canon(k)));
 const a=new KnowledgeBaseRetriever(baseline),b=new KnowledgeBaseRetriever([...baseline,...added]);
 config.ai.mode='llm';
 const generator=new AiReplyGenerator(
  isLocalOllama ? {...config.ai,baseUrl:ollamaRoot+'/v1',apiKey:'ollama'} : {...config.ai}
 );
 async function run(kbRetriever:KnowledgeBaseRetriever,key:string,t:string[]):Promise<Point>{
  const store=new InMemorySessionStore();
  let used:string|undefined;
  const bot=new ReplyOrchestrator({config,store,kbRetriever,replyGenerator:generator,onCaseIncluded:id=>{used=id}});
  if(t.length===3){
   bot.recordExchange(key,t[0],t[1]);
   if(/[吗呢？?]$/.test(t[1]))store.incrementClarificationCount(key);
  }
  const start=Date.now();
  const d=await bot.decide({sessionId:key,uid:'offline',userText:t.at(-1)!});
  const action=d.action==='reply'?(d.source==='clarify'?'clarify':'answer'):d.action;
  const failure=d.action==='handoff'&&/超时|异常，直接转接|模型复核失败/.test(d.reason);
  const reason=d.action!=='handoff'?undefined:failure?'模型调用失败':
   d.reason.startsWith('答复复核未通过')?'答复未通过资料复核':
   /大模型判定/.test(d.reason)?'模型判断超出资料范围':
   /资料|章节|知识库/.test(d.reason)?'正式资料不足':'业务规则转人工';
  return {key,action,reason,text:d.action==='reply'?d.replyText:'',ms:Date.now()-start,used,failure};
 }
 const points=[...data,...added.map(d=>[d.question!])],first:Point[]=[],second:Point[]=[];
 for(const [i,t] of points.entries()){
  const key=labels[i]?.[0]??added[i-data.length].id;
  first.push(await run(a,key,t));
  second.push(await run(b,key,t));
 }
 const scores=[first,second].map(rows=>summarize(rows.slice(0,data.length)));
 const rows=points.map((t,i)=>({
  topic:labels[i]?.[2]??added[i-data.length].question,follow:t.length===3&&/[吗呢？?]$/.test(t[1]),
  before:first[i].action,after:second[i].action,used:second[i].used,reason:second[i].reason,
  caseId:added[i-data.length]?.id,
  failed:first[i].failure||second[i].failure,
  priorPass:scores[0].scores[i]?.pass,pass:scores[1].scores[i]?.pass
 }));
 const historical=rows.slice(0,data.length).filter(x=>!x.failed);
 const self=rows.slice(data.length).filter(x=>!x.failed);
 const report={at:Date.now(),version,preview,model:config.ai.model,added:added.length,rows,
  failed:rows.filter(x=>x.failed).length,history:metrics(historical),self:metrics(self),
  beforePass:historical.filter(x=>x.priorPass).length,afterPass:historical.filter(x=>x.pass).length};
 await atomicWrite(path.join(folder,preview?'impact-preview.json':'impact-live.json'),JSON.stringify(report,null,2));
 return report;
}
