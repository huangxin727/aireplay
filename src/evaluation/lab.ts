import path from 'node:path';
import {expectedExpiryImages} from '../learning/fieldGuides.js';
import {randomUUID} from 'node:crypto';
import type {AppConfig} from '../config/env.js';
import type {KnowledgeBaseRetriever} from '../kb/retriever.js';
import {loadCorrections,type Correction} from '../kb/corrections.js';
import {getAllWorkflows,stockEditGuide,workflowHit,expiryField} from '../domain/workflows.js';
import {ReplyOrchestrator,type OrchestratorDecision} from '../ai/orchestrator.js';
import {InMemorySessionStore} from '../store/memoryStore.js';
import {activeLevels,configurePhrases,digest,environment,groupsFor,phraseRouter,readState,releases,
  revision,stateFile,trialSet,writeState,type Release} from '../learning/phrases.js';
import {LONG_DIALOG_SCENARIOS} from './longDialogSet.js';
import type {LongEvalTurnTrace} from './longDialogMetrics.js';
import {DIALOGUE_SCENARIOS} from './dialogueSet.js';
import {TARGETED_SCENARIOS} from './targetedSet.js';
import {historyPilot} from './historyPilot.js';
import {Budget,runArm,type Arm} from './cloudRun.js';

export const reasons=['资料缺失或检索错误','操作识别错误','上下文判断错误','生成或复核错误','附件匹配错误','发送异常','模型服务异常','待核实','人工确认可接受'];
export function diagnose(t:LongEvalTurnTrace,previous?:LongEvalTurnTrace){
  if(t.blockedByHandoff)return '接管后连带静默';
  if(t.serviceError||t.failureType==='模型或视觉服务异常')return '模型服务异常';
  if(t.failureType==='资料不足'||/缺少正式/.test(t.failReason??''))return '资料缺失或检索错误';
  if(/操作不符/.test(t.failReason??'')){
    if(previous?.workflowIds?.some(x=>t.workflowIds?.includes(x)))return '上下文判断错误';
    return '操作识别错误';
  }
  if(/首轮附件/.test(t.failReason??''))return '附件匹配错误';
  if(t.failureType==='答复复核'||t.actualAction==='answer'&&t.sources.length)return '生成或复核错误';
  return '待核实';
}

function details(arm:Arm){
  return arm.scenarios.flatMap(s=>{
    const first=s.turns.find(t=>t.passed===false)?.turnIndex;
    return s.turns.map((t,i)=>({
      key:s.id+'-'+t.turnIndex,title:s.title,turn:t.turnIndex,question:t.userText,
      action:t.actualAction,expected:t.expectedAction,reply:t.replyOrReason,
      passed:t.passed,cause:t.passed===false?diagnose(t,s.turns[i-1]):undefined,
      first:first===t.turnIndex,fail:t.failReason,blocked:t.blockedByHandoff,
      calls:t.calls,error:t.serviceError,workflow:t.workflowIds,ranked:t.ranked,
      sources:t.sources,media:t.media,alias:t.aliasUsed,ms:t.ms,
    }));
  });
}
function summary(a:Arm){
  const rows=details(a);
  return {total:a.totalCheckpoints,passed:a.passedCheckpoints,calls:a.calls,tokens:a.tokens,metered:a.metered,
    modelTurns:a.modelTurns,serviceErrors:a.serviceErrors,p95:a.p95Ms,
    held:rows.filter(t=>t.title.includes('· 留出')).length,
    heldPass:rows.filter(t=>t.title.includes('· 留出')&&t.passed).length,
    modelPass:rows.filter(t=>t.passed&&t.calls?.length).length,
    modelChecked:rows.filter(t=>t.passed!==undefined&&t.calls?.length).length};
}

export function compareArms(a:Arm,b?:Arm){
  const left=details(a),right=b?details(b):undefined;
  if(right && (right.length!==left.length || left.some((l,i)=>l.key!==right[i].key||l.question!==right[i].question)))
    throw Error('两组样本不一致');
  const split=new Set<string>();
  const rows=left.map((base,i)=>{
    const next=right?.[i],scenarioId=base.key.slice(0,base.key.lastIndexOf('-'));
    const fork=split.has(scenarioId);
    if(next && (next.action!==base.action||base.action==='clarify'&&next.reply!==base.reply))split.add(scenarioId);
    const delta=!next?'基线':fork?'分叉待核对':base.passed===false&&next.passed?'改对':base.passed&&next.passed===false?'改错':'不变';
    return {base,next,delta};
  });
  const improved=rows.filter(r=>r.delta==='改对').length;
  const regressed=rows.filter(r=>r.delta==='改错').length;
  const common=rows.filter(r=>r.base.calls?.length&&r.next?.calls?.length&&r.base.passed!==undefined);
  const warnings:string[]=[];
  if(b && a.p95Ms>0 && b.p95Ms>a.p95Ms*1.2)warnings.push('P95 耗时上升超过 20%');
  if(b && b.calls>a.calls*1.2)warnings.push('模型调用次数上升超过 20%');
  if(b && a.tokens>0&&a.metered===a.calls&&b.metered===b.calls&&b.tokens>a.tokens*1.2)warnings.push('Token 用量上升超过 20%');
  const aliases=rows.filter(r=>r.base.key.startsWith('pilot-alias-'));
  const eligible=!!b&&aliases.length>0&&aliases.every(r=>r.next?.alias)&&!warnings.length&&!regressed&&improved>0&&
    !a.serviceErrors&&!b.serviceErrors&&b.passedCheckpoints===b.totalCheckpoints&&!rows.some(r=>r.delta==='分叉待核对');
  return {a:summary(a),b:b?summary(b):undefined,rows,improved,regressed,warnings,eligible,
    common:{total:common.length,a:common.filter(r=>r.base.passed).length,b:common.filter(r=>r.next?.passed).length}};
}

