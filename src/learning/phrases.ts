import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {AppConfig} from '../config/env.js';
import {getAllWorkflows,expiryField,planWorkflow} from '../domain/workflows.js';
import type {KnowledgeBaseRetriever} from '../kb/retriever.js';
import {correctionKey,reviewKey,type Correction} from '../kb/corrections.js';
import type {LongDialogScenario,LongDialogTurnSpec} from '../evaluation/longDialogSet.js';

export const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_,v)=>v instanceof RegExp?v.toString():v)).digest('hex');
export const revision=(c:Correction)=>digest([reviewKey(c.question,c.context),c.updatedAt,c.answer,c.enabled]);
const folder=(dir:string)=>path.join(dir,'.console-rules','evaluation');
export const stateFile=(dir:string,name:string)=>path.join(folder(dir),name+'.json');
export async function readState<T>(file:string):Promise<T|undefined>{
  try{return JSON.parse(await fs.readFile(file,'utf8')) as T}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e}
}
export async function writeState(file:string,value:unknown){
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temp=file+'.'+randomUUID();
  await fs.writeFile(temp,JSON.stringify(value),{flag:'wx',mode:0o600});
  await fs.rename(temp,file);
}

const templates=[
  {name:'有效期',workflow:'采购入库纠错',canonical:'采购入库单的有效期填错了怎么修改',
    aliases:['这张入库单我把到期日敲岔了','采购入库时效期手滑填偏了','入库单上有效期打串了咋办'],
    required:/修改.*(?:效期|到期日)/s,blocked:/盘点|新增入库|重新入库/},
  {name:'数量',workflow:'采购入库纠错',canonical:'采购入库单数量填错了怎么修改',
    aliases:['入库单数量多敲了一位咋整','采购入库单上数量手滑少打了一位'],
    required:/修改.*数量/s,blocked:/盘点|重新入库/},
  {name:'部分退费',workflow:'部分退费',canonical:'收费后如何退一部分费用',
    aliases:['收完钱只想退其中一盒咋操作','收了钱要单独退其中一项咋弄'],
    required:/数量/,blocked:/补齐费用|重新收费/},
  {name:'处方模板',workflow:'处方模板设置',canonical:'如何新建处方模板',
    aliases:['想把常开的处方存成模板咋弄','开方想做个处方模板咋整'],
    required:/模板/,blocked:/打印机/},
  {name:'入库补采',workflow:'入库追溯码',canonical:'入库漏扫追溯码怎么补录',
    aliases:['进货时忘扫追溯码了咋补','收货那会追溯码漏扫了咋补'],
    required:/批次|补采|采集/,blocked:/必须退货/},
  {name:'打印硬件',workflow:'打印机硬件故障',canonical:'打印机坏了怎么办',
    aliases:['小票机坏透了开不起来','小票机不通电了找谁修'],
    required:/厂家/,blocked:/重装驱动/},
];
export type PhraseGroup=typeof templates[number] & {id:string;origin:string;original:string};

