import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {dailyReview,dayStart,beijingDate,displaySolution,type DailyExport} from '../src/learning/dailyReview.js';
import {createDesk} from '../src/learning/desk.js';
import {readArchive} from '../src/learning/archiveReview.js';
import {dailyTriage,canSearchIssue} from '../src/learning/dailyTriage.js';
import {dailyLesson,practiceQuestion} from '../src/learning/dailyPractice.js';
import {KnowledgeBaseRetriever} from '../src/kb/retriever.js';
import {editTitle} from '../src/domain/workflows.js';
import {reviewResources} from '../src/learning/resources.js';
import {practiceAlias,priorUploadCheck} from '../src/learning/dailyPractice.js';
import {compareContext,contextReview,type PairInput} from '../src/evaluation/contextPairs.js';
import {concernQuestion,solutionSteps} from '../src/ai/solutionFollowUp.js';

const date='2026-12-22',start=dayStart(date);
const msg=(from:number,msg:string,offset:number,mType=1)=>({from,msg,time:start+offset,mType});
const issue='采购入库单的有效期录错了怎么修改';
test('虚构对照每组只改变上下文，失败不重试、不进入配对成绩，命中关键词后仍标记风险',async()=>{
 const inputs:PairInput[]=[];
 const report=await compareContext('mock',async input=>{
   inputs.push(input);
   if(inputs.length===3)throw Error('sensitive detail');
   return inputs.length===2?'先核实上传结果，可能覆盖已有记录':'请确认';
 });
 assert.equal(report.calls,8);
 assert.equal(report.paired,3);
 for(let i=0;i<8;i+=2){
   assert.deepEqual(inputs[i],[inputs[i+1][0],inputs[i+1][3]]);
   assert.equal(inputs[i+1].length,4);
 }
 assert.doesNotMatch(JSON.stringify(report),/sensitive detail/);
 assert.equal(report.rows[0].context.pass,true);
 assert.match(contextReview(report).rows[0].contextRisk!,/未提供/);
});
test('跨会话盘存线索只问确认，不把同群多主题、日后消息和切换话题当成依据',()=>{
 const c=dailyReview(fixture(),date,'7').cases[0];
 c.issue='一个月点一次会不会影响数据';
 c.daily!.refs=['15:39 · 12345'];
 c.daily!.clues=['15:00 · 12344 盘存上传'];
 assert.match(priorUploadCheck(c)!.question,/盘存上传.*吗/);
 assert.equal(priorUploadCheck({...c,issue:'另外打印机会影响数据吗'}),undefined);
 c.daily!.clues.push('15:29 · 43210 其他');
 assert.equal(priorUploadCheck(c),undefined);
 c.daily!.clues=['16:40 · 54321 盘存上传'];
 assert.equal(priorUploadCheck(c),undefined);
 assert.deepEqual(solutionSteps('请核对【盘存上传】'),['盘存上传']);
 assert.deepEqual(solutionSteps('不是盘存上传'),[]);
 assert.match(concernQuestion('点盘存上传会影响数据吗'),/上一次.*盘存上传.*提示/);
});
test('原问回测要求正式依据，采购单修改首轮优先配修改图与视频，经验只从明确恢复的同动作记录生成',()=>{
 const c=dailyReview(fixture(),date,'7').cases.find(c=>c.issue===issue)!;
 const items=[{id:'edit',source:'光谱云诊标准常见回复库(图文版).docx > '+editTitle,
  isFaq:false,question:editTitle,content:editTitle+'\n进入采购入库单，点击修改并核对后保存。\nhttps://weixin.qq.com/sph/stockedit',
  images:['image1','image2']}];
 const kb=new KnowledgeBaseRetriever(items);
 const alias=practiceAlias('入库单上有效期敲岔了咋办',kb);
 assert.equal(alias?.workflow,'采购入库纠错');
 assert.match(alias!.preview.reply!,/修改有效期/);
 for(const text of ['不是入库单上有效期敲岔了咋办','入库单上有效期敲岔了还要退货','入库单上数量和有效期敲岔了咋办','入库单上有效期敲岔了咋办，手机号123456789']){
  assert.equal(practiceAlias(text,kb),undefined);
 }
 assert.equal(practiceAlias('入库单上有效期敲岔了咋办',new KnowledgeBaseRetriever([])),undefined);
 const trial=practiceQuestion(issue,kb);
 assert.equal(trial.route,'有操作指引',JSON.stringify(trial));
 assert.match(trial.reply!,/修改有效期/);
 assert.deepEqual(trial.media,['截图 2 张','操作视频']);
 assert.doesNotMatch(JSON.stringify(trial),/image1|https:/);
 const preview=practiceQuestion(issue,kb,reviewResources(items));
 assert.equal(preview.video,'https://weixin.qq.com/sph/stockedit');
 assert.deepEqual(preview.screenshots,['/quality/manual/1/0/0','/quality/manual/1/0/1']);
 assert.equal(dailyLesson(c,trial)?.steps,trial.reply);
 for(const patch of [{images:true},{unconfirmed:true},{solution:'进入采购入库单点击退货修改'}]){
  assert.equal(dailyLesson({...c,...patch},trial),undefined);
 }
 const absent=practiceQuestion(issue,new KnowledgeBaseRetriever([]));
 assert.equal(absent.route,'核对资料');
 assert.equal(absent.reply,undefined);
 assert.equal(dailyLesson(c,absent),undefined);
});
test('不凭截图猜测步骤，已知道卡点时不重复问供应商或入库状态',()=>{
 const kb=new KnowledgeBaseRetriever([]);
 assert.equal(practiceQuestion('??',kb).route,'需看原记录');
 assert.equal(practiceQuestion('库存数量不对',kb).route,'先追问');
 const symptom=practiceQuestion('供应商已经上传了，发货单还是选不了',kb);
 assert.match(symptom.reply!,/状态或提示/);
 assert.doesNotMatch(symptom.reply!,/供应商|上传了吗/);
 assert.match(practiceQuestion('盘存上传会不会影响数据',kb).reply!,/别重复上传/);
 assert.equal(practiceQuestion('拍单识别失败',kb).route,'人工核实');
});
test('归档只读按会话和消息编号核对，排除其他坐席、旧状态和敏感字段',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'daily-archive-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const file=path.join(folder,'test.db');
 const db=new DatabaseSync(file);
 try{
  db.exec('CREATE TABLE sessions(session_id TEXT PRIMARY KEY, ai_stage TEXT, ai_stage_at INTEGER, ai_stage_detail TEXT, messages_json TEXT)');
  const insert=db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)');
  insert.run('session-101','error',start+4,'七鱼未确认发送结果，原始日志',JSON.stringify([
    {role:'visitor',messageId:'ID1',time:start+1,text:'原始内容'},
    {role:'staff',messageId:'ID2',time:start+2},
    {role:'ai',time:start+3,evidence:{source:'clarify · 人工确认发送',expectedImages:2,sentImages:1,sources:['原始链接']}},
  ]));
  insert.run('session-102','draft_ready',start+7,'','[]');
  insert.run('session-105','error',start+18,'模型请求失败','[]');
  insert.run('session-103','error',start+14,'发送未提交','[]');
  insert.run('session-100106','error',start+30,'发送未提交','[]');
 } finally {db.close()}
 const before=await fs.readFile(file);
 const raw=fixture();
 Object.assign(raw.messages['101'][0],{id:'ID1'});
 Object.assign(raw.messages['101'][1],{id:'ID2'});
 const archive=readArchive(file,raw,start,start+86400000,'7');
 assert.deepEqual(await fs.readFile(file),before);
 assert.equal(archive.has('103'),false);
 assert.equal(archive.get('106')?.found,false);
 assert.equal(archive.get('101')?.matched,1);
 assert.equal(archive.get('101')?.comparable,2);
 assert.ok(!archive.get('105')?.signals.includes('模型请求异常'));
 const batch=dailyReview(raw,date,'7',archive);
 const triage=dailyTriage(batch.cases[0],false);
 assert.equal(triage.queue,'核对发送');
 for(const flag of ['截图发送确认不全','部分消息编号未对应','人工确认发送','归档时草稿待确认','发送结果未确认']){
   assert.ok(triage.signals.includes(flag),flag);
 }
 assert.doesNotMatch(JSON.stringify(batch),/原始|ID1|ID2|session-101/);
});