type Check={passed:boolean;at:number;env:string};
export async function correctionStatus(dir:string,row:Correction,env:string){
  const check=await readState<Check>(stateFile(dir,'check-'+revision(row)));
  return !check||check.env!==env?'待复测':check.passed?'复测通过':'复测需核对';
}
export async function recordCheck(config:AppConfig,index:KnowledgeBaseRetriever,row:Correction,d:OrchestratorDecision){
  let passed=d.action==='reply'&&d.source!=='clarify'&&d.replyText===row.answer;
  if(!row.context && expiryField.test(row.question) && d.action==='reply' && d.workflowIds?.includes('采购入库纠错')){
    const rule=getAllWorkflows().find(w=>w.id==='采购入库纠错')!;
    const hit=workflowHit(index,rule,config.kb.minScore);
    const guide=hit&&stockEditGuide(index,rule,hit);
    const expected=guide?await expectedExpiryImages(config.kb.dir,row.question,guide.images,config.kb.maxReplyImages):[];
    passed=!!guide&&d.source!=='clarify'&&/修改/.test(d.replyText)&&expiryField.test(d.replyText)&&
      (!guide.url||d.replyText.includes(guide.url))&&expected.every(img=>d.replyImages?.includes(img))&&
      (d.replyImages?.length??0)===expected.length;
  }
  await writeState(stateFile(config.kb.dir,'check-'+revision(row)),{passed,env:environment(config,index),at:Date.now()});
}

// 只做无网络直答复测。需模型生成或复核的条目保留待复测状态。
export async function autoCheck(config:AppConfig,index:KnowledgeBaseRetriever,row:Correction){
  if(!row.enabled)return;
  let needsModel=false;
  const bot=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever:index.evaluationCopy(),
    replyGenerator:{async generateReply(){needsModel=true;return '[NEED_HANDOFF]'},
      async verifyReply(){needsModel=true;return {ok:false,reason:'待复测'}}}});
  const c=row.context;
  if(c)bot.recordExchange('review',c.previous,c.prior,undefined,false,undefined,{clarification:c.clarification});
  const d=await bot.decide({sessionId:'review',uid:'review',userText:row.question,deferState:true});
  if(!needsModel)await recordCheck(config,index,row,d);
}