// 每日复盘的建议只做本地对照，不加入线上路由或已发布的口语组。
export function phraseSuggestion(question:string){
  const q=question.trim().replace(/^(?:老师|你好|您好|请问|[，,。\s])+/u,'').replace(/[。！!？?~～\s]+$/u,'');
  if(q.length<5||q.length>45)return;
  const plan=planWorkflow(q);
  if(plan.rules.length||plan.handoff||plan.question)return;
  const exact=templates.find(t=>t.aliases.includes(q));
  const field=q.match(/^(?:这张|这笔)?(?:采购)?入库(?:单|时|的时候)(?:上|里|的)?(?:我)?(?:把)?(?:药品)?(?:的)?(到期日|效期|有效期|数量)(?:手滑)?(?:填串|打串|敲岔|填岔|打岔|填偏|多敲了一位|少敲了一位|多打了一位|少打了一位)(?:了)?(?:咋整|咋改|咋办|怎么办|咋弄|怎么弄|怎么改)?$/u)?.[1];
  const template=exact??(field?templates.find(t=>t.name===(field==='数量'?'数量':'有效期')):undefined);
  return template?{name:template.name,canonical:template.canonical,workflow:template.workflow}:undefined;
}
// 保留审核原话中的单据和字段，只改写有明确业务等价关系的短语。
function fromCorrection(row:Correction|undefined,template:typeof templates[number]){
  if(!row||row.question.length>45||/不是|并非|没有|不让|无法|失败|已经|手机|已售|删除|退货|批次|报错|权限|同时|另外|以及|还是|能不能/.test(row.question))return [];
  const t=row.question;
  if(template.workflow==='采购入库纠错' && /入库/.test(t)){
    const prefix=t.match(/^((?:老师|你好|您好|请问|我|，|,| )*(?:采购)?入库(?:单|的时候|时|后)?(?:上|里|的)?(?:把|药品|药品的)?(?:有效期|效期|到期日|失效日期|数量))(?:录错|填错|输错|写错|敲错)/)?.[1];
    if(prefix)return [prefix+'手滑打岔了咋弄',prefix+'填串了怎么办'];
  }
  if(template.name==='处方模板'&&/^(?:请问)?(?:如何|怎么)(?:创建|新建|设置)处方模板/.test(t))
    return [t.replace(/(?:如何|怎么)(?:创建|新建|设置)/,'咋弄个')];
  return [];
}
export function groupsFor(corrections:Correction[]):PhraseGroup[]{
  const groups:PhraseGroup[]=[];
  for(const template of templates){
    const row=corrections.find(c=>{
      if(c.context||!c.enabled)return false;
      const p=planWorkflow(c.question);
      if(p.handoff||p.question||p.rules.length!==1||p.rules[0].id!==template.workflow)return false;
      if(template.name==='有效期')return expiryField.test(c.question)&&!/数量|进价|生产日期|手机|权限|审核|没有修改/.test(c.question);
      if(template.name==='数量')return /数量/.test(c.question)&&!expiryField.test(c.question);
      if(template.name==='入库补采')return /补录|忘|漏|补采/.test(c.question);
      return true;
    });
    if(!row && template.name!=='有效期')continue;
    const aliases=[...new Set([...template.aliases,...fromCorrection(row,template)])].filter(q=>{
      const p=planWorkflow(q);
      return !p.rules.length&&!p.question&&!p.handoff&&!corrections.some(c=>correctionKey(q)===correctionKey(c.question));
    });
    if(!aliases.length)continue;
    const original=row?.question??template.canonical;
    const id=digest([template,aliases,row?revision(row):'pilot']);
    groups.push({...template,aliases,original,id,origin:row?'已审核纠正':'内置试点'});
  }
  return groups;
}
export function phraseRouter(groups:PhraseGroup[],levels:Record<string,number>){
  return (text:string,sid:string)=>{
    const q=correctionKey(text);
    const matches=groups.filter(g=>g.aliases.includes(q)&&[10,100].includes(levels[g.id]));
    if(matches.length!==1)return;
    const group=matches[0];
    if(parseInt(digest([sid,group.id]).slice(0,8),16)%100<levels[group.id])return group.canonical;
  };
}
export interface Release {id:string;env:string;percent:0|10|100;at:number;run:string;name:string}
export const releases=async(dir:string)=>(await readState<Release[]>(stateFile(dir,'releases')))??[];
export function activeLevels(history:Release[],env:string){
  const result:Record<string,number>={};
  for(const row of history)result[row.id]=row.env===env?row.percent:0;
  return result;
}
export function environment(config:AppConfig,kb:KnowledgeBaseRetriever){
  const {model,verifyModel,inlineVerify,systemPrompt,mode,baseUrl}=config.ai;
  const {minScore,topK,maxReplyImages,vectorEnabled,embeddingModel,directFaqThreshold,strictMode}=config.kb;
  return digest(['pilot-v1',model,verifyModel,inlineVerify,systemPrompt,mode,baseUrl,minScore,topK,maxReplyImages,
    vectorEnabled,embeddingModel,directFaqThreshold,strictMode,kb.listItems().sort((a,b)=>a.id.localeCompare(b.id)),
    getAllWorkflows().map(w=>[w.id,w.title,w.boundary,w.evidence,String(w.matches),String(w.ask),String(w.draft)])]);
}
export async function configurePhrases(config:AppConfig,kb:KnowledgeBaseRetriever,corrections:Correction[]){
  kb.routePhrase=undefined;
  const history=await releases(config.kb.dir).catch(()=>[]);
  if(history.length)kb.routePhrase=phraseRouter(groupsFor(corrections),activeLevels(history,environment(config,kb)));
}
function step(userText:string,action:'answer'|'clarify',required:RegExp,workflow?:string,blocked?:RegExp,expiryMedia=false):LongDialogTurnSpec{
  return {userText,expect:{action,required,workflow,blocked,expiryMedia,dimensions:['action_accuracy'],note:workflow??'核实必要条件'}};
}
export function trialSet(g:PhraseGroup):LongDialogScenario[]{
  const scenario=(key:string,title:string,...turns:LongDialogTurnSpec[]):LongDialogScenario=>({id:'pilot-'+key,title,category:'correction',turns});
  const issue=(q:string)=>step(q,'answer',g.required,g.workflow,g.blocked,g.name==='有效期');
  const original=issue(g.original);
  const price=step('入库后药品零售价怎么修改','answer',/零售价|销售价/,'修改零售价',/修改有效期/);
  const stock=step('新到货了怎么增加库存','answer',/采购入库/,'新到货入库',/盘点/);
  const edit=step('采购入库单有效期填错了怎么改','answer',/修改.*效期/s,'采购入库纠错',/盘点/,true);
  return [scenario('source','原问',original),
    ...g.aliases.map((q,i)=>scenario('alias-'+i,'候选问法 '+(i+1),issue(q))),
    scenario('unknown','条件缺失',step('药品的有效期写错了怎么改','clarify',/入库单.*档案/)),
    scenario('stock','反例 · 新货',stock),scenario('price','反例 · 零售价',price),
    scenario('button','多轮 · 修改按钮',edit,step('原单已经打开了，右边没有修改按钮','clarify',/状态|截图|权限/,undefined,/点击修改/)),
    scenario('switch','多轮 · 换话题',edit,step('换个问题，打印机坏了','answer',/厂家/,'打印机硬件故障',/入库/))];
}
