import {createRequire} from 'node:module';
import type {DatabaseSync} from 'node:sqlite';
import type {DailyExport} from './dailyReview.js';
import type {SessionMessageEntry} from '../rpa/runtimeState.js';

// 只保留可供核对的计数与固定标签。数据库内的原文、来源、附件地址和编号不写入复盘。
export interface ArchiveCheck {
  found:boolean;
  matched:number;
  comparable:number;
  customer:number;
  ai:number;
  signals:string[];
}

function messageKey(value:unknown){
  // 七鱼有的导出使用大整数，JS 已丢失精度的编号不能用于对照。
  if(typeof value==='number')return Number.isSafeInteger(value)&&value>0?String(value):'';
  return typeof value==='string'&&value!=='0'?value.trim():'';
}

export function readArchive(file:string,data:DailyExport,start:number,end:number,staff?:string){
  const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db:DatabaseSync=new Database(file,{readOnly:true});
  const results=new Map<string,ArchiveCheck>();
  try{
    const find=db.prepare('SELECT ai_stage,ai_stage_at,ai_stage_detail,messages_json FROM sessions WHERE session_id=?');
    for(const [id,meta] of Object.entries(data.sessions)){
      if(!/^\d+$/.test(id)||meta.startTime<start||meta.startTime>=end||staff&&String(meta.staffId)!==staff)continue;
      const record=find.get('session-'+id);
      const check:ArchiveCheck={found:!!record,customer:0,matched:0,comparable:0,ai:0,signals:[]};
      results.set(id,check);
      if(!record)continue;
      const messages:SessionMessageEntry[]=JSON.parse(String(record.messages_json));
      const inWindow=(t:number)=>t>=meta.startTime&&t<end;
      const visitors=new Set(messages.filter(m=>m.role==='visitor'&&inWindow(m.time)).map(m=>messageKey(m.messageId)).filter(Boolean));
      const exported=(data.messages[id]??[]).filter(m=>Number(m.from)===1&&Number(m.autoReply)!==1&&
        [1,2].includes(Number(m.mType))&&inWindow(m.time));
      check.customer=exported.length;
      const keys=new Set(exported.map(m=>messageKey(m.id)).filter(Boolean));
      if(visitors.size){
        check.comparable=keys.size;
        check.matched=[...keys].filter(key=>visitors.has(key)).length;
      }
      const signals=new Set<string>();
      if(check.matched>0&&check.matched<check.comparable)signals.add('部分消息编号未对应');
      if(check.customer&&!check.matched)signals.add('消息编号无法对照');
      for(const m of messages){
        if(m.role!=='ai'||!inWindow(m.time)||!m.evidence)continue;
        check.ai++;
        const ev=m.evidence;
        if(ev.source?.includes('人工确认发送'))signals.add('人工确认发送');
        if(ev.source?.startsWith('clarify'))signals.add('发过追问');
        if(ev.expectedImages>ev.sentImages)signals.add('截图发送确认不全');
        if(ev.hasVideo)signals.add('回复含视频');
      }
      const detail=String(record.ai_stage_detail);
      const at=Number(record.ai_stage_at);
      // 阶段字段会被后续巡检覆盖。只展示最后一条客户消息之后仍有时间依据的状态。
      if(inWindow(at)&&exported.every(m=>at>=m.time)){
        if(record.ai_stage==='draft_ready')signals.add('归档时草稿待确认');
        if(record.ai_stage==='error'){
          signals.add(/模型.*失败/.test(detail)?'模型请求异常':
            /未确认|结果未确认/.test(detail)?'发送结果未确认':
            /未提交/.test(detail)?'发送未提交':'工作台异常');
        }
        if(record.ai_stage==='handoff'&&/知识库|资料不足|缺少资料|未命中/.test(detail))signals.add('资料相关转人工');
      }
      check.signals=[...signals];
    }
    return results;
  }finally{db.close()}
}
