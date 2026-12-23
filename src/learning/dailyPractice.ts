import {evaluateMessageGuard} from '../ai/guard.js';
import {planWorkflow,workflowHit,resolveWorkflowGuideLink,stockEditGuide} from '../domain/workflows.js';
import type {KnowledgeBaseRetriever} from '../kb/retriever.js';
import {unsafe,validCase,type Candidate} from './cases.js';
import {canSearchIssue} from './dailyTriage.js';
import {conflicts} from './conflicts.js';
import type {reviewResources} from './resources.js';
import {phraseSuggestion} from './phrases.js';
import {isOperationConcern,solutionSteps} from '../ai/solutionFollowUp.js';

export interface Practice {
  route:'需看原记录'|'先追问'|'人工核实'|'核对资料'|'有操作指引';
  reason:string;
  workflow?:string;
  reply?:string;
  evidence?:string;
  media?:string[];
  screenshots?:string[];
  video?:string;
}

export function safePracticeQuestion(text:unknown):text is string{
  return typeof text==='string'&&text.trim().length>0&&text.length<=240&&!unsafe(text)&&
    !/\[(?:敏感内容已隐藏|机构|数字|称呼|链接已隐藏|图片|语音|文件|视频)\]/.test(text);
}

export function practiceAlias(issue:string,kb:KnowledgeBaseRetriever,resources?:ReturnType<typeof reviewResources>){
  if(!safePracticeQuestion(issue)||evaluateMessageGuard(issue).shouldHandoff)return;
  const phrase=phraseSuggestion(issue);
  if(!phrase)return;
  const preview=practiceQuestion(phrase.canonical,kb,resources);
  if(preview.workflow!==phrase.workflow||!preview.evidence||preview.route!=='有操作指引')return;
  return {...phrase,preview};
}

// 同标识可能是群聊。只在回查时提出确认问题，不把旧主题拼入正式检索或答案。
export function priorUploadCheck(c:Candidate){
  const d=c.daily;
  if(!d||d.outcome==='明确恢复'||!safePracticeQuestion(c.issue)||!isOperationConcern(c.issue)||
    solutionSteps(c.issue).length||/打印|新到货|采购|入库|收费|处方|结算|删除|医保/.test(c.issue))return;
  const earlier=d.clues.filter(row=>row.slice(0,5)<d.refs[0].slice(0,5));
  if(earlier.length!==1||!earlier[0].includes('盘存上传'))return;
  return {ref:earlier[0],question:'老师，您担心数据受到影响，先别重复操作。您说的是之前提到的【盘存上传】吗？'};
}

