import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:http';
import Fastify from 'fastify';
import {loadConfig} from '../src/config/env.js';
import {KnowledgeBaseRetriever} from '../src/kb/retriever.js';
import {InMemorySessionStore} from '../src/store/memoryStore.js';
import {ReplyOrchestrator} from '../src/ai/orchestrator.js';
import {editTitle} from '../src/domain/workflows.js';
import {groupsFor,phraseRouter,configurePhrases,environment,digest,trialSet,writeState} from '../src/learning/phrases.js';
import {Budget,type Arm} from '../src/evaluation/cloudRun.js';
import {compareArms,EvaluationLab,diagnose,correctionStatus,recordCheck} from '../src/evaluation/lab.js';
import {RpaRuntimeController} from '../src/rpa/runtimeState.js';
import {qualityRoutes} from '../src/rpa/quality.js';

const cfg=()=>{
  const c=loadConfig();
  c.kb.enabled=true;c.kb.vectorEnabled=false;c.ai.mode='echo';c.console.metricsFile='';
  c.ai.apiKey='test-only';c.ai.baseUrl='http://127.0.0.1:1/v1';
  return c;
};
const doc={id:'official',isFaq:false,source:'光谱云诊标准常见回复库(图文版).docx > '+editTitle,question:editTitle,
  content:editTitle+' 进入采购入库，打开采购入库单，点击修改，保存。 https://weixin.qq.com/sph/test',images:['demo.png']};
const group=groupsFor([])[0];
async function temp(t:test.TestContext){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'gp-lab-'));
  t.after(()=>fs.rm(folder,{force:true,recursive:true}));
  return folder;
}

test('口语候选默认不生效，精确命中才参与分流，保留原单图文与视频',async t=>{
 const config=cfg();config.kb.dir=await temp(t);
 const kb=new KnowledgeBaseRetriever([doc]);
 const generator={async generateReply(){return '[NEED_HANDOFF]'}};
 const q=group.aliases[0];
 const resolve=phraseRouter([group],{[group.id]:100});
 assert.equal(phraseRouter([group],{})(q,'s'),undefined);
 assert.equal(resolve(q+'？','s'),group.canonical);
 for(const x of ['不是'+q,q+'，我还要退货','打印机坏了','新货入库','入库单数量填错','右边没有按钮'])assert.equal(resolve(x,'s'),undefined);
 let applied=0;
 const bot=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever:kb,replyGenerator:generator,
   routePhrase:resolve,onPhrase:()=>{applied++}});
 const d=await bot.decide({sessionId:'s',uid:'u',userText:q});
 assert.equal(applied,1);assert.equal(d.action,'reply');
 assert.deepEqual(d.workflowIds,['采购入库纠错']);assert.deepEqual(d.replyImages,['demo.png']);
 assert.match(d.replyText,/修改有效期/);assert.match(d.replyText,/weixin\.qq\.com/);
 const wrong=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever:new KnowledgeBaseRetriever([{...doc,content:'错误资料'}]),
   replyGenerator:generator,routePhrase:resolve,onPhrase:()=>{applied++}});
 await wrong.decide({sessionId:'s',uid:'u',userText:q});assert.equal(applied,1);
});

test('纠正复测按内容、知识库和模型配置持久化，原纠正停用后候选失效',async t=>{
 const c=cfg();c.kb.dir=await temp(t);
 const kb=new KnowledgeBaseRetriever([doc]);
 const row={enabled:true,question:'采购入库单有效期填错了怎么办',answer:'打开采购入库单，点击修改有效期后保存。',updatedAt:1};
 const rows=groupsFor([row]);
 assert.ok(rows[0].aliases.some(q=>q.includes('手滑打岔')));
 assert.notEqual(rows[0].id,groupsFor([{...row,enabled:false}])[0].id);
 const env=environment(c,kb);
 await recordCheck(c,kb,row,{action:'reply',replyText:row.answer,source:'kb_rag_llm',workflowIds:['采购入库纠错'],hits:[]});
 assert.equal(await correctionStatus(c.kb.dir,row,env),'复测需核对');
 await recordCheck(c,kb,row,{action:'reply',replyText:row.answer+' https://weixin.qq.com/sph/test',replyImages:['demo.png'],source:'kb_rag_llm',workflowIds:['采购入库纠错'],hits:[]});
 assert.equal(await correctionStatus(c.kb.dir,row,environment(c,new KnowledgeBaseRetriever([doc]))),'复测通过');
 assert.equal(await correctionStatus(c.kb.dir,{...row,updatedAt:2},env),'待复测');
 c.ai.model+='-new';assert.equal(await correctionStatus(c.kb.dir,row,environment(c,kb)),'待复测');
});

test('评测预算、停止和归因不把服务异常或连带静默误记为正确',()=>{
 const controller=new AbortController(),b=new Budget(controller.signal,1);
 b.start('规划');b.end(15);assert.equal(b.tokens,15);assert.throws(()=>b.start('生成'),/上限/);
 controller.abort();assert.throws(()=>b.check(),/停止/);
 const t={turnIndex:1,userText:'问法',hadImage:false,actualAction:'clarify' as const,replyOrReason:'',sources:[],ms:1};
 assert.equal(diagnose({...t,serviceError:'超时'}),'模型服务异常');
 assert.equal(diagnose({...t,blockedByHandoff:1}),'接管后连带静默');
 assert.equal(diagnose({...t,failReason:'首轮附件与正式资料不符'}),'附件匹配错误');
 assert.equal(diagnose({...t,workflowIds:['库存'],failReason:'操作不符'},{...t,workflowIds:['库存']}),'上下文判断错误');
});

