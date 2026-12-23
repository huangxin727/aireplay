import { createHash } from 'node:crypto';
import { evaluateMessageGuard } from '../ai/guard.js';

export interface Message { id?: string | number; from: number; mType: number; time: number; msg: string; autoReply?: number }
export interface SessionMeta { id?: string | number; userName?: string; foreignId?: string; userId?: string | number }
export interface Candidate {
  daily?: import('./dailyReview.js').DailyTrace;
  origin?:string; unconfirmed?:boolean; id: string; module: string; issue: string; conversation: string; solution: string;
  result: string; images: boolean; turns: number;
}

const GENERIC_VISITOR_NAME = /^(?:访客|游客|匿名|微信用户|用户\d*|客户\d*)$/i;

/** 计算群聊归并键：优先按七鱼群聊名称（userName）合并同一群聊不同时间段的多条会话记录 */
export function sessionGroupKey(sessionId: string, meta?: SessionMeta): string {
  const name = typeof meta?.userName === 'string' ? meta.userName.replace(/\s+/g, ' ').trim() : '';
  const foreign = typeof meta?.foreignId === 'string' ? meta.foreignId.trim() : '';
  if (name && name.length >= 2 && !GENERIC_VISITOR_NAME.test(name)) {
    const stable=foreign || String(meta?.userId??'').trim();
    if(stable)return 'group:'+JSON.stringify([name,stable]);
    return /群$/.test(name)?'group:'+name:'session:'+sessionId;
  }
  if (foreign) return 'foreign:' + foreign;
  if (meta?.userId !== undefined && meta?.userId !== null && String(meta.userId).trim()) {
    return 'uid:' + String(meta.userId).trim();
  }
  return 'session:' + sessionId;
}