// 与线上共用流程匹配和正式文档校验。这里只检验单句，不调用生成模型或改变原对话状态。
export function practiceQuestion(issue:string,kb:KnowledgeBaseRetriever,resources?:ReturnType<typeof reviewResources>):Practice{
  if(!safePracticeQuestion(issue)||!canSearchIssue(issue))
    return {route:'需看原记录',reason:'原问缺少有效文字或含脱敏占位，先核对上下文和客户附件。'};
  const q=issue.replace(/\s+/g,'');
  if(evaluateMessageGuard(q).shouldHandoff)
    return {route:'人工核实',reason:'涉及人工处理范围，不能从历史答复直接提取通用步骤。'};
  const plan=planWorkflow(q);
  if(plan.handoff)return {route:'人工核实',reason:plan.handoff};
  if(plan.question)return {route:'先追问',reason:'现有流程需要先确认操作条件。',reply:plan.question};
  if(plan.rules.length>1)return {route:'先追问',reason:'同时涉及多项操作，请拆分后分别核对。'};
  if(/数据/.test(q)&&/影响|不敢点/.test(q)){
    return {route:'先追问',reason:'需要核实操作和上次结果，不能只回答操作频率或保证数据无影响。',
      reply:/盘存上传/.test(q)?'老师，请先别重复上传。上次盘存上传后显示成功、重复还是失败？':
        '老师，您担心操作影响已有数据，先别重复点。您指的是哪个操作，上一次执行后显示了什么提示？'};
  }
  if(/码上放心|发货单/.test(q)&&/导不入|无法导入|选不了|导不进|供应商.{0,5}(已|传了)|已导入/.test(q)){
    return {route:'先追问',reason:'先区分单据不可见、不可选与已导入，避免重复入库。',
      reply:/已导入/.test(q)?'老师，请先别重复导入。您在采购入库里能看到对应的草稿或单据吗？':
       /选不了/.test(q)?'老师，先别重复入库。请看一下单据旁边显示的状态或提示文字是什么？':
       '老师，先别重复入库。发货单导入列表里是找不到这张单，还是能看到但选不了？'};
  }
  const rule=plan.rules[0];
  if(!rule)return {route:'核对资料',reason:'没有匹配到单一操作流程。结合左侧资料核对业务和终端，不能依据相似标题给出步骤。'};
  const hit=workflowHit(kb,rule,0.5);
  if(!hit||hit.item.correction||hit.item.reviewedCase)
    return {route:'核对资料',workflow:rule.id,reason:'识别到操作流程，尚缺对应正式章节或关键步骤依据。'};
  const evidence=hit.item.source.endsWith(rule.title)?hit.item.source:hit.item.source+' > '+rule.title;
  const base={workflow:rule.id,evidence};
  if(rule.id==='药品类型修改'){
    if(/已有库存|已入库|已经入库|还没入库|仅建档|只建档|还没有入库/.test(q))
      return {...base,route:'人工核实',reason:'客户已说明入库情况。先核实关联记录与操作影响，避免再次追问或建议直接删除。'};
    return {...base,route:'先追问',reason:'先核实库存和建档状态。删除、停用等操作需要人工确认。',reply:'老师，这个药品目前只是建了档，还是已经入库有库存了？先保留原档案，我帮您核实。'};
  }
  if(rule.id==='码上放心对接流程'&&/出库|销售|发药/.test(q)){
    return {...base,route:'先追问',reason:'平台绑定和出库上传需要分开处理。',reply:'老师，您是第一次绑定码上放心，还是已经绑定、出库后看不到上传记录？'};
  }
  const reply=rule.draft?.(q);
  if(!reply||unsafe(reply)||conflicts(issue,reply).length||/删除|停用|作废|解绑/.test(reply))
    return {...base,route:'核对资料',reason:rule.boundary};
  const edit=stockEditGuide(kb,rule,hit);
  const guide=edit?undefined:resolveWorkflowGuideLink(kb,rule);
  const media:string[]=[];
  const images=edit?.images??hit.item.images;
  if(images?.length)media.push('截图 '+images.length+' 张');
  if(edit?.url||guide)media.push(guide?.label??'操作视频');
  // 只映射这条正式记录的原图，不能将本案例之前选择的其他教程用于试问。
  const screenshots:string[]=[];
  if(resources&&images?.length){
    const section=resources.sections.find(s=>s.title===rule.title);
    section?.steps.forEach((step,i)=>step.images.forEach((image,j)=>{
      if(images.includes(image))screenshots.push('/quality/manual/'+section.id+'/'+i+'/'+j);
    }));
  }
  const video=resources?.catalog.videos.find(v=>v.url===(edit?.url??guide?.url))?.url;
  return {...base,route:'有操作指引',reason:rule.boundary,reply,media,screenshots,video};
}

// 经验草稿只从具备闭环的候选提炼。缺少正式依据时不把客服话术直接填为操作。
export function dailyLesson(c:Candidate,practice:Practice){
  if(!c.daily||c.unconfirmed||c.images||c.daily.outcome!=='明确恢复'||!safePracticeQuestion(c.issue))return;
  if(practice.route!=='有操作指引'||!practice.reply||!practice.evidence||
    unsafe(practice.evidence)||unsafe(practice.reason)||conflicts(c.issue,c.solution).length)return;
  if(/退货|删除|停用|作废|解绑|退款|后台|代办/.test(c.solution))return;
  let scope:string;
  if(practice.workflow==='采购入库纠错'&&/修改|更正/.test(c.solution)&&/入库|采购单/.test(c.solution)){
    scope='电脑端已找到对应采购入库单，且右侧可见修改按钮。';
  }else if(practice.workflow==='新到货入库'&&/采购入库/.test(c.solution)){
    scope='实际收到一批新货，需要登记新增库存。';
  }else return;
  const lesson={issue:c.issue,scope,steps:practice.reply,evidence:practice.evidence};
  if(validCase({...lesson,id:c.id,status:'approved'}))return lesson;
}
