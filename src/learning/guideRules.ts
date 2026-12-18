import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {planWorkflow,workflows} from '../domain/workflows.js';
import type {reviewResources} from './resources.js';

export type Media=ReturnType<typeof reviewResources>;
export type GuideRule={scope:string;version:string;caseId:string;keys:string[];exclude:string;updated:number;enabled:boolean;digest:string};
export const ruleFile=(dir:string)=>path.join(dir,'.guide-rules.json');
export async function readRules(dir:string):Promise<GuideRule[]>{
 try{
  const rows=JSON.parse(await fs.readFile(ruleFile(dir),'utf8'));
  if(!Array.isArray(rows))throw Error('资料规则格式异常');
  return rows.filter(r=>r&&typeof r.scope==='string'&&typeof r.version==='string'&&
   Array.isArray(r.keys)&&r.keys.length>0&&r.keys.length<=3&&r.keys.every((k:unknown)=>typeof k==='string')&&
   typeof r.exclude==='string'&&typeof r.enabled==='boolean');
 }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e}
}
export function guideScope(text:string){
 const plan=planWorkflow(text);
 if(plan.rules.length!==1||plan.handoff||plan.question)return;
 const rule=plan.rules[0];
 if(!workflows.includes(rule)||['新到货入库','采购入库纠错','打印机硬件故障'].includes(rule.id))return;
 if(/转人工|投诉|报错|异常|失败|点不了|没反应|不显示|另外|顺便|同时|不能|无法|没有按钮/.test(text))return;
 const mobile=/手机|移动端|安卓|iphone|app/i.test(text);
 const desktop=/电脑|客户端|windows|mac/i.test(text);
 const web=/网页|浏览器/.test(text);
 if(Number(mobile)+Number(desktop)+Number(web)>1)return;
 return rule.id+' · '+(mobile?'手机':desktop?'电脑':web?'网页':'未指定终端');
}
export function signature(media:Media,keys:string[]){
 const entries=keys.map(key=>media.byKey.get(key));
 if(entries.some(x=>!x))return;
 return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
export function accepts(text:string,scope:string,exclude:string){
 return guideScope(text)===scope&&!exclude.split(/[，,]/).map(x=>x.trim()).some(x=>x&&text.includes(x));
}
export function resolveRule(media:Media,rules:GuideRule[],text:string){
 const scope=guideScope(text);
 if(!scope)return;
 const rule=rules.find(r=>r.enabled&&r.scope===scope);
 if(!rule||!accepts(text,scope,rule.exclude)||!rule.digest||signature(media,rule.keys)!==rule.digest)return;
 const selected=rule.keys.map(key=>media.byKey.get(key)!);
 return {rule,manual:selected.flatMap(item=>'steps' in item?[{id:item.id}]:[]),
  videos:selected.flatMap(item=>'url' in item?[media.catalog.videos.findIndex(v=>v.key===item.key)]:[]),
  urls:selected.flatMap(item=>'url' in item?[item.url]:[]),
  images:selected.flatMap(item=>'steps' in item?media.sections.find(s=>s.id===item.id)!.steps.flatMap(s=>s.images):[])};
}
