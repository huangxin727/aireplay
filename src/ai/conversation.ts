import { labMeaning } from './turnBoundary.js';
import { billingSummary } from '../domain/billingProgress.js';
import {traceTaskChanged,traceSummary} from '../domain/traceProgress.js';
import {confirmsThenSwitches} from './resolutionFeedback.js';
import {leavesPrompt,revisedOperation} from './targetedQuestions.js';
import {taskTtlMs, type ChatMessage, type SessionDiagnosisState} from '../store/memoryStore.js';

export function rejectsScreenshot(text: string) {
  // “不是发过照片了吗”是在提醒沿用前图。保留同一句中明确要求撤回的其他片段。
  const remaining = text.replace(/不是(?:已经|刚才|刚刚|之前|早就|都|我|给你|给您|拍|发|传|过|了|张|把){0,8}(?:截图|照片|图片|图)(?=(?:给你|给您|发|传|过|了|吗|嘛|么|呀|啊){1,8}(?:[吗嘛么]|[？?]))/g,'');
  return /(?:图|截图|照片).{0,5}(?:发错|传错|不对|错了|不用看)|(?:发错|传错|别看|忽略|不是).{0,6}(?:图|照片)/.test(remaining);
}

export function switchesTask(text: string) {
  return confirmsThenSwitches(text) || /换(?:一)?个问题|另外问|另一个问题|另外.{0,5}(?:打印|入库|库存|收费|问诊|处方|医保|导出)/.test(text);
}

// 仅在客户明确否定新增、又指出原单填错时转换操作。安全检查始终读取完整原话。
export function correctedOrder(text: string) {
  const match = text.trim().match(/^(?:我|我们)?(?:不是|并非|不需要)(?:要|想|说的)?(?:新到货|新货|新入库|新增入库|重新入库|入库|补货)[，,。！!\s]*(?:而?是)?((?:之前的?|原来[的]?|那张)?(?:采购入库单|入库单|原单|原来的单子).+)$/s);
  if (match && /填错|录错|写错|输错|弄错|改错|有误/.test(match[1]))
    return match[1].replace(/原单|原来的单子/, '采购入库单');
}

// 仅接受明确的“否定旧操作 + 指明新操作”，安全检查仍使用完整输入。
export function correctedIntent(text: string) {
  const m=text.trim().match(/^(?:我|我们)?(?:不是|并非|不需要|不想|不要|不用)(?:要|想)?[^，,。！？\n]{0,20}(?:删除|删掉|退费|退药|打印|盘点|入库|上传|绑定|解绑|医保|开票)[^，,。！？\n]{0,15}[，,。！\s]+(?:我|我们)?(?:而是|是要|是想|是|想要|想|要)(.{2,100})$/);
  return m && /修改|更改|时间|接诊|打印|入库|库存|扫码|追溯|发货单|对码|绑定|退药|退费|收费|医保|开票/.test(m[1]) ? m[1] : undefined;
}

export function startsNewTask(messages: ChatMessage[], current: string, now = Date.now()) {
  const staff = messages.at(-1);
  const previous = messages.at(-2);
  if (traceTaskChanged(current) || switchesTask(current) || correctedIntent(current) || correctedOrder(current) || rejectsScreenshot(current)) return true;
  if (!staff) return false;
  if (labMeaning(current) && previous && !labMeaning(previous.content)) return true;
  if (now - staff.timestamp >= taskTtlMs || staff.timestamp > now) return true;
  if(staff.role==='assistant'&&leavesPrompt(staff.content,current))return true;
  // 独立提问且业务对象明显变化。涉及两项业务或引用上一轮时保留上下文。
  const groups = [/入库|库存|盘点|报损/, /打印机|打印设置|打印预览/, /医保/, /挂号|排班/, /报表|导出/];
  const topic = (s:string) => groups.filter(re=>re.test(s));
  if (previous?.role === 'user' && /怎么|如何|在哪里|在哪儿|哪里可以|支持吗/.test(current)
    && !/刚才|上面|原来|那张|之前|这个|这张|那我|然后|接着|还是|仍然|还要/.test(current)) {
    const old = topic(previous.content), next = topic(current);
    if (old.length === 1 && next.length === 1 && old[0] !== next[0]) return true;
  }
  const closing = staff.role === 'assistant' &&
    /还有(?:什么|其他|其它|别的|什么其他|什么其它)(?:的问题|问题|疑问|需要(?:我|我们)?(?:帮忙|协助)的)(?:要咨询|需要解决|需要处理)?[吗嘛呢]?[。！!？?~～\s]*$/.test(staff.content);
  if (closing && /入库|采购|库存|盘点|收费|退费|打印|接诊|药师帮|码上放心|挂号|处方|发药|导出|医保/.test(current)
    && !/还是不行|仍然|刚才|上面|上一个|刚刚|没解决/.test(current)) return true;
  return /^(还有|另外|再问).{0,10}药师帮/.test(current.trim()) && /入库|导入库存/.test(current) &&
    previous?.role === 'user' && !/药师帮|采购|入库|库存|码上放心/.test(previous.content);
}

