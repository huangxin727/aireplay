import {loadLocalLookupTools} from '../ai/readOnlyTools.js';
import {benchmark} from '../evaluation/benchmark.js';
import {reviewSignal} from '../learning/reviewSignals.js';
import {conflicts} from '../learning/conflicts.js';
import {EvaluationLab,recordCheck,autoCheck,correctionStatus,reasons,type LabCommand} from '../evaluation/lab.js';
import {environment} from '../learning/phrases.js';
import {caseDeskService} from '../learning/deskService.js';
import {screenRoutes} from './screenRoutes.js';
import type {FastifyInstance} from 'fastify';
import fs from 'node:fs/promises';
import path from 'node:path';
import {manualRoutes} from '../kb/manualRoutes.js';
import {listFieldGuides,fieldImage,fieldPreview,reviewFieldGuide} from '../learning/fieldGuides.js';
import {matchedManual,publicSection,stepIndex} from '../kb/manual.js';
import type {RpaRuntimeController, SessionSummary} from './runtimeState.js';
import {redactSensitiveText} from '../learning/handoffLearner.js';
import {ReplyOrchestrator} from '../ai/orchestrator.js';
import {AiReplyGenerator} from '../ai/llm.js';
import {OpenAiVisionAnalyzer,actionLabels,pages as visionPages,terminals as visionTerminals,type VisionAnalysis} from '../ai/vision.js';
import {InMemorySessionStore,type PendingTopic} from '../store/memoryStore.js';
import type {LongEvalReport} from '../evaluation/longDialogMetrics.js';
import {findWorkflowSpecs} from '../domain/workflowSpecs.js';
import {businessCatalog,businessNodes,classifyBusiness} from '../domain/business.js';
import {getAllWorkflows,workflows,workflowHit,planWorkflow} from '../domain/workflows.js';
import {compilePlaybook,loadPlaybooks,savePlaybook,validatePlaybook,type SopPlaybookRecord} from '../domain/sopPlaybooks.js';
import {reviewKey,type Exchange,loadCorrections,saveCorrection,type Correction} from '../kb/corrections.js';
import {summarize,type Result} from '../evaluation/replayMetrics.js';

export function pendingReview<T extends {group:string;question:string;context?:Exchange;second?:boolean}>(queue:T[], corrections:Correction[]){
  const enabled=new Set(corrections.filter(c=>c.enabled).map(c=>reviewKey(c.question,c.context)));
  return queue.filter(r=>r.group!=='回放复核'||(r.second&&!r.context)||!enabled.has(reviewKey(r.question,r.context)));
}

export type HandoffBucket = 'operation_gap' | 'expected_troubleshoot';

const TROUBLESHOOT_HINT_RE =
  /报错|失败|异常|对不上|不对|无响应|打不开|闪退|卡顿|远程|权限|灰[色置]|数据丢|接口|500|502|404|排查|核实单据|受挫/;
const OPERATION_HINT_RE =
  /怎么|如何|在哪|哪里|能不能|可以吗|支持吗|设置|打印|模板|导入|建档|入库|退费|挂单|排班|绑定|修改|小票/;

export function classifyHandoffBucket(question: string, reason: string): HandoffBucket {
  const combined = `${question || ''} ${reason || ''}`;
  if (TROUBLESHOOT_HINT_RE.test(combined)) return 'expected_troubleshoot';
  if (OPERATION_HINT_RE.test(question || '')) return 'operation_gap';
  return 'expected_troubleshoot';
}

export interface HandoffCluster {
  category: string;
  bucket: HandoffBucket;
  count: number;
  ratio: number;
  samples: Array<{ question: string; reason: string; summary?: string; bucket?: HandoffBucket }>;
}

export interface HandoffBucketStats {
  total: number;
  operationGapCount: number;
  expectedTroubleshootCount: number;
  operationGapRate: number;
}

export const MISSING_GUIDE_FOLLOWUP_RE =
  /找不到|在哪[里儿]?|没看到|看不到|哪个按钮|怎么点|点哪里|没找到|看不懂|具体位置/;

export interface GuideGapItem {
  sessionId: string;
  question: string;
  aiReply: string;
  followUpText: string;
  module: string;
  time?: number;
}

function inferGuideGapModule(
  question: string,
  workflowsUsed?: string[],
  diagnosis?: string,
): string {
  if (workflowsUsed?.length) {
    const node = businessNodes([workflowsUsed[0]])[0];
    if (node?.domain) return node.domain;
  }
  const matched = classifyBusiness(question);
  if (matched?.domain) return matched.domain;
  const diag = diagnosis || '';
  for (const mod of ['收费与药房', '库存管理', '医保与追溯码', '挂号预约', '打印设备', '问诊处方', '系统设置']) {
    if (diag.includes(mod)) return mod;
  }
  if (/退费|退药|收费|挂单|发药|药房|收款/.test(question)) return '收费与药房';
  if (/入库|库存|盘点|拆零|包装|效期|有效期|药师帮/.test(question)) return '库存管理';
  if (/医保|追溯码|码上放心|对码/.test(question)) return '医保与追溯码';
  if (/挂号|排班|候诊|小票/.test(question)) return '挂号预约';
  if (/打印|纸张|模板/.test(question)) return '打印设备';
  if (/问诊|病历|处方|接诊/.test(question)) return '问诊处方';
  return '其他';
}

