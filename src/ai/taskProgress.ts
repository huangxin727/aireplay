import OpenAI from 'openai';
import type { AppConfig } from '../config/env.js';
import {taskTtlMs,type ChatMessage,type SessionDiagnosisState} from '../store/memoryStore.js';
import {allTriedSteps,blockers,briefProgress,steps,type TaskBrief,type Step,type Blocker} from '../store/taskBrief.js';
import {correctedOrder, rejectsScreenshot, switchesTask, taskSummary} from './conversation.js';
import {hasAskedSlot,hasSlot,inferSlotsFromQuestion,planNextQuestion,type SlotKey} from './questionPlanner.js';
import {sanitizeVisionText} from './vision.js';

const patterns: [Step,RegExp][] = [
  ['重启打印机',/重启(?:过|了)?(?:这台)?打印机|打印机.{0,4}重启/],
  ['重启电脑',/重启(?:过|了)?电脑|电脑.{0,4}重启/],
  ['重启软件',/重启(?:过|了)?(?:软件|客户端|系统|程序)|(?:软件|客户端|系统|程序).{0,4}重启|重新打开(?:软件|客户端)/],
  ['重新登录',/重新登[录陆]|重登|退出.{0,5}再登/],
  ['刷新页面',/刷新(?!数据|库存)/],
  ['清理缓存',/清(?:了|空|除|理)?(?:了|过)?(?:浏览器|本地)?缓存/],
  ['打开原单',/打开.{0,8}(?:入库单|原单)|(?:入库单|原单).{0,5}打开/],
  ['点击修改',/点(?:击|过|了)?(?:了)?[“【]?修改/],
  ['保存',/保存/],
  ['打开打印预览',/打开.{0,3}打印预览|点(?:击|了)?打印预览/],
  ['重新打印',/重新打印|重打/],
  ['盘存上传',/盘存上传/],
  ['重新上传',/重新上传|重传/],
  ['重新扫码',/重新扫[码描]|重扫/],
  ['重新绑定',/重新绑定|重绑/],
  ['重新安装',/重新安装|重装/],
];

const clauses=(s:string)=>s.replace(/https?:\/\/\S+/g,'').split(/[，,。；;！？!?\n]/).map(p=>p.trim()).filter(Boolean);
const actions=(s:string)=>patterns.filter(([,re])=>re.test(s)).map(([step])=>step);
const negative=/如果|假如|是否|是不是|能否|能不能|要不要|需要|准备|打算|没(?:有)?(?:试|去|点|做|操作|重|清|刷|打开|保存)|还没|尚未|未曾|不敢|不用|不要|别再|不能|不是|并未|未做|可以吗|吗$|怎么|如何|想要|不想|不让|不需要|可不可以|会不会|别点|不建议|禁止/;
const failed=/还是(?:不行|这样|一样|没|无法|不能|不对|不出来)|仍然?(?:不|没|无法)|依然(?:不|没|无法)|没(?:有)?(?:用|效果|变化|解决|成功)|无效|失败|不管用|不生效/;
const shortFollow=/刚才|之前|前面|上次|刚刚|按.{0,4}说的|照着|这一步|那张单|原单|还是(?:不|没|找不到|看不到|打不|无法|失败|这样|一样)|仍然|依然|接着|试过了|试了|已[经]?(?:打开|重启|重新|刷新|清理|点击)|没解决/;
export const requestedRepeat=/再(?:次|重新|麻烦)?(?:说|教|讲|发|演示|给我发)|重(?:新)?发|没收到|没看到.{0,4}(?:视频|图片|截图)|再来一遍/;
const domains=[/采购|入库|库存|原单|新到货|药师帮/,/打印|小票/,/医保|追溯码/,/收费|退费|退药/,/问诊|病历|接诊/,/挂号|排班/,/盘存上传/,/登录|密码/];

// 过了原文时限，只有同一会话明确续问才恢复业务事实。新任务和多问题不拼接。
export function canResume(brief:TaskBrief|undefined,text:string,now:number){
  if(!brief || now-brief.at<taskTtlMs || !shortFollow.test(text) ||
    switchesTask(text)||rejectsScreenshot(text)||correctedOrder(text)||/新到货|新问题|另一个|换了?一[张个]|另外/.test(text))return false;
  const prior=[brief.facts.goal,brief.facts.actionGoal,brief.facts.docType,...brief.tried,...brief.suggested].join(' ');
  return !domains.some(re=>re.test(text)&&!re.test(prior));
}

