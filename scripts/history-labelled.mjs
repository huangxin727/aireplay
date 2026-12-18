import {writeFile,mkdir} from 'node:fs/promises';
import {AiReplyGenerator} from '../dist/ai/llm.js';
import {loadKnowledgeDirectory} from '../dist/kb/loader.js';
import {KnowledgeBaseRetriever} from '../dist/kb/retriever.js';
import {ReplyOrchestrator} from '../dist/ai/orchestrator.js';
import {InMemorySessionStore} from '../dist/store/memoryStore.js';
import {loadConfig} from '../dist/config/env.js';
import {labels} from '../dist/evaluation/replaySet.js';
import {hash,loadReplayData} from '../dist/evaluation/replayData.js';
import {initializePlaybooks} from '../dist/domain/sopPlaybooks.js';
import {summarize} from '../dist/evaluation/replayMetrics.js';

const config=loadConfig();
const data=await loadReplayData();
const digest=hash(JSON.stringify(data));
if(digest!=='9b79ea124d4a17f0752b8f62a6f2b3020dd7defa2b36c4e02419ee26c5a36a14')throw Error('评测输入变化，需重新核对');
const base='http://127.0.0.1:11434';
const models=await (await fetch(base+'/api/tags',{redirect:'error'})).json();
if(!models.models.some(m=>m.name===config.ai.model))throw Error('本地模型不可用');
await initializePlaybooks(config.kb.dir);
const canon=s=>s.replace(/[\s，。？！,?!]/g,'');
const queries=new Set(data.map(t=>canon(t.at(-1))));
const docs=(await loadKnowledgeDirectory(config.kb.dir)).filter(x=>!x.reviewedCase&&!x.correction);
for(const d of docs)if(d.keywords)d.keywords=d.keywords.filter(k=>!queries.has(canon(k)));
const kbRetriever=new KnowledgeBaseRetriever(docs);
config.ai.mode='llm';
const replyGenerator=new AiReplyGenerator({...config.ai,baseUrl:base+'/v1',apiKey:'ollama'});
const rows=[];
for(const [i,t] of data.entries()){
 const [key]=labels[i];
 const store=new InMemorySessionStore();
 const bot=new ReplyOrchestrator({config,store,kbRetriever,replyGenerator});
 if(t.length===3){
  bot.recordExchange(key,t[0],t[1]);
  if(/[吗呢？?]$/.test(t[1]))store.incrementClarificationCount(key);
 }
 const start=Date.now();
 const r=await bot.decide({sessionId:key,uid:'offline',userText:t.at(-1)});
 const action=r.action==='reply'?(r.source==='clarify'?'clarify':'answer'):r.action;
 const failure=/超时|异常，直接转接|模型复核失败/.test(r.reason??'');
 rows.push({key,action,text:r.replyText??'',ms:Date.now()-start,failure});
 console.log(i+1,action,rows.at(-1).ms,failure?'模型调用待查':'');
}
const {scores,pass}=summarize(rows);
const results=scores.map((s,i)=>({...s,topic:labels[i][2],multi:data[i].length===3,failure:rows[i].failure}));
await mkdir('drafts',{recursive:true});
await writeFile('drafts/history-labelled.json',JSON.stringify({digest,model:config.ai.model,pass,results},null,2));
console.log('通过',pass,'/',results.length);
