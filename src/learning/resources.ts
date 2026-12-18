import {createHash} from 'node:crypto';
import {findGapReference,gapTitles,triageGap} from './gapReview.js';
import {unsafe} from './cases.js';

import type {KnowledgeItem} from '../kb/loader.js';
import {manualChapters,matchedManual,publicSection,stepIndex} from '../kb/manual.js';
import {planWorkflow,editTitle,stockEdit,printerFault,workflows} from '../domain/workflows.js';

function normalize(text:string){
 return text.toLowerCase().replace(/如何|怎么|怎样|进行|教程|操作视频|光谱云诊|请问|可以|需要|使用|等资料|[^\da-z一-龥]/g,'')
  .replace(/配置/g,'设置').replace(/处方笺/g,'处方').replace(/预约挂号/g,'挂号预约');
}

// 只用于审核页的候选排序。单个通用词不作为命中依据。
function score(text:string,title:string){
 const key=normalize(title.split('（')[0]);
 if(key.length<2)return 0;
 if(key.length>=3&&text.includes(key))return 2+key.length/100;
 const pairs=new Set(Array.from(key.slice(1),(_,i)=>key.slice(i,i+2)));
 const overlap=[...pairs].filter(pair=>text.includes(pair)).length;
 return overlap>=2&&overlap/pairs.size>=0.55?overlap/pairs.size:0;
}
const faqSource='光谱云诊标准常见回复库(图文版).docx';
export function reviewResources(items:KnowledgeItem[]){
 const chapters=manualChapters(items);
 const faq=items.find(i=>i.source.startsWith(faqSource+' > ')&&i.question===editTitle);
 const editVideo=faq?.content.match(/https:\/\/weixin\.qq\.com\/sph\/[\w-]+/)?.[0];
 const sections=[...chapters];
 const editSection=faq?.images?.length?{
  id:Math.max(0,...chapters.map(s=>s.id))+1,module:'采购入库',title:editTitle,
  steps:[{text:faq.content.split('\n').filter(line=>line!==editTitle&&!line.includes('https://')).join('\n'),images:faq.images}]
 }:undefined;
 if(editSection)sections.push(editSection);
 let nextId=Math.max(0,...sections.map(s=>s.id))+1;
 const candidates=items.filter(i=>i.question&&i.question!==editTitle&&i.images?.length&&i.source===faqSource+' > '+i.question);
 const official=candidates.filter(i=>workflows.some(w=>w.title===i.question));
 // 追加补核章节，保持原章节编号及已核准规则的资料摘要稳定。
 official.push(...candidates.filter(i=>gapTitles.has(i.question!)&&!official.includes(i)));
 for(const item of official){
  sections.push({id:nextId++,module:'标准回复',title:item.question!,
   steps:[{text:item.content.split('\n').filter(line=>line!==item.question&&!/https?:/.test(line)).join('\n'),images:item.images!}]});
 }
 const videos=new Map<string,string>();
 for(const item of items){
  if(!item.source.startsWith('七鱼官方常用语知识库.xlsx[')||!item.question)continue;
  const url=item.content.match(/https:\/\/weixin\.qq\.com\/sph\/[a-zA-Z0-9_-]+(?=$|[\s，。！？、；）])/u)?.[0];
  if(url&&!videos.has(url))videos.set(url,item.question.replace(/^\[[^\]]+\]\s*/,''));
 }
 if(editVideo&&!videos.has(editVideo))videos.set(editVideo,'入库单信息录错后如何修改');
 // 文档排序和视频行号可能改变，保存时按来源标识关联。
 const key=(value:string[])=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
 const digests=new Map(items.filter(i=>i.imageDigest).map(i=>[i.manual??i.source,i.imageDigest]));
 const catalog={
  manual:sections.map(s=>({...publicSection(s),source:!chapters.includes(s)?faqSource:undefined,
   imageDigest:digests.get(chapters.includes(s)?s:faqSource+' > '+s.title),
   key:key([!chapters.includes(s)?faqSource:'manual',s.module,s.title])})),
  videos:[...videos].map(([url,title])=>({url,title,key:key(['video',url])}))
 };
 const byKey=new Map([...catalog.manual,...catalog.videos].map(item=>[item.key,item] as const));
 function valid(rows:unknown):rows is ResourceSelection[]{
  return Array.isArray(rows)&&rows.length<=byKey.size&&rows.every(row=>
   byKey.has(row?.key)&&typeof row.note==='string'&&row.note.length<=400&&!unsafe(row.note)
  )&&new Set(rows.map(row=>row.key)).size===rows.length;
 }
 function originalMatch(issue:string,solution:string){
  // 先区分修改已有单据和新增入库。没有对应资料时不回退到新增教程。
  const edit=stockEdit(issue);
  if(edit){
   const video=catalog.videos.findIndex(v=>editVideo?v.url===editVideo:/进价、数量等信息录错/.test(v.title));
   return {manual:edit==='edit'&&editSection?[{id:editSection.id}]:[],
    videos:edit==='edit'&&video>=0?[video]:[]};
  }
  const plan=planWorkflow(issue);
  if(plan.handoff||plan.question||plan.rules.length>1||printerFault(issue))return {manual:[],videos:[]};
  const direct=matchedManual(chapters,plan.rules.map(r=>r.id));
  const rule=plan.rules[0];
  const entry=rule&&sections.find(s=>s.title===rule.title&&!chapters.includes(s));
  const exactVideo=rule?.videoTitle&&items.find(i=>i.question===rule.videoTitle&&i.source.startsWith('七鱼官方常用语知识库.xlsx['));
  const exactIndex=exactVideo?catalog.videos.findIndex(v=>exactVideo.content.includes(v.url)):-1;
  if(entry||exactIndex>=0){
   const section=entry??direct;
   return {manual:section?[{id:section.id,step:stepIndex(section,issue+' '+solution)}]:[],videos:exactIndex>=0?[exactIndex]:[]};
  }
  const text=normalize(issue);
  const query=direct?normalize(direct.title.split('（')[0]):text;
  const manual=chapters.map(s=>({id:s.id,score:direct?(s===direct?3:0):score(text,s.title)}))
   .filter(x=>x.score).sort((a,b)=>b.score-a.score).slice(0,2).map(x=>{
    const s=sections.find(s=>s.id===x.id)!;
    return {id:x.id,step:stepIndex(s,issue+' '+solution)};
   });
  const videos=catalog.videos.map((v,i)=>({i,score:Math.max(score(text,v.title),score(query,v.title))}))
   .filter(x=>x.score).sort((a,b)=>b.score-a.score).slice(0,2).map(x=>x.i);
  if(manual.length||videos.length)return {manual,videos};
  // 同主题资料只帮助查找，不表示手册已解释这条异常。
  const topic=[
   [/追溯码/,/采集追溯码/],
   [/拆零|最小包装/,/拆零记录/],
   [/药师帮/,/药师帮/],
   [/^(?!.*(?:修改|填错|录错|撤销|删除|退货|作废|重复|纠错)).*采购入库/,/手动入库/],
   [/打印.*(病历|处方)|(病历|处方).*打印/,/打印处方笺/],
   [/打印.*(收费单|收费小票)|(收费单|收费小票).*打印/,/打印收费单/],
   [/退费|退药/,/如何退费退药/],
   [/报损/,/报损出库/],
   [/盘点/,/临时盘点|全量盘点/],
  ].find(([pattern])=>pattern.test(issue))?.[1];
  if(!topic)return {manual,videos};
  return {topic:true,
   manual:chapters.filter(s=>topic.test(s.title)).map(s=>({id:s.id})),
   videos:catalog.videos.flatMap((v,i)=>topic.test(v.title)?[i]:[])};
 }
 function match(issue:string,solution:string){
  const previous=originalMatch(issue,solution);
  if(previous.manual.length||previous.videos.length)return previous;
  const ref=findGapReference(issue);
  if(!ref)return previous;
  const manual=sections.filter(s=>ref.manual?.includes(s.title)).map(s=>({id:s.id}));
  const videos=catalog.videos.flatMap((v,i)=>ref.videos?.includes(v.title)?[i]:[]);
  if(!manual.length&&!videos.length)return previous;
  return {manual,videos,topic:ref.topic===true,reason:ref.reason};
 }
 function triage(issue:string,related:ReturnType<typeof match>,unconfirmed=false){
  if('reason' in related)return {category:related.topic?'补充同主题':'补充候选',reason:related.reason};
  if(!related.manual.length&&!related.videos.length)return triageGap(issue,unconfirmed);
 }
 return {catalog,sections,match,triage,valid,byKey};
}
export type ResourceSelection={key:string;note:string};