function detectBlocker(text:string,state:SessionDiagnosisState):Blocker|undefined{
  if(/不敢点|影响.{0,4}数据/.test(text))return '担心影响数据';
  if(/保存.{0,6}(?:失败|不上|不了|没成功)|没(?:有)?保存上/.test(text))return '保存失败';
  if(/上传.{0,5}(?:失败|不了|不上)/.test(text))return '上传失败';
  if(/没(?:有)?反应|无响应/.test(text))return '没有反应';
  if(state.preview==='未显示')return '未显示打印预览';
  if(/打印不了|打印不出|打不出来|无法打印/.test(text))return '无法打印';
  if(/(?:弹出|提示|出现|一直|仍然|还是)报错|^报错/.test(text)||state.errorText)return '有报错提示';
  if(state.editButton==='灰色')return '修改按钮灰色';
  if(state.editButton==='未显示')return '未找到修改入口';
  if(failed.test(text))return '未解决';
}

export function suggestedSteps(answer:string){
  const steps=clauses(answer).flatMap(part=>{
    if(negative.test(part)||/您已|您刚|已经|试过|有没有|成功|失败|担心|是否|反馈|确认一下|过没|请勿|不要|先别|不必|暂缓|禁止|不再|无需/.test(part))return [];
    return /请|先|再|可以|尝试|试试|点击|进入|然后|建议|一下|^重启|^刷新|^清理/.test(part)?actions(part):[];
  });
  return [...new Set(steps)].slice(-3);
}

export function observeProgress(prior:TaskBrief|undefined,state:SessionDiagnosisState,text:string,now:number):TaskBrief{
  const tried=new Set(prior?.tried);
  let noError=prior?.noError;
  for(const part of clauses(text)){
    if(!/如果|假如|是否|是不是|吗$/.test(part)){
      if(/(?:没有|没|无|未出现)(?:任何|弹出)?(?:报错|提示)/.test(part))noError=true;
      else if(/报错|错误提示/.test(part))noError=false;
    }
    const found=actions(part);
    if(negative.test(part)){
      if(/其实没|并没|说错了.{0,6}没|还没|尚未/.test(part))for(const step of found)tried.delete(step);
      continue;
    }
    if(/已经|刚才|刚刚|我刚|我已|已[点重打刷清保]|试过|试了|做了|操作了|操作过|点过|重启过|登录过|刷新过|过了|了(?:一遍|一下|两次|一回|还是|仍然|也没|也不|没用|电脑|软件|打印机|缓存|页面|系统|客户端|原单|修改|呀|啊|$)|试完|做完|按.{0,5}说的|完以后|后还是|也不行/.test(part)){
      for(const step of found)tried.add(step);
      if(!found.length && prior?.directSuggestion && prior.suggested.length===1 &&
        /^(?:我|也|都|已经|刚刚|刚才|按(?:照)?[你您]说的|照着|这一步)*(?:试过了?|试了|做了|操作过了?|操作了|点过了?)(?:还是|仍然|也没|没用|不行|$)/.test(part))
        tried.add(prior.suggested[0]);
    }
  }
  if(state.orderOpened)tried.add('打开原单');
  let blocker=prior?.blocker;
  const resolvedNow = /现在可以了|已经解决|好了[，。！!]*$/.test(text);
  let blockerDetail = resolvedNow ? undefined : prior?.blockerDetail;
  if((state.editButton==='可见'&&(blocker==='未找到修改入口'||blocker==='修改按钮灰色'))||
     (state.preview==='可见'&&blocker==='未显示打印预览')||
     (noError&&blocker==='有报错提示')||resolvedNow){
    blocker=undefined;
    if(resolvedNow) blockerDetail=undefined;
  }
  const next=detectBlocker(text,state);
  return {
    at:now,
    facts:state,
    tried:[...tried].slice(-8),
    ...(prior?.triedFreeform?.length ? { triedFreeform: prior.triedFreeform.slice(-5) } : {}),
    noError,
    suggested:(prior?.suggested??[]).filter(s=>!tried.has(s)),
    blocker:next==='未解决'&&blocker?blocker:next??blocker,
    ...(blockerDetail ? { blockerDetail } : {}),
    ...(prior?.rejectedCauses?.length ? { rejectedCauses: prior.rejectedCauses.slice(-3) } : {}),
  };
}

export function briefText(brief:TaskBrief){
  return [taskSummary({...brief.facts,updatedAt:brief.at}),briefProgress(brief)].filter(Boolean).join('，');
}

