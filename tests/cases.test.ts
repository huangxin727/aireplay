import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { extractCase, extractCasesFromTimeline, mergeMessagesByGroup, sessionGroupKey, validCase } from '../src/learning/cases.js';
import { loadKnowledgeDirectory } from '../src/kb/loader.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import {reviewResources} from '../src/learning/resources.js';
import {triageGap} from '../src/learning/gapReview.js';

test('补核只关联存在的资料，区分明确操作、同主题与无图场景',()=>{
 const title='药品类型选错了如何修改？请区分不同情况说明。';
 const file='光谱云诊标准常见回复库(图文版).docx';
 const media=reviewResources([
  {id:'type',source:file+' > '+title,question:title,content:title+'\n分情况核对。',isFaq:false,images:['type.png']},
  {id:'print',source:'光谱云诊系统操作手册.docx',content:'打印设置',isFaq:false,manual:{
   id:12,module:'打印',title:'如何打印收费单等资料',steps:[{text:'纸张规格',images:['print.png']}]}},
  {id:'v',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',isFaq:true,
    question:'[操作小视频] 采购入库没有药品如何解决？',content:'https://weixin.qq.com/sph/test'}
 ]);
 const type='中药饮片入库录入成中药颗粒开方了，怎么修改老师？';
 const result=media.match(type,'');
 assert.equal(media.sections.find(s=>s.id===result.manual[0]?.id)?.title,title);
 assert.equal(media.triage(type,result)?.category,'补充候选');
 const size='单据打印尺寸太大，在哪里核对纸张规格？';
 assert.equal(media.triage(size,media.match(size,''))?.category,'补充同主题');
 assert.deepEqual(media.match('入库时输入药品名称搜不到或添加不上','').videos,[0]);
 assert.equal(reviewResources([]).match(type,'').manual.length,0);
 for(const q of ['采购入库单如何操作部分退货？','单位规格录入错误，要怎么修改','病历忘记上传附件如何补传','报损选错药品能否撤销']){
  const r=media.match(q,'');
  assert.equal(r.manual.length+r.videos.length,0,q);
  assert.equal(media.triage(q,r)?.category,'待补资料');
 }
 assert.equal(triageGap('无线扫码枪扫码有滴声但电脑没反应').category,'可先文字处理');
 assert.equal(triageGap('客户申请开通语音问诊功能').category,'人工核实');
 assert.equal(triageGap('库存没变').category,'需追问');
});

