import { ReplyOrchestrator } from '../ai/orchestrator.js';
import { InMemorySessionStore } from '../store/memoryStore.js';
import { readFile, readdir } from 'node:fs/promises';
import { loadConfig } from '../config/env.js';
import { loadKnowledgeDirectory } from '../kb/loader.js';
import { KnowledgeBaseRetriever } from '../kb/retriever.js';
import { planWorkflow, workflowHit, workflows } from '../domain/workflows.js';
import { evaluateMessageGuard } from '../ai/guard.js';
import type { Message } from '../learning/cases.js';

const config = loadConfig();
const index = new KnowledgeBaseRetriever((await loadKnowledgeDirectory(config.kb.dir)).filter(d => !d.correction));
// 固定样本走完整编排器，替身模型只记录依据，禁止向真实模型发送数据。
const checks: Record<string,string[]> = {
  '打印机硬件故障':['打印机坏了怎么办'],
  '药师帮订单入库':['药师帮订单怎么一键入库'],
  '部分退费':['收费后只退一部分怎么操作'],
  '处方模板设置':['处方模板在哪里新建'],
  '新到货入库':['药品新到货要从哪里增加库存？'],
  '码上放心绑定核对':['怎么查看码上放心平台是否绑定成功？'],
  '采购入库纠错':['入库把效期输错了，怎么修改？'],
  '已接诊记录删除':['已经接诊的患者如何删除'],
  '诊疗项目打印':['诊疗项目可以和输注处方打印在一个处方单上面吗'],
  '账实不符盘点':['改库存数量那改\n对 库存对不上'],
  '临时盘点':['临时盘点有什么条件？'],
  '全量盘点':['全量盘点表怎么填？'],
  '报损出库':['近效期药品怎么报损'],
  '收费与药房':['我钱退了怎么库存没变','只退了费'],
  '重新收费':['退费后怎么重新收费？'],
  '入库追溯码':['入库怎么补录追溯码'],
  '手机出库追溯码':['追溯码怎么扫','手机出库'],
  '零售扫码':['零售收费扫追溯码提示不存在'],
  '码上放心发货单':['码上放心导入找不到发货单'],
  '处方医嘱打印':['打印处方怎么不显示医嘱'],
  '处方签名打印':['处方打印没有调配人员签名'],
  '收费打印纸张':['收费小票打印纸张怎么设置'],
  '医保对码提醒':['医保对码提示不合规'],
  '医保对码入口':['医保对码的操作流程'],
  'GSP验收':['我在电脑上看不到GSP验收记录','手机端'],
  'Mac登录':['苹果电脑怎么下载客户端'],
  '进价权限':['问诊时怎么隐藏药品进价'],
  '重复入库退货':['老师，药物重复入库怎样删除？'],
  '最小包装数量修改':['最小包装数量填错了怎么修改'],
  '药品类型修改':['像这种药品类型录错了的怎么改呢？'],
  '开处方搜不到药':['您好昨日入库处方找不到药'],
  '码上放心自动上传':['怎么上传追溯码到码上放心'],
  '码上放心一键入库':['码上放心一键入库怎么用'],
  '医疗收费票据打印':['打印医疗收费票据需要什么打印机'],
  '多台电脑同时登录':['同一个账号能同时登录多台电脑吗'],
  '解绑药师帮':['光谱云诊怎么解绑药师帮账号'],
  '数据迁移导入':['老系统的库存数据怎么导进去'],
  '合并患者档案':['同一个患者建了多个档案怎么合并患者'],
  '收费后库存未变化':['完成收费后库存总量没变化是怎么回事'],
  '药房分次发药':['同一个处方支持分次发药吗'],
  '出库先进先出原则':['系统的出库原则是什么'],
  '扫码提示不存在':['扫码提示条形码未绑定商品档案怎么办'],
  '手机端下载安装':['苹果手机怎么下载安装光谱云诊'],
  '补录历史处方':['可以补录以前的处方吗'],
  '零售选择接诊人':['零售收费时怎么选择接诊人'],
  '收费扫码识别药品':['收费时扫条形码识别不出药品'],
  '有库存提示库存不足':['库存里明明有这个药为什么收费提示库存不足'],
  '码上放心对接流程':['怎么对接码上放心'],
  '部分收费后整单议价':['收了部分费用怎么整单议价'],
  '邀请成员管理':['怎么邀请成员加入诊所'],
  '预约挂号设置':['预约挂号怎么设置'],
  '拍单入库教程':['拍照入库怎么操作'],
  '次卡使用指南':['次卡怎么开通使用'],
  '修改零售价':['药品零售价怎么修改'],
  '拆零药品入库':['拆零的药品怎么入库录入'],
  '追溯码一箱一码':['一盒40袋只有一个追溯码怎么确定可用数量'],
  '系统进不去排查':['光谱云诊系统进不去怎么办'],
  '修改登录密码':['忘记密码怎么修改密码'],
  '业绩与收费统计差异':['为什么业绩统计和收费统计金额不一致'],
  '变更诊所更名':['诊所更名可以修改系统名称吗'],
  '执行功能说明':['执行这个作用是什么'],
  'Windows客户端安装':['新电脑怎么下载安装电脑客户端'],
  '不能整单议价':['为什么不能整单议价'],
  '无需录入追溯码':['销售时提示无需录入追溯码怎么回事'],
  '未收费不能改处方':['未收费怎么不能修改处方'],
  '复诊未生成新记录':['为什么复诊没有生成新的接诊记录'],
  '收费挂单操作':['收费时如何挂单'],
  '运维费缴纳入口':['怎么交运维服务费'],
};
const failed:string[]=[];
for (const rule of workflows) {
  let evidence = '';
  let draftChecked=false;
  const bot = new ReplyOrchestrator({config, store:new InMemorySessionStore(), kbRetriever:index,
    replyGenerator:{async verifyReply(input){draftChecked=input.constraints.includes(rule.boundary) && input.sources.length>0;return {ok:true,source:0};},async generateReply(input){evidence=input.knowledgeContext??'';return '模拟回答';}}});
  const turns=checks[rule.id]??[];
  for (const [i,userText] of turns.entries()) {
    const decision=await bot.decide({sessionId:rule.id,uid:'offline',userText});
    if (decision.action!=='reply' || (i<turns.length-1 && decision.source!=='clarify')) break;
    if (rule.id==='打印机硬件故障' && decision.source==='kb_faq_direct' && decision.replyText.includes('厂家')
        && decision.hits[0]?.item.question===rule.title) draftChecked=true;
    if (rule.id==='新到货入库' && decision.source==='kb_faq_direct' && decision.replyText.includes('采购入库')
        && !decision.replyText.includes('盘点') && decision.hits[0]?.item.question===rule.title) draftChecked=true;
    bot.recordExchange(rule.id,userText,decision.replyText);
  }
  const plainTitle = rule.title.replace(/^\[[^\]]+\]\s*/, '');
  if (!(draftChecked && !evidence) && (!evidence.includes(plainTitle) || !evidence.includes(rule.boundary))) failed.push(rule.id);
}
console.log('编排回放通过',workflows.length-failed.length,'未通过',failed);
if(failed.length) process.exitCode=1;