export function askedDetails(question:string):SlotKey[]{
  const result=new Set(inferSlotsFromQuestion(question));
  if(/(?:电脑|手机|网页)(?:端|客户端|版)?(?:操作的?)?[，,、 ]*(?:还是|或是|或者|或|和|还是用)(?:用)?(?:手机|电脑|网页)|什么终端|哪个端操作/.test(question))result.add('terminal');
  if(/(?:能否|能不能|可以|能|有没有).{0,4}(?:看到|打开|弹出|出现).{0,3}(?:打印)?预览|(?:是否|有没|会不会).{0,5}(?:弹出|出现).{0,3}预览|预览.{0,5}(?:出来吗|正常吗|有没有)/.test(question))result.add('preview');
  if(/(?:是否|有没有|已经|您|现在).{0,5}打开.{0,6}(?:原单|入库单).{0,4}(?:吗|没有|了吗)|原单打开了吗/.test(question))result.add('orderOpened');
  if(/(?:哪种|哪个|什么)(?:账号|角色)|管理员还是店员|店员还是管理员/.test(question))result.add('account');
  if(/(?:单据|入库单|原单).{0,8}(?:什么状态|状态是什么|状态是啥)/.test(question))result.add('orderStatus');
  if(/(?:有无|有没有|什么|有没|是否有).{0,4}(?:提示|报错)|报错.{0,3}(?:是什么|内容)/.test(question))result.add('errorText');
  if(/(?:能看到|有没有|是否有).{0,4}修改.{0,3}(?:按钮|入口)|右侧目前能用的操作/.test(question))result.add('editButton');
  return [...result];
}

export function needsDifferentQuestion(reply:string,clarifying:boolean,state:SessionDiagnosisState,brief:TaskBrief){
  const suggested=suggestedSteps(reply);
  if(brief.blocker && suggested.length && suggested.every(step=>brief.tried.includes(step)))return true;
  if(!clarifying&&!/[？?]|请问|麻烦.{0,5}告诉/.test(reply))return false;
  const slots=askedDetails(reply);
  return slots.length>0 && slots.every(slot=>hasAskedSlot(state,slot)||hasSlot(state,slot)||(slot==='errorText'&&brief.noError));
}

export function nextProgressQuestion(state:SessionDiagnosisState,brief:TaskBrief){
  const context=[state.goal,state.workflowId,brief.blocker,state.actionGoal==='打印'?'打印不了':''].join(' ');
  const plan=planNextQuestion(context,state);
  if(plan.action==='ask' && !(brief.noError&&plan.slot==='errorText')){
    const tried=brief.tried.filter(s=>s!=='打开原单').slice(-2);
    return {...plan,question:tried.length?'您已经试过'+tried.join('、')+'了。'+plan.question.replace(/^老师您好，/,''):plan.question};
  }
  if(plan.action==='handoff' || hasAskedSlot(state,'errorText') || hasSlot(state,'errorText') || brief.noError)return;
  if(!brief.blocker&&!brief.tried.length)return;
  const tried=brief.tried.slice(-2).join('、');
  return {slot:'errorText',question:(tried?'老师，您已经试过'+tried+'了。':'老师，')+'现在卡住时页面有什么提示？如果没有提示，告诉我点击后页面有什么变化就好。'};
}

// 仅接管明确的失败反馈，不在独立操作问题或异常风险提示前抢答。
export function stuckFollowUp(text:string,brief:TaskBrief){
  if(!brief.blocker || !brief.tried.length || text.length>64 || requestedRepeat.test(text) ||
     /怎么|如何|在哪|为什么|影响|能否|会不会|[？?]|丢失|数据没|不能开机|不通电|坏了|报错|异常|故障|500|其他软件|别的软件/.test(text))return false;
  return failed.test(text)||/没有反应|没反应|还是找不到|仍然找不到|还是打印不了|还是打不出|还是看不到/.test(text);
}

// ================= Phase 2.3：轻量 LLM 结构化任务进度补丁抽取 =================

export interface TaskProgressPatch {
  tried?: Step[];
  blocker?: Blocker;
}

export type TaskProgressPatchLlmFn = (prompt: {
  system: string;
  user: string;
}) => Promise<string>;

export interface ShouldRunLlmProgressPatchInput {
  userText: string;
  prior?: TaskBrief;
  isFollowUp: boolean;
  /** 若调用方已知同步正则已命中步骤，可显式传入避免重复匹配 */
  matchedFixedStep?: boolean;
}