test('案例复核按入库方式匹配手册和官方视频，隔离外部链接和本地路径',()=>{
  const base={source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',isFaq:true,question:'[教学视频] 药品手动入库。'};
  const url='https://weixin.qq.com/sph/demo';
  const media=reviewResources([
    {...base,id:'1',content:url},
    {...base,id:'2',content:'https://other.example/video'},
    {...base,id:'3',content:url+'Fake',source:'会话高频补充问题.docx'},
    {...base,id:'4',content:'https://weixin.qq.com/sph/trace',question:'如何采集追溯码'},
    {...base,id:'5',content:'手动入库',source:'光谱云诊系统操作手册.docx',
      manual:{id:7,module:'库存',title:'手动入库',steps:[{text:'采购入库',images:['private-path.png']}]}}
  ]);
  assert.equal(media.catalog.videos.length,2);
  const choice={key:media.catalog.manual[0].key,note:'核对采购信息'};
  assert.ok(media.valid([choice]));
  assert.ok(!media.valid([choice,choice]));
  assert.ok(!media.valid([{...choice,note:'患者姓名张某'}]));
  assert.ok(!JSON.stringify(media.catalog).includes('private-path'));
  const result=media.match('店里新到货，怎么增加库存？','');
  assert.equal(result.manual[0].id,7);
  assert.equal(media.catalog.videos[result.videos[0]].url,url);
  assert.deepEqual(media.match('打印机坏了',''),{manual:[],videos:[]});
  assert.deepEqual(media.match('追溯码提示异常','').videos,[1]);
});

test('采购入库纠错只推荐对应的修改图文和关联视频，缺资料时不推荐新增入库',()=>{
  const question='供应商、入库数量、进价、生产日期或有效期入库填错了如何修改？';
  const source='七鱼官方常用语知识库.xlsx[七鱼官方常用语]';
  const url='https://weixin.qq.com/sph/edit';
  const add={id:'add',source,isFaq:true,question:'药品手动入库',content:'https://weixin.qq.com/sph/add'};
  const media=reviewResources([add,
    {...add,id:'edit',question:'进价、数量等信息录错了该如何修改？',content:url},
    {id:'faq',question,source:'光谱云诊标准常见回复库(图文版).docx > '+question,isFaq:false,
     content:question+'\n打开单据修改保存\n视频：'+url,images:['a.png','b.png']}]);
  for(const issue of ['采购入库时把药品有效期填错了，如何修改？','药品有效期录错了，在哪修改？','采购入库的进价怎么改','入库单数量填错']){
    const match=media.match(issue,'');
    assert.deepEqual(match.videos,[1]);
    assert.equal(media.catalog.manual.find(s=>s.id===match.manual[0].id)?.steps[0].images.length,2);
    assert.deepEqual(reviewResources([add]).match(issue,''),{manual:[],videos:[]});
  }
  assert.deepEqual(media.match('采购入库重复入库怎么退货',''),{manual:[],videos:[]});
});

const history = ['打印尺寸不对','哪种单据？','收费小票','请点击打印设置选择纸张','可以了，谢谢'].map((msg,i)=>({
  msg,from:i%2===0?1:0,time:i,mType:1,
}));
test('同类资料必须先预览，排除反例，拒绝过期核准，停用立即恢复',async t=>{
 const {createDesk}=await import('../src/learning/desk.js');
 const {guideScope,readRules,resolveRule}=await import('../src/learning/guideRules.js');
 const {default:ExcelJS}=await import('exceljs');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'guide-test-'));
 const kb=path.join(root,'kb');await fs.mkdir(kb);
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const book=new ExcelJS.Workbook();
 book.addWorksheet('七鱼官方常用语').addRows([['模块','问题','答案'],['教学视频','如何进行全量盘点？','https://weixin.qq.com/sph/test']]);
 await book.xlsx.writeFile(path.join(kb,'七鱼官方常用语知识库.xlsx'));
 const question='全量盘点怎么下载盘点表';
 const demo=history.map((m,i)=>({...m,msg:[question,'请问在哪个页面操作？','库存管理','请点击全量盘点下载模板','可以了，谢谢'][i]}));
 await fs.writeFile(path.join(root,'message_1.json'),JSON.stringify({demo}));
 const app=await createDesk(kb,root,root);
 t.after(()=>app.close());
 const headers={host:'127.0.0.1'};
 const page=await app.inject({url:'/quality/cases',headers});
 const data=JSON.parse(page.body.split('const data=')[1].split(', el=id=>')[0]);
 const {id,revision}=data.cases[0];
 const keys=[data.catalog.videos[0].key];
 const submit=(extra:object)=>app.inject({method:'POST',url:'/guide-rules',headers:{...headers,'x-review-token':data.token},
  payload:{id,revision,keys,action:'preview',exclude:'退货',counter:'怎么操作临时盘点',...extra}});
 assert.equal((await submit({action:'publish',confirmed:true})).statusCode,409);
 assert.equal((await submit({counter:question})).statusCode,400);
 assert.equal((await submit({keys:['wrong']})).statusCode,400);
 const result=await submit({});
 assert.equal(result.statusCode,200,result.body);
 const {preview,matches}=result.json();
 assert.equal(matches.length,1);
 assert.equal((await readRules(kb)).length,0);
 const request={action:'publish',confirmed:true,preview};
 assert.equal((await submit({...request,exclude:'医保'})).statusCode,409);
 const published=await submit(request);
 assert.equal(published.statusCode,200);
 assert.equal((await submit(request)).statusCode,409);
 const media=reviewResources(await loadKnowledgeDirectory(kb));
 const rules=await readRules(kb);
 assert.deepEqual(resolveRule(media,rules,question)?.urls,['https://weixin.qq.com/sph/test']);
 const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
 const {loadConfig}=await import('../src/config/env.js');
 const {InMemorySessionStore}=await import('../src/store/memoryStore.js');
 const config=loadConfig();config.ai.mode='echo';config.kb.dir=kb;config.kb.enabled=true;config.kb.vectorEnabled=false;
 const title='请说明全量盘点的操作方法和适用场景。盘点表如何填写？';
 const kbRetriever=new KnowledgeBaseRetriever([...(await loadKnowledgeDirectory(kb)),{
  id:'full',isFaq:false,source:'光谱云诊标准常见回复库(图文版).docx > '+title,question:title,
  content:title+' 实际包装数量和实际拆零数量，下载盘点表。'
 }]);
 const bot=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever,
  replyGenerator:{async generateReply(){throw Error('不应依赖外部模型')}}});
 const decide=()=>bot.decide({uid:'test',sessionId:'test',userText:question});
 const live=await decide();
 assert.ok(live.action==='reply'&&live.guideScope===guideScope(question));
 assert.equal(live.replyText.split('https://weixin.qq.com/sph/test').length,2);
 for(const other of ['手机全量盘点怎么下载','退货后全量盘点','怎么临时盘点','采购入库有效期如何修改'])assert.equal(resolveRule(media,rules,other),undefined);
 assert.equal(guideScope('店里新到货如何增加库存'),undefined);
 assert.equal(guideScope('打印机坏了'),undefined);
 assert.equal(resolveRule(reviewResources([]),rules,question),undefined);
 assert.equal((await submit({action:'disable',version:published.json().rule.version})).statusCode,200);
 assert.equal(resolveRule(media,await readRules(kb),question),undefined);
 const after=await decide();
 assert.ok(after.action==='reply'&&!after.guideScope);
});

