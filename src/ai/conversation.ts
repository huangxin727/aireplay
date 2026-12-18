import {leavesPrompt,revisedOperation} from './targetedQuestions.js';
import {taskTtlMs, type ChatMessage, type SessionDiagnosisState} from '../store/memoryStore.js';

export function rejectsScreenshot(text: string) {
  return /(?:图|截图|照片).{0,5}(?:发错|传错|不对|错了|不用看)|(?:发错|传错|别看|忽略|不是).{0,6}(?:图|照片)/.test(text);
}

export function switchesTask(text: string) {
  return /换(?:一)?个问题|另外问|另一个问题|另外.{0,5}(?:打印|入库|库存|收费|问诊|处方|医保|导出)|(?:好了|已解决|解决了)[，,。 ]*(?:另外|再问|还有)/.test(text);
}

// 仅在客户明确否定新增、又指出原单填错时转换操作。安全检查始终读取完整原话。
export function correctedOrder(text: string) {
  const match = text.trim().match(/^(?:我|我们)?(?:不是|并非|不需要)(?:要|想|说的)?(?:新到货|新货|新入库|新增入库|重新入库|入库|补货)[，,。！!\s]*(?:而?是)?((?:之前的?|原来[的]?|那张)?(?:采购入库单|入库单|原单|原来的单子).+)$/s);
  if (match && /填错|录错|写错|输错|弄错|改错|有误/.test(match[1]))
    return match[1].replace(/原单|原来的单子/, '采购入库单');
}

export function startsNewTask(messages: ChatMessage[], current: string, now = Date.now()) {
  const staff = messages.at(-1);
  const previous = messages.at(-2);
  if (switchesTask(current) || correctedOrder(current) || rejectsScreenshot(current)) return true;
  if (!staff) return false;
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

// 只从业务词表提取目标，避免把人名、联系方式或指令带出滚动窗口。
export function goalTerms(text: string) {
  const words = text.match(/不需要|并非|不要|不是|别改|采购入库单?|入库单|新到货|库存|有效期|效期|数量|进价|供应商|生产日期|药品|药师帮|码上放心|追溯码|报损|盘点|零售|扫码|打印机|打印|收费单|小票|处方|医保|结算|挂号|排班|发票|密码|微诊所|退费|退药|收费|报表|导出|查询|数据|修改|填错|录错|无法|不能|不显示|看不到|找不到|失败|报错|设置|退货|病历|接诊|删除|作废|绑定|审核|权限|登录/g);
  if (!words || words.every(w=>/^(?:不需要|并非|不要|不是|别改|无法|不能|不显示|看不到|找不到|失败|报错|修改|填错|录错)$/.test(w))) return;
  return words.slice(0, 12).join('');
}

export function customerFacts(text: string): Partial<SessionDiagnosisState> {
  const facts: Partial<SessionDiagnosisState> = {};
  for (const part of text.split(/[，,。\n；;]/)) {
    if (/如果|假如|是不是|能不能|可能|吗|[?？]|并非|不是|别人的/.test(part)) continue;
    const status = !/未显示|没显示|不显示|没有显示/.test(part) &&
      part.match(/(?:单据|入库单|状态|显示)(?:上|显示|为|的是|是|：|\s)*(已完成|已审核|未审核|已入库)/)?.[1];
    if (status === '已完成' || status === '已审核' || status === '未审核' || status === '已入库') facts.orderStatus = status;
    const role = part.match(/(?:我(?:这边|现在)?(?:用的?)?是|当前是|用的是|^)(店员|管理员|医生)(?:账号|帐号|账户)/)?.[1];
    if (role === '店员' || role === '管理员' || role === '医生') facts.account = role;
    if (/(?:已经|已|刚刚|我)打开.{0,8}(?:入库单|原单)|(?:入库单|原单).{0,4}打开了|打开的是.{0,10}那张单/.test(part)
        && !/没|未|不/.test(part)) facts.orderOpened = true;
    if (/(?:找不到|看不到|没有|没看到|未显示|不显示)(?:这个|那个)?修改(?:按钮|入口|选项)?|(?:右侧|右边)只有查看和打印|修改按钮.{0,2}(?:不显示|没有)/.test(part)) facts.editButton = '未显示';
    else if (!/没|未|不/.test(part) && /修改按钮.{0,3}灰/.test(part)) facts.editButton = '灰色';
    else if (!/没|未|不/.test(part) && /(?:看到|找到|出现)修改按钮了/.test(part)) facts.editButton = '可见';
    if (/(?:没有|看不到|没看到|不显示)打印预览/.test(part)) facts.preview = '未显示';
    else if (!/没|未|不/.test(part) && /(?:能看到|可以看到|已打开)打印预览/.test(part)) facts.preview = '可见';
  }
  return facts;
}

export function taskSummary(state?: SessionDiagnosisState) {
  if (!state) return '';
  return [
    state.goal && '目标关键词：'+state.goal,
    state.terminal && '终端：'+state.terminal,
    state.account && '自述账号：'+state.account,
    state.orderOpened && '客户已打开原单',
    state.orderStatus && '客户反馈单据状态：'+state.orderStatus,
    state.editButton && '修改入口：'+state.editButton,
    state.preview && '打印预览：'+state.preview,
    state.progress && '客服上轮进度：'+state.progress,
  ].filter(Boolean).join('，');
}