export interface ExtractTaskProgressPatchOptions {
  userText: string;
  prior?: TaskBrief;
  isFollowUp: boolean;
  llm: TaskProgressPatchLlmFn;
  /** 默认 2500ms，超时静默返回 null 不阻塞主流程 */
  timeoutMs?: number;
}

const DEFAULT_PATCH_TIMEOUT_MS = 2500;
const PURE_ACK_OR_RESOLVED_RE = /^(?:好的|好哒|收到|明白|明白了|谢谢|感谢|知道了|行|嗯|哦|好了|可以了|解决了|搞定了|弄好了|打出来了|成功了)[！!。~～\s]*$/;
const STEP_SET = new Set<string>(steps);
const BLOCKER_SET = new Set<string>(blockers);

const STEP_SYNONYMS: readonly [Step, RegExp][] = [
  ['重启软件', /退出来.{0,6}(?:重新进|再进)|关(?:掉|闭).{0,4}(?:重开|重新打开)|重开(?:软件|客户端|系统|程序)/],
  ['重新登录', /退(?:出|了).{0,6}(?:重新登|再登|账号)|切换账号重登/],
  ['重启电脑', /重开电脑|电脑关机.{0,4}重启/],
  ['重启打印机', /打印机.{0,4}(?:断电|重开|关了再开)/],
  ['刷新页面', /重新加载|刷了一下页面/],
  ['清理缓存', /清.{0,4}缓存|删.{0,4}缓存/],
  ['重新绑定', /解绑.{0,6}(?:重绑|再绑)|重新连接绑定|开关.{0,6}(?:关了又开|重开)/],
];

const BLOCKER_SYNONYMS: readonly [Blocker, RegExp][] = [
  ['修改按钮灰色', /修改.{0,4}灰|按钮.{0,4}灰|置灰|灰的|不可点/],
  ['未找到修改入口', /找不到修改|没有修改|看不到修改|未找到修改/],
  ['未显示打印预览', /没.{0,4}预览|不显示.{0,4}预览|看不到.{0,4}预览/],
  ['无法打印', /打印不了|打不出|无法打印|不能打印/],
  ['保存失败', /保存.{0,4}(?:失败|不了|不上)|存不上/],
  ['上传失败', /上传.{0,4}(?:失败|不了|不上)|传不上/],
  ['没有反应', /没(?:有)?反应|无响应|点了没动静/],
  ['有报错提示', /报错|错误提示|弹窗报错|红字提示/],
  ['担心影响数据', /担心.{0,4}数据|怕影响|不敢点/],
  ['未解决', /未解决|还是不行|没用|没效果|不行|不管用|不生效|还是这样/],
];

function normalizeStep(raw: string): Step | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (STEP_SET.has(trimmed)) return trimmed as Step;
  const fromFixed = actions(trimmed);
  if (fromFixed.length) return fromFixed[0];
  for (const [step, re] of STEP_SYNONYMS) {
    if (re.test(trimmed)) return step;
  }
  return undefined;
}

function normalizeBlocker(raw: string): Blocker | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (BLOCKER_SET.has(trimmed)) return trimmed as Blocker;
  for (const [blocker, re] of BLOCKER_SYNONYMS) {
    if (re.test(trimmed)) return blocker;
  }
  return undefined;
}

/**
 * 判断本轮客户消息是否需要触发轻量 LLM 结构化进度补丁抽取：
 * 仅在多轮排障续问（isFollowUp && !switchesTask）、且 16 条固定步骤正则未命中时触发，
 * 确保命中固定正则的常见反馈保持零延迟快通道。
 */
export function shouldRunLlmProgressPatch(input: ShouldRunLlmProgressPatchInput): boolean {
  if (!input.isFollowUp) return false;
  const text = input.userText.trim();
  if (text.length < 2 || text.length > 240) return false;
  if (PURE_ACK_OR_RESOLVED_RE.test(text)) return false;
  if (switchesTask(text) || correctedOrder(text) || rejectsScreenshot(text)) return false;
  if (input.matchedFixedStep === true) return false;
  if (actions(text).length > 0) return false;
  return true;
}

// 单一建议才允许用“照办了”等口语指代。否定、假设和追问不记作执行成功。
export function canInterpretFeedback(userText:string,prior:TaskBrief) {
  return !!prior.directSuggestion && prior.suggested.length===1 && userText.length<=64 &&
    !negative.test(userText) && !requestedRepeat.test(userText) && !/[？?]|好了|解决了|成功了|还没|并没|没做/.test(userText) &&
    shouldRunLlmProgressPatch({userText, prior, isFollowUp:true});
}