const sample = {id:'abcdef0123456789',status:'approved',issue:'打印尺寸不对',
  scope:'电脑收费端',steps:'检查纸张尺寸',evidence:'操作手册打印章'};

test('按时间重建对话，否定反馈、自动回复与隐私信息不得作为成功案例',()=>{
  assert.equal(extractCase([...history].reverse())?.turns,5);
  for (const msg of ['还是不行','谢谢','可以了吗？','好了，但是还有问题']) {
    assert.equal(extractCase([...history.slice(0,4),{...history[4],msg}]),undefined);
  }
  assert.equal(extractCase(history.map((m,i)=>({...m,autoReply:i===3?1:0}))),undefined);
  assert.equal(extractCase([...history,{...history[4],time:8,msg:'还是不行'}]),undefined);
  assert.equal(extractCase([{...history[0],msg:'电话 １３８-００００-００００'},...history]),undefined);
  const marked = extractCase([...history,{...history[2],mType:2,msg:'https://private'}]);
  assert.equal(marked?.images,true);
  assert.ok(!marked?.conversation.includes('private'));
});

test('审核状态、依据、隐私和用药风险校验',()=>{
  assert.ok(validCase(sample));
  for (const patch of [{status:'pending'},{scope:''},{evidence:''},{steps:'患者姓名张某某'},{issue:'药品剂量怎么改'}]) {
    assert.equal(validCase({...sample,...patch}),false);
  }
});

test('隔离目录中验证发布、重复发布、拦截未知来源及辅助检索',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qiyu-case-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const kb=path.join(root,'knowledge');
  await fs.mkdir(path.join(root,'drafts'));
  await fs.writeFile(path.join(root,'drafts/case-candidates.json'),JSON.stringify({cases:[{id:sample.id}]}));
  const publish=async(rows:unknown[])=>{
    await fs.writeFile(path.join(root,'input.json'),JSON.stringify(rows));
    return spawnSync(process.execPath,['--import',import.meta.resolve('tsx'),path.resolve('src/learning/publishCases.ts'),'input.json'],
      {cwd:root,env:{...process.env,KB_DIR:kb},encoding:'utf8'});
  };
  assert.notEqual((await publish([sample,{...sample,id:'0123456789abcdef'}])).status,0);
  assert.deepEqual(await loadKnowledgeDirectory(kb),[]);
  const first=await publish([sample]);
  assert.equal(first.status,0,first.stderr);
  const {toggleBatch}=await import('../src/learning/caseBatches.js');
  const batch=first.stdout.match(/发布批次 ([a-f0-9-]+)/)![1];
  await toggleBatch(path.join(kb,'.reviewed-cases'),batch,true);
  assert.deepEqual(await loadKnowledgeDirectory(kb),[]);
  await toggleBatch(path.join(kb,'.reviewed-cases'),batch,false);
  assert.match((await publish([sample])).stdout,/新增 0/);
  assert.notEqual((await publish([{...sample,steps:'替换内容'}])).status,0);
  await fs.writeFile(path.join(kb,'.reviewed-cases','0123456789abcdef.json'),JSON.stringify({...sample,id:'0123456789abcdef',status:'pending'}));
  const items=await loadKnowledgeDirectory(kb);
  assert.equal(items.length,1);
  const index=new KnowledgeBaseRetriever(items);
  assert.equal(index.size,0);
  assert.equal(index.search(sample.issue).length,0);
  assert.equal(index.searchCases(sample.issue,0.7)[0].item.id,'case-'+sample.id);
});

