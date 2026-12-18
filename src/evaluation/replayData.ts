import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import type {Message} from '../learning/cases.js';
import {unsafe} from '../learning/cases.js';
import {labels} from './replaySet.js';

export const hash=(text:string)=>createHash('sha256').update(text).digest('hex');

export function prefix(messages:Message[],second:boolean) {
  const turns:string[][]=[];
  const required=second?3:1;
  for(const m of [...messages].sort((a,b)=>a.time-b.time)){
    if(Number(m.autoReply)===1||![0,1].includes(+m.from))continue;
    if(!turns.length && +m.from===0)continue;
    if(turns.length%2!==+m.from){
      if(turns.length===required)break;
      turns.push([]);
    }
    if(+m.mType!==1 || typeof m.msg!=='string')throw Error('评测输入含非文本消息');
    turns.at(-1)!.push(m.msg.trim());
  }
  const result=turns.map(t=>t.join(' ').trim());
  if(result.length!==required || result.some(t=>!t||unsafe(t)||/[\d\[{]/.test(t))) throw Error('输入不完整或包含敏感标记');
  return result;
}

export async function loadReplayData(){
  const sessions=new Map<string,Message[]>();
  for(const file of (await readdir('sessions_data')).sort()){
    if(!/^message_\d+\.json$/.test(file))continue;
    const records:Record<string,Message[]>=JSON.parse((await readFile('sessions_data/'+file,'utf8')).replace(/^\uFEFF/,''));
    for(const [id,rows] of Object.entries(records))sessions.set(hash(id).slice(0,10),rows);
  }
  return labels.map(([key])=>{
    const [code,second]=key.split('.');
    const messages=sessions.get(code);
    if(!messages)throw Error('缺少指定评测会话 '+code);
    return prefix(messages,Boolean(second));
  });
}
