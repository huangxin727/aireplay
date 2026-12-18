import {conflicts} from './conflicts.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {publishBatch,toggleBatch} from './caseBatches.js';
import {validCase,type ReviewedCase,type Candidate} from './cases.js';
import {loadReviewedCases,reviewedItem,type KnowledgeItem} from '../kb/loader.js';
import {KnowledgeBaseRetriever} from '../kb/retriever.js';

export const probes=['打印机坏了，无法开机','店里新到货，怎么增加库存？','医保扣款是否成功','能帮我办理退款吗','这个怎么办'];
const normalize=(s:string)=>s.replace(/[\s，,。！？!?]/g,'').toLowerCase();
export function replayCases(before:KnowledgeItem[],after:KnowledgeItem[],rows:ReviewedCase[]){
 const a=new KnowledgeBaseRetriever(before),b=new KnowledgeBaseRetriever(after);
 const hit=(kb:KnowledgeBaseRetriever,q:string)=>kb.searchCases(q,0.7)[0]?.item.id;
 const changed=new Set(rows.map(r=>'case-'+r.id));
 const queries=new Set<string>();
 for(const r of rows){
  const q=normalize(r.issue);
  if(!q||queries.has(q)||before.some(t=>t.reviewedCase&&normalize(t.question??'')===q))
    throw Error('规范问题重复，请核对已有案例');
  queries.add(q);
  if(hit(b,r.issue)!=='case-'+r.id)throw Error('规范问题未定位到本案例，请补充明确的业务名称和操作目标');
 }
 const prior=before.filter(t=>t.reviewedCase&&t.question);
 for(const t of prior){
  if(hit(a,t.question!)!==hit(b,t.question!))throw Error('已有案例检索结果发生变化，请检查相似问题');
 }
 for(const q of probes){
  if(changed.has(hit(b,q)??''))throw Error('案例误命中边界问题「'+q+'」，请收窄适用场景');
 }
 return {matched:rows.length,prior:prior.length,boundaries:probes.length};
}

export async function checkedPublish(kbDir:string,candidates:Candidate[],input:unknown){
 if(!Array.isArray(input)||!input.length)throw Error('未提供通过项');
 const dir=path.resolve(kbDir,'.reviewed-cases');
 const seen=new Set<string>(),pending=new Map<string,string>(),rows:ReviewedCase[]=[];
 for(const [i,value] of input.entries()){
  const source=candidates.find(c=>c.id===value?.id);
  if(!source||source.unconfirmed||!validCase(value)||seen.has(value.id)||
    (source.images&&(!('imageVerified' in value)||value.imageVerified!==true)))
    throw Error('第 '+(i+1)+' 项未通过审核状态、来源、字段、重复、原图或敏感信息校验');
  const {id,status,issue,scope,steps,evidence}=value;
  const warnings=conflicts(issue,steps);
  if(warnings.length)throw Error(warnings.join(' '));
  seen.add(id);
  const row={id,status,issue,scope,steps,evidence};
  const file=path.join(dir,id+'.json'),json=JSON.stringify(row,null,2);
  try{
   if(await fs.readFile(file,'utf8')!==json)throw Error('已有不同版本，请先复核 '+id);
  }catch(e){
   if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;
   pending.set(file,json);rows.push(row);
  }
 }
 if(!pending.size)return {added:0};
 await fs.mkdir(dir,{recursive:true});
 const load=async()=>loadReviewedCases(kbDir);
 const before=await load();
 replayCases(before,[...before,...rows.map(reviewedItem)],rows);
 const batch=await publishBatch(dir,pending);
 if(!batch)throw Error('批次创建失败');
 try{
  const checks=replayCases(before,await load(),rows);
  await fs.writeFile(path.join(dir,'.batches',batch+'.replay.json'),JSON.stringify({batch,checks,at:Date.now()}),{flag:'wx'});
  return {batch,added:pending.size,checks};
 }catch(e){
  await toggleBatch(dir,batch,true);
  throw Error('发布后复测失败，已停用本批次 '+batch,{cause:e});
 }
}
