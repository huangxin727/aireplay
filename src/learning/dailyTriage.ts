import type {Candidate} from './cases.js';

export const queues=['核对发送','跟进客户','核对上下文','检查抓取','补核资料','核原记录','常规复核'] as const;

export function canSearchIssue(issue:string){
  const text=issue.replace(/\[(?:数字|称呼|机构|图片|链接已隐藏)\]/g,'').replace(/[\s\p{P}\p{S}]/gu,'');
  return text.length>=3&&!/^(?:请核对客户原始消息|怎么弄|怎么办|怎么操作|怎么做|这个怎么弄|麻烦帮我看看|有人在吗|在不在)$/.test(text);
}

// 优先级用于分配复核工作，不能据此推断线上模型、抓取或发送故障。
export function dailyTriage(c:Candidate,localMatch:boolean){
  const d=c.daily!;
  const checks=d.archive??[];
  const signals=new Set(d.signals);
  for(const a of checks){
    if(!a.found)signals.add('未找到会话归档');
    for(const label of a.signals)signals.add(label);
  }
  const searchable=canSearchIssue(c.issue);
  signals.add(!searchable?'原问信息不足':localMatch?'本地有相似资料':'本地未匹配资料');
  const has=(...labels:string[])=>labels.some(key=>signals.has(key));
  const recovered=d.outcome==='明确恢复';
  const sameSource=d.clues.some(line=>line.includes('受阻反馈')&&line.slice(0,5)>d.refs.at(-1)!.slice(0,5));
  if(sameSource)signals.add('另开会话后续受阻');
  const concern=/影响.{0,4}数据|不敢点|数据.{0,4}影响/.test(c.issue);
  const frequencyOnly=concern&&/(每|一)(天|个?月|周)|次/.test(c.solution)&&!/数据|重复|风险|覆盖|回执/.test(c.solution);
  if(frequencyOnly)signals.add('数据影响待解释');
  const queue=(index:number,reason:string)=>({...d,signals:[...signals],rank:index,queue:queues[index],reason});
  if(has('发送结果未确认','截图发送确认不全','发送未提交')){
    return queue(0,'先对照七鱼已发消息和附件，确认缺少的内容，避免重复发送。');
  }
  if(!recovered){
    if(has('模型请求异常','工作台异常','归档时草稿待确认')){
      return queue(0,'核实当时的生成与确认状态，再查看七鱼是否已有后续人工回复。');
    }
    if(d.outcome==='仍未解决')return queue(1,'客户在回复后仍反馈受阻。请核对已给出的步骤和最后一次反馈。');
    if(d.outcome==='未见有效回复')return queue(1,'未看到有效的后续答复。请先核实是否另有电话、群聊或工单跟进。');
    if(frequencyOnly)return queue(2,'客户关心数据影响，候选答复只提到频率。先确认所指操作，核实影响后再解释。');
    if(sameSource)return queue(2,'同一标识后来还有受阻反馈。先核实发言人和业务是否相同，再决定是否跟进。');
    if(has('部分消息编号未对应'))return queue(3,'部分客户消息能对上编号，仍有未对应项。请排除归档截断、历史加载和编号差异。');
    if(has('回复后追问')&&has('客服发过资料'))return queue(2,'客户收到资料后继续提问，请核实是新问题还是原步骤没有解决。');
    if(!searchable||has('需核原记录'))return queue(5,'文字不足或部分内容被隐藏，请回七鱼核实原始问题和附件。');
    if(has('资料相关转人工','本地未匹配资料'))return queue(4,'核实业务动作、终端与正式资料，检查客户原话是否需要补充到问法库。');
  }
  return queue(6,recovered?'保留客户反馈，另行核实解决原因和步骤的适用范围。':'核对最后的答复与客户反馈，必要时继续跟进。');
}
