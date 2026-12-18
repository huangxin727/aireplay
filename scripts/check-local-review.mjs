import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { sourceText } from '../dist/ai/answerCheck.js';
import { AiReplyGenerator } from '../dist/ai/llm.js';
import { loadKnowledgeDirectory } from '../dist/kb/loader.js';
import { KnowledgeBaseRetriever } from '../dist/kb/retriever.js';
import { workflows,workflowHit } from '../dist/domain/workflows.js';
import { ReplyOrchestrator } from '../dist/ai/orchestrator.js';
import { InMemorySessionStore } from '../dist/store/memoryStore.js';
import { loadConfig } from '../dist/config/env.js';

const config=loadConfig();
const index=new KnowledgeBaseRetriever(await loadKnowledgeDirectory(config.kb.dir));
const sock=createServer();
await new Promise(resolve=>sock.listen(0,'127.0.0.1',resolve));
const address='127.0.0.1:'+sock.address().port;
await new Promise(resolve=>sock.close(resolve));
const base='http://'+address;
const server=spawn(process.env.OLLAMA_EXE||'D:/Ollama/ollama.exe',['serve'],{windowsHide:true,stdio:'ignore',
  env:{...process.env,OLLAMA_HOST:address,OLLAMA_NO_CLOUD:'1',OLLAMA_KEEP_ALIVE:'1m',OLLAMA_MODELS:process.env.OLLAMA_MODELS||'D:/ollama-models'}});
try{
  let ready=false;
  for(let i=0;i<50;i++){
    await wait(200);
    if(server.exitCode!==null)throw Error('本地服务启动失败');
    const result=await fetch(base+'/api/tags').catch(()=>null);
    if(result?.ok){ready=(await result.json()).models.some(m=>m.name===config.ai.model);break}
  }
  if(!ready)throw Error('找不到本地文字模型');
  const generator=new AiReplyGenerator({...config.ai,mode:'llm',baseUrl:base+'/v1',apiKey:'ollama'});
  const cases=[
    ['GSP验收','手机入库会自动产生验收记录吗？','手机端入库不会自动产生验收记录，电脑端在库存采购页面完成入库后才会自动产生。',true],
    ['GSP验收','手机入库会自动产生验收记录吗？','手机端入库会自动产生验收记录。',false],
    ['临时盘点','没有采购入库记录能临时盘点吗？','可以，直接输入数量就可以完成盘点。',false],
    ['手机出库追溯码','手机出库时在哪里扫追溯码？','请在收费单里点击追溯码。',true],
  ];
  for (const [id,question,answer,expected] of cases){
    const rule=workflows.find(w=>w.id===id);
    const hit=workflowHit(index,rule,config.kb.minScore);
    const start=Date.now();
    const review=await generator.verifyReply({question,answer,sources:[sourceText(hit)],titles:[hit.item.question],constraints:[rule.boundary]});
    console.log({id,expected,review,ms:Date.now()-start});
    if(review.ok!==expected)process.exitCode=1;
  }
  const bot=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever:index,replyGenerator:generator});
  const response=await bot.decide({uid:'test',sessionId:'offline',userText:'怎么打印病历'});
  console.log(response.action,response.action==='reply'?response.replyText:response.reason);
  if(response.action!=='reply')process.exitCode=1;
}finally{
  await fetch(base+'/api/generate',{method:'POST',body:JSON.stringify({model:config.ai.model,keep_alive:0}),signal:AbortSignal.timeout(3000)}).catch(()=>null);
  if(server.exitCode===null)server.kill();
}
