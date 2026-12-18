import {readFile,writeFile,readdir,rename} from 'node:fs/promises';
import {hash} from '../dist/evaluation/replayData.js';
import {unsafe,sessionGroupKey} from '../dist/learning/cases.js';
import {loadKnowledgeDirectory} from '../dist/kb/loader.js';
import {findings} from './handoff-review.mjs';
import {scenarios} from './challenge.mjs';

const read=async file=>JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
const canon=t=>t.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
const grams=t=>new Set([...t].slice(1).map((_,i)=>t.slice(i,i+2)));
function duplicate(a,b){
  if(a===b)return true;
  if(Math.min(a.length,b.length)<0.6*Math.max(a.length,b.length))return false;
  const x=grams(a),y=grams(b);
  return 2*[...x].filter(v=>y.has(v)).length>=0.72*(x.size+y.size);
}
const topics=[['追溯',/追溯|码上放心/],['打印',/打印|纸张|小票/],['库存',/盘点|入库|库存|报损|采购/],
 ['收费',/退费|退药|收费|结算|收款/],['医保',/医保|对码/],['接诊',/病历|接诊|问诊|处方/],['管理',/报表|权限|模板|统计|成员|挂号|读卡/]];
function clean(t){
 return t?.trim().replace(/^(@[^\s@]+\s+)+/,'').replace(/\s+/g,' ');
}
function safe(t){
 return t&&t.length<=100&&!unsafe(t)&&!/[0-9０-９@{}[\]<>]|医生|院长|主任|护士|老师好我|大夫|门诊部|医院|卫生室|患者|病人|诊所|药房群|先生|女士|药店|截图|图片|身份证|小朋友/.test(t);
}
function extract(rows){
 const turns=[];
 for(const m of [...rows].sort((a,b)=>a.time-b.time)){
   if(+m.autoReply===1||![0,1].includes(+m.from))continue;
   if(!turns.length&&+m.from===0)continue;
   const last=turns.at(-1);
   if(last&&m.time-last.time>30*60_000)break;
   if(!last||last.from!==+m.from){
     if(turns.length===4)break;
     turns.push({from:+m.from,time:m.time,text:''});
   }
   const turn=turns.at(-1);
   if(+m.mType!==1||typeof m.msg!=='string'){turn.invalid=true;continue}
   turn.text=clean(turn.text+' '+clean(m.msg));
   turn.time=m.time;
 }
 const [q,a,r,b]=turns.map(t=>!t.invalid&&safe(t.text)?t.text:'');
 if(!q||q.length<7||q.length>65||!a)return;
 const module=topics.find(([,re])=>re.test(q))?.[0];
 if(!module)return;
 if(/好了$|可以了$|免疫小方盒|^还有处模板|^这边没有带|^有的行/.test(q))return;
 const multi=!!(r&&b&&r.length<=50&&/吗|什么|哪|怎么|是否|[？?]|请问/.test(a)&&!/稍等|正在查询|收到您的/.test(a)&&!/^(好吧|等下|我等下|谢谢|好的|好了|解决了|可以了)/.test(r));
 const historical=multi?b:a;
 if(/稍等|请提供|发一下|发送一下|正在查询|帮您查询|您好.{0,3}在的/.test(historical))return;
 return {module,turns:multi?[q,a,r]:[q],historical};
}

