import {createHash,randomUUID} from 'node:crypto';
import { learningSuggestion } from './businessLearning.js';
import { hints } from './reviewHints.js';
import fs from 'node:fs/promises';
import {
  extractCasesFromTimeline,
  mergeMessagesByGroup,
  type Candidate,
  type Message,
  type SessionMeta,
} from './cases.js';

import {loadKnowledgeDirectory,reviewedItem} from '../kb/loader.js';
import {KnowledgeBaseRetriever} from '../kb/retriever.js';
import {validCase} from './cases.js';
import path from 'node:path';
import {replayCases} from './checkedPublish.js';
export async function atomicWrite(file:string,data:string){
 const tmp=file+'.'+randomUUID();
 await fs.writeFile(tmp,data,{flag:'wx'});
 await fs.rename(tmp,file);
}
export async function extract(kbDir:string,folder='drafts',input='sessions_data',allowEmpty=false,dailyOnly=false){
const sessions = new Map<string, Message[]>();
const metas = new Map<string, SessionMeta>();
const names=dailyOnly?[]:await fs.readdir(input).catch(e=>{if(allowEmpty&&e.code==='ENOENT')return [];throw e});
for (const name of names.sort()) {
  if (/^session_\d+\.json$/.test(name)) {
    const data: Record<string, SessionMeta> = JSON.parse((await fs.readFile(path.join(input,name), 'utf8')).replace(/^\uFEFF/, ''));
    for (const [id, meta] of Object.entries(data)) metas.set(id, meta);
  }
  if (/^message_\d+\.json$/.test(name)) {
    const data: Record<string, Message[]> = JSON.parse((await fs.readFile(path.join(input,name), 'utf8')).replace(/^\uFEFF/, ''));
    for (const [id, messages] of Object.entries(data)) sessions.set(id, [...(sessions.get(id)??[]),...messages]);
  }
}
if (!sessions.size&&!allowEmpty) throw Error('未找到七鱼历史消息');
const grouped = mergeMessagesByGroup(sessions, metas);
const unique = new Map<string, Candidate>();
const pending=new Map<string,Candidate>();
let extracted=0;
for (const [key,messages] of grouped) {
  const origin=createHash('sha256').update(key).digest('hex').slice(0,16);
  const sample:Candidate[]=[];
  for (const item of extractCasesFromTimeline(messages,undefined,sample)) {
    extracted++;
    const old=unique.get(item.id);
    if(!old||old.images&&!item.images)unique.set(item.id, {...item,origin});
  }
  for(const item of sample)pending.set(item.id,{...item,origin});
}
for(const id of unique.keys())pending.delete(id);
const audit=[...pending.values()].sort((a,b)=>a.id.localeCompare(b.id)).slice(0,30);
const cases = [...unique.values()].sort((a, b) => Number(a.images) - Number(b.images) || b.turns - a.turns);
const summary = {
  extracted, duplicates:extracted-unique.size, unconfirmed:pending.size, audit:audit.length,
  sessions: sessions.size,
  groups: grouped.size,
  candidates: cases.length,
  multi: cases.filter(c => c.turns >= 5).length,
  withImages: cases.filter(c => c.images).length,
  modules: Object.fromEntries([...new Set(cases.map(c => c.module))].map(m => [m, cases.filter(c => c.module === m).length])),
};
console.log(summary);
if (!cases.length&&!allowEmpty) throw Error('未提取到候选案例，保留原清单');
if(cases.length){
await fs.mkdir(folder, { recursive: true });
await atomicWrite(path.join(folder,'case-candidates.json'), JSON.stringify({ summary, cases }, null, 2));

await atomicWrite(path.join(folder,'case-audit.json'),JSON.stringify(audit,null,2));
}

 const items=await loadKnowledgeDirectory(kbDir);
 const reviewed=items.filter(i=>i.reviewedCase);
 const docs=items.filter(i=>!i.reviewedCase&&!i.correction);
 const kb=new KnowledgeBaseRetriever(docs);
 const canonical=(t:string)=>t.replace(/[\s，。？?!！]/g,'').toLowerCase();
 const queue=[...cases,...audit].map(c=>{
  const hint=Object.hasOwn(hints,c.id)?hints[c.id]:undefined;
  const title=hint?.evidence?.match(/“([^”]+)”/)?.[1];
  const exact=title?docs.find(t=>t.question&&canonical(t.question)===canonical(title)):undefined;
  const suggested=kb.search(hint?.issue||c.issue,1,0.7)[0]?.item;
  const terms=(hint?.issue||c.issue).match(/零售价|销售价|打印|业绩统计|收费统计|扫码枪|入库|有效期|登录|码上放心|退费|盘点|接诊|追溯码/g)??[];
  const learning=learningSuggestion(c,hint?.issue||c.issue,kb);
  const item=exact||(!title&&terms.some(term=>suggested?.question?.includes(term))?suggested:undefined);
  const reference=(exact?.question||learning?.title||item?.question)?.slice(0,120);
  const referenceSource=exact?.source||learning?.source||item?.source;
  const row={id:c.id,status:'approved',...hint};
  let trial='';
  if(!c.unconfirmed&&!c.images&&validCase(row)&&!reviewed.some(d=>d.id==='case-'+c.id)){
   try{
    replayCases(reviewed,[...reviewed,reviewedItem(row)],[row]);
    trial='草稿检索预检通过，仍需核对依据及步骤';
   }catch{trial='检索预检未通过，请检查相似问题和适用条件'}
  }
  const ready=trial.startsWith('草稿检索预检通过');
  const priority=c.unconfirmed?3:c.images?2:ready?0:1;
  const revision=createHash('sha256').update(JSON.stringify(c)).digest('hex');
  return {...c,revision,hint,reference,referenceSource,trial,priority,learning};
 }).sort((a,b)=>a.priority-b.priority||Number(b.learning?.stage==='核对章节')-Number(a.learning?.stage==='核对章节')||b.turns-a.turns);
 const data={summary,cases:queue,generated:Date.now()};
 const template=await fs.readFile('src/learning/review.html','utf8');
 if(cases.length)await atomicWrite(path.join(folder,'光谱云诊案例复核.html'),renderReview(template,data));
 return data;
}
export function renderReview(template:string,data:unknown){
 if(data&&typeof data==='object'&&'token' in data)template=template.replace(/<meta http-equiv="Content-Security-Policy"[^>]+>/,'');
 return template.replace('__CASES__',()=>JSON.stringify(data).replaceAll('<','\\u003c'));
}
export type Queue=Awaited<ReturnType<typeof extract>>;