test('对照报告门槛、人工确认、分批生效和重启后撤回',async t=>{
 const c=cfg();c.kb.dir=await temp(t);
 const kb=new KnowledgeBaseRetriever([doc]),lab=new EvaluationLab(c,()=>kb,c.kb.dir);
 const make=(pass:boolean)=>({scenarios:[{id:'pilot-alias-1',title:'试点',turns:[{turnIndex:1,userText:group.aliases[0],
   passed:pass,aliasUsed:pass,actualAction:'answer',replyOrReason:'测试',sources:[],ms:1}]}],totalCheckpoints:1,passedCheckpoints:pass?1:0,
   serviceErrors:0,calls:1,tokens:100,metered:1,p95Ms:100,modelTurns:1} as Arm);
 const a=make(false),b=make(true),result=compareArms(a,b);
 assert.equal(result.eligible,true);assert.equal(compareArms(b,a).eligible,false);
 assert.equal(compareArms(a,{...b,p95Ms:140}).eligible,false);
 assert.equal(compareArms(a,{...b,serviceErrors:1}).eligible,false);
 const cmd={action:'release',percent:10,confirmed:true,group:group.id,id:'test'};
 await assert.rejects(lab.command(cmd),/通过试点/);
 await writeState(path.join(c.kb.dir,'index.json'),['test']);
 await writeState(path.join(c.kb.dir,'test.json'),{id:'test',kind:'pilot',group:group.id,sample:digest(trialSet(group)),at:Date.now(),env:environment(c,kb),result});
 await assert.rejects(lab.command({...cmd,confirmed:false}),/发布范围/);
 await assert.rejects(lab.command({...cmd,percent:100}),/10%/);
 await lab.command(cmd);
 const variants=new Set(Array.from({length:100},(_,i)=>kb.routePhrase?.(group.aliases[0],String(i))));
 assert.equal(variants.size,2);
 await lab.command({...cmd,percent:100});
 const restored=new KnowledgeBaseRetriever([doc]);
 await configurePhrases(c,restored,[]);
 assert.equal(restored.routePhrase?.(group.aliases[0],'s'),group.canonical);
 await lab.command({...cmd,percent:0});await configurePhrases(c,restored,[]);
 assert.equal(restored.routePhrase?.(group.aliases[0],'s'),undefined);
 c.ai.model+='-changed';
 await assert.rejects(lab.command(cmd),/通过试点/);
});

test('云端评测请求隔离、禁止重复任务、可停止，不写入七鱼会话',async t=>{
 const dir=await temp(t),c=cfg();c.kb.dir=dir;
 const server=createServer((_req,res)=>setTimeout(()=>res.end('{}'),150));
 await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
 t.after(()=>{server.closeAllConnections();server.close()});
 const addr=server.address();assert.ok(addr&&typeof addr==='object');
 c.ai.mode='llm';c.ai.baseUrl='http://127.0.0.1:'+addr.port+'/v1';
 const kb=new KnowledgeBaseRetriever([doc]),lab=new EvaluationLab(c,()=>kb,dir);
 await assert.rejects(lab.command({action:'run',kind:'pilot',limit:10,group:group.id}),/确认/);
 const start={action:'run',kind:'pilot' as const,confirmed:true,group:group.id,limit:1};
 await lab.command(start);await assert.rejects(lab.command(start),/等待/);
 lab.stop();for(let i=0;i<60&&lab.running;i++)await new Promise(r=>setTimeout(r,20));
 const v=await lab.view();assert.equal(v.job?.status,'已停止');assert.equal(v.run,undefined);
 assert.equal(kb.routePhrase,undefined);
});

test('现场发送确认数不足与错误操作单独排队，控制台评测接口沿用请求校验',async t=>{
 const c=cfg();c.kb.dir=await temp(t);
 const runtime=new RpaRuntimeController(c,new InMemorySessionStore(),new KnowledgeBaseRetriever([doc]));
 const app=Fastify();app.register(qualityRoutes,{runtime});t.after(()=>app.close());
 runtime.appendSessionMessage('s','test',{role:'visitor',text:'新到货怎么增加库存'});
 runtime.recordReply('s','test','新到货怎么增加库存','请直接用盘点','kb_rag_llm',undefined,2,1,['账实不符盘点'],['正式资料']);
 const data=(await app.inject({url:'/quality/data'})).json();
 assert.equal(data.evaluation.groups[0].percent,0);
 assert.ok(data.queue.some((r:{group:string})=>r.group==='发送异常'));
 assert.ok(data.queue.some((r:{group:string})=>r.group==='现场核对'));
 assert.equal((await app.inject({url:'/quality/lab',method:'POST',payload:{action:'run'}})).statusCode,403);
 assert.equal((await app.inject({url:'/quality/lab',method:'POST',headers:{'x-quality':'local'},payload:{action:'run',kind:'smoke',limit:1,confirmed:true}})).statusCode,400);
});
