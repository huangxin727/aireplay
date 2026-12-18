import {startsNewTask} from '../ai/conversation.js';
import type {SessionMessageEntry} from '../rpa/runtimeState.js';
import {taskTtlMs} from '../store/memoryStore.js';
import {unsafe} from './cases.js';

function signal(text:string){
  const q=text.trim().replace(/^(?:老师|你好|您好|不对啊|不好意思)[，,。\s]*/,'');
  if(/^(?:我)?(?:刚才|刚刚)?(?:说错了|看错了|讲错了|搞错了|弄错了)/.test(q))return '客户更正信息';
  if(/^(?:不是这个意思|不是这个问题|没理解我的意思|你理解错了|答非所问|我说的是|我问的是|我指的是|不是.{1,16}[，,。 ]+(?:而?是|我说的是))/.test(q))return '客户澄清意图';
  if(/^(?:按你说的|试了|操作了|已经试过了|我这边)?[，,。\s]*(?:还是不行|还是没用|仍然不行|没有解决|没解决|还是找不到|依然不行)/.test(q))return '客户反馈未解决';
}

function safeText(m:SessionMessageEntry){
  return !!m.text.trim()&&m.text.length<=500&&!m.images?.length&&!unsafe(m.text)&&
    !/截图\]|患者|病人|医院|诊所|卫生室|药店|医生|主任|女士|先生|护士|院长|[\d０-９]{3}/.test(m.text);
}

// 仅在读取近期会话时生成供人工核对的线索。排除人工插话、图片、跨任务及含敏感信息的轮次。
export function reviewSignal(messages:SessionMessageEntry[],index:number){
  const current=messages[index];
  if(current?.role!=='visitor'||current.text.length>180)return;
  const reason=signal(current.text);
  if(!reason||!safeText(current))return;
  const history:{question:string;answer:string;workflowIds:string[];clarification:boolean}[]=[];
  let next=current;
  for(let i=index-1;i>0&&history.length<3;i-=2){
    const a=messages[i],q=messages[i-1];
    if(a.role!=='ai'||q.role!=='visitor'||!a.evidence||a.evidence.expectedImages||a.evidence.hasVideo||
       a.evidence.workflows.length>1||!safeText(q)||!safeText(a)||
       q.time>a.time||a.time>next.time||current.time-q.time>=taskTtlMs)break;
    if(startsNewTask([{role:'user',content:q.text,timestamp:q.time},{role:'assistant',content:a.text,timestamp:a.time}],next.text,next.time))break;
    history.unshift({question:q.text,answer:a.text,workflowIds:a.evidence.workflows,clarification:a.evidence.source==='clarify'});
    next=q;
  }
  if(!history.length)return;
  return {question:current.text,answer:'',reason,group:'现场核对',feedback:history};
}
