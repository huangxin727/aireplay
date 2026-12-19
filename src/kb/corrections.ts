import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateMessageGuard } from '../ai/guard.js';
import {checkAnswer} from '../ai/answerCheck.js';
import {planWorkflow} from '../domain/workflows.js';
import {unsafe} from '../learning/cases.js';

export type Exchange={previous:string;prior:string;clarification:boolean};
export type Correction={context?:Exchange;question:string;answer:string;enabled:boolean;updatedAt:number};
export const correctionKey=(q:string)=>q.trim().replace(/[？?。！!]+$/,'').trim();
export function reviewKey(question:string,context?:Exchange){
  return context ? 'exchange:'+JSON.stringify([correctionKey(context.previous),correctionKey(context.prior),context.clarification,correctionKey(question)]) : correctionKey(question);
}
export function correctionError(row:Correction):string|undefined {
  if (!row || typeof row.question!=='string' || typeof row.answer!=='string' || typeof row.enabled!=='boolean')
    return '请填写标准问法、确认后的回复和启用状态。';
  const c=row.context;
  if(c!==undefined && (!c || typeof c.clarification!=='boolean'||[c.previous,c.prior].some(t=>typeof t!=='string'||!t.trim()||t.length>500||unsafe(t)||evaluateMessageGuard(t).shouldHandoff)))
    return '上文不完整或存在风险，请核实上文。';
  const current=correctionKey(row.question);
  if(!current || current.length>180 || (!c && /^(有线|无线|对|是的|还是不行|已经操作了|可以了|没有用)[的啊呀呢]*$/.test(current)))return '请提供完整业务问题或带入上文。';
  const q=c?c.previous+' '+current:current, a=row.answer.trim();
  if(q.length<4 || q.length>680)return '标准问法需为 4–180 个字符（不计末尾问号和句号）。';
  if(a.length<4 || a.length>500)return '确认后的回复需为 4–500 个字符。';
  const plan=planWorkflow(q);
  if(plan.handoff)return '标准问法须由人工处理，'+plan.handoff+'。';
  if(plan.rules.some(r=>r.id==='新到货入库'))return '新到货已锁定为采购入库，不能在此覆盖。';
  // 仅对已审核的软件操作说明识别“删除处方内容”，不改变客户消息的医疗分流规则。
  const operation = /接诊|病[例历]|问诊|处方/.test(q)
    ? a.replace(/删除处方(?:中|里|上)?的?(?:内容|药品|项目)(?=[。，！；、,;！!\s]|$)/g,'删除单据内容')
    : a;
  for(const [label,text] of [['标准问法',q],['确认后的回复',operation]]){
    const guard=evaluateMessageGuard(text);
    if(guard.shouldHandoff)return label+'需人工核对，'+guard.reason+'。';
    if(unsafe(text))return label+'包含隐私、链接或受限内容，请去除后重试。';
  }
  const problem=checkAnswer(a,[a],plan.rules.map(r=>r.id));
  if(problem)return '确认后的回复未通过校验，'+problem+'。';
}
export function validCorrection(row:Correction){
  return correctionError(row)===undefined;
}
const folder=(dir:string)=>path.join(dir,'.console-rules');
const key=(row:Correction)=>createHash('sha256').update(reviewKey(row.question,row.context)).digest('hex')+'.json';
export async function loadCorrections(dir:string) {
  const rows:Correction[]=[];
  for(const name of await fs.readdir(folder(dir)).catch(()=>[] as string[])){
    if(!/^[a-f0-9]{64}\.json$/.test(name))continue;
    try{
      const row=JSON.parse(await fs.readFile(path.join(folder(dir),name),'utf8'));
      if(validCorrection(row)&&key(row)===name)rows.push(row);
    }catch{continue;}
  }
  return rows.sort((a,b)=>b.updatedAt-a.updatedAt);
}
export function prepareCorrection(row:Correction):Correction{
  const error=correctionError(row);
  if(error)throw Error(error);
  const value={context:row.context && {previous:row.context.previous,prior:row.context.prior,clarification:row.context.clarification},question:correctionKey(row.question),answer:row.answer.trim(),enabled:row.enabled,updatedAt:Date.now()};
  return value;
}

async function replaceFile(file:string,data:string|Buffer){
  const temp=file+'.'+randomUUID();
  try{
    await fs.writeFile(temp,data,{flag:'wx'});
    await fs.rename(temp,file);
  }finally{
    await fs.unlink(temp).catch(()=>{});
  }
}

export async function saveCorrection(dir:string,row:Correction){
  const value=prepareCorrection(row);
  await fs.mkdir(folder(dir),{recursive:true});
  await replaceFile(path.join(folder(dir),key(value)),JSON.stringify(value,null,2));
  return value;
}

// 索引已在内存中构建成功后才落盘。队列提交失败时恢复原文件（包括之前被停用的纠正）。
export async function commitReviewedCorrection<T>(dir:string,value:Correction,commit:()=>T):Promise<T>{
  const error=correctionError(value);
  if(error)throw Error(error);
  await fs.mkdir(folder(dir),{recursive:true});
  const file=path.join(folder(dir),key(value));
  const previous=await fs.readFile(file).catch(e=>{if(e.code!=='ENOENT')throw e;return undefined});
  await replaceFile(file,JSON.stringify(value,null,2));
  try{return commit()}
  catch(error){
    try{
      if(previous===undefined)await fs.unlink(file);
      else await replaceFile(file,previous);
    }catch{throw Error('审核失败且纠正文件回滚失败，请立即核对磁盘及已审核记录')}
    throw error;
  }
}