/** 构造供轻量 LLM 使用的极简 JSON 补丁抽取提示词。 */
export function buildTaskProgressPatchPrompt(
  userText: string,
  prior?: TaskBrief,
): { system: string; user: string } {
  const system = [
    '你是客服排障进度抽取助手。仅根据客户本轮口语反馈，判断是否隐含“已实际执行过的操作步骤”或“当前卡点”。',
    `允许的 tried 枚举值（仅限以下词）：${steps.join('、')}`,
    `允许的 blocker 枚举值（仅限以下词）：${blockers.join('、')}`,
    '规则：客户只是提问、假设（如“如果重启了呢”）、否定（如“还没试”）时绝不计入 tried。仅输出 JSON：{"tried":[...],"blocker":"..."}，无新增则返回 {}。禁止输出任何隐私信息或解释文字。',
  ].join('\n');
  const priorLine = prior
    ? `已知历史进度：tried=${JSON.stringify(prior.tried)}，suggested=${JSON.stringify(prior.suggested)}，blocker=${prior.blocker ?? '无'}`
    : '已知历史进度：无';
  return {
    system,
    user: `${priorLine}\n客户本轮消息：${userText.trim().slice(0, 240)}`,
  };
}

/** 解析并白名单清洗轻量 LLM 输出的进度 JSON 补丁，拒绝自由文本与隐私泄漏。 */
export function parseTaskProgressPatch(raw: string): TaskProgressPatch | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const triedList: Step[] = [];
  if (Array.isArray(obj.tried)) {
    for (const item of obj.tried) {
      if (typeof item !== 'string') continue;
      const normalized = normalizeStep(item);
      if (normalized && !triedList.includes(normalized)) {
        triedList.push(normalized);
      }
      if (triedList.length >= 4) break;
    }
  }

  const blocker =
    typeof obj.blocker === 'string' ? normalizeBlocker(obj.blocker) : undefined;

  if (!triedList.length && !blocker) return null;
  return {
    ...(triedList.length ? { tried: triedList } : {}),
    ...(blocker ? { blocker } : {}),
  };
}

/** 将清洗后的结构化进度补丁安全合并到 TaskBrief（不可变返回，保留已有更具体的 blocker）。 */
export function applyTaskProgressPatch(
  brief: TaskBrief,
  patch: TaskProgressPatch | null | undefined,
  now = brief.at,
): TaskBrief {
  if (!patch || (!patch.tried?.length && !patch.blocker)) return brief;

  const triedSet = new Set<Step>(brief.tried);
  for (const step of patch.tried ?? []) {
    if (STEP_SET.has(step)) triedSet.add(step);
  }
  const tried = [...triedSet].slice(-8);
  const suggested = brief.suggested.filter((s) => !triedSet.has(s));

  let blocker = brief.blocker;
  if (patch.blocker && BLOCKER_SET.has(patch.blocker)) {
    blocker = patch.blocker === '未解决' && brief.blocker ? brief.blocker : patch.blocker;
  }

  return {
    ...brief,
    at: Math.max(brief.at, now),
    tried,
    suggested,
    blocker,
  };
}

/**
 * 异步调用轻量 LLM 抽取口语化排障进度补丁：
 * - 自动门控：仅当 isFollowUp && !switchesTask 且未命中 16 条固定步骤正则时触发；
 * - 带超时保护与异常静默降级，任何错误均返回 null 不影响主流程。
 */
export async function extractTaskProgressPatchWithLlm(
  options: ExtractTaskProgressPatchOptions,
): Promise<TaskProgressPatch | null> {
  if (
    !shouldRunLlmProgressPatch({
      userText: options.userText,
      prior: options.prior,
      isFollowUp: options.isFollowUp,
    })
  ) {
    return null;
  }

  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_PATCH_TIMEOUT_MS);
  const prompt = buildTaskProgressPatchPrompt(options.userText, options.prior);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      options.llm(prompt),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Task progress patch timeout')), timeoutMs);
      }),
    ]);
    if (typeof raw !== 'string' || !raw.trim()) return null;
    return parseTaskProgressPatch(raw);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ================= Phase 2 (P2-3)：任务进度双通道结构化抽取 =================

export interface ProgressLlmEnrichPayload {
  tried?: string[];
  blocker?: string;
  rejected?: string[];
}

export type ProgressLlmFn = (prompt: {
  system: string;
  user: string;
}) => Promise<string>;