function isEffectiveAiReply(msg: SessionSummary['messages'][number]): boolean {
  if (msg.role !== 'ai') return false;
  const text = (msg.text || '').trim();
  if (!text) return false;
  const src = (msg.evidence?.source ?? '').trim().toLowerCase();
  if (src) {
    if (src.startsWith('clarify') || src.startsWith('handoff') || src.startsWith('greeting')) {
      return false;
    }
  }
  const meta = (msg.meta ?? '').trim();
  if (/来源\s*[:：]\s*(?:clarify|handoff|greeting)/i.test(meta)) {
    return false;
  }
  return true;
}

export function extractGuideGapItems(
  sessions: ReadonlyArray<Pick<SessionSummary, 'sessionId' | 'messages' | 'diagnosis'>>,
  maxItems = 50,
): GuideGapItem[] {
  const seen = new Set<string>();
  const items: GuideGapItem[] = [];

  for (const session of sessions) {
    const messages = Array.isArray(session.messages) ? session.messages : [];
    let lastVisitorText = '';

    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      if (!m) continue;
      if (m.role === 'visitor') {
        lastVisitorText = (m.text || '').trim();
        continue;
      }
      if (!isEffectiveAiReply(m) || !lastVisitorText) continue;

      for (let j = i + 1; j < messages.length; j += 1) {
        const next = messages[j];
        if (!next) continue;
        if (next.role === 'system') {
          if (/转人工|转接|人工接管/.test(next.text || '')) break;
          continue;
        }
        if (next.role !== 'visitor') break;

        const followUpRaw = (next.text || '').trim();
        if (followUpRaw && MISSING_GUIDE_FOLLOWUP_RE.test(followUpRaw)) {
          const question = redactSensitiveText(lastVisitorText).replace(/\s+/g, ' ').trim().slice(0, 180);
          const aiReply = redactSensitiveText(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
          const followUpText = redactSensitiveText(followUpRaw).replace(/\s+/g, ' ').trim().slice(0, 180);
          const dedupKey = `${session.sessionId}::${question}::${followUpText}`;
          if (question && followUpText && !seen.has(dedupKey)) {
            seen.add(dedupKey);
            items.push({
              sessionId: session.sessionId,
              question,
              aiReply,
              followUpText,
              module: inferGuideGapModule(lastVisitorText, m.evidence?.workflows, session.diagnosis),
              time: typeof next.time === 'number' && Number.isFinite(next.time) ? next.time : undefined,
            });
          }
        }
        break;
      }
    }
  }

  return items
    .sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
    .slice(0, Math.max(1, maxItems));
}

export function summarizeHandoffBuckets(
  clusters: readonly HandoffCluster[],
): HandoffBucketStats {
  let operationGapCount = 0;
  let expectedTroubleshootCount = 0;
  for (const c of clusters) {
    if (c.bucket === 'operation_gap') operationGapCount += c.count;
    else expectedTroubleshootCount += c.count;
  }
  const total = operationGapCount + expectedTroubleshootCount;
  return {
    total,
    operationGapCount,
    expectedTroubleshootCount,
    operationGapRate: total > 0 ? Number(((operationGapCount / total) * 100).toFixed(1)) : 0,
  };
}

export interface HandoffCoverageInfo {
  status: 'clarify' | 'rule' | 'correction';
  label: string;
  detail: string;
  workflowId?: string;
}

export function inspectHandoffCoverage(
  question: string,
  index?: ReturnType<RpaRuntimeController['getKbRetriever']>,
  minScore = 0.25,
): HandoffCoverageInfo | undefined {
  const plan = planWorkflow(question);
  if (!plan.handoff && plan.question) {
    return {
      status: 'clarify',
      label: '当前流程已支持追问',
      detail: `当前线上与模拟回复会先按流程追问：「${plan.question}」`,
    };
  }
  if (!plan.handoff && plan.rules.length > 0) {
    const matchedRule = index
      ? plan.rules.find((r) => Boolean(workflowHit(index, r, minScore)))
      : plan.rules[0];
    if (matchedRule) {
      return {
        status: 'rule',
        label: `当前规则已覆盖 · ${matchedRule.id}`,
        detail: `当前线上与模拟回复会优先按业务规则「${matchedRule.id}」匹配正式知识库回复`,
        workflowId: matchedRule.id,
      };
    }
  }
  const corr = index?.correctionFor(question);
  if (corr?.answer) {
    return {
      status: 'correction',
      label: '已有已审核标准回复',
      detail: '正式知识库已存在人工审核通过的标准回复，无需重复入库',
    };
  }
  return undefined;
}

export function classifyHandoffReason(reason: string): string {
  const r = reason || '';
  if (/疑似系统Bug|视觉分析失败|大模型生成回复异常/.test(r)) return '疑似系统Bug或模型异常';
  if (/命中转人工|高风险|用药|投诉/.test(r)) return '合规/高风险拦截';
  if (/答复复核未通过/.test(r)) return '答复复核未通过';
  if (/知识库未检索到|超出知识库范围|未找到已核对/.test(r)) return '知识库未覆盖';
  if (/追问后|缺少进一步排查|无法核实截图/.test(r)) return '追问后信息仍不足';
  if (/后台|处理进度|拍单识别|打印方向|报损纠错|业务分析/.test(r)) return '需后台核查/业务边界转人工';
  if (/真人坐席|人工接管/.test(r)) return '人工主动接管';
  return '其他转人工';
}

