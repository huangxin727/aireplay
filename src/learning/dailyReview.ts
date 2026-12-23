import {createHash} from 'node:crypto';
import {mask,unsafe,type Candidate,type Message,type SessionMeta} from './cases.js';
import {evaluateMessageGuard} from '../ai/guard.js';
import type {ArchiveCheck} from './archiveReview.js';

interface Meta extends SessionMeta {
  startTime:number; staffId?:number|string; relatedType?:number; relatedId?:number|string;
}
export interface DailyExport {sessions:Record<string,Meta>;messages:Record<string,Message[]>}
export interface DailyTrace {
  date:string; refs:string[]; outcome:'仍未解决'|'未见有效回复'|'待验证'|'明确恢复'|'需要核对';
  signals:string[]; clues:string[]; advice:string; followUp?:string;
  archive?:Array<ArchiveCheck & {ref:string}>;
}
export const dayMs=86_400_000;
export const beijingDate=(time:number)=>new Date(time+8*3600000).toISOString().slice(0,10);
export function dayStart(date:string){
  const start=Date.parse(date+'T00:00:00+08:00');
  if(!Number.isFinite(start)||beijingDate(start)!==date)throw Error('日期应为有效的 YYYY-MM-DD');
  return start;
}
const clock=(time:number)=>new Date(time+8*3600000).toISOString().slice(11,16);
const digest=(key:string)=>createHash('sha256').update(key).digest('hex').slice(0,16);
const negative=/导不入|导不进|选不了|不让选|不能选|不敢点|没解决|没(?:有)?用|还是不|仍然不|不行|扫不出|没反应|不成功|找不到|没有这个步骤|还没好|仍未|没有恢复|又不|没好|不对|不能用|没保存|失败/;
const solved=/^(?:老师|谢谢|刚刚|刚才|现在|已经|又|重新|试了|再试了|我|好[的]?|这次|终于|[，,。！!\s])*(?:可以了|能用了|解决了|恢复了|正常了|成功了|搞定了|弄好了|好了)(?:谢谢|感谢|老师|您|啦|哈|哦|[，,。！!\s])*$/;
const courtesy=/^(?:老师|谢谢|好的?|嗯+|收到|明白了|知道了|感谢|您|你好|您好|辛苦了|[，,。！!\s])+$/;
const isCourtesy=(s:string)=>courtesy.test(s.replace(/(?:谢谢|感谢)(?:你们|您们|你|大家)/g,'谢谢')
  .replace(/\[(?:抱拳|谢谢|握手|玫瑰|微笑|强|爱心)\]|\p{Extended_Pictographic}|\uFE0F/gu,''));
const waiting=/^(?:老师[，,]?)?(?:稍等|请稍等|已经收到您的问题|收到您的问题|正在为您|我这就帮您|这边给您查询|不客气|您好，欢迎|感谢您的咨询)/;
const isReply=(text:string)=>!isCourtesy(text)&&text!==hidden&&!waiting.test(text)&&
  !/^(?:好的[，, ]*)?(?:不用客气|不客气|没事的|应该的)[哦哈呀呢啦！!。~～]*$/.test(text);

// 旧快照可能把“嗯嗯”等收尾应答保存为了操作步骤。展示时仅从同一条脱敏摘录回找，不跨会话猜测。
export function displaySolution(c:Candidate){
  if(!c.daily||isReply(c.solution))return c.solution;
  return c.conversation.split('\n').map(line=>line.match(/^\d\d:\d\d 客服 · \d+　(.+)$/)?.[1])
    .filter((text):text is string=>!!text&&isReply(text)&&!/[?？]$/.test(text)&&!text.startsWith('['))
    .at(-1)??'未提取到可复用文字步骤';
}
const media=['','','图片','语音','视频','文件'];
const subjects:[string,RegExp][]=[
  ['盘存上传',/盘存上传|上传盘存/],['药师帮',/药师帮/],['码上放心',/码上放心|发货单/],
  ['拍单入库',/拍单/],['库存采购',/采购|入库|盘点|库存|退货|条形码|条码/],
  ['追溯码',/追溯|溯源/],['病历处方',/病历|开方|处方|接诊/],['打印',/打印/],
  ['收费结算',/收费|退费|医保|结算/],['登录',/登录|登陆/],['培训预约',/预约|培训/],
];
const topic=(s:string)=>subjects.find(([,re])=>re.test(s))?.[0];
const hidden='[敏感内容已隐藏]';
function sanitize(raw:string){
  const text=raw.normalize('NFKC').trim().replace(/^(?:@[^\s@]+\s+)+/,'').replace(/(?:https?:\/\/|www\.)\S+/gi,'[链接已隐藏]');
  if(!text||text.startsWith('{')||text.startsWith('[')&&!text.startsWith('[链接已隐藏]')||
    unsafe(text)||/账户|账号|密钥|工号|患者叫|叫我|住在|患者信息如下|病人信息|姓名|联系人|[a-z\d_.-]+\.[a-z]{2,}\b/i.test(text)
    ||evaluateMessageGuard(text).shouldHandoff)return hidden;
  return mask(text).slice(0,240);
}

