import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import Fastify from 'fastify';
import {loadConfig} from '../src/config/env.js';
import {workflows} from '../src/domain/workflows.js';
import {ReplyOrchestrator} from '../src/ai/orchestrator.js';
import {InMemorySessionStore} from '../src/store/memoryStore.js';
import {KnowledgeBaseRetriever} from '../src/kb/retriever.js';
import {RpaRuntimeController} from '../src/rpa/runtimeState.js';
import {qualityRoutes} from '../src/rpa/quality.js';
import {fieldUpload,listFieldGuides,matchFieldGuide,reviewFieldGuide} from '../src/learning/fieldGuides.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=','base64');
async function fixture(t:import('node:test').TestContext){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clinic-guides-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const folder=path.join(dir,'.field-guides');
  await fs.mkdir(folder);
  for(const id of ['stock-expiry','stock-lookup','stock-arrival','prescription-instructions','billing-hold']){
    await fs.writeFile(path.join(folder,id+'.png'),png);
  }
  const config=loadConfig();
  config.kb.dir=dir;config.kb.enabled=true;config.kb.vectorEnabled=false;config.kb.maxReplyImages=2;
  config.ai.mode='echo';config.console.stateFile='';config.console.metricsFile='';
  const sources={
    采购入库纠错:'在采购入库打开对应采购入库单，点击修改，保存。 https://weixin.qq.com/sph/demo',
    新到货入库:'在采购入库录入药品和数量，核对后完成入库。',
    处方医嘱打印:'进入管理里的打印设置，勾选医嘱后保存。',
    收费挂单操作:'挂单之后可在收费页右下角点收费。',
  };
  const kb=new KnowledgeBaseRetriever(Object.entries(sources).map(([id,answer])=>{
    const rule=workflows.find(w=>w.id===id)!;
    return {id,source:rule.source??'光谱云诊标准常见回复库(图文版).docx > '+rule.title,
      content:rule.title+'\n'+answer,question:rule.title,answer,isFaq:!!rule.source,
      images:id==='采购入库纠错'?['official.png']:[]};
  }));
  const bot=new ReplyOrchestrator({config,kbRetriever:kb,store:new InMemorySessionStore(),
    replyGenerator:{async generateReply(){return '[NEED_HANDOFF]'}}});
  const ask=(userText:string)=>bot.decide({userText,uid:'qa',sessionId:userText,deferState:true});
  return {config,kb,folder,dir,ask,guides:await listFieldGuides(dir)};
}

test('完整窗口标注图保留原始尺寸和字节，超出尺寸限制时阻止上传',async t=>{
  const {dir,folder}=await fixture(t);
  const file=path.join(folder,'stock-expiry.png');
  const header=Buffer.from(png);
  header.writeUInt32BE(2560,16);
  header.writeUInt32BE(1392,20);
  await fs.writeFile(file,header);
  const guide=(await listFieldGuides(dir)).find(g=>g.id==='stock-expiry')!;
  assert.ok(guide);
  await reviewFieldGuide(dir,{...guide,enabled:true,confirmed:true});
  const [ref]=(await matchFieldGuide(dir,guide.workflow,guide.sample))!.refs;
  assert.deepEqual((await fieldUpload(dir,ref))?.buffer,header);
  header.writeUInt32BE(3841,16);
  await fs.writeFile(file,header);
  assert.equal((await listFieldGuides(dir)).some(g=>g.id===guide.id),false);
  await assert.rejects(fieldUpload(dir,ref),/取消上传/);
});

test('四类实操图均需审核，原单修改保留正式图和视频，新增、挂单、医嘱不串图',async t=>{
  const {dir,guides,ask}=await fixture(t);
  assert.equal(guides.length,4);
  for(const g of guides){
    assert.equal(g.enabled,false);
    assert.equal(await matchFieldGuide(dir,g.workflow,g.sample),undefined);
    await assert.rejects(reviewFieldGuide(dir,{...g,enabled:true}),/确认/);
    await reviewFieldGuide(dir,{...g,enabled:true,confirmed:true});
    assert.equal(await matchFieldGuide(dir,g.workflow,g.sample,'手机'),undefined);
    const result=await ask(g.sample);
    assert.equal(result.action,'reply',g.id);
    assert.match(result.guideScope!,/电脑实操图/);
    const ref=result.replyImages?.find(x=>x.startsWith('field-guide:'))!;
    assert.equal(ref.split(':')[1],g.images[0]);
    assert.deepEqual((await fieldUpload(dir,ref))?.buffer,png);
    if(g.id==='stock-expiry'){
      assert.match(result.replyText,/有效日期.*铅笔/s);
      assert.match(result.replyText,/weixin\.qq\.com/);
      assert.deepEqual(result.replyImages,['official.png',ref]);
    }
    if(g.id==='stock-arrival'){
      assert.match(result.replyText,/采购入库.*手动入库/s);
      assert.doesNotMatch(result.replyText,/盘点/);
    }
  }
  for(const q of ['采购入库单进价填错了怎么修改','采购入库有效期填错了但修改按钮灰色','采购入库数量怎么改','手机上采购入库有效期录错了怎么改']){
    assert.equal(await matchFieldGuide(dir,'采购入库纠错',q),undefined);
  }
  assert.equal(await matchFieldGuide(dir,'收费挂单操作','收费挂单怎么退费'),undefined);
  assert.equal(await matchFieldGuide(dir,'处方医嘱打印','处方医嘱怎么打印，另外收费单怎么打'),undefined);
});

test('截图变动或停用后旧草稿不得上传，预览按审核版本隔离',async t=>{
  const {dir,folder,guides,config,kb}=await fixture(t);
  const g=guides.find(v=>v.id==='stock-expiry')!;
  const app=Fastify();t.after(()=>app.close());
  app.register(qualityRoutes,{runtime:new RpaRuntimeController(config,new InMemorySessionStore(),kb)});
  const url='/quality/field-guides';
  const payload={id:g.id,version:g.version,enabled:true,confirmed:true};
  assert.equal((await app.inject({method:'POST',url,payload})).statusCode,403);
  const review=(enabled:boolean)=>app.inject({method:'POST',url,headers:{'x-quality':'local'},payload:{...payload,enabled}});
  assert.equal((await review(true)).statusCode,200);
  const ref=(await matchFieldGuide(dir,g.workflow,g.sample))!.refs[0];
  assert.equal((await app.inject({url:g.urls[0],headers:{'sec-fetch-site':'cross-site'}})).statusCode,403);
  assert.deepEqual((await app.inject(g.urls[0])).rawPayload,png);
  assert.equal((await review(false)).statusCode,200);
  await assert.rejects(fieldUpload(dir,ref),/取消上传/);
  assert.equal((await review(true)).statusCode,200);
  await fs.appendFile(path.join(folder,'stock-lookup.png'),'changed');
  assert.equal((await app.inject(g.urls[0])).statusCode,404);
  assert.equal((await review(true)).statusCode,400);
  assert.equal(await matchFieldGuide(dir,g.workflow,g.sample),undefined);
  await assert.rejects(fieldUpload(dir,ref),/取消上传/);
});