async function select(){
 const meta=new Map(), blocked=new Set(),pool=[];
 const files=(await readdir('sessions_data')).sort();
 for(const file of files.filter(n=>/^session_\d+\.json$/.test(n))){
   for(const [id,m] of Object.entries(await read('sessions_data/'+file)))meta.set(id,m);
 }
 const fixed=(await read('drafts/replay-run.json')).results;
 const ids=new Set(fixed.map(r=>r.key.split('.')[0]));
 const old=[...(await read('drafts/case-candidates.json')).cases,...await read('drafts/case-audit.json')];
 for(const r of old)blocked.add(r.origin);
 const seen=[...fixed.flatMap(r=>[r.question,r.previous]),...scenarios.flatMap(s=>[s.turns[0],s.turns.at(-1)]),...old.map(r=>r.issue)].filter(Boolean).map(canon);
 const kb=await loadKnowledgeDirectory('knowledge');
 const exact=new Set(kb.flatMap(d=>[d.question,...d.keywords??[]]).filter(Boolean).map(canon));
 for(const file of files.filter(n=>/^message_\d+\.json$/.test(n))){
  for(const [id,rows] of Object.entries(await read('sessions_data/'+file))){
   const m=meta.get(id);
   if(!m)continue;
   const origin=hash(sessionGroupKey(id,m)).slice(0,16);
   if(ids.has(hash(id).slice(0,10))){blocked.add(origin);continue}
   const item=extract(rows);
   if(item)pool.push({key:hash('audit:'+id).slice(0,12),origin,...item});
  }
 }
 const selected=[];
 pool.sort((a,b)=>a.key.localeCompare(b.key));
 for(const multi of [true,false])for(let round=0;round<50&&selected.length<(multi?25:50);round++){
  for(const [module] of topics){
   const item=pool.find(x=>{
     if(x.module!==module||blocked.has(x.origin)||(x.turns.length===3)!==multi)return false;
     const q=canon(x.turns[0]);
     return !exact.has(q)&&!seen.some(s=>duplicate(s,q));
   });
   if(!item)continue;
   selected.push(item);blocked.add(item.origin);seen.push(canon(item.turns[0]));
   if(selected.length===(multi?25:50))break;
  }
 }
 if(selected.length!==50)throw Error('合格样本不足');
 return selected;
}
const file='drafts/field-review-set.json';
if(process.argv.includes('--select')){
 const rows=await select();
 await writeFile(file,JSON.stringify(rows,null,2),{flag:'wx'});
 console.log('已冻结',rows.length,rows.filter(x=>x.turns.length===3).length);
}

if(process.argv.includes('--run')){
 const rows=await read(file);
 const digest=hash(JSON.stringify(rows));
 const base='http://127.0.0.1:3012/quality/';
 const request=async (path,body)=>{
  const res=await fetch(base+path,{redirect:'error',signal:AbortSignal.timeout(90000),
    ...(body?{method:'POST',headers:{'content-type':'application/json','x-quality':'local'},body:JSON.stringify(body)}:{})});
  if(!res.ok)throw Error('本地实验台请求失败 '+res.status);
  return res.json();
 };
 if(rows.length!==50||new Set(rows.map(r=>r.origin)).size!==50||rows.some(r=>![1,3].includes(r.turns.length)||!r.turns.every(safe)||!safe(r.historical)))throw Error('抽样集校验失败');
 const lab=await request('data');
 if(lab.correctionVersion<3||!lab.correctionVersion)throw Error('需要新版独立实验台');
 const results=[];
 for(const {key,module,turns,historical} of rows){
   const multi=turns.length===3;
   const answer=await request('test',{text:turns.at(-1),previous:multi?turns[0]:'',reply:multi?turns[1]:'',clarification:multi});
   results.push({key,module,turns,historical,action:answer.action,text:answer.text,ms:answer.ms,sources:answer.sources??[]});
   console.log(results.length,answer.action);
   await writeFile('drafts/field-progress.json',JSON.stringify({digest,results},null,2));
 }
 await rename('drafts/field-progress.json','drafts/field-results.json');
}

if(process.argv.includes('--report')){
 const report=await read('drafts/field-results.json');
 if(report.results.length!==50||report.digest!==hash(JSON.stringify(await read(file))))throw Error('报告与样本不一致');
 const before=await read('drafts/field-before.json').catch(()=>null);
 if(before?.digest===report.digest){
   for(const row of report.results){
     const prev=before.results.find(item=>item.key===row.key);
     if(prev)row.before={action:prev.action,text:prev.text};
   }
 }
 const baseline=await read('drafts/field-handoff-baseline.json').catch(()=>null);
 if(baseline?.digest===report.digest){
   const handoffs=baseline.results.filter(row=>row.action==='转人工');
   if(handoffs.length!==findings.size||handoffs.some(row=>!findings.has(row.key)))throw Error('转人工清单与基准样本不匹配');
   for(const row of report.results){
     const prev=handoffs.find(item=>item.key===row.key);
     if(prev)row.review={...findings.get(row.key),priorReason:prev.text};
   }
 }
 const template=await readFile('src/learning/fieldReview.html','utf8');
 const payload=JSON.stringify({...report,digest:hash(JSON.stringify(report))}).replaceAll('<','\\u003c');
 await writeFile('drafts/历史会话独立抽查.html',template.replace('__REPORT__',()=>payload));
}
