import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

import { AiReplyGenerator } from '../dist/ai/llm.js';
import { loadKnowledgeDirectory } from '../dist/kb/loader.js';
import { KnowledgeBaseRetriever } from '../dist/kb/retriever.js';

import { ReplyOrchestrator } from '../dist/ai/orchestrator.js';
import { InMemorySessionStore } from '../dist/store/memoryStore.js';
import { loadConfig } from '../dist/config/env.js';

const config=loadConfig();


import { mkdir,writeFile,readFile,rename } from 'node:fs/promises';
import { labels } from '../dist/evaluation/replaySet.js';
import { hash,loadReplayData } from '../dist/evaluation/replayData.js';
import { OllamaEmbeddingProvider } from '../dist/kb/embeddings.js';
import { performance } from 'node:perf_hooks';
import {initializePlaybooks} from '../dist/domain/sopPlaybooks.js';
import {summarize} from '../dist/evaluation/replayMetrics.js';
await initializePlaybooks(config.kb.dir);
const compare=process.argv.includes('--compare');
const data=await loadReplayData();
const digest=hash(JSON.stringify(data));
if(digest!=='9b79ea124d4a17f0752b8f62a6f2b3020dd7defa2b36c4e02419ee26c5a36a14')throw Error('评测输入发生变化，需要重新核对样本');
await mkdir('drafts',{recursive:true});
const all=await loadKnowledgeDirectory(config.kb.dir);
const docs=all.filter(x=>!x.reviewedCase && !x.correction);
const canon=s=>s.replace(/[\s，。？！,?!]/g,'');
const queries=data.map(t=>canon(t.at(-1)));
let removed=0;
for(const item of docs)if(item.keywords)item.keywords=item.keywords.filter(k=>{
  if(!queries.includes(canon(k)))return true;
  removed++;return false;
});
const index=new KnowledgeBaseRetriever(docs);
const info={runId:Date.now(),digest,model:config.ai.model,docs:docs.length,kbHash:hash(JSON.stringify(docs.map(d=>[d.content,d.keywords]))),removed,vector:false,results:[]};
config.ai.mode='llm';
const sock=createServer();
await new Promise(resolve=>sock.listen(0,'127.0.0.1',resolve));
const address='127.0.0.1:'+sock.address().port;
await new Promise(resolve=>sock.close(resolve));
const base='http://'+address;
const isCloudLlm = !/127\.0\.0\.1:11434|localhost:11434/i.test(config.ai.baseUrl) && Boolean(config.ai.apiKey);
const needsLocalOllama = !isCloudLlm || config.kb.vectorEnabled;
const server = needsLocalOllama
  ? spawn(process.env.OLLAMA_EXE||'D:/Ollama/ollama.exe',['serve'],{windowsHide:true,stdio:'ignore',
      env:{...process.env,OLLAMA_HOST:address,OLLAMA_NO_CLOUD:'1',OLLAMA_KEEP_ALIVE:'1m',OLLAMA_MODELS:process.env.OLLAMA_MODELS||'D:/ollama-models'}})
  : null;