type Kind='smoke'|'pilot'|'history'|'followups'|'dialogue';
type Run={id:string;kind:Kind;group?:string;env:string;sample:string;at:number;model:string;result:ReturnType<typeof compareArms>};
type Job={id:string;status:string;turns:number;limit:number;calls:number;total:number;kind:Kind};
export type LabCommand={action:string;kind?:Kind;group?:string;limit?:number;id?:string;percent?:number;confirmed?:boolean;key?:string;reason?:string};
export class EvaluationLab{
  private job?:Job;
  private controller?:AbortController;
  private committing=false;
  private folder:string;
  constructor(private config:AppConfig,private getIndex:()=>KnowledgeBaseRetriever|undefined,folder?:string){
    this.folder=folder??path.join('drafts','quality-lab',digest(path.resolve(config.kb.dir)).slice(0,16));
  }
  get running(){return !!this.controller||this.committing}
  stop(){this.controller?.abort()}
  private file(name:string){return path.join(this.folder,name+'.json')}
  private async list(){return (await readState<string[]>(this.file('index')))??[]}
  async view(id?:string){
    const ids=await this.list();
    const selected=id&&ids.includes(id)?id:ids[0];
    const run=selected?await readState<Run>(this.file(selected)):undefined;
    const changes=selected?(await readState<Record<string,string>>(this.file(selected+'-review')))??{}:{};
    return {ids,run,changes,job:this.job,running:this.running};
  }
  async settings(index:KnowledgeBaseRetriever,rows:Correction[],env:string){
    const history=await releases(this.config.kb.dir);
    const levels=activeLevels(history,env);
    const groups=groupsFor(rows).map(g=>({id:g.id,name:g.name,workflow:g.workflow,canonical:g.canonical,
      aliases:g.aliases,original:g.original,origin:g.origin,percent:levels[g.id]??0}));
    return {env,groups,history:history.slice(-25).reverse(),job:this.job,running:this.running};
  }
  async command(cmd:LabCommand){
    if(cmd?.action==='stop'){this.stop();return}
    const index=this.getIndex();
    if(!index||this.running)throw Error('请先加载知识库，或等待当前任务结束');
    this.committing=true;
    try{
      const dir=this.config.kb.dir,env=environment(this.config,index);
      const groups=groupsFor(await loadCorrections(dir)),g=groups.find(x=>x.id===cmd.group);
      if(cmd.action==='review'||cmd.action==='release'){
        const {run,changes}=await this.view(cmd.id);
        if(cmd.action==='review'){
          if(!run || run.id!==cmd.id||!cmd.reason||!reasons.includes(cmd.reason)||!cmd.key||
            !run.result.rows.some(r=>r.base.key===cmd.key))throw Error('复核记录无效');
          changes[cmd.key]=cmd.reason;
          await writeState(this.file(run.id+'-review'),changes);
          return;
        }
        if(!g||![0,10,100].includes(cmd.percent!)||cmd.confirmed!==true)throw Error('请核对候选和发布范围');
        if(cmd.id!==undefined&&(typeof cmd.id!=='string'||cmd.id.length>60))throw Error('报告编号无效');
        const log=await releases(dir),level=activeLevels(log,env)[g.id]??0;
        if(cmd.percent!==0){
          if(!run||run.id!==cmd.id||run.env!==env||run.group!==g.id||run.kind!=='pilot'||!run.result.eligible||
            run.sample!==digest(trialSet(g))||Date.now()-run.at>7*86400000)throw Error('需要当前版本通过试点对照并经人工核准');
          if(cmd.percent===100 && level!==10)throw Error('请先按会话试用 10%');
        }
        if(this.getIndex()!==index)throw Error('知识版本发生变化，请刷新');
        const release:Release={id:g.id,env,percent:cmd.percent as Release['percent'],at:Date.now(),run:cmd.id??'',name:g.name};
        await writeState(stateFile(dir,'releases'),[...log,release]);
        await configurePhrases(this.config,index,await loadCorrections(dir));
        return;
      }
      if(cmd.action!=='run'||cmd.confirmed!==true||!cmd.kind||!['smoke','pilot','history','followups','dialogue'].includes(cmd.kind)||
        !Number.isInteger(cmd.limit)||(cmd.limit??0)<1||(cmd.limit??0)>180)throw Error('请选择评测类型并确认调用预算（1 至 180 次）');
      if(this.config.ai.mode!=='llm'||!this.config.ai.apiKey)throw Error('请配置模型与密钥');
      if(cmd.kind==='pilot'&&!g)throw Error('候选已变更，请刷新');
      const c=this.controller=new AbortController(),meter=new Budget(c.signal,cmd.limit!);
      const job:Job=this.job={id:randomUUID(),status:'运行中',turns:0,limit:cmd.limit!,calls:0,total:0,kind:cmd.kind};
      const task=async()=>{
        const scenarios=job.kind==='history'?await historyPilot('sessions_data',c.signal):
          job.kind==='dialogue'?DIALOGUE_SCENARIOS:
          job.kind==='pilot'?trialSet(g!):job.kind==='followups'?TARGETED_SCENARIOS:LONG_DIALOG_SCENARIOS;
        job.total=scenarios.reduce((sum,s)=>sum+s.turns.length,0)*(job.kind==='pilot'?2:1);
        const progress=()=>{job.turns++;job.calls=meter.calls};
        const snapshot=index.evaluationCopy();
        const base=snapshot.routePhrase;
        const a=await runArm(this.config,snapshot,scenarios,meter,base??(()=>undefined),progress);
        const b=job.kind==='pilot'?await runArm(this.config,snapshot,scenarios,meter,
          phraseRouter([g!],{[g!.id]:100}),progress):undefined;
        meter.check();
        if(index!==this.getIndex()||env!==environment(this.config,index))throw Error('版本变更');
        const run:Run={id:job.id,kind:job.kind,group:job.kind==='pilot'?g?.id:undefined,
          at:Date.now(),env,sample:digest(scenarios),model:this.config.ai.model,result:compareArms(a,b)};
        await writeState(this.file(job.id),run);
        await writeState(this.file('index'),[job.id,...await this.list()].slice(0,20));
        job.status='已完成';
      };
      void task().catch(e=>{
        job.status=c.signal.aborted?'已停止':meter.exhausted?'已达调用上限，未发布报告':
          e instanceof Error&&/^历史样本匹配|^版本变更/.test(e.message)?e.message:'任务失败，请检查配置、数据及模型';
      }).finally(()=>{job.calls=meter.calls;this.controller=undefined});
    }finally{this.committing=false}
  }
}
