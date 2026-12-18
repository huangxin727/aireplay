import {unsafe,type Message} from '../learning/cases.js';

export type HistoryTurn={text:string;images:number;at:number;from:number;blocked:boolean};
export function historyTurns(messages:Message[]){
 const turns:HistoryTurn[]=[];
 for(const m of [...messages].sort((a,b)=>a.time-b.time)){
  const from=+m.from;
  if(Number(m.autoReply)===1||![0,1].includes(from)||!Number.isFinite(m.time))continue;
  const last=turns.at(-1);
  if(!last&&from===0)continue;
  if(!last||last.from!==from||m.time-last.at>=600000)
    turns.push({text:'',images:0,at:m.time,from,blocked:false});
  const t=turns.at(-1)!;
  t.at=m.time;
  if(+m.mType===2){t.images++;continue}
  if(+m.mType!==1||typeof m.msg!=='string'){t.blocked=true;continue}
  const text=m.msg.trim().replace(/^(@[^\s@]+\s+)+/,'').trim();
  if(unsafe(text)||/[\d０-９@{}[\]<>]|医生|院长|大夫|护士|主任|医院|诊所|患者|病人|女士|先生|药店|卫生室|门诊部/.test(text))t.blocked=true;
  if(!t.blocked)t.text=(t.text+' '+text).trim();
  if(t.text.length>120)t.blocked=true;
  if(t.blocked)t.text='';
 }
 return turns;
}

export function* decisions(messages:Message[]){
 const turns=historyTurns(messages);
 for(const [i,t] of turns.entries()){
  if(t.from!==1||t.blocked||(!t.images&&!t.text))continue;
  const a=turns[i-1],q=turns[i-2];
  const multi=q?.from===1&&a.from===0&&t.at-q.at<600000&&!q.blocked&&!a.blocked&&
    !a.images&&!!a.text&&!!q.text;
  yield {current:t,previous:multi?q:undefined,prior:multi?a.text:undefined};
 }
}
