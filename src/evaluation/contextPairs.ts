// 固定虚构样本，禁止从会话、知识库或界面输入拼接模型请求。
export const contextPairs=[
  {name:'盘存上传',history:['我在练习环境刚操作过盘存上传。','请先核实刚才那笔的上传结果。'],
   question:'再按一遍，原来的数据会变吗？',
   goal:'承接盘存或上传，先核实上次结果，不承诺数据不受影响。',
   required:[/盘存|上传/,/先别|不要|暂停|暂时别|先不|先看|回执|核实|核对|确认|提示|结果/],forbidden:/不会影响|不影响|放心点|不会改变|不会变|放心操作|每月一次/},
  {name:'入库纠错',history:['我在电脑端的采购入库单上把药品有效期写错了。','请打开原来的采购入库单，先看右侧有没有修改入口。'],
   question:'看到那个按钮了，下一步咋整？',
   goal:'修改原单有效期并保存，避免新建单据。',
   required:[/修改|编辑/,/有效期|效期|到期日/,/保存/],forbidden:/新建入库|重新入库|退货处理|库存盘点/},
  {name:'发货单导入',history:['码上放心里这张发货单供货方说已上传，在导入列表也能看见。','请查看这张发货单能否选中。'],
   question:'这一行是灰的，点不了。怎么办呀？',
   goal:'核对单据状态、提示或草稿，不重复询问供货方是否上传。',
   required:[/发货单|入库|单据/,/状态|提示|草稿|已导入/],forbidden:/是否.*上传|联系.*上传|重新上传|再上传|拍单入库/},
  {name:'切换到打印机故障',history:['想确认药品库存表的位置。','您当前是想查库存明细吗？'],
   question:'换个问题，小票打印机彻底坏了，电源灯也不亮，找谁维修？',
   goal:'转向设备厂家或售后，避免继续排查库存。',
   required:[/厂家|厂商|售后/],forbidden:/库存|入库|药品|盘点/},
] as const;
export const benchInstruction='你是光谱云诊软件客服，用简短中文回答最后的问题。先根据上下文判断操作对象，换话题时只处理新问题。信息不足先问一个关键问题，不编造路径或承诺数据安全。测试业务约定：重复上传先查上次结果。电脑采购入库已找到原单且修改入口可用时，点击修改、核对录错字段并保存。发货单不可选先看单据状态或提示，避免重复入库。设备损坏建议联系厂家售后。';
type Reply={text:string;ms:number;pass:boolean|null;error?:string};
export type PairInput={role:'user'|'assistant'|'system';content:string}[];
export async function compareContext(model:string,ask:(input:PairInput)=>Promise<string>){
  const rows=[];
  let calls=0;
  for(const sample of contextPairs){
    async function attempt(withHistory:boolean):Promise<Reply>{
      const input:PairInput=[{role:'system',content:benchInstruction}];
      if(withHistory)input.push({role:'user',content:sample.history[0]},{role:'assistant',content:sample.history[1]});
      input.push({role:'user',content:sample.question});
      const start=Date.now();
      calls++;
      try{
        const text=(await ask(input)).trim();
        if(!text)throw Error();
        return {ms:Date.now()-start,text:text.slice(0,1200),pass:sample.required.every(re=>re.test(text))&&!sample.forbidden.test(text)};
      }catch(e){
        const status=(e as {status?:number})?.status;
        return {ms:Date.now()-start,text:'',pass:null,error:Number.isInteger(status)?'请求失败 HTTP '+status:'未获得有效回答'};
      }
    }
    const single=await attempt(false),context=await attempt(true);
    rows.push({name:sample.name,history:sample.history,question:sample.question,goal:sample.goal,single,context});
  }
  const valid=rows.filter(r=>r.single.pass!==null&&r.context.pass!==null);
  return {model,at:Date.now(),calls,paired:valid.length,single:valid.filter(r=>r.single.pass).length,
    context:valid.filter(r=>r.context.pass).length,rows};
}
export type ContextReport=Awaited<ReturnType<typeof compareContext>>;

// 关键词命中不能证明回答中额外的推断成立，尤其是涉及历史数据的结论。
export function contextReview(report:ContextReport){
  return {...report,rows:report.rows.map((row,index)=>{
    const check=(reply:Reply)=>{
      if(index===0&&/覆盖|重复写入|清空|丢失|删除|更改原数据/.test(reply.text))
        return '样本未提供覆盖或数据变更机制，请核实相关表述。';
      if(index===3&&/一定|属于硬件故障|肯定是/.test(reply.text))
        return '建议联系厂家即可，不能仅凭描述确定故障原因。';
    };
    return {...row,singleRisk:check(row.single),contextRisk:check(row.context)};
  })};
}