test('新旧复盘快照都跳过礼貌收尾，保留上一次实质回复',()=>{
 const raw=fixture();
 raw.messages['105']=[msg(1,'请问会不会影响数据',17),msg(0,'一个月点一次呢',18),msg(1,'好的',19),msg(0,'嗯嗯',20)];
 const c=dailyReview(raw,date,'7').cases.find(c=>c.issue.includes('数据'))!;
 assert.equal(c.solution,'一个月点一次呢');
 assert.equal(displaySolution({...c,solution:'嗯嗯'}),c.solution);
 assert.ok(dailyTriage(c,false).signals.includes('数据影响待解释'));
});
test('客户顾虑和同标识后续受阻优先回查，不凭问号或图片判断知识库未覆盖',()=>{
 const c=dailyReview(fixture(),date,'7').cases[1];
 c.daily!.outcome='待验证';
 c.issue='一个月点一次是否影响数据';
 c.solution='一个月点一次呢';
 assert.equal(dailyTriage(c,false).queue,'核对上下文');
 assert.ok(dailyTriage(c,false).signals.includes('数据影响待解释'));
 c.issue='??';
 assert.equal(canSearchIssue(c.issue),false);
 assert.ok(!dailyTriage(c,false).signals.includes('本地未匹配资料'));
 c.daily!.clues=['00:10 · 12345 码上放心（出现受阻反馈）'];
 assert.ok(dailyTriage(c,true).signals.includes('另开会话后续受阻'));
 assert.equal(c.daily?.outcome,'待验证');
});
function fixture():DailyExport{
 return {
  sessions:{
   '101':{staffId:7,userId:1,startTime:start},
   '102':{staffId:7,userId:1,startTime:start+5,relatedId:101,relatedType:3},
   '103':{staffId:8,userId:1,startTime:start+9,relatedId:102,relatedType:4},
   '104':{staffId:8,userId:1,startTime:start+14},
   '105':{staffId:7,userId:2,startTime:start+16,relatedId:103,relatedType:4},
   '106':{staffId:7,userId:2,startTime:start+21},
  },messages:{
   '101':[msg(1,'发货单怎么导入',1),msg(1,'secret',2,2)],
   '102':[msg(0,'请核实供应商是否上传',6)],
   '103':[msg(1,'供应商上传啦',10),msg(0,'请按照拍单入库视频操作 https://example.org/private',11),msg(1,'导不入',12),msg(0,'请重新点击拍单入库',13)],
   '104':[msg(1,'盘存上传有影响吗',15)],
   '105':[msg(1,issue,17),msg(0,'进入采购入库单点击修改并保存',18),msg(1,'刚刚又试了，可以了',19),msg(1,'谢谢你们[抱拳][抱拳]',19.5),msg(0,'不客气',20)],
   '106':[msg(1,'谢谢',22)]
  }
 };
}
test('北京时间按日取数，关联转接与仅有客服的续聊，另开会话只提供线索',()=>{
 assert.equal(beijingDate(start-1),'2026-12-21');
 assert.throws(()=>dayStart('2026-02-30'));
 const data=fixture();
 data.messages['101'].push(msg(1,'下个自然日',86400000),data.messages['101'][0]);
 const batch=dailyReview(data,date,'7');
 assert.equal(batch.selected,4);
 assert.equal(batch.skipped,1);
 assert.equal(batch.cases.length,2);
 const [failed,ok]=batch.cases;
 assert.equal(failed.daily!.refs.length,3);
 assert.equal(failed.daily!.outcome,'仍未解决');
 assert.equal(failed.turns,7);
 assert.equal(failed.unconfirmed,true);
 assert.match(failed.daily!.clues[0],/盘存上传/);
 assert.match(failed.conversation,/供应商是否上传/);
 assert.doesNotMatch(failed.conversation,/secret|private|下个自然日|盘存上传|有效期/);
 assert.equal(ok.daily?.outcome,'明确恢复');
 assert.equal(ok.unconfirmed,false);
 assert.equal(ok.solution,'进入采购入库单点击修改并保存');
 assert.equal(ok.daily?.refs.length,1);
 assert.deepEqual(dailyReview(data,date,'7'),batch);
});
test('感谢、找到了、资料已发均不能当作解决。敏感内容、语音、自动回复和后续失败不可发布',()=>{
 for(const [feedback,expected] of [['好的','待验证'],['看见了','待验证'],['谢谢','待验证'],['还是不行','仍未解决']]){
  const data=fixture();data.messages['105'][2].msg=feedback;
  const row=dailyReview(data,date,'7').cases.find(c=>c.issue===issue)!;
  assert.equal(row.daily!.outcome,expected);
  assert.equal(row.unconfirmed,true);
 }
 const data=fixture();
 data.messages['105'].push(msg(1,'密码 abc123456 地址测试',25),msg(1,'voicefile',26,3),msg(1,'可以了',27));
 data.messages['104'].push({...msg(0,'点击右侧操作',16),autoReply:1});
 const batch=dailyReview(data,date);
 assert.doesNotMatch(JSON.stringify(batch),/abc123456|地址测试|voicefile|点击右侧操作/);
 assert.ok(batch.cases.every(c=>c.unconfirmed));
 assert.equal(batch.cases.find(c=>c.issue.startsWith('盘存'))?.daily?.outcome,'未见有效回复');
});
test('云端首次部署没有历史导出和每日清单时，审核台仍能打开且不写入空清单',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'qiyu-empty-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const kb=path.join(folder,'kb');
 await fs.mkdir(kb);
 const app=await createDesk(kb,folder,path.join(folder,'missing'));
 t.after(()=>app.close());
 const page=await app.inject({url:'/quality/cases',headers:{host:'127.0.0.1'}});
 assert.equal(page.statusCode,200);
 const data=JSON.parse(page.body.split('const data=')[1].split(', el=id=>')[0]);
 assert.deepEqual(data.days,[]);
 assert.deepEqual(data.cases,[]);
 assert.ok(!(await fs.readdir(folder)).includes('case-candidates.json'));
});