test('按群聊名称合并跨时段多条会话，并支持长会话多子片段提炼与匿名访客隔离',()=>{
  assert.notEqual(sessionGroupKey('a',{userName:'同名群',foreignId:'one'}),sessionGroupKey('b',{userName:'同名群',foreignId:'two'}));
  const audit:import('../src/learning/cases.js').Candidate[]=[];
  assert.deepEqual(extractCasesFromTimeline([
    {time:1,from:1,mType:1,msg:'收费单打印怎么修改纸张'},
    {time:2,from:0,mType:1,msg:'请进入打印设置选择收费单并设置纸张大小保存'}
  ],undefined,audit),[]);
  assert.equal(audit[0]?.unconfirmed,true);
  // 匿名访客不会按默认名错误合并
  assert.notEqual(
    sessionGroupKey('s1',{userName:'访客',foreignId:'f1'}),
    sessionGroupKey('s2',{userName:'访客',foreignId:'f2'}),
  );
  // 同群聊名称的不同 sessionId 合并到同一时间线
  const t0=1_700_000_000_000;
  const sessionMessages=new Map([
    ['s1',[
      {id:1,from:1,mType:1,time:t0,msg:'处方打印不显示医嘱怎么弄'},
      {id:2,from:0,mType:1,time:t0+60_000,msg:'在管理页面的打印设置里勾选医嘱后保存试下'},
    ]],
    ['s2',[
      // 跨 sessionId 在 5 分钟内续聊确认解决
      {id:3,from:1,mType:1,time:t0+5*60_000,msg:'可以了谢谢'},
      // 隔 2 小时后同一群聊又问了新问题并解决
      {id:4,from:1,mType:1,time:t0+2*3600_000,msg:'入库追溯码漏扫了在哪里补录'},
      {id:5,from:0,mType:1,time:t0+2*3600_000+60_000,msg:'进入库存信息点击药品在批次信息里选择追溯码补录保存'},
      {id:6,from:1,mType:1,time:t0+2*3600_000+120_000,msg:'弄好了'},
    ]],
  ]);
  const metas=new Map([
    ['s1',{id:'s1',userName:'示例诊所售后群'}],
    ['s2',{id:'s2',userName:'示例诊所售后群'}],
  ]);
  const merged=mergeMessagesByGroup(sessionMessages,metas);
  assert.equal(merged.size,1);
  const cases=extractCasesFromTimeline([...merged.values()][0]);
  assert.equal(cases.length,2);
  assert.equal(cases[0].module,'打印');
  assert.equal(cases[1].module,'追溯码');
});