export interface ShouldEnrichProgressInput {
  taskProgressLlmFallback?: boolean;
  aiMode?: string;
  userText: string;
  history: readonly ChatMessage[];
  prior?: TaskBrief;
  observed: TaskBrief;
}

export interface EnrichProgressWithLlmInput {
  prior?: TaskBrief;
  observed: TaskBrief;
  userText: string;
  history: readonly ChatMessage[];
  taskProgressLlmFallback?: boolean;
  aiMode?: string;
  aiConfig?: AppConfig['ai'];
  llm?: ProgressLlmFn;
  /** 硬超时毫秒数（默认与上限均为 2500ms） */
  timeoutMs?: number;
  now?: number;
}

const MAX_ENRICH_TIMEOUT_MS = 2500;
const ENRICH_NEGATIVE_CLAUSE_RE =
  /没(?:有)?(?:试|去试|点|做|操作|改|关|开|重|进|看|查|换)|还没(?:试|点|做|操作|改|关|开|重|进|看|查|换)?|尚未|未曾|不敢(?:点|试|改|操作)?|如果|假如|要是|是否|是不是|能否|能不能|要不要|会不会|准备|打算|问一下|可以吗|吗$|[？?]$|怎么|如何|不想|不要|不用|别再|不建议|禁止/;
const ENRICH_NON_ACTION_CLAUSE_RE =
  /^(?:还是|仍然|依然|一直|现在|目前|但是|可是|不过|结果|然后|而且|就是|页面|按钮|提示|报错|弹窗|没反应|无响应|不行|没用|一样)/;