export function clusterHandoffs(
  items: Array<{ question: string; reason: string; summary?: string }>,
): HandoffCluster[] {
  const total = items.length;
  if (!total) return [];
  const groups = new Map<
    string,
    {
      category: string;
      bucket: HandoffBucket;
      list: Array<{ question: string; reason: string; summary?: string; bucket: HandoffBucket }>;
    }
  >();
  for (const item of items) {
    const category = classifyHandoffReason(item.reason);
    const bucket = classifyHandoffBucket(item.question, item.reason);
    const key = `${bucket}::${category}`;
    let group = groups.get(key);
    if (!group) {
      group = { category, bucket, list: [] };
      groups.set(key, group);
    }
    group.list.push({ ...item, bucket });
  }
  return [...groups.values()]
    .map(({ category, bucket, list }) => ({
      category,
      bucket,
      count: list.length,
      ratio: Number(((list.length / total) * 100).toFixed(1)),
      samples: list.slice(0, 5),
    }))
    .sort((a, b) => {
      if (a.bucket !== b.bucket) {
        return a.bucket === 'operation_gap' ? -1 : 1;
      }
      return b.count - a.count;
    });
}

export async function qualityRoutes(app:FastifyInstance, opts:{runtime:RpaRuntimeController;localScreens?:boolean;screenReviewDir?:string;startDesk?:boolean}){
  const {runtime}=opts;
  const config=runtime.getSettings();
  const generator=new AiReplyGenerator(config.ai);
  const vision=new OpenAiVisionAnalyzer(config.vision);
  const allowRemote = Boolean(config.console?.allowRemote);
  const enableCaseDesk = config.console?.enableCaseDesk ?? true;

  app.addHook('onRequest',async(req,reply)=>{
    const isDeskProxy = (req.url || '').startsWith('/desk');
    if(!allowRemote && (
      !['::1','127.0.0.1','::ffff:127.0.0.1'].includes(req.ip) ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host??'')
    )){
      return reply.code(403).send({error:'仅允许本机控制台访问'});
    }
    if(!isDeskProxy && req.method==='POST' && req.headers['x-quality']!=='local'){
      return reply.code(403).send({error:'仅允许本机控制台访问'});
    }
    reply.header('Cache-Control','no-store');
  });
  if(opts.localScreens)screenRoutes(app,runtime,opts.screenReviewDir);
  const dailyOnly=!enableCaseDesk && process.env.ENABLE_DAILY_REVIEW==='true';
  const desk=caseDeskService(config.kb.dir,undefined,dailyOnly);
  app.addHook('onClose',async()=>desk.close());
  if(opts.startDesk && enableCaseDesk)app.addHook('onListen',async()=>{
    void desk.ensure().then(url=>console.log('案例审核台已就绪',url))
      .catch(e=>console.warn('案例审核台未启动，点击入口可重试',e.message));
  });
  for(const route of ['/quality/desk','/quality/daily'])app.get(route,async(_,reply)=>{
    const daily=route==='/quality/daily';
    if(!enableCaseDesk && !(dailyOnly && daily)){
      return reply.code(503).type('text/html; charset=utf-8').send(
        '<h2>案例审核台未在此节点启用</h2><p>当前云端实例已通过 <code>ENABLE_CASE_DESK=false</code> 关闭独立审核台进程以节省内存。历史案例复核建议在本地执行，或将环境变量改为 <code>ENABLE_CASE_DESK=true</code> 后重启。</p><a href="/quality">返回质量与学习</a>');
    }
    try{
      const targetUrl = await desk.ensure();
      return reply.redirect((allowRemote?'/desk/quality/cases':targetUrl)+(daily?'?day=latest':''));
    }catch{
      return reply.code(503).type('text/html; charset=utf-8').send(
        '<h2>案例审核台暂时无法启动</h2><p>请检查审核台端口、七鱼历史导出和知识库。控制台其他功能可继续使用。</p><a href="'+route+'">重新启动审核台</a>　<a href="/quality">返回质量与学习</a>');
    }
  });
  app.all('/desk/*',async(req,reply)=>{
    if(!enableCaseDesk && !dailyOnly){
      return reply.code(503).send({error:'案例审核台未在此节点启用'});
    }
    let deskOrigin: string;
    try{
      deskOrigin = new URL(await desk.ensure()).origin;
    }catch{
      return reply.code(503).send({error:'案例审核台暂时无法启动'});
    }
    const suffix = (req.url || '/desk/quality/cases').replace(/^\/desk/, '') || '/quality/cases';
    const upstreamHeaders: Record<string, string> = {};
    if(req.headers['x-review-token']) upstreamHeaders['x-review-token'] = String(req.headers['x-review-token']);
    if(req.headers['content-type']) upstreamHeaders['content-type'] = String(req.headers['content-type']);
    const upstream = await fetch(deskOrigin + suffix, {
      method: req.method,
      headers: upstreamHeaders,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : JSON.stringify(req.body ?? {}),
      redirect: 'manual',
    });
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    reply.code(upstream.status).type(contentType);
    if(contentType.includes('text/html')){
      const html = (await upstream.text())
        .replaceAll('http://127.0.0.1:3000/console', '/console')
        .replaceAll('http://127.0.0.1:3000/quality', '/quality')
        .replaceAll("fetch('/version')", "fetch('/desk/version')")
        .replaceAll("fetch('/review'", "fetch('/desk/review'")
        .replaceAll("fetch(url,{", "fetch((url.startsWith('/')&&!url.startsWith('/desk/')?'/desk'+url:url),{");
      return reply.send(html);
    }
    return reply.send(Buffer.from(await upstream.arrayBuffer()));
  });
  app.get('/quality',async(_,reply)=>{
    let page=await fs.readFile('src/rpa/quality.html','utf8');
    page=page.replace('http://127.0.0.1:3015/quality/cases','/quality/desk');
    if(opts.startDesk || allowRemote){
      page=page.replaceAll('http://127.0.0.1:3000/console','/console');
    }
    if(opts.localScreens){
      const [panel,script]=await Promise.all(['screen-panel.html','screen-panel.js'].map(name=>fs.readFile('src/rpa/'+name,'utf8')));
      page=page.replace('<!--screen-panel-->',()=>panel).replace('</body>',()=>'<script>'+script+'</script></body>');
    }
    return reply.type('text/html; charset=utf-8').send(page);
  });
  manualRoutes(app,()=>runtime.getKbRetriever()?.guides.sections??[]);
  app.get<{Params:{id:string;version:string}}>('/quality/field-guides/:id/:version',async(req,reply)=>{
    if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(String(req.headers['sec-fetch-site'])))return reply.code(403).send();
    const bytes=await fieldImage(config.kb.dir,req.params.id,req.params.version,false);
    if(!bytes)return reply.code(404).send();
    return reply.header('Cross-Origin-Resource-Policy','same-origin').header('X-Content-Type-Options','nosniff')
      .type('image/png').send(bytes);
  });
  app.post<{Body:Parameters<typeof reviewFieldGuide>[1]}>('/quality/field-guides',async(req,reply)=>{
    try{
      await reviewFieldGuide(config.kb.dir,req.body);
      return {ok:true};
    }catch(e){return reply.code(400).send({error:e instanceof Error?e.message:'操作失败'})}
  });
  app.get('/quality/cases',async(_,reply)=>{
    const page=await fs.readFile('drafts/光谱云诊案例复核.html','utf8').catch(()=>null);
    return page?reply.header('Content-Security-Policy',"sandbox allow-scripts allow-downloads; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'").type('text/html; charset=utf-8').send(page):reply.code(404).send('请先运行 npm run cases:extract');
  });
  const lab=new EvaluationLab(config,()=>runtime.getKbRetriever());
  app.addHook('onClose',async()=>lab.stop());
  app.get<{Querystring:{id?:string}}>('/quality/lab',async req=>lab.view(req.query.id));
  app.post<{Body:LabCommand}>('/quality/lab',async(req,reply)=>{
    if(!req.body||typeof req.body!=='object'||updating)return reply.code(409).send({error:'请等待配置更新后重试'});
    try{await lab.command(req.body);return {ok:true}}
    catch(e){return reply.code(400).send({error:e instanceof Error&&!('code' in e)?e.message:'请检查评测数据及存储状态'})}
  });
  app.get('/quality/data',async()=>{
    const index=runtime.getKbRetriever();
    const {sessions,quality}=runtime.getSnapshot();
    const queue:{feedback?:SimulationTurn[];context?:Exchange;second?:boolean;key?:string;index?:number;expected?:string;actualAction?:string;failReason?:string;reference?:string;actualText?:string;sources?:string[];ms?:number;resolved?:boolean;question:string;answer:string;reason:string;summary?:string;group:string}[]=[];
    const handoffItems: Array<{ question: string; reason: string; summary?: string }> = [];
    for(const s of sessions){
      let question='';
      if(s.status==='human' && s.lastVisitorText){
        const reason=s.handoffReason||'人工接管';
        queue.push({question:s.lastVisitorText,answer:'',reason,summary:s.handoffSummary,group:'待处理'});
        handoffItems.push({question:s.lastVisitorText,reason,summary:s.handoffSummary});
      }
      for(const [i,m] of s.messages.entries()) {
        if(m.role==='visitor'){
          question=m.text;
          const signal=reviewSignal(s.messages,i);
          if(signal)queue.push(signal);
        }
        if(m.role==='ai'){
          const info=m.evidence;
          if(info&&info.sentImages<info.expectedImages)
            queue.push({question:question||'待核对发送记录',answer:m.text,group:'发送异常',reason:'截图上传确认不足，请查看七鱼记录，避免重复发送'});
          if(info&&question&&info.source!=='clarify'){
            const issue=classifyBusiness(question);
            const flags=conflicts(question,m.text);
            if(issue&&info.workflows.length===1&&!info.workflows.includes(issue.id))
              flags.push('操作可能不符，客户问法指向'+issue.id+'，实际采用'+info.workflows[0]);
            if(flags.length)queue.push({question,answer:m.text,group:'现场核对',reason:flags.join(' '),sources:info.sources});
          }
        }
        if(question && (m.role==='staff'||m.role==='ai')){
          queue.push({question,answer:m.text,sources:m.evidence?.sources,summary:m.evidence?
            [m.evidence.workflows.join('、'),m.evidence.hasVideo?'含视频':'',m.evidence.expectedImages?'截图上传 '+m.evidence.sentImages+'/'+m.evidence.expectedImages:''].filter(Boolean).join(' · '):undefined,reason:m.role==='staff'?'需要核对上下文及个人信息':'可复测或纠正',group:m.role==='staff'?'人工回复':'AI 回复'});
        }
      }
    }
    let replay:
      | {
          pass: number;
          total: number;
          median: number;
          p95: number;
          model?: string;
          runId?: number;
          failed: Array<{
            index: number;
            key: string;
            second: boolean;
            context?: Exchange;
            question: string;
            expected: string;
            actualAction: string;
            failReason: string;
            reference: string;
            actualText: string;
            sources: string[];
            ms: number;
            resolved: boolean;
          }>;
        }
      | undefined;
    try{
      const run=JSON.parse(await fs.readFile('drafts/replay-run.json','utf8'));
      const {scores,pass,median,p95}=summarize(run.results);
      const failed: NonNullable<typeof replay>['failed'] = [];
      run.results.forEach((r:Result&{question:string;reference:string;second:boolean;sources?:string[]}&Partial<Exchange>,i:number)=>{
        const context=r.second&&r.previous&&r.prior?{previous:r.previous,prior:r.prior,clarification:!!r.clarification}:undefined;
        if(!scores[i].pass){
          const failReason=scores[i].failReason||'未通过判定';
          const detail={
            index:i+1,
            key:r.key,
            second:Boolean(r.second),
            context,
            question:r.question,
            expected:scores[i].expected,
            actualAction:scores[i].action,
            failReason,
            reference:r.reference||'',
            actualText:r.text||'',
            sources:Array.isArray(r.sources)?r.sources:[],
            ms:r.ms,
            resolved:false,
          };
          failed.push(detail);
          queue.push({
            ...detail,
            answer:'',
            reason:(r.second&&!context?'第二轮，需补充上下文。':'')+r.reference+' · '+r.text,
            group:'回放复核',
          });
        }
        if(r.action==='handoff')handoffItems.push({question:r.question,reason:r.text});
      });
      replay={pass,total:scores.length,median,p95,model:run.model,runId:run.runId,failed};
    }catch{ /* 尚未执行完整回放 */ }
    let comparison;
    try{
      const [report,learning,extra]=await Promise.all(['replay-comparison','replay-learning','challenge-learning'].map(
        name=>fs.readFile('drafts/'+name+'.json','utf8').then(text=>JSON.parse(text)).catch(()=>undefined)));
      if(report&&learning&&report.runId===learning.runId&&(!report.extended||report.runId===extra?.runId)){
        comparison={baseline:report.baseline,learning:report.learning,extended:report.extended};
        const checks=[...report.changes,...(report.extended?.changes??[])];
        for(const item of checks.filter(x=>!x.learning)){
          const r=(item.module?extra:learning)?.results?.find((v:Result)=>v.key===item.key);
          if(!r)continue;
          const context=r.second&&r.previous&&r.prior?{previous:r.previous,prior:r.prior,clarification:!!r.clarification}:undefined;
          queue.push({key:r.key,second:r.second,context,question:r.question,answer:'',group:'学习复测',
            reason:(item.baseline?'加入审核知识后未通过':'两组均未通过')+' · '+r.reference+' · '+r.expected+' → '+r.action+' · '+r.text});
        }
      }
    }catch{ /* 对照报告可选 */ }
    const lockedIds=new Set(workflows.map(w=>w.id));
    const playbooks=await loadPlaybooks(config.kb.dir,lockedIds);
    const rules=getAllWorkflows().map(w=>({id:w.id,boundary:w.boundary,title:w.title,origin:lockedIds.has(w.id)?'内置':'外置SOP',ready:!!index&&!!workflowHit(index,w,config.kb.minScore)}));
    const env=index?environment(config,index):'';
    const loaded=await loadCorrections(config.kb.dir);
    const corrections=await Promise.all(loaded.map(async c=>({...c,status:index&&c.enabled?
      await correctionStatus(config.kb.dir,c,env).catch(()=>'待复测'):'待复测'})));
    const evaluation=index?{...await lab.settings(index,loaded,env),reasons,benchmark}:undefined;
    const pending=pendingReview(queue,corrections);
    if(replay){
      const enabledKeys=new Set(corrections.filter(c=>c.enabled).map(c=>reviewKey(c.question,c.context)));
      for(const item of replay.failed){
        item.resolved=!(item.second&&!item.context)&&enabledKeys.has(reviewKey(item.question,item.context));
      }
    }
    const readReport = async (file:string):Promise<LongEvalReport|undefined> => {
      try { return JSON.parse(await fs.readFile(file,'utf8')); }
      catch { return undefined; }
    };
    const [latest,offline] = await Promise.all([
      readReport('drafts/long-eval-run.json'),readReport('drafts/long-eval-offline-run.json'),
    ]);
    const longEval = latest && !latest.offline ? latest : offline ?? latest;
    const offlineEval = longEval && !longEval.offline ? offline : undefined;
    const handoffClusters=clusterHandoffs(handoffItems);
    const handoffBucketStats=summarizeHandoffBuckets(handoffClusters);
    const guideGapItems=extractGuideGapItems(sessions);
    const dailyMetrics=runtime.getDailyMetricsSummary(7);
    const examples=index?.listItems().filter(i=>i.type==='reviewed').map(i=>classifyBusiness(i.question)?.id)??[];
    const business=businessCatalog.map(node=>{
      const rule=rules.find(r=>r.id===node.id);
      const [spec]=findWorkflowSpecs([node.id]);
      const process=spec && {
        preconditions:spec.preconditions,steps:spec.steps,
        exceptions:spec.exceptions.map(({label,guidance,escalate})=>({label,guidance,escalate})),
      };
      return {...node,process,title:rule?.title,ready:!!rule?.ready,examples:examples.filter(id=>id===node.id).length};
    });
    const handoffLearnings=runtime.listHandoffLearnings().map(item=>{
      const workflowId=classifyBusiness(item.customerQuestion)?.id;
      const currentCoverage=inspectHandoffCoverage(item.customerQuestion,index,config.kb.minScore);
      return {...item,workflowId,currentCoverage};
    });
    const resolutionStats=runtime.getResolutionStats(7);
    const fieldGuides=await listFieldGuides(config.kb.dir);
    return {correctionVersion:3,business,fieldGuides,evaluation,localScreens:!!opts.localScreens,manual:index?.manual.map(publicSection)??[],comparison,quality,dailyMetrics,resolutionStats,replay,longEval,offlineEval,queue:pending,resolvedReplayCount:queue.length-pending.length,handoffClusters,handoffBucketStats,guideGapItems,handoffLearnings,rules,playbooks,corrections};
  });
  type SimulationTurn = {
    question: string;
    answer: string;
    clarification: boolean;
    askedSlot?: string;
    workflowIds?: string[];
    hadImage?: boolean;
    vision?: VisionAnalysis;
    pendingTopics?: PendingTopic[];
  };
  const isValidVision = (v: unknown): v is VisionAnalysis => {
    if (!v || typeof v !== 'object') return false;
    const obj = v as Record<string, unknown>;
    return (
      (obj.visibleActions === undefined || (Array.isArray(obj.visibleActions) && obj.visibleActions.length<=actionLabels.length &&
        obj.visibleActions.every(a=>(actionLabels as readonly string[]).includes(a)))) &&
      [obj.state,obj.focus,obj.difference].every(v=>v===undefined || (typeof v==='string' && v.length<=300)) &&
      typeof obj.module === 'string' &&
      obj.module.length <= 40 &&
      typeof obj.errorText === 'string' &&
      obj.errorText.length <= 200 &&
      typeof obj.summary === 'string' &&
      obj.summary.length <= 200 &&
      (obj.page === undefined || (typeof obj.page === 'string' && (visionPages as readonly string[]).includes(obj.page))) &&
      (obj.terminal === undefined || (typeof obj.terminal === 'string' && (visionTerminals as readonly string[]).includes(obj.terminal)))
    );
  };
  app.post<{Body:{text?:string;images?:string[];turns?:SimulationTurn[];previous?:string;reply?:string;clarification?:boolean;mockVision?:VisionAnalysis}}>('/quality/test',{bodyLimit:5*1024*1024},async(req,reply)=>{
    const {text='',images=[],turns=[],previous='',reply:prior='',clarification=false,mockVision}=req.body??{};
    const known = new Set(getAllWorkflows().map(w=>w.id));
    const isTopic = (t:PendingTopic) => t && typeof t.query==='string' && t.query.length<=500 &&
      typeof t.goal==='string' && t.goal.length<=160 &&
      (t.reply===undefined || typeof t.reply==='string' && t.reply.length<=1000) &&
      (t.active===undefined || typeof t.active==='boolean') &&
      (t.workflowId===undefined || known.has(t.workflowId)) &&
      ['clarifying','answered','handoff','resolved'].includes(t.status) &&
      (t.recent===undefined || Array.isArray(t.recent) && t.recent.length<=3 && t.recent.every(h=>
        h && typeof h.question==='string' && h.question.length<=2000 && typeof h.answer==='string' && h.answer.length<=4000 &&
        (h.vision===undefined || isValidVision(h.vision))));
    if (!Array.isArray(turns) || turns.length > 20 || turns.some(t =>
      !t || typeof t.question !== 'string' || !t.question.trim() || t.question.length > 2000 ||
      typeof t.answer !== 'string' || !t.answer.trim() || t.answer.length > 4000 ||
      (t.askedSlot!==undefined && (typeof t.askedSlot!=='string'||t.askedSlot.length>40)) ||
      typeof t.clarification !== 'boolean' || (t.workflowIds !== undefined && (
        !Array.isArray(t.workflowIds) || t.workflowIds.length > 10 || t.workflowIds.some(id=>!known.has(id))
      )) ||
      (t.pendingTopics !== undefined && (!Array.isArray(t.pendingTopics) || t.pendingTopics.length>3 || !t.pendingTopics.every(isTopic))) ||
      (t.vision !== undefined && !isValidVision(t.vision))
    )) return reply.code(400).send({error:'模拟历史最多 20 轮，请检查每轮的客户问题、回复、视觉数据与流程'});
    if(mockVision !== undefined && !isValidVision(mockVision)) return reply.code(400).send({error:'模拟视觉诊断数据格式不正确'});
    if(typeof clarification!=='boolean')return reply.code(400).send({error:'追问状态不正确'});
    if(![text,previous,prior].every(t=>typeof t==='string'&&t.length<=2000)||!Array.isArray(images)||images.length>2||
      images.some(url=>typeof url!=='string'||!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(url))||
      (!text.trim()&&!images.length&&!mockVision))return reply.code(400).send({error:'请输入问题，图片限两张 PNG、JPEG 或 WebP'});
    const store=new InMemorySessionStore();
    const index=runtime.getKbRetriever();
    const effectiveVision = mockVision ? { async analyze() { return mockVision; } } : vision;
    const effectiveImages = images.length ? images : mockVision ? ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII='] : [];
    let phraseMatched=false;
    const ranked=new Set<string>();
    const bot=new ReplyOrchestrator({
      onBusinessRanked:id=>ranked.add(id),
      onPhrase:()=>{phraseMatched=true},
      config: mockVision ? { ...config, vision: { ...config.vision, enabled: true } } : config,
      store,
      replyGenerator:generator,
      visionAnalyzer:effectiveVision,
      kbRetriever:index,
      lookupTools:config.kb.enabled ? await loadLocalLookupTools(config.kb.dir) : [],
    });
    if(previous&&prior) bot.recordExchange('test',previous,prior,undefined,false,undefined,{clarification});
    for (const t of turns) {
      bot.recordExchange('test',t.question,t.answer,undefined,Boolean(t.hadImage || t.vision),t.vision,{
        clarification:t.clarification, askedSlot:t.askedSlot, workflowIds:t.workflowIds, pendingTopics:t.pendingTopics,
      });
    }
    const start=Date.now();
    const d=await bot.decide({uid:'test',sessionId:'test',userText:text.trim(),images:effectiveImages,expectedImages:effectiveImages.length,deferState:true});
    if(!turns.length&&!effectiveImages.length&&index&&index===runtime.getKbRetriever()&&Boolean(previous)===Boolean(prior)){
      const context=previous&&prior?{previous,prior,clarification}:undefined;
      const key=reviewKey(text,context);
      const entry=context?index.exchangeFor(key):index.correctionFor(text);
      if(entry?.answer){
        const row=(await loadCorrections(config.kb.dir)).find(c=>c.enabled&&reviewKey(c.question,c.context)===key&&c.answer===entry.answer);
        if(row)await recordCheck(config,index,row,d);
      }
    }
    if(d.action==='silent')return {action:'静默',text:d.reason};
    const rules=d.action==='reply'&&d.workflowIds ? d.workflowIds : getAllWorkflows().filter(w=>d.hits.some(h=>h.item.question===w.title)).map(w=>w.id);
    const chapter=d.action==='reply'&&d.source!=='clarify'&&index
      ?matchedManual(index.manual,rules,d.hits[0]?.item.id):undefined;
    const manual=chapter?{id:chapter.id,step:stepIndex(chapter,text)}:undefined;
    const previews=new Map<string,string>();
    if(d.action==='reply'&&d.replyImages?.length&&index){
      for(const section of index.guides.sections){
        const view=publicSection(section);
        section.steps.forEach((step,i)=>step.images.forEach((file,j)=>previews.set(file,view.steps[i].images[j])));
      }
    }
    const replyPreviews=d.action==='reply'?d.replyImages?.flatMap(file=>fieldPreview(file)??previews.get(file)??[]):undefined;
    return {
      manual,
      business:businessNodes([...new Set([...(d.action==='reply'?d.workflowIds??[]:[]),...ranked])])
        .map(n=>({id:n.id,domain:n.domain,distinguish:n.distinguish,via:ranked.has(n.id)?'模型辅助检索':phraseMatched?'已审核口语':'业务规则'})),
      replyPreviews,
      askedSlot:d.action==='reply'?d.askedSlot:undefined,
      recordedWorkflows:d.action==='reply'?d.workflowIds:undefined,
      pendingTopics:d.action==='reply'?d.pendingTopics:undefined,
      hadImage:effectiveImages.length>0,
      vision:d.vision,
      workflowIds:rules,
      guideScope:d.action==='reply'?d.guideScope:undefined,
      replyImageCount:d.action==='reply'?d.replyImages?.length??0:0,
      action:d.action==='handoff'?'转人工':d.source==='clarify'?'追问':'回答',
      text:d.action==='handoff'?d.reason:d.replyText,
      handoffReply:d.action==='handoff'?(config.rpa.sendHandoffMessage?d.replyText:'（当前配置静默转接，不向客户发送消息）'):undefined,
      handoffSummary:d.action==='handoff'?d.handoffSummary:undefined,
      ms:Date.now()-start,
      rules,
      sources:d.hits.map(h=>h.item.source),
    };
  });
  app.post<{Body:{row:SopPlaybookRecord;sample:string}}>('/quality/preview',async(req,reply)=>{
    const {row,sample}=req.body??{};
    const error=validatePlaybook(row,new Set(workflows.map(w=>w.id)));
    if(error||typeof sample!=='string'||sample.length>500)return reply.code(400).send({error:error||'请核对测试问题'});
    const rule=compilePlaybook(row),index=runtime.getKbRetriever();
    const clean=sample.replace(/\s+/g,'');
    const conflicts=getAllWorkflows().filter(w=>w.id!==rule.id&&w.matches(clean)).map(w=>w.id);
    return {matched:rule.matches(clean),conflicts,ready:!!index&&!!workflowHit(index,rule,config.kb.minScore)};
  });
  let updating=false;
  app.post<{Body:Correction}>('/quality/correct',async(req,reply)=>{
    if(updating)return reply.code(409).send({error:'正在更新，请稍后重试'});
    updating=true;
    try{
      const row=await saveCorrection(config.kb.dir,req.body);
      await runtime.reloadKnowledgeBase();
      const index=runtime.getKbRetriever();
      if(index&&row.enabled)await autoCheck(config,index,row).catch(()=>runtime.addLog('warn','本次纠正自动复测未完成，可在已审核页重新复测'));
      return {ok:true};
    }catch(e){return reply.code(400).send({error:e instanceof Error?e.message:'保存失败'});}
    finally{updating=false;}
  });
  app.post<{Body:SopPlaybookRecord}>('/quality/playbook',async(req,reply)=>{
    if(updating)return reply.code(409).send({error:'正在更新，请稍后重试'});
    updating=true;
    try{
      const lockedIds=new Set(workflows.map(w=>w.id));
      const err=validatePlaybook(req.body,lockedIds);
      if(err)return reply.code(400).send({error:err});
      const compiled=compilePlaybook(req.body);
      const index=runtime.getKbRetriever();
      if(req.body.enabled && (!index || !workflowHit(index,compiled,config.kb.minScore))){
        return reply.code(400).send({error:'未在当前正式知识库中找到匹配标题与正文证据词的章节，请核对 title 和 evidence'});
      }
      await savePlaybook(config.kb.dir,req.body,lockedIds);
      await runtime.reloadKnowledgeBase();
      return {ok:true};
    }catch(e){return reply.code(400).send({error:e instanceof Error?e.message:'保存剧本失败'});}
    finally{updating=false;}
  });
  app.get<{Querystring:{status?:string}}>('/quality/handoff-learning',async(req,reply)=>{
    const rawStatus=req.query.status?.trim();
    if(rawStatus && rawStatus!=='pending' && rawStatus!=='approved' && rawStatus!=='dismissed'){
      return reply.code(400).send({error:'状态参数无效，仅支持 pending / approved / dismissed'});
    }
    const status=rawStatus as 'pending'|'approved'|'dismissed'|undefined;
    const index=runtime.getKbRetriever();
    const items=runtime.listHandoffLearnings(status).map(item=>({
      ...item,
      currentCoverage:inspectHandoffCoverage(item.customerQuestion,index,config.kb.minScore),
    }));
    const pendingCount=runtime.listHandoffLearnings('pending').length;
    return {items,pendingCount};
  });
  app.post<{Body:{id?:string;question?:string;answer?:string;updatedAt?:number}}>('/quality/handoff-learning/approve',async(req,reply)=>{
    if(updating)return reply.code(409).send({error:'正在更新，请稍后重试'});
    const id=typeof req.body?.id==='string'?req.body.id.trim():'';
    const question=typeof req.body?.question==='string'?req.body.question.trim():'';
    const answer=typeof req.body?.answer==='string'?req.body.answer.trim():'';
    if(!id||!question||!answer){
      return reply.code(400).send({error:'请提供待审记录 ID、标准问法与确认后的回复'});
    }
    updating=true;
    try{
      const result=await runtime.approveHandoffLearning(id,{question,answer,updatedAt:req.body.updatedAt});
      const index=runtime.getKbRetriever();
      if(index&&result.correction.enabled){
        await autoCheck(config,index,result.correction).catch(()=>runtime.addLog('warn','本次人工经验入库后自动复测未完成，可在已审核页重新复测'));
      }
      return {ok:true,...result};
    }catch(e){
      return reply.code(400).send({error:e instanceof Error?e.message:'审核入库失败'});
    }finally{updating=false;}
  });
  app.post<{Body:{id?:string;updatedAt?:number}}>('/quality/handoff-learning/dismiss',async(req,reply)=>{
    if(updating)return reply.code(409).send({error:'正在更新，请稍后重试'});
    const id=typeof req.body?.id==='string'?req.body.id.trim():'';
    if(!id)return reply.code(400).send({error:'缺少待审记录 ID'});
    try{
      const candidate=runtime.dismissHandoffLearning(id,req.body.updatedAt);
      return {ok:true,candidate};
    }catch(e){
      return reply.code(400).send({error:e instanceof Error?e.message:'忽略失败'});
    }
  });
  app.post('/quality/handoff-learning/dismiss-covered',async(_req,reply)=>{
    if(updating)return reply.code(409).send({error:'正在更新，请稍后重试'});
    const index=runtime.getKbRetriever();
    const pending=runtime.listHandoffLearnings('pending');
    const dismissedIds:string[]=[];
    for(const item of pending){
      if(!inspectHandoffCoverage(item.customerQuestion,index,config.kb.minScore))continue;
      try{
        runtime.dismissHandoffLearning(item.id,item.updatedAt);
        dismissedIds.push(item.id);
      }catch{
        // 单条版本冲突时跳过，不影响其余清理
      }
    }
    return {ok:true,dismissedCount:dismissedIds.length,dismissedIds};
  });
  app.post<{Body:{id?:string}}>('/quality/handoff-learning/polish',async(req,reply)=>{
    const id=typeof req.body?.id==='string'?req.body.id.trim():'';
    if(!id)return reply.code(400).send({error:'缺少待审记录 ID'});
    try{
      const result=await runtime.polishHandoffLearning(id);
      return {ok:true,...result};
    }catch(e){
      return reply.code(400).send({error:e instanceof Error?e.message:'AI 润色草稿失败'});
    }
  });
}