try{
  let ready=!needsLocalOllama;
  for(let i=0;i<50 && needsLocalOllama;i++){
    await wait(200);
    if(server && server.exitCode!==null)throw Error('本地服务启动失败');
    const result=await fetch(base+'/api/tags').catch(()=>null);
    if(result?.ok){
      const models=(await result.json()).models||[];
      ready=isCloudLlm ? true : models.some(m=>m.name===config.ai.model);
      break;
    }
  }
  if(!ready)throw Error('找不到本地文字模型');
  const generator=new AiReplyGenerator(
    isCloudLlm ? {...config.ai,mode:'llm'} : {...config.ai,mode:'llm',baseUrl:base+'/v1',apiKey:'ollama'}
  );

  if(config.kb.vectorEnabled){
    const provider=new OllamaEmbeddingProvider({model:config.kb.embeddingModel,baseUrl:base,timeoutMs:45000});
    const cache='drafts/replay-embeddings.json';
    const original=await readFile('.kb-images/embeddings-cache.json').catch(()=>null);
    if(original)await writeFile(cache,original);
    console.log(await index.buildVectorIndex(provider,cache));
    info.vector=index.hasVectorIndex;
  }
  const variants=compare?[index,new KnowledgeBaseRetriever(all)]:[index];
  if(compare && info.vector){
    await variants[1].buildVectorIndex(new OllamaEmbeddingProvider({model:config.kb.embeddingModel,baseUrl:base,timeoutMs:45000}),'drafts/replay-variant-cache.json');
    if(!variants[1].hasVectorIndex)throw Error('实验组向量索引不可用');
  }
  const runs=[];
  const {scenarios}=await import('./challenge.mjs');
  const extra=process.argv.includes('--extended')?scenarios:[];
  const extended=[];
  if(extra.length && (extra.length!==60||extra.some(x=>data.some(t=>canon(t.join(''))===canon(x.turns.join(''))))))throw Error('扩展样本数量或去重异常');
  for(const variant of variants){
  const items=variant===index?docs:all;
  info.docs=items.length;
  info.kbHash=hash(JSON.stringify(items.map(d=>[d.question,d.content,d.keywords,d.exchangeKey])));
  info.results=[];
  for(const [i,turns] of [...data,...extra.map(x=>x.turns)].entries()){
    const sample=extra[i-data.length];
    const [key,expected,reference,required,blocked]=labels[i]??['extra-'+i,sample.expected,sample.module,sample.required];
    if(i===data.length){
      runs.push({results:info.results,...summarize(info.results)});
      await rename('drafts/replay-progress.json',variant===index?'drafts/replay-run.json':'drafts/replay-learning.json');
      info.results=[];
    }
    const store=new InMemorySessionStore();
    const bot=new ReplyOrchestrator({config,store,kbRetriever:variant,replyGenerator:generator});
    if(turns.length===3){
      bot.recordExchange(key,turns[0],turns[1]);
      if(/[吗呢？?]$/.test(turns[1]))store.incrementClarificationCount(key);
    }
    const question=turns.at(-1);
    const started=performance.now();
    const result=await bot.decide({sessionId:key,uid:'offline',userText:question});
    const ms=Math.round(performance.now()-started);
    const action=result.action==='reply'?(result.source==='clarify'?'clarify':'answer'):result.action;
    const text=(result.action==='reply'?result.replyText:result.reason).replace(/https?:\/\/\S+/g,'[链接]').replace(/\d{6,}/g,'[数字]');
    const match=expected===action && (!required||required.test(text)) && !blocked?.test(text);
    const duplicate=docs.some(d=>canon(d.question??'')===canon(question));
    info.results.push({key,turn:i+1,second:turns.length===3,...(turns.length===3?{previous:turns[0],prior:turns[1],clarification:/[吗呢？?]$/.test(turns[1])}:{}),question,reference,expected,action,text,match,ms,duplicate,sources:result.hits?.map(h=>h.item.id)});
    console.log(i+1,action,ms,match);
    await writeFile('drafts/replay-progress.json',JSON.stringify(info,null,2));
  }
  if(extra.length){
    extended.push(info.results);
    await rename('drafts/replay-progress.json',variant===index?'drafts/challenge-base.json':'drafts/challenge-learning.json');
    continue;
  }
  runs.push({results:info.results,...summarize(info.results)});
  if(variant===index)await rename('drafts/replay-progress.json','drafts/replay-run.json');
  else await rename('drafts/replay-progress.json','drafts/replay-learning.json');
  }
  if(compare){
    if(extended.length)console.log('扩展测试',extended.map(rows=>rows.filter(r=>r.match).length));
    const [a,b]=runs;
    const changes=a.results.map((r,i)=>({key:r.key,baseline:a.scores[i].pass,learning:b.scores[i].pass,
      before:r.action,after:b.results[i].action,changed:r.text!==b.results[i].text,ms:b.results[i].ms}));
    const report={runId:info.runId,model:info.model,digest,learned:all.length-docs.length,baseline:a.pass,learning:b.pass,
      improved:changes.filter(x=>!x.baseline&&x.learning),regressed:changes.filter(x=>x.baseline&&!x.learning),changes};
    if(extended.length){
      const [baseRows,learnRows]=extended;
      report.extended={digest:hash(JSON.stringify(extra.map(x=>[x.turns,x.expected,String(x.required)]))),
        total:baseRows.length,baseline:baseRows.filter(r=>r.match).length,learning:learnRows.filter(r=>r.match).length,
        changes:baseRows.map((r,i)=>({key:r.key,module:r.reference,baseline:r.match,learning:learnRows[i].match,
          expected:r.expected,before:r.action,after:learnRows[i].action,changed:r.text!==learnRows[i].text,ms:learnRows[i].ms}))};
    }
    await writeFile('drafts/replay-comparison.tmp',JSON.stringify(report,null,2));
    await rename('drafts/replay-comparison.tmp','drafts/replay-comparison.json');
    console.log('A/B',a.pass,b.pass);
  }
}finally{
  if(needsLocalOllama){
    await fetch(base+'/api/generate',{method:'POST',body:JSON.stringify({model:config.ai.model,keep_alive:0}),signal:AbortSignal.timeout(3000)}).catch(()=>null);
    if(server && server.exitCode===null)server.kill();
  }
}