// 决策与发送成功后的状态提交共用同一范围。未发送的草稿不修改历史。
export function conversationRevision(messages:ChatMessage[],state:SessionDiagnosisState|undefined,current:string,now=Date.now()){
  const last=messages.at(-1),prev=messages.at(-2);
  if(!state||state.pendingTopics?.length||state.fromStaff||last?.role!=='assistant'||prev?.role!=='user'||
    prev.hadImage||state.editButton==='未显示'||state.editButton==='灰色'||prev.timestamp>last.timestamp||last.timestamp>now||now-prev.timestamp>=taskTtlMs||last.content.slice(0,240)!==state.lastReply)return;
  return revisedOperation(last.content,state.workflowId,current);
}

export {goalTerms} from '../store/taskBrief.js';

const MODEL_STOPWORDS = /^(?:IOS|MAC|WIN|PC|USB|APP|GSP|API|PDF|HTTP|HTTPS|WIFI|MB|GB|KB|24H)$/i;

function extractPrinterModel(part: string): string | undefined {
  if (/型号(?:是|为)?(?:什么|哪|多少)/.test(part)) return undefined;
  const brandMatch = part.match(/(?:惠普|得力|佳能|爱普生|联想|兄弟|汉印|佳博|斑马|富士通|映美|得实|奔图|芯烨)\s*([A-Za-z]{0,5}-?\d{2,5}[A-Za-z0-9]{0,4})/i);
  if (brandMatch?.[1]) {
    const code = brandMatch[1].toUpperCase();
    if (!MODEL_STOPWORDS.test(code) && !/^\d{7,}$/.test(code)) return code;
  }
  const explicitMatch = part.match(/(?:型号|机型)(?:是|为|[:：])?\s*([A-Za-z]{1,6}-?\d{2,5}[A-Za-z0-9]{0,4})/i);
  if (explicitMatch?.[1]) {
    const code = explicitMatch[1].toUpperCase();
    if (!MODEL_STOPWORDS.test(code)) return code;
  }
  const codeMatch = part.match(/(?<![A-Za-z0-9])([A-Za-z]{1,6}-\d{2,5}[A-Za-z0-9]{0,4}|[A-Za-z]{1,3}\d{3,5}[A-Za-z]?)(?![A-Za-z0-9])/);
  if (codeMatch?.[1]) {
    const code = codeMatch[1].toUpperCase();
    if (!MODEL_STOPWORDS.test(code)) return code;
  }
  return undefined;
}

function extractDocType(part: string, orderOpenedInPart: boolean): SessionDiagnosisState['docType'] {
  if (/还是|或者|哪种|哪一种|什么单据|什么纸/.test(part)) return undefined;
  const candidates: Array<[NonNullable<SessionDiagnosisState['docType']>, RegExp]> = [
    ['医疗收费票据', /医疗(?:收费)?票据/],
    ['处方单', /处方单|处方笺|(?:打印|打)处方/],
    ['收费单', /收费单/],
    ['小票', /小票/],
    ['标签', /标签(?:纸|打印)?/],
    ['病历', /病历/],
    ...(orderOpenedInPart ? [] : [['采购入库单', /(?:打印|打|纸张|单据类型.{0,3})采购入库单/] as [NonNullable<SessionDiagnosisState['docType']>, RegExp]]),
  ];
  const hits = candidates.filter(([, re]) => re.test(part));
  if (hits.length === 1) return hits[0][0];
  return undefined;
}

