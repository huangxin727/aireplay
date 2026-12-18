import {reviewResources,type ResourceSelection} from './resources.js';
import {manualRoutes} from '../kb/manualRoutes.js';
import {studyIndex} from './study.js';
import {loadKnowledgeDirectory} from '../kb/loader.js';
import {impact,fingerprint} from './impact.js';
import Fastify from 'fastify';
import {accepts,guideScope,readRules,resolveRule,ruleFile,signature as guideDigest} from './guideRules.js';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite,extract,renderReview,type Queue} from './queue.js';
import {unsafe} from './cases.js';
import {checkedPublish} from './checkedPublish.js';
import {disabledCases,toggleBatch} from './caseBatches.js';

type Form={issue:string;scope:string;steps:string;evidence:string;imageVerified:boolean};
type Saved=Form&{status:'pending'|'reject'|'approved';revision:string;version:string;batch?:string};
type Request=Form&{action:'save'|'reject'|'publish'|'disable';id:string;revision:string;version:string};
export async function createDesk(kbDir:string,folder='drafts',input='sessions_data',autoStudy=false){
 const app=Fastify({bodyLimit:16000});
 const token=randomUUID(),dir=path.join(kbDir,'.reviewed-cases');
 const states=path.join(folder,'case-progress');
 await fs.mkdir(states,{recursive:true});
 const template=async()=>fs.readFile('src/learning/review.html','utf8');
 const stateFile=(id:string)=>path.join(states,id+'.json');
 type Selection={revision:string;version:string;rows:ResourceSelection[]|null};
 const selectionFile=(id:string)=>path.join(states,id+'.resources.json');
 async function selection(id:string,revision:string):Promise<Selection|undefined>{
  try{
   const record:Selection=JSON.parse(await fs.readFile(selectionFile(id),'utf8'));
   if(record.revision===revision)return record;
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
 }
 const read=async(id:string):Promise<Saved|undefined>=>{
  try{return JSON.parse(await fs.readFile(stateFile(id),'utf8'))}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
 };
 let index:ReturnType<typeof studyIndex>,docsVersion='',working='',completed=0,errors=0;
 let resources=reviewResources([]);
 let queue:Queue,busy=false,signature='',warning='';
 async function organize(snapshot:Queue){
  working='正在整理纯文字会话';
  errors=0;
  try{
   for(const c of snapshot.cases){
    if(c.images||c.unconfirmed)continue;
    try{
     if(await index.read(c))continue;
     await index.run(c);completed++;
    }catch{errors++;if(errors>=3)break}
   }
  }finally{working=''}
 }
 async function refresh(){
  if(busy||working)return;
  busy=true;
  try{
   const files=(await fs.readdir(input)).filter(n=>/^(message|session)_\d+\.json$/.test(n)).sort();
   const docs=(await fs.readdir(kbDir)).filter(f=>/\.(xlsx|docx)$/i.test(f)).sort();
   const kbStamp=await Promise.all(docs.map(async f=>[f,(await fs.stat(path.join(kbDir,f))).mtimeMs]));
   const version=JSON.stringify(kbStamp)+JSON.stringify(await Promise.all(files.map(async name=>{
    const s=await fs.stat(path.join(input,name));return [name,s.size,s.mtimeMs];
   })));
   if(version!==signature){
    const next=await extract(kbDir,folder,input);
    const items=await loadKnowledgeDirectory(kbDir);
    docsVersion=fingerprint(items);
    index=studyIndex(items,folder);
    resources=reviewResources(items);
    queue=next;signature=version;
    if(autoStudy)void organize(next);
   }
   warning='';
  }catch(e){
   if(!queue)throw e;
   warning='本次更新失败，已保留上次列表。请检查历史导出文件。';
  }finally{busy=false}
 }
 await refresh();
 const timer=setInterval(()=>void refresh(),60000);
 timer.unref();
 app.addHook('onClose',async()=>clearInterval(timer));
 app.addHook('onRequest',async(req,reply)=>{
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.ip)||!/^(?:127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host??'')||
    (req.method==='POST'&&req.headers['x-review-token']!==token))
    return reply.code(403).send({error:'审核台会话已失效（可能服务已重启），请刷新页面后重试'});
  reply.header('Cache-Control','no-store').header('X-Frame-Options','DENY')
    .header('Content-Security-Policy',"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
 });
 manualRoutes(app,()=>resources.sections);
 app.get('/',async(_,reply)=>reply.redirect('/quality/cases'));
 app.get('/quality/cases',async(_,reply)=>{
  const disabled=await disabledCases(dir);
  const published=new Set(await fs.readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e}));
  const snapshot=queue,media=resources;
  const rules=await readRules(kbDir);
  const cases=await Promise.all(snapshot.cases.map(async c=>{
   const saved=await read(c.id);
   const locked=published.has(c.id+'.json');
   const study=c.unconfirmed?undefined:await index.read(c);
   const current=saved?.revision===c.revision?saved:undefined;
   const issue=current?.issue||c.hint?.issue||study?.issue||c.issue;
   const applied=resolveRule(media,rules,issue);
   const related=applied?{manual:applied.manual,videos:applied.videos,scope:applied.rule.scope}:media.match(issue,c.solution);
   const triage=applied?undefined:media.triage(issue,related,c.unconfirmed);
   return {...c,study,related,triage,scope:c.unconfirmed?undefined:guideScope(issue),selection:await selection(c.id,c.revision),saved:current,
    stage:locked?(disabled.has(c.id)?'disabled':'approved'):saved?.revision===c.revision&&saved.status==='reject'?'reject':'pending'};
  }));
  const reports=[];
  for(const name of ['impact-live','impact-preview']){
   try{
    const r=JSON.parse(await fs.readFile(path.join(folder,name+'.json'),'utf8'));
    reports.push({...r,stale:r.version!==docsVersion});
   }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  }
  return reply.type('text/html; charset=utf-8').send(renderReview(await template(),{...snapshot,cases,guideRules:rules.filter(r=>r.enabled).map(r=>({...r,stale:r.digest!==guideDigest(media,r.keys)})),catalog:media.catalog,token,warning,reports,working,completed,errors}));
 });
 app.post<{Body:{action:string;id:string;revision:string;version:string;keys:string[];exclude:string;counter:string;preview:string;confirmed:boolean}}>('/guide-rules',async(req,reply)=>{
  if(busy)return reply.code(409).send({error:'正在更新，请稍后重试'});
  busy=true;
  try{
   const v=req.body;
   const rules=await readRules(kbDir);
   if(v?.action==='disable'){
    const current=rules.find(r=>r.enabled&&r.version===v.version);
    if(!current)return reply.code(409).send({error:'版本已变化，请刷新'});
    current.enabled=false;
    await atomicWrite(ruleFile(kbDir),JSON.stringify(rules));
    return {ok:true};
   }
   const source=queue.cases.find(c=>c.id===v?.id&&c.revision===v.revision);
   if(!source||source.unconfirmed||warning||!['preview','publish'].includes(v.action))
    return reply.code(409).send({error:'案例未确认或已变化，请刷新核对'});
   if(!Array.isArray(v.keys)||!v.keys.length||v.keys.length>3||new Set(v.keys).size!==v.keys.length||
      !v.keys.every(key=>resources.byKey.has(key))||[v.exclude,v.counter].some(x=>typeof x!=='string'||!x.trim()||x.length>120||unsafe(x)))
    return reply.code(400).send({error:'请选择 1 至 3 份有效资料，填写排除词和脱敏反例'});
   const list=await Promise.all(queue.cases.map(async c=>{
    const saved=await read(c.id);
    const study=c.unconfirmed?undefined:await index.read(c);
    const issue=(saved?.revision===c.revision&&saved.issue)||c.hint?.issue||study?.issue||c.issue;
    return {id:c.id,issue,revision:c.revision,manual:(await selection(c.id,c.revision))?.rows!=null};
   }));
   const issue=list.find(x=>x.id===source.id)!.issue;
   const scope=guideScope(issue);
   if(!scope||!accepts(issue,scope,v.exclude))return reply.code(400).send({error:'不符合单一业务范围，或本题命中排除词'});
   if(v.counter.trim().length<4||accepts(v.counter,scope,v.exclude))
    return reply.code(400).send({error:'反例仍会命中，请完善排除词或反例'});
   const matches=list.filter(x=>accepts(x.issue,scope,v.exclude));
   const digest=guideDigest(resources,v.keys)!;
   const old=rules.find(r=>r.enabled&&r.scope===scope);
   const preview=createHash('sha256').update(JSON.stringify([token,source.id,scope,v.keys,v.exclude,v.counter,digest,matches,old?.version])).digest('hex');
   if(v.action==='preview')return {scope,matches,preview,replace:!!old};
   if(!v.confirmed||v.preview!==preview)return reply.code(409).send({error:'资料、规则或命中范围已变化，请重新预览'});
   if(old)old.enabled=false;
   const rule={scope,keys:v.keys,exclude:v.exclude,caseId:source.id,version:randomUUID(),updated:Date.now(),enabled:true,digest};
   rules.push(rule);
   await atomicWrite(ruleFile(kbDir),JSON.stringify(rules));
   return {rule};
  }finally{busy=false}
 });
 app.get('/version',async()=>({generated:queue.generated,warning,working,completed,errors}));
 app.post<{Body:Selection&{id:string}}>('/resources',async(req,reply)=>{
  if(busy)return reply.code(409).send({error:'正在更新，请稍后重试'});
  busy=true;
  try{
   const v=req.body;
   const c=queue.cases.find(x=>x.id===v?.id&&x.revision===v.revision);
   if(!c||((await selection(c.id,c.revision))?.version??'')!==v.version)
    return reply.code(409).send({error:'案例或资料匹配已更新，请刷新后核对'});
   if(v.rows!==null&&!resources.valid(v.rows))
    return reply.code(400).send({error:'请检查资料是否有效、重复，说明是否超长或含隐私'});
   const rows=v.rows?.map(({key,note})=>({key,note}))??null;
   const record:Selection={revision:c.revision,version:randomUUID(),rows};
   await atomicWrite(selectionFile(c.id),JSON.stringify(record));
   return record;
  }finally{busy=false}
 });
 app.post<{Body:{id:string;revision:string}}>('/study',async(req,reply)=>{
  if(working||busy)return reply.code(409).send({error:'正在整理或复测，请稍后重试'});
  const c=queue.cases.find(c=>c.id===req.body?.id&&c.revision===req.body.revision&&!c.unconfirmed);
  if(!c)return reply.code(409).send({error:'来源已变化或未经客户确认'});
  working='正在整理案例';
  try{return await index.run(c)}
  catch{return reply.code(422).send({error:'整理失败，请检查本机模型及脱敏内容'})}
  finally{working=''}
 });
 app.post<{Body:{preview:boolean}}>('/impact',async(req,reply)=>{
  if(busy||working)return reply.code(409).send({error:'正在整理或复测，请稍后重试'});
  if(typeof req.body?.preview!=='boolean')return reply.code(400).send({error:'请选择对比范围'});

  working='正在对比回放';
  try{
   if(!req.body.preview&&!(await loadKnowledgeDirectory(kbDir)).some(d=>d.reviewedCase))
    return reply.code(400).send({error:'暂无已发布案例，先使用草稿模拟。'});
   const result=await impact(kbDir,folder,queue.cases,req.body.preview);
   docsVersion=result.version;
   return result;
  }catch{return reply.code(422).send({error:'对比失败，请检查本机模型、冻结样本及可用案例。'})}
  finally{working=''}
 });
 app.post<{Body:Request}>('/review',async(req,reply)=>{
  if(busy)return reply.code(409).send({error:'正在更新，请稍后重试'});
  busy=true;
  try{
   const v=req.body;
   const c=queue.cases.find(x=>x.id===v?.id);
   if(!c||c.revision!==v.revision||!['save','reject','publish','disable'].includes(v.action))
    return reply.code(409).send({error:'来源已变化，请刷新后重新核对'});
   const saved=await read(c.id);
   if((saved?.revision===c.revision?saved.version:'')!==v.version)
    return reply.code(409).send({error:'审核进度已更新，请刷新后重试'});
   if(working==='正在对比回放'&&['disable','publish'].includes(v.action))throw Error('对比期间请稍后再发布或停用');
   if(v.action==='disable'){
    if(!saved?.batch||saved.revision!==c.revision)throw Error('无可停用的批次');
    await toggleBatch(dir,saved.batch,true);docsVersion='';signature='';
    return {stage:'disabled',version:saved.version,message:'已停用，目标进程重载知识库后生效'};
   }
   const file=path.join(dir,c.id+'.json');
   if(await fs.stat(file).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e}))
    throw Error('该案例已发布，请刷新查看最新状态');
   const {issue,scope,steps,evidence}=v;
   if([issue,scope,steps,evidence].some(t=>typeof t!=='string'||t.length>400||unsafe(t)))throw Error('请检查敏感内容和字数');
   const row:Saved={issue,scope,steps,evidence,imageVerified:v.imageVerified===true,
    revision:c.revision,version:randomUUID(),status:v.action==='reject'?'reject':'pending'};
   let message='进度已保存';
   if(v.action==='publish'){
    if(warning)throw Error(warning);

    const result=await checkedPublish(kbDir,[c],[{...row,id:c.id,status:'approved'}]);
    if(!result.batch)throw Error('请刷新核对已发布案例');
    docsVersion='';signature='';row.batch=result.batch;row.status='approved';
    message='发布前后检索复测通过，原问命中，核对旧案例 '+result.checks.prior+' 条、边界问题 '+result.checks.boundaries+' 条。目标进程重载知识库后生效。';
   }
   await atomicWrite(stateFile(c.id),JSON.stringify(row));
   return {stage:row.status,version:row.version,batch:row.batch,message};
  }catch(e){
   const reason=e instanceof Error&&!('code' in e)?e.message:'读写失败，请刷新核对审核状态';
   return reply.code(400).send({error:reason});
  }finally{busy=false}
 });
 return app;
}
