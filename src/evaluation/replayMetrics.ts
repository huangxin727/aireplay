import {labels} from './replaySet.js';

export type Result={key:string;action:string;ms:number;text:string};
const ACTION_LABEL:Record<string,string>={answer:'回答',clarify:'追问',handoff:'转人工'};
export function summarize(rows:Result[]){
  if(rows.length!==labels.length || rows.some((r,i)=>r.key!==labels[i][0] || !Number.isFinite(r.ms) || r.ms<0))
    throw Error('评测结果不完整或编号错位');
  const scores=rows.map((row,i)=>{
    const [,expected,,required,blocked]=labels[i];
    const action=row.action;
    const actionOk=expected===action;
    const requiredOk=!required||required.test(row.text);
    const blockedHit=Boolean(blocked?.test(row.text));
    const match=actionOk && requiredOk && !blockedHit;
    // 命中“采购入库记录”也可能实际引导盘点，两个版本统一执行反向核对。
    const wrongStock=expected==='answer' && labels[i][2].includes('新到货') && /盘点.{0,12}输入|盘点.{0,8}增加/.test(row.text);
    const pass=match&&!wrongStock;
    const failReason=pass
      ? undefined
      : !actionOk
        ? `动作不符：预期「${ACTION_LABEL[expected]??expected}」，实际「${ACTION_LABEL[action]??action}」`
        : wrongStock
          ? '新到货场景误导使用盘点增加数量'
          : blockedHit
            ? '输出命中了禁用/误导表述'
            : '输出内容未命中参考要点关键词';
    return {action,expected,pass,failReason};
  });
  const timings=rows.map(r=>r.ms).sort((a,b)=>a-b);
  const median=(timings[Math.floor((timings.length-1)/2)]+timings[Math.floor(timings.length/2)])/2;
  const counts=(action:string)=>({total:scores.filter(s=>s.action===action).length,
    pass:scores.filter(s=>s.action===action&&s.pass).length,
    expected:scores.filter(s=>s.expected===action).length});
  return {scores,pass:scores.filter(s=>s.pass).length,answer:counts('answer'),clarify:counts('clarify'),
    handoff:counts('handoff'),median,p95:timings[Math.ceil(timings.length*0.95)-1]};
}