test('每日清单单独启动审核台，禁止未解决发布，复测原问不写库，拒绝过期快照',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'qiyu-daily-'));
 const kb=path.join(folder,'kb'),dir=path.join(folder,'daily-review');
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 await fs.mkdir(dir);await fs.mkdir(kb);
 const file=path.join(dir,date+'.json');
 const batch={...dailyReview(fixture(),date,'7'),scope:'指定坐席'};
 await fs.writeFile(file,JSON.stringify(batch));
 const app=await createDesk(kb,folder,path.join(folder,'missing'));
 t.after(()=>app.close());
 const headers={host:'127.0.0.1'};
 const page=await app.inject({url:'/quality/cases?day='+date,headers});
 assert.equal(page.statusCode,200);
 const data=JSON.parse(page.body.split('const data=')[1].split(', el=id=>')[0]);
 const [failed,ok]=data.cases;
 assert.equal(data.day.count,2);
 const latest=await app.inject({url:'/quality/cases?day=latest',headers});
 assert.equal(JSON.parse(latest.body.split('const data=')[1].split(', el=id=>')[0]).day.date,date);
 const post=(url:string,c:typeof ok,action='publish',extra={})=>app.inject({url,method:'POST',headers:{...headers,'x-review-token':data.token},
   payload:{id:c.id,version:'',revision:c.revision,action,issue,scope:'电脑端已找到对应的采购入库单',steps:'在采购入库单点击修改核对有效期保存',evidence:'采购入库操作手册修改章节',...extra}});
 assert.equal((await post('/review',failed)).statusCode,400);
 assert.equal((await post('/daily-replay',failed)).statusCode,409);
 const practice=await post('/daily-practice',failed,'save',{question:'库存数量不对'});
 assert.equal(practice.statusCode,200,practice.body);
 assert.equal(practice.json().trial.route,'先追问');
 assert.equal(practice.json().changed,true);
 assert.equal((await post('/daily-practice',failed,'save',{question:'账号123456789'})).statusCode,400);
 assert.equal((await post('/daily-practice',failed,'save',{question:issue,revision:'过期'})).statusCode,409);
 assert.deepEqual(await fs.readdir(path.join(folder,'case-progress')),[]);
 const replay=await post('/daily-replay',ok);
 assert.equal(replay.statusCode,200,replay.body);
 assert.deepEqual(replay.json(),{prior:false,original:true,standard:true});
 assert.equal((await post('/review',failed,'reviewed',{reviewNote:'密码123456'})).statusCode,400);
 assert.equal((await post('/review',failed,'save',{retainPhrase:true})).statusCode,400);
 const saved=await post('/review',failed,'reviewed',{reviewNote:'已核对工作台，等待线下回访'});
 assert.equal(saved.statusCode,200);
 const reloaded=await app.inject({url:'/quality/cases?day='+date,headers});
 const row=JSON.parse(reloaded.body.split('const data=')[1].split(', el=id=>')[0]).cases[0];
 assert.equal(row.stage,'reviewed');
 assert.equal(row.saved.reviewNote,'已核对工作台，等待线下回访');
 assert.equal(row.daily.outcome,'仍未解决');
 assert.equal(row.daily.queue,'跟进客户');
 assert.equal(row.unconfirmed,true);
 assert.equal((await post('/review',failed,'save')).statusCode,409);
 assert.equal((await post('/review',failed,'publish',{version:row.saved.version})).statusCode,400);
 assert.equal((await post('/review',failed,'save',{version:row.saved.version})).json().stage,'pending');
 await fs.appendFile(file,' ');
 assert.equal((await post('/review',ok)).statusCode,400);
 assert.deepEqual(await fs.readdir(kb),[]);
});