export function customerFacts(text: string): Partial<SessionDiagnosisState> {
  const facts: Partial<SessionDiagnosisState> = {};
  for (const part of text.split(/[，,。\n；;]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const openedNow = /(?:已经|已|刚刚|我)打开.{0,8}(?:入库单|原单)|打开了(?:对应的)?(?:采购)?(?:入库单|原单)|打开(?:对应的)?(?:采购)?(?:入库单|原单)了|(?:入库单|原单)(?:已经|已|刚刚)打开|(?:入库单|原单).{0,4}打开了|打开的是.{0,10}那张单/.test(trimmed)
      && !/没|未|不/.test(trimmed);
    if (!/如果|假如|并非|不是|别人的/.test(trimmed)) {
      const model = extractPrinterModel(trimmed);
      if (model) facts.printerModel = model;
      if (!/有线.{0,6}无线|无线.{0,6}有线|蓝牙.{0,6}(?:有线|无线)|(?:有线|无线).{0,6}蓝牙/.test(trimmed)) {
        if (/(?:用的?是?|是|插的?)(?:有线|USB)|有线(?:扫码枪|打印机|连接)/i.test(trimmed) && !/需不需要|要不要|用不用|需要.+吗|必须.+吗/.test(trimmed)) {
          facts.connectionType = '有线';
        } else if (/(?:用的?是?|是)(?:无线|Wi-?Fi)|无线(?:扫码枪|打印机|连接)/i.test(trimmed) && !/需不需要|要不要|用不用|需要.+吗|必须.+吗/.test(trimmed)) {
          facts.connectionType = '无线';
        } else if (/(?:用的?是?|是|连的?|通过)蓝牙|蓝牙(?:连不上|连接失败|断开|打印机|小票机|扫码枪)/.test(trimmed) && !/需不需要|要不要|用不用|需要用?蓝牙吗|必须用?蓝牙吗|要连蓝牙吗|支持蓝牙吗|可以连蓝牙吗/.test(trimmed)) {
          facts.connectionType = '蓝牙';
        }
      }
      const docType = extractDocType(trimmed, openedNow);
      if (docType && !/请问|是不是|能不能/.test(trimmed)) facts.docType = docType;
    }

    if (/如果|假如|是不是|能不能|可能|吗|[?？]|并非|不是|别人的/.test(trimmed)) continue;
    const status = !/未显示|没显示|不显示|没有显示/.test(trimmed) &&
      trimmed.match(/(?:单据|入库单|状态|显示)(?:上|显示|为|的是|是|：|\s)*(已完成|已审核|未审核|已入库|待入库)/)?.[1];
    if (status === '已完成' || status === '已审核' || status === '未审核' || status === '已入库' || status === '待入库') facts.orderStatus = status;
    const role = trimmed.match(/(?:我(?:这边|现在)?(?:用的?)?是|当前是|用的是|登录的是|^(?:是)?)(店员|管理员|医生)(?:账号|帐号|账户|号)?(?=$|[，,。！!、\s]|登录|操作|权限|的)/)?.[1];
    if (role === '店员' || role === '管理员' || role === '医生') facts.account = role;
    if (openedNow) facts.orderOpened = true;
    if (/(?:找不到|看不到|没有|没看到|未显示|不显示)(?:这个|那个)?修改(?:按钮|入口|选项)?|(?:右侧|右边)只有查看和打印|修改按钮.{0,2}(?:不显示|没有)/.test(trimmed)) facts.editButton = '未显示';
    else if (!/没|未|不/.test(trimmed) && /修改按钮.{0,3}灰/.test(trimmed)) facts.editButton = '灰色';
    else if (!/没|未|不/.test(trimmed) && /(?:看到|找到|出现)了?[“【]?修改[”】]?(?:按钮|入口)了?/.test(trimmed)) facts.editButton = '可见';
    if (/(?:没有|看不到|没看到|不显示)打印预览/.test(trimmed)) facts.preview = '未显示';
    else if (!/没|未|不/.test(trimmed) && /(?:能看到|可以看到|已打开)打印预览/.test(trimmed)) facts.preview = '可见';

    if (!/未显示|没显示|不显示|没有显示/.test(trimmed)) {
      if (/(?:显示|状态|已经|已|确实)(?:是|为)?(?:已退费|退费成功|退费完成|退完费)|^已退费$/.test(trimmed)) facts.billStatus = '已退费';
      else if (/(?:还没|还没有|未|没)退费|只退了?药/.test(trimmed)) facts.billStatus = '未退费';
      else if (!facts.billStatus && /(?:已经|已|药房已?)(?:完成)?退药|退了药/.test(trimmed)) facts.billStatus = '已退药';
      else if (!facts.billStatus && /(?:已经|已)发药/.test(trimmed)) facts.billStatus = '已发药';
      else if (!facts.billStatus && /(?:已经|已)执行/.test(trimmed)) facts.billStatus = '已执行';
      else if (!facts.billStatus && /(?:还没|还没有|未|没)收费/.test(trimmed)) facts.billStatus = '未收费';
      else if (!facts.billStatus && (/(?:已经|已)收费|已收款/.test(trimmed))) facts.billStatus = '已收费';
      else if (!facts.billStatus && /(?:已经|已)(?:完成)?接诊|已完诊/.test(trimmed)) facts.billStatus = '已接诊';
      else if (!facts.billStatus && /(?:已经|已)保存/.test(trimmed)) facts.billStatus = '已保存';
    }
  }
  return facts;
}

export function taskSummary(state?: SessionDiagnosisState) {
  if (!state) return '';
  return [
    billingSummary(state.billing),
    traceSummary(state.trace),
    state.goal && '目标关键词：'+state.goal,
    state.terminal && '终端：'+state.terminal,
    state.account && '自述账号：'+state.account,
    state.docType && '单据类型：'+state.docType,
    state.actionGoal && '操作目标：'+state.actionGoal,
    state.orderOpened && '客户已打开原单',
    state.orderStatus && '客户反馈单据状态：'+state.orderStatus,
    state.billStatus && '业务状态：'+state.billStatus,
    state.editButton && '修改入口：'+state.editButton,
    state.preview && '打印预览：'+state.preview,
    state.connectionType && '连接方式：'+state.connectionType,
    state.printerModel && '打印机型号：'+state.printerModel,
    state.progress && '客服上轮进度：'+state.progress,
  ].filter(Boolean).join('，');
}
