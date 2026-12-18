import type {FastifyInstance} from 'fastify';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {RpaRuntimeController} from './runtimeState.js';
import {anchors,digest,imageKey,readMarks,type RecordImage} from '../kb/manualOcr.js';
import {manualFile} from '../kb/manual.js';
import {screenTurn,lifetime,type ScreenContext} from '../kb/screenTurn.js';
import {pilotTask,validControls,type Review,type Screen} from '../kb/screenGuide.js';

const pilotVersion='51cac7689512661e2bac13e84545db9ccf833d5d85e1cf3d21cb0f66b76e8237';
const defaultFolder='drafts/screen-reviews';
export async function loadScreenIndex(runtime:RpaRuntimeController,folder=defaultFolder){
 const sections=runtime.getKbRetriever()?.manual??[];
 const {version,rows}:{version:string;rows:RecordImage[]}=JSON.parse(await fs.readFile('drafts/manual-index.json','utf8'));
 const actual=digest(await fs.readFile(path.join(runtime.getSettings().kb.dir,manualFile)));
 if(version!==actual)throw Error('手册版本变化，请先运行 npm run manual:index');
 const screens:Screen[]=[];
 for(const row of rows){
  const s=sections.find(s=>s.id===row.section);
  const group=s?.steps[row.step];
  const file=group?.images[row.image];
  if(!s||!group||!file||row.id!==imageKey(s,row.step,row.image,row.hash)||digest(await fs.readFile(file))!==row.hash)
    throw Error('图片或原文变化，请重建索引');
  const offset=s.steps.slice(0,row.step).reduce((n,t)=>n+t.images.length,0)+row.image;
  const task=version===pilotVersion?pilotTask(s.title,offset):undefined;
  let review:Review|undefined;
  try{
   const v=JSON.parse(await fs.readFile(path.join(folder,row.id+'.json'),'utf8'));
   if(validControls(v.controls)&&['pending','approved','disabled'].includes(v.status))review=v;
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  screens.push({...row,module:s.module,title:s.title,text:group.text,task,review});
 }
 return {screens,version};
}

// 只由独立实验台注册。沿用质量控制台的回环地址和请求头校验。
export function screenRoutes(app:FastifyInstance,runtime:RpaRuntimeController,folder=defaultFolder){
 const turns=new Map<string,ScreenContext>();
 let current=runtime.getKbRetriever();
 let cached:ReturnType<typeof loadScreenIndex>|undefined;
 function load(){
  if(current!==runtime.getKbRetriever()){current=runtime.getKbRetriever();cached=undefined;turns.clear()}
  return cached??=loadScreenIndex(runtime,folder).catch(e=>{cached=undefined;throw e});
 }
 app.get('/quality/screens',async(_,reply)=>{
  try{return {...await load(),anchors}}catch{return reply.code(409).send({error:'图文版本或索引不一致，请运行 npm run manual:index 后重载实验台。'})}
 });
 let updating=false;
 app.post<{Body:Review&{id:string}}>('/quality/screens/review',async(req,reply)=>{
  const {id,status,controls,updated}=req.body??{};
  if(!['pending','approved','disabled'].includes(status)||!validControls(controls)||(status==='approved'&&controls.length<2))
    return reply.code(400).send({error:'核准前请至少确认两个有效界面词。'});
  if(updating)return reply.code(409).send({error:'审核更新中'});
  updating=true;
  try{
   const screen=(await load()).screens.find(s=>s.id===id);
   if(!screen||updated!==(screen.review?.updated??0))return reply.code(409).send({error:'审核状态已变化，请刷新'});
   const next={status,controls,updated:Date.now()};
   await fs.mkdir(folder,{recursive:true});
   const file=path.join(folder,screen.id+'.json'),tmp=file+'.'+randomUUID();
   await fs.writeFile(tmp,JSON.stringify(next),{flag:'wx'});
   await fs.rename(tmp,file);
   screen.review=next;turns.clear();
   return next;
  }finally{updating=false}
 });
 let busy=false;
 app.post<{Body:{images?:string[];sample?:string;text?:string;previous?:string}}>('/quality/screens/test',{bodyLimit:5*1024*1024},async(req,reply)=>{
  const {images=[],text='',sample,previous}=req.body??{};
  if(typeof text!=='string'||text.length>2000||!Array.isArray(images)||images.length>2||
    images.some(s=>typeof s!=='string'||!/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(s))||
    (previous!==undefined&&typeof previous!=='string')||(sample?images.length!==0:!images.length&&(!previous||!text.trim())))return reply.code(400).send({error:'请选择一至两张脱敏 PNG 或 JPEG 截图。'});
  if(busy)return reply.code(429).send({error:'本地识别中，请稍后重试'});
  busy=true;
  try{
   const {screens}=await load();
   const observations=[];
   if(sample){
    const source=screens.find(s=>s.id===sample);
    if(!source)return reply.code(404).send({error:'找不到原图'});
    observations.push(source.marks);
   }
   for(const url of images)observations.push((await readMarks([],url.split(',')[1]))[0]);
   const now=Date.now();
   for(const [key,t] of turns)if(now-t.at>=lifetime)turns.delete(key);
   const {result,context}=screenTurn(screens,observations,text,previous?turns.get(previous):undefined,now);
   if(previous)turns.delete(previous);
   const token=context?randomUUID():undefined;
   if(token&&context){
     if(turns.size>=64)turns.delete(turns.keys().next().value!);
     turns.set(token,context);
   }
   return {...result,token};
  }catch{return reply.code(422).send({error:'本地识别失败。请检查图片、中文 OCR 组件及索引版本。'})}
  finally{busy=false}
 });
}