test('案例学习台隔离审核草稿、拒绝旧版本、发布前后复测并停用',async t=>{
  const {createDesk}=await import('../src/learning/desk.js');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qiyu-desk-'));
  const kb=path.join(root,'kb'),folder=path.join(root,'drafts');
  await fs.mkdir(kb);
  await fs.writeFile(path.join(root,'message_1.json'),JSON.stringify({demo:history}));
  const app=await createDesk(kb,folder,root);
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true})});
  const headers={host:'127.0.0.1'};
  const page=async()=>{
   const r=await app.inject({url:'/quality/cases',headers});
   assert.equal(r.statusCode,200);
   return JSON.parse(r.body.split('const data=')[1].split(', el=id=>')[0]);
  };
  const {cases:[c],token}=await page();
  const select=(rows:unknown,version='')=>app.inject({method:'POST',url:'/resources',
    headers:{...headers,'x-review-token':token},payload:{id:c.id,revision:c.revision,version,rows}});
  assert.equal((await select([{key:'unknown',note:''}])).statusCode,400);
  const cleared=await select([]);
  assert.equal(cleared.statusCode,200);
  assert.deepEqual((await page()).cases[0].selection.rows,[]);
  assert.equal((await select(null)).statusCode,409);
  assert.equal((await select(null,cleared.json().version)).statusCode,200);
  assert.equal((await page()).cases[0].selection.rows,null);
  const submit=(action:string,version='',extra={},secret=token)=>app.inject({
    method:'POST',url:'/review',headers:{...headers,'x-review-token':secret},
    payload:{...sample,id:c.id,revision:c.revision,version,action,...extra}
  });
  assert.equal((await submit('save','',{},'fake')).statusCode,403);
  assert.equal((await submit('save','',{steps:'患者姓名张某'})).statusCode,400);
  const saved=await submit('save');
  assert.equal(saved.statusCode,200,saved.body);
  const {version}=saved.json();
  assert.equal((await page()).cases[0].saved.issue,sample.issue);
  assert.equal((await submit('publish')).statusCode,409);
  assert.equal((await submit('publish',version,{revision:'old'})).statusCode,409);
  assert.equal((await submit('publish',version,{issue:'店里新到货，怎么增加库存？'})).statusCode,400);
  assert.equal((await loadKnowledgeDirectory(kb)).length,0);
  const ready=await submit('publish',version);
  assert.equal(ready.statusCode,200,ready.body);
  assert.equal((await page()).cases[0].stage,'approved');
  const {batch,version:next}=ready.json();
  const audit=JSON.parse(await fs.readFile(path.join(kb,'.reviewed-cases','.batches',batch+'.replay.json'),'utf8'));
  assert.equal(audit.checks.boundaries,5);
  assert.equal((await submit('disable',next)).statusCode,200);
  assert.equal((await page()).cases[0].stage,'disabled');
  assert.equal((await loadKnowledgeDirectory(kb)).length,0);
});

test('抽查样本和未核对原图均不能写入案例库',async()=>{
 const {checkedPublish}=await import('../src/learning/checkedPublish.js');
 const c={...extractCase(history)!,id:sample.id};
 for(const patch of [{images:true},{unconfirmed:true}]){
  await assert.rejects(checkedPublish('unused',[{...c,...patch}],[sample]),/原图/);
 }
});

test('AI 草稿只保留逐字核对过的证据，区分冲突、缺条件和待核图',async()=>{
 const {checkStudy}=await import('../src/learning/study.js');
 const c=extractCase(history)!;
 const quote='在打印设置里核对纸张大小。';
 const v={issue:'打印尺寸不对怎么办',scope:'电脑端打印',steps:'核对纸张大小',quote,verdict:'支持',source:1,reason:'核对原文'};
 const docs=[{title:'打印说明',body:quote}];
 assert.equal(checkStudy(v,docs,c).verdict,'有资料佐证');
 assert.equal(checkStudy({...v,quote:'虚构一段没有的原文'},docs,c).evidence,'');
 assert.equal(checkStudy({...v,source:2},docs,c).verdict,'待核对');
 assert.equal(checkStudy(v,docs,{...c,images:true}).verdict,'待核对');
 assert.equal(checkStudy({...v,verdict:'冲突'},docs,c).verdict,'疑似冲突');
 assert.equal(checkStudy({...v,issue:'可以部分上传吗'},docs,c).verdict,'待核对');
 assert.equal(checkStudy({...v,steps:'患者姓名张某某'},docs,c).steps,'');
 const missing='设置了进价加成的药品会自动锁定库存';
 assert.equal(checkStudy({...v,quote:missing},[{title:'库存',body:missing}],c).verdict,'待核对');
});

test('业务冲突和重复追问指标按实际动作计算',async()=>{
 const {conflicts}=await import('../src/learning/conflicts.js');
 const {metrics}=await import('../src/learning/impact.js');
 assert.ok(conflicts('店里新到货怎么增加库存','直接用临时盘点增加数量').length);
 assert.ok(conflicts('打印机坏了','请重新设置纸张').length);
 assert.equal(conflicts('打印机坏了','建议联系厂家售后').length,0);
 assert.ok(conflicts('已接诊怎么删除','可以删除接诊记录').length);
 const m=metrics([{before:'clarify',after:'answer',follow:true},{before:'handoff',after:'clarify',follow:false}]);
 assert.deepEqual(m.before,{handoff:1,clarify:1,repeat:1});
 assert.deepEqual(m.after,{handoff:0,clarify:1,repeat:0});
});