const sessions = new Map<string, Message[]>();
for (const name of (await readdir('sessions_data')).sort()) {
  if (!/^message_\d+\.json$/.test(name)) continue;
  const records: Record<string,Message[]> = JSON.parse((await readFile('sessions_data/'+name,'utf8')).replace(/^\uFEFF/,''));
  for (const [id, rows] of Object.entries(records)) sessions.set(id,rows);
}
if (!sessions.size) throw Error('缺少历史会话');
const counts = new Map(workflows.map(w=>[w.id,0]));
let total=0, matched=0, clarify=0, transfer=0;
for (const rows of sessions.values()) {
  let turn: Message[] = [];
  const flush = () => {
    const batch = turn;
    turn = [];
    if (batch.some(m=>Number(m.mType)!==1)) return;
    const text = batch.map(m=>typeof m.msg==='string'?m.msg.trim():'').filter(s=>s&&!/^[{[]/.test(s)).join('\n');
    if (!text || evaluateMessageGuard(text).shouldHandoff) return;
    total++;
    const plan=planWorkflow(text);
    if (plan.handoff) { transfer++; return; }
    if (!plan.rules.length) return;
    matched++;
    if (plan.question) clarify++;
    for (const rule of plan.rules) counts.set(rule.id,counts.get(rule.id)!+1);
  };
  for (const row of rows.sort((a,b)=>a.time-b.time)) {
    if (Number(row.from)!==1) {flush(); continue;}
    if (turn.length && row.time-turn.at(-1)!.time>config.session.debounceMs) flush();
    turn.push(row);
  }
  flush();
}
const report = workflows.map(w=>({场景:w.id,章节校验:workflowHit(index,w,config.kb.minScore)?'通过':'缺失',文字轮次:counts.get(w.id)}));
console.table(report);
console.log({sessions:sessions.size,total,matched,clarify,transfer});
if (report.some(r=>r.章节校验==='缺失')) process.exitCode=1;