function sanitizeProgressField(raw: string, maxLen: number): string {
  const preMasked = raw
    .replace(/((?:患者|病人|就诊人|患者姓名|病人姓名|姓名)\s*[:：=]\s*)[\u4e00-\u9fa5·]{2,6}/g, '$1[已遮盖]')
    .replace(/((?:患者|病人|就诊人)(?:叫|名字叫|名字是))[\u4e00-\u9fa5·]{2,4}/g, '$1[已遮盖]');
  const cleaned = sanitizeVisionText(preMasked, maxLen).replace(/^["'“”【\[「]+|["'“”】\]」]+$/g, '').trim();
  if (cleaned.length < 2 || cleaned === '[已遮盖]') return '';
  return cleaned;
}

function hasNegativeTriedConflict(item: string, userText: string): boolean {
  if (ENRICH_NEGATIVE_CLAUSE_RE.test(item)) return true;
  const parts = clauses(userText);
  if (!parts.length) return true;
  const affirmativeParts = parts.filter(
    (p) => !ENRICH_NEGATIVE_CLAUSE_RE.test(p) && !ENRICH_NON_ACTION_CLAUSE_RE.test(p),
  );
  // 若整句所有子句均属于否定/假设/提问或纯症状陈述，绝不写入 tried
  if (!affirmativeParts.length) return true;

  // 若该短语的关键词仅出现在否定子句中、未出现在肯定动作子句中，拒绝写入 tried
  const negParts = parts.filter((p) => ENRICH_NEGATIVE_CLAUSE_RE.test(p));
  if (negParts.length) {
    const tokens = item.match(/[\u4e00-\u9fa5]{2}|[a-zA-Z0-9]{2,}/g) ?? [];
    if (tokens.length) {
      const inNegative = tokens.some((tok) => negParts.some((p) => p.includes(tok)));
      const inAffirmative = tokens.some((tok) => affirmativeParts.some((p) => p.includes(tok)));
      if (inNegative && !inAffirmative) return true;
    }
  }
  return false;
}

/**
 * 通道 2 按需触发门控（严格满足全部 4 项条件才触发）：
 * 1. taskProgressLlmFallback === true 且 aiMode === 'llm'
 * 2. 多轮排障续问（history 含 assistant 回复且未 switchesTask）
 * 3. userText.trim().length >= 5（且非纯致谢/已解决/换单）
 * 4. 通道 1 未新增 tried 步骤，或未提取出具体 blocker（仅 '未解决' 或 undefined）
 */
export function shouldEnrichProgressWithLlm(input: ShouldEnrichProgressInput): boolean {
  if (input.taskProgressLlmFallback !== true) return false;
  if (input.aiMode !== 'llm') return false;
  if (!input.history.some((m) => m.role === 'assistant')) return false;
  const text = (input.userText ?? '').trim();
  if (text.length < 5 || text.length > 400) return false;
  if (PURE_ACK_OR_RESOLVED_RE.test(text)) return false;
  if (switchesTask(text) || correctedOrder(text) || rejectsScreenshot(text)) return false;

  const priorTriedSet = new Set(input.prior?.tried ?? []);
  const addedNewTried = input.observed.tried.some((s) => !priorTriedSet.has(s));
  const hasConcreteBlocker = Boolean(
    input.observed.blocker && input.observed.blocker !== '未解决',
  );
  return !addedNewTried || !hasConcreteBlocker;
}

/** 构造通道 2 轻量进度抽取 Prompt（复用上一条客服建议<=120字 + 本轮回复<=160字 + 已有 briefProgress）。 */
export function buildEnrichProgressPrompt(input: {
  userText: string;
  history: readonly ChatMessage[];
  observed: TaskBrief;
}): { system: string; user: string } {
  const lastAssistant = [...input.history]
    .reverse()
    .find((m) => m.role === 'assistant')?.content
    ?.replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const existingProgress = briefProgress(input.observed) || '无';
  const currentReply = input.userText.replace(/\s+/g, ' ').trim().slice(0, 160);

  const system = [
    '你是光谱云诊客服排障进度增量抽取器。根据上一条客服建议、客户本轮反馈与已有进度，提炼客户【已经实际执行过的动作】、【具体卡点】和【已排除的原因】。',
    '严格仅输出一个 JSON 对象，不要输出任何额外解释或 Markdown 之外的文字：',
    '{"tried":["<=16字动宾短语"],"blocker":"<=30字具体卡点或空","rejected":["<=20字已排除原因"]}',
    '硬性红线：',
    '1. 否定保护：客户仅说“没试过/还没试/不敢点/如果…/会不会…”或仅提问假设时，绝不可写入 tried（tried 必须为空数组 []）；',
    '2. 隐私红线：严禁输出患者姓名、手机号、身份证号、邮箱、病历详情或整段客户原话；',
    '3. 无新增信息时对应字段留空数组或空字符串。',
  ].join('\n');

  const user = [
    lastAssistant ? `上一条客服建议：${lastAssistant}` : '上一条客服建议：无',
    `已有排查进度：${existingProgress}`,
    `客户本轮回复：${currentReply}`,
  ].join('\n');

  return { system, user };
}

/** 解析、否定校验并脱敏清洗通道 2 模型输出的 JSON 增量。 */
export function parseEnrichProgressPayload(
  raw: string,
  userText: string,
): ProgressLlmEnrichPayload | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const tried: string[] = [];
  if (Array.isArray(obj.tried)) {
    for (const item of obj.tried) {
      if (typeof item !== 'string') continue;
      const clean = sanitizeProgressField(item, 16);
      if (!clean) continue;
      if (hasNegativeTriedConflict(clean, userText)) continue;
      if (!tried.includes(clean)) tried.push(clean);
      if (tried.length >= 5) break;
    }
  }

  const blocker =
    typeof obj.blocker === 'string' ? sanitizeProgressField(obj.blocker, 30) || undefined : undefined;

  const rejected: string[] = [];
  if (Array.isArray(obj.rejected)) {
    for (const item of obj.rejected) {
      if (typeof item !== 'string') continue;
      const clean = sanitizeProgressField(item, 20);
      if (clean && !rejected.includes(clean)) rejected.push(clean);
      if (rejected.length >= 3) break;
    }
  }

  if (!tried.length && !blocker && !rejected.length) return null;
  return {
    ...(tried.length ? { tried } : {}),
    ...(blocker ? { blocker } : {}),
    ...(rejected.length ? { rejected } : {}),
  };
}

/** 将通道 2 增量安全合并进通道 1 TaskBrief（不可变返回，严格保留长度与条数上限）。 */
export function mergeEnrichedProgress(
  observed: TaskBrief,
  payload: ProgressLlmEnrichPayload | null | undefined,
  now = observed.at,
): TaskBrief {
  if (!payload || (!payload.tried?.length && !payload.blocker && !payload.rejected?.length)) {
    return observed;
  }

  const triedSet = new Set<Step>(observed.tried);
  const freeformSet = new Set<string>(observed.triedFreeform ?? []);

  for (const rawStep of payload.tried ?? []) {
    if (STEP_SET.has(rawStep)) {
      triedSet.add(rawStep as Step);
      freeformSet.delete(rawStep);
    } else if (!triedSet.has(rawStep as Step)) {
      freeformSet.add(rawStep);
    }
  }

  const mergedTried = [...triedSet].slice(-8);
  const mergedFreeform = [...freeformSet].filter((s) => !triedSet.has(s as Step)).slice(-5);
  const suggested = observed.suggested.filter((s) => !triedSet.has(s));

  let blocker = observed.blocker;
  let blockerDetail = observed.blockerDetail;
  if (payload.blocker) {
    blockerDetail = payload.blocker;
    const normalizedBlocker = normalizeBlocker(payload.blocker);
    if (normalizedBlocker && (!blocker || blocker === '未解决')) {
      blocker = normalizedBlocker;
    }
  }

  const rejectedSet = new Set<string>(observed.rejectedCauses ?? []);
  for (const r of payload.rejected ?? []) {
    rejectedSet.add(r);
  }
  const rejectedCauses = [...rejectedSet].slice(-3);

  return {
    ...observed,
    at: Math.max(observed.at, now),
    tried: mergedTried,
    ...(mergedFreeform.length ? { triedFreeform: mergedFreeform } : {}),
    suggested,
    blocker,
    ...(blockerDetail ? { blockerDetail } : {}),
    ...(rejectedCauses.length ? { rejectedCauses } : {}),
  };
}

function resolveProgressRouterModel(aiConfig: AppConfig['ai']): string {
  const explicitRouter = (aiConfig.routerModel || '').trim();
  const verify = (aiConfig.verifyModel || '').trim();
  if (verify && (!explicitRouter || explicitRouter === 'qwen3.8-flash')) {
    return verify;
  }
  return explicitRouter || verify || 'qwen3.8-flash';
}

function progressExtraBody(baseUrl: string, model: string): Record<string, unknown> {
  if (!/(?:dashscope|maas)\.aliyuncs\.com/i.test(baseUrl)) return {};
  if (/^(?:qwen[34]|deepseek-v4)/i.test(model)) return { enable_thinking: false };
  return {};
}

/** 创建默认通道 2 轻量 OpenAI 抽取回调（复用 routerModelName / qwen3.8-flash，temperature=0，max_tokens=120）。 */
export function createDefaultProgressLlmFn(aiConfig: AppConfig['ai']): ProgressLlmFn | undefined {
  if (aiConfig.mode !== 'llm' || !aiConfig.apiKey) return undefined;
  const client = new OpenAI({
    apiKey: aiConfig.apiKey,
    baseURL: aiConfig.baseUrl,
    timeout: MAX_ENRICH_TIMEOUT_MS,
    maxRetries: 0,
  });
  const model = resolveProgressRouterModel(aiConfig);
  return async (prompt) => {
    const completion = await client.chat.completions.create(
      {
        model,
        temperature: 0,
        max_tokens: 120,
        ...progressExtraBody(aiConfig.baseUrl, model),
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
      },
      { timeout: MAX_ENRICH_TIMEOUT_MS, maxRetries: 0 },
    );
    return completion.choices[0]?.message?.content?.trim() ?? '';
  };
}

/**
 * 通道 2 异步按需进度增强（硬超时 2500ms，任何失败/超时/非法 JSON 静默返回通道 1 结果）：
 * 自动联动脱敏清洗、否定保护与 TaskBrief 新字段合并（triedFreeform / blockerDetail / rejectedCauses）。
 */
export async function enrichProgressWithLlm(
  input: EnrichProgressWithLlmInput,
): Promise<TaskBrief> {
  if (
    !shouldEnrichProgressWithLlm({
      taskProgressLlmFallback: input.taskProgressLlmFallback,
      aiMode: input.aiMode ?? input.aiConfig?.mode,
      userText: input.userText,
      history: input.history,
      prior: input.prior,
      observed: input.observed,
    })
  ) {
    return input.observed;
  }

  const llmFn = input.llm ?? (input.aiConfig ? createDefaultProgressLlmFn(input.aiConfig) : undefined);
  if (!llmFn) return input.observed;

  const timeoutMs = Math.max(50, Math.min(input.timeoutMs ?? MAX_ENRICH_TIMEOUT_MS, MAX_ENRICH_TIMEOUT_MS));
  const prompt = buildEnrichProgressPrompt({
    userText: input.userText,
    history: input.history,
    observed: input.observed,
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => llmFn(prompt)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Task progress enrich timeout')), timeoutMs);
      }),
    ]);
    if (typeof raw !== 'string' || !raw.trim()) return input.observed;
    const payload = parseEnrichProgressPayload(raw, input.userText);
    if (!payload) return input.observed;
    return mergeEnrichedProgress(input.observed, payload, input.now ?? input.observed.at);
  } catch {
    return input.observed;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export { allTriedSteps };
