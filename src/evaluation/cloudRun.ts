import {AiReplyGenerator,type ModelMeter} from '../ai/llm.js';
import type {AppConfig} from '../config/env.js';
import type {KnowledgeBaseRetriever} from '../kb/retriever.js';
import type {LongDialogScenario} from './longDialogSet.js';
import {runLongDialogEvaluation,type LongEvalTurnTrace} from './longDialogMetrics.js';

export class Budget implements ModelMeter {
  calls=0;
  tokens=0;
  metered=0;
  stages:string[]=[];
  failure?:string;
  exhausted=false;
  constructor(readonly signal:AbortSignal,readonly limit:number){}
  check(){
    if(this.signal.aborted)throw Error('已停止');
    if(this.exhausted)throw Error('已达调用上限');
  }
  start(stage:string){
    if(this.calls>=this.limit)this.exhausted=true;
    this.check();
    this.calls++;
    this.stages.push(stage);
  }
  end(tokens?:number){
    if(typeof tokens==='number'){this.metered++;this.tokens+=tokens}
  }
  error(reason:string){this.failure=reason}
  reset(){this.check();this.stages=[];this.failure=undefined}
  collect(t:LongEvalTurnTrace){
    this.check();
    t.calls=this.stages;
    if(this.failure){
      t.serviceError=this.failure;
      // SDK 异常可能包含请求信息，不写入报告。
      if(t.actualAction==='handoff')t.replyOrReason='模型请求异常';
      delete t.handoffSummary;
    }
  }
}

export async function runArm(config:AppConfig,index:KnowledgeBaseRetriever,scenarios:LongDialogScenario[],
    meter:Budget,routePhrase?:(text:string,sid:string)=>string|undefined,progress?:(t:LongEvalTurnTrace)=>void){
  if(!config.ai.apiKey || config.ai.mode!=='llm')throw Error('未配置模型');
  const before=meter.calls,tokens=meter.tokens,measured=meter.metered;
  const result=await runLongDialogEvaluation({
    config,kbRetriever:index,scenarios,routePhrase,replyGenerator:new AiReplyGenerator(config.ai,meter),
    onTurn:()=>meter.reset(),afterTurn:t=>{meter.collect(t);progress?.(t)},
  });
  const all=result.scenarios.flatMap(s=>s.turns);
  return {...result,calls:meter.calls-before,tokens:meter.tokens-tokens,metered:meter.metered-measured,
    modelTurns:all.filter(t=>t.calls?.length).length,serviceErrors:all.filter(t=>t.serviceError).length};
}
export type Arm=Awaited<ReturnType<typeof runArm>>;