export function dailyReview(raw:DailyExport,date:string,staff?:string,archive?:Map<string,ArchiveCheck>){
  const start=dayStart(date), end=start+dayMs;
  const entries=Object.entries(raw.sessions).filter(([,s])=>s.startTime>=start&&s.startTime<end)
    .sort(([a,x],[b,y])=>x.startTime-y.startTime||a.localeCompare(b));
  const sessions=new Map(entries);
  const suffix=(id:string)=>id.replace(/\D/g,'').slice(-5);
  const ref=(id:string)=>clock(sessions.get(id)!.startTime)+' · '+suffix(id);
  const parent=new Map<string,string>(), groups=new Map<string,string[]>();
  const uid=(s:Meta)=>String(s.userId||'').trim();
  for(const [id,s] of entries){
    const p=String(s.relatedId||''), prev=sessions.get(p);
    if(prev&&id!==p&&[3,4].includes(Number(s.relatedType))&&prev.startTime<=s.startTime&&
      !(uid(s)&&uid(prev)&&uid(s)!==uid(prev)))parent.set(id,p);
  }
  // 只按七鱼明确关系归并。同群同名或同用户另开会话只提供回查线索。
  for(const [id] of entries){
    let root=id;
    const seen=new Set<string>();
    while(parent.has(root)){
      if(seen.has(root)){root=id;break}
      seen.add(root);root=parent.get(root)!;
    }
    const list=groups.get(root)??[];
    list.push(id);groups.set(root,list);
  }
  const cases:Candidate[]=[];
  const byUser=new Map<string,{id:string;time:number;label:string}[]>();
  let selected=0,skipped=0;
  for(const [root,ids] of groups){
    const meta=sessions.get(root)!;
    const seen=new Set<string>();
    const lines=ids.flatMap(id=>(raw.messages[id]??[]).map(m=>({id,m})))
      .sort((a,b)=>a.m.time-b.m.time).flatMap(({id,m})=>{
        const type=Number(m.mType);
        if(![0,1].includes(Number(m.from))||Number(m.autoReply)===1||m.time<start||m.time>=end||
          !Number.isFinite(m.time)||![1,2,3,4,5].includes(type))return [];
        const visitor=Number(m.from)===1;
        const text=type===1?sanitize(String(m.msg??'')):'['+media[type]+']';
        const key=JSON.stringify([id,m.id||m.time,visitor,type,text]);
        if(seen.has(key))return [];
        seen.add(key);
        return [{id,time:m.time,visitor,type,text}];
      });
    const visitors=lines.filter(l=>l.visitor);
    const customer=visitors.filter(l=>l.type===1&&l.text!==hidden&&!isCourtesy(l.text));
    const module=topic(customer.map(l=>l.text).join(' '))||topic(lines.map(l=>l.text).join(' '))||'待辨别';
    if(uid(meta)&&uid(meta)!=='0'){
      const siblings=byUser.get(uid(meta))??[];
      siblings.push({id:root,time:meta.startTime,label:ref(root)+' '+module+
        (customer.some(l=>negative.test(l.text))?'（出现受阻反馈）':'')});
      byUser.set(uid(meta),siblings);
    }
    const matches=ids.filter(id=>!staff||String(sessions.get(id)!.staffId)===staff);
    if(!matches.length)continue;
    selected+=matches.length;
    if(!visitors.length||!customer.length&&visitors.every(l=>l.type===1&&isCourtesy(l.text))){skipped++;continue}
    const first=lines.findIndex(l=>l.visitor);
    const answers=lines.slice(first+1).filter(l=>!l.visitor&&isReply(l.text));
    const firstAnswer=answers[0];
    const after=firstAnswer?lines.slice(lines.indexOf(firstAnswer)+1).filter(l=>l.visitor&&!isCourtesy(l.text)):[];
    const last=visitors.filter(l=>!isCourtesy(l.text)).at(-1);
    const failed=after.some(l=>negative.test(l.text));
    const blocked=lines.some(l=>l.text===hidden||l.type>=3);
    // 客户可以自行恢复。客服在确认后回复“不客气”或补充提醒，不应抹去客户反馈。
    const confirmed=last&&solved.test(last.text)&&visitors.indexOf(last)>0;
    const outcome:DailyTrace['outcome']=confirmed?'明确恢复':failed?'仍未解决':blocked?'需要核对':
      !firstAnswer?'未见有效回复':'待验证';
    const signals:string[]=[];
    if(ids.some(id=>Number(sessions.get(id)!.relatedType)===4))signals.push('转接');
    if(ids.some(id=>Number(sessions.get(id)!.relatedType)===3))signals.push('续聊');
    if(visitors.some(l=>l.type!==1))signals.push('客户附件');
    if(answers.some(l=>l.type!==1||l.text.includes('[链接已隐藏]')))signals.push('客服发过资料');
    if(after.some(l=>/[？?]|怎么|如何|哪[里个]|吗|呢/.test(l.text)))signals.push('回复后追问');
    if(blocked)signals.push('需核原记录');
    const questions=customer.filter(l=>!solved.test(l.text));
    const original=questions.filter(l=>!firstAnswer||lines.indexOf(l)<lines.indexOf(firstAnswer));
    const issue=(original.length?original:questions.slice(0,1)).slice(0,3).map(l=>l.text).join(' ').slice(0,220);
    const solution=answers.filter(l=>l.type===1&&!/[？?]$/.test(l.text)&&(!confirmed||l.time<=last.time)).at(-1)?.text??'';
    const transferable=confirmed&&!blocked&&!failed&&after.includes(last)&&issue.length>=4&&solution.length>=6&&
      /点击|选择|进入|打开|输入|切换|设置|重新登录|修改|勾选|保存/.test(solution)&&
      !/删除|停用|退款|注销|解绑|已经处理|后台操作|帮您处理/.test(solution+issue);
    const advice=confirmed&&!transferable?'客户反馈已恢复，仍需核实具体原因与可复用步骤。':
      failed?'核对客户仍卡在哪一步，避免重复发送同一教程。':
      blocked?'含隐藏内容、语音、视频或文件，先回七鱼核对。':
      !firstAnswer?'核实是否通过其他渠道答复，必要时跟进。':
      transferable?'核实现行操作、适用条件和客户原问，再决定是否发布。':
      '缺少可复用步骤或明确解决反馈，仅供复核。';
    const daily:DailyTrace={date,refs:ids.map(ref),signals,outcome,advice,clues:[]};
    if(archive)daily.archive=matches.flatMap(id=>{
      const check=archive.get(id);
      return check?[{ref:ref(id),...check}]:[];
    });
    const shown=lines.length>30?[...lines.slice(0,10),...lines.slice(-20)]:lines;
    cases.push({id:digest('daily:'+date+':'+root),module,unconfirmed:!transferable,daily,
      issue:issue||'请核对客户原始消息',images:lines.some(l=>l.type===2),turns:lines.length,
      solution:solution||'未提取到可复用文字步骤',result:confirmed?last.text:after.at(-1)?.text||'未见明确结果',
      conversation:shown.map((l,i)=>(i===10&&lines.length>30?'… 中段已折叠，请核对原记录 …\n':'')+
        clock(l.time)+' '+(l.visitor?'客户':'客服')+' · '+suffix(l.id)+'　'+l.text).join('\n')});
  }
  const roots=new Map([...groups.keys()].map(id=>[digest('daily:'+date+':'+id),id]));
  for(const c of cases){
    const root=roots.get(c.id)!,meta=sessions.get(root)!;
    const siblings=byUser.get(uid(meta))??[];
    c.daily!.clues=siblings.filter(x=>x.id!==root&&Math.abs(x.time-meta.startTime)<=2*3600000)
      .sort((a,b)=>Math.abs(a.time-meta.startTime)-Math.abs(b.time-meta.startTime)).slice(0,4).map(x=>x.label);
    const d=c.daily!;
    if(d.clues.some(x=>x.includes('受阻反馈')))d.signals.push('同标识有受阻线索');
    if(d.outcome==='明确恢复')continue;
    if(/数据/.test(c.issue)&&/影响|不敢点/.test(c.issue)){
      d.advice+=' 先确认客户担心的数据影响及上次操作回执，不能只重复频率。';
      d.followUp='老师，您担心重复操作影响已有数据，先别重复点。上次操作后显示成功、重复还是失败？';
    }
    if(/发货单|码上放心/.test(c.conversation)&&/导入|入库|供应商/.test(c.conversation)){
      d.advice+=' 分清找不到发货单、无法勾选和已导入未提交，先核对原单，避免重复入库。';
      d.followUp='老师，先别重复入库。您在发货单导入里是找不到这张单，还是能看到但选不了？如果提示已导入，请先核对采购入库里是否已有对应草稿或单据。';
    }
    if(/入库/.test(c.conversation)&&/改|退货|录错/.test(c.conversation)){
      d.advice+=' 区分原单录错、实际退货和新到货，核对资料是否对应同一操作。';
      d.followUp??='老师，您是原单信息录错了，还是货实际退给了供应商？先别重新入库，我帮您核对要处理的单据。';
    }
  }
  const order=['仍未解决','未见有效回复','需要核对','待验证','明确恢复'];
  cases.sort((a,b)=>order.indexOf(a.daily!.outcome)-order.indexOf(b.daily!.outcome));
  return {date,selected,skipped,total:entries.length,cases};
}