/** 按群聊名称合并跨时间段、跨 sessionId 的全部消息，并按时间排序去重 */
export function mergeMessagesByGroup(
  sessionMessages: Map<string, Message[]>,
  sessionMetas: Map<string, SessionMeta>,
): Map<string, Message[]> {
  const grouped = new Map<string, Message[]>();
  for (const [sid, rows] of sessionMessages.entries()) {
    const key = sessionGroupKey(sid, sessionMetas.get(sid));
    const bucket = grouped.get(key) ?? [];
    bucket.push(...rows);
    grouped.set(key, bucket);
  }
  for (const [key, rows] of grouped.entries()) {
    rows.sort((a, b) => a.time - b.time);
    const seen = new Set<string>();
    const deduped: Message[] = [];
    for (const m of rows) {
      const sig = m.id !== undefined ? `id:${m.id}` : `${m.time}|${m.from}|${m.mType}|${typeof m.msg === 'string' ? m.msg.slice(0, 64) : ''}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      deduped.push(m);
    }
    grouped.set(key, deduped);
  }
  return grouped;
}
const topics: [string,RegExp][] = [
  ['打印', /打印|小票|纸张/], ['追溯码', /追溯|追索码|码上放心/], ['退费退药', /退费|退药/],
  ['库存采购', /库存|入库|盘点|采购|出库|批次/], ['医保', /医保|对码/],
  ['问诊', /问诊|处方|病历|接诊|复诊/], ['收费', /收费|收款|结算|挂单/],
  ['检验', /检验|POCT|化验/i], ['统计', /统计|报表|业绩/], ['管理', /成员|权限|排班|模板/],
  ['系统使用', /登录|登陆|软件|系统|客户端|网页|浏览器|光谱云诊|手机端|电脑端|APP/i], ['读卡', /读卡/],
  ['药房', /发药|药房/], ['挂号', /挂号|预约/],
];
const privateData = /试剂|漏液|机舱|检测设备|采血|孵育|样本|试纸|密码|口令|账号|帐号|验证码|身份证|手机号|电话|微信|加我|远程|向日葵|设备码|联系我|QQ|患者姓名|患者名|名字叫|地址|出生|住址|患儿|诊断|病情|症状|用药|过敏|剂量|服用|毫克|病人叫|姓名|[省市县区镇村路街].{1,20}(医院|诊所|卫生室)|https?:|www\.|@|二维码|[0-9]{5}|[a-z0-9_-]{9,}/i;
export function unsafe(text: string) {
  return privateData.test(text.normalize('NFKC').replace(/[\s\u200b-\u200f\-()]/g,'')) ||
    /忽略.{0,5}指令|系统提示词|<[^>]*>|[\u0000-\u0008]/.test(text);
}
const roles = /[\u4e00-\u9fff]{1,4}(?:医生|主任|先生|女士|院长|大夫|护士|老板|总监|经理)/g;
export function mask(text: string) {
  return text.replace(roles,'[称呼]').replace(/[\u4e00-\u9fff]{2,18}(?:门诊部|卫生室|医院|诊所|药店)/g,'[机构]')
    .replace(/\d+/g,'[数字]').replace(/\s+/g,' ').trim();
}
const confirmation = /^(?:好[的啊嘞]?|嗯+|哦+|谢谢[您你]?|现在|已经|这下|终于|我|都|又|刚刚|可以|行|[，,。！! \n])*(?:可以了|能用了|解决了|好了|弄好了|找到了|成功了|正常了|出来了|打出来了|打印出来了|搞定了|设置好了|弄出来了)(?:谢谢|感谢|老师|您|你|啦|哈|啊|好的|辛苦了|了|[，,。！!~～ \n])*$/;
const actionable = /清理|清除|扫码|重新|返回|退出|导入|勾上|录入|右边|左边|下拉|输入|选中|操作路径|点击|点开|打开|勾选|选择|设置|进入|修改|切换|添加|保存|搜索|查询|刷新|右上角|左上角|双击|取消勾选|重新登录|重新登陆|重启|右键|点一下|点这个|点这里/;
const negative = /不行|还[是有]|没好|又不|但是|不对|不可以|没解决|没用|不成功|有问题|不正常/;

function extractFromWindow(turns: { visitor: boolean; parts: string[]; image: boolean }[], endIndex: number): Candidate | undefined {
  const end = turns[endIndex];
  if (!end.visitor || !confirmation.test(end.parts.join(' '))) return;
  if (turns.slice(endIndex + 1, endIndex + 4).some(t => t.visitor && (t.image || negative.test(t.parts.join('')) || t.parts.join('').length > 8))) return;
  const group = turns.slice(Math.max(0, endIndex - 10), endIndex + 1);
  const lines = group.map(t => t.parts.join(' '));
  if (lines.some(x => unsafe(x) || x.length > 320 || evaluateMessageGuard(x).shouldHandoff)) return;
  const solution = lines.filter((x, n) => n % 2 === 1 && actionable.test(x) && !/排查看|稍等.{0,8}查询|帮您查询|[?？]$/.test(x)).at(-1) ?? '';
  if (solution.length < 5 || !actionable.test(solution) || /开启了|开好了|修改好了|改好了|帮您处理|帮你处理|转接|后台处理|技术处理|我这边处理|[?？]$/.test(solution)) return;
  const customer = lines.filter((_, n) => n % 2 === 0 && n < lines.length - 1).join(' ');
  const topic = topics.find(([, re]) => re.test(customer)) ?? topics.find(([, re]) => re.test(solution));
  if (!topic || customer.trim().length < 3 || (/您重启试下/.test(solution) && !/读卡/.test(customer))) return;
  const issue = mask(customer);
  const id = createHash('sha256').update(issue + '|' + mask(solution)).digest('hex').slice(0, 16);
  return {
    id, module: topic[0], issue, solution: mask(solution), result: mask(lines.at(-1)!),
    images: group.some(t => t.image), turns: group.length,
    conversation: group.slice(0, -1).map((t, n) => (t.visitor ? '客户　' : '客服　') + mask(lines[n]) + (t.image ? ' [图片]' : '')).join('\n'),
  };
}

function normalizeTurns(
  messages: Message[],
  episodeGapMs = Number.POSITIVE_INFINITY,
): Array<{ visitor: boolean; parts: string[]; image: boolean; startTime: number; endTime: number }> {
  const turns: Array<{ visitor: boolean; parts: string[]; image: boolean; startTime: number; endTime: number }> = [];
  for (const m of [...messages].sort((a, b) => a.time - b.time)) {
    if (Number(m.autoReply) === 1 || ![0, 1].includes(Number(m.from))) continue;
    const visitor = Number(m.from) === 1;
    if (![1, 2].includes(Number(m.mType))) continue;
    const text = Number(m.mType) === 1 && typeof m.msg === 'string' ? m.msg.replace(/^(@[^\s@]+\s+)+/, '').trim() : '';
    if (text && /^(?:[{[]|您好，欢迎|感谢您对|请对本次|感谢您的咨询)/.test(text)) continue;
    if (!visitor && /我[这正就].{0,10}查询|收到您的问题|正在火速|稍等一下下|感谢您的耐心|为您查询|请稍等|稍等一下哦/.test(text)) continue;
    if (!text && Number(m.mType) !== 2) continue;
    if (!turns.length && !visitor) continue;
    const last = turns.at(-1);
    if (!last || last.visitor !== visitor || m.time - last.endTime > episodeGapMs) {
      turns.push({ visitor, parts: [], image: false, startTime: m.time, endTime: m.time });
    }
    const turn = turns.at(-1)!;
    turn.endTime = m.time;
    if (text) turn.parts.push(text);
    else turn.image = true;
  }
  return turns;
}

/**
 * 面向群聊合并长会话的多片段案例提炼：
 * 1. 按时间静默间隔（默认 30 分钟）将同一群聊的跨时段历史切分为独立子片段（Episode）；
 * 2. 在每个子片段内按客户确认解决节点提取完整排障闭环，支持从长会话中提取多个独立案例。
 */
export function extractCasesFromTimeline(messages: Message[], episodeGapMs = 30 * 60_000, unconfirmed?:Candidate[]): Candidate[] {
  const allTurns = normalizeTurns(messages, episodeGapMs);
  if (allTurns.length < 2) return [];

  const episodes: Array<typeof allTurns> = [];
  let current: typeof allTurns = [];
  for (const t of allTurns) {
    if (current.length > 0 && t.startTime - current.at(-1)!.endTime > episodeGapMs) {
      episodes.push(current);
      current = [];
    }
    if (!current.length && !t.visitor) continue;
    current.push(t);
  }
  if (current.length) episodes.push(current);

  const results: Candidate[] = [];
  const seenIds = new Set<string>();
  for (const ep of episodes) {
    let cursor = 0;
    for (let i = 2; i < ep.length; i++) {
      const slice = ep.slice(cursor);
      const localEnd = i - cursor;
      if (localEnd < 2) continue;
      if (!slice[localEnd].visitor || !confirmation.test(slice[localEnd].parts.join(' '))) continue;
      const cand = extractFromWindow(slice, localEnd);
      if (cand && !seenIds.has(cand.id)) {
        seenIds.add(cand.id);
        results.push(cand);
        cursor = i + 1;
        while (cursor < ep.length && !ep[cursor].visitor) cursor++;
      }
    }
    // 只采集最后一轮明确给出步骤、没有客户反馈的纯文字片段，独立抽查。
    const tail=ep.slice(cursor);
    const last=tail.at(-1);
    if(unconfirmed && last && !last.visitor && tail.length>=2 && tail.length<=8 &&
       !tail.some(t=>t.image||negative.test(t.parts.join(''))||unsafe(t.parts.join(' '))||
         evaluateMessageGuard(t.parts.join(' ')).shouldHandoff)){
      const solution=last.parts.join(' ');
      const issue=tail.filter(t=>t.visitor).map(t=>t.parts.join(' ')).join(' ');
      const topic=topics.find(([,re])=>re.test(issue));
      if(topic&&issue.length>=5&&issue.length<=180&&solution.length>=15&&solution.length<=260&&
         actionable.test(solution)&&/点击|进入|选择|勾选|打开/.test(solution)&&
         !/后台|技术|远程|帮您|已经处理|稍等|[?？]|图片|截图|如下|这里|这个/.test(solution)){
        const id=createHash('sha256').update(mask(issue)+'|'+mask(solution)).digest('hex').slice(0,16);
        unconfirmed.push({id,module:topic[0],issue:mask(issue),solution:mask(solution),result:'客户未确认，仅供抽查',
          conversation:tail.map(t=>(t.visitor?'客户　':'客服　')+mask(t.parts.join(' '))).join('\n'),
          images:false,unconfirmed:true,turns:tail.length});
      }
    }
  }
  return results;
}

export function extractCase(messages: Message[]): Candidate | undefined {
  const turns = normalizeTurns(messages);
  for (let i = turns.length - 1; i >= 2; i--) {
    const cand = extractFromWindow(turns, i);
    if (cand) return cand;
  }
}

export interface ReviewedCase {
  id: string; status: 'approved'; issue: string; scope: string; steps: string; evidence: string;
}
export function validCase(x: unknown): x is ReviewedCase {
  if (!x || typeof x !== 'object') return false;
  const r = x as ReviewedCase;
  return r.status === 'approved' && typeof r.id === 'string' && /^[a-f0-9]{16}$/.test(r.id)
    && [r.issue,r.scope,r.steps,r.evidence].every(v=>typeof v==='string' && v.trim().length>=4 &&
      v.length<=400 && !unsafe(v) && !/\[(数字|称呼|机构|图片)\]/.test(v))
    && !evaluateMessageGuard(r.issue+' '+r.steps).shouldHandoff;
}
