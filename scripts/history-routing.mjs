import {readFile,readdir,writeFile,mkdir} from 'node:fs/promises';
import {decisions} from '../dist/evaluation/historyTurns.js';
import {hash} from '../dist/evaluation/replayData.js';
import {labels} from '../dist/evaluation/replaySet.js';
import {loadConfig} from '../dist/config/env.js';
import {ReplyOrchestrator} from '../dist/ai/orchestrator.js';
import {InMemorySessionStore} from '../dist/store/memoryStore.js';
import {loadKnowledgeDirectory} from '../dist/kb/loader.js';
import {KnowledgeBaseRetriever} from '../dist/kb/retriever.js';
import {initializePlaybooks} from '../dist/domain/sopPlaybooks.js';
import {confirmedStockQuestion,printerFault} from '../dist/domain/workflows.js';

import {AiReplyGenerator} from '../dist/ai/llm.js';
const config=loadConfig();
config.ai.mode='llm';
const generator=new AiReplyGenerator({...config.ai,baseUrl:'http://127.0.0.1:11434/v1',apiKey:'ollama'});
let failures=0;
await initializePlaybooks(config.kb.dir);
const docs=(await loadKnowledgeDirectory(config.kb.dir)).filter(x=>!x.reviewedCase&&!x.correction);
const kbRetriever=new KnowledgeBaseRetriever(docs);
const counters={},seen=new Set(labels.map(([key])=>key.split('.')[0]));
let sessions=0,eligible=0;
const topics=[['打印',/打印|纸张/],['采购',/入库|新到货|药师帮/],['盘点',/盘点/],['收费',/退费|收费/],['接诊',/接诊|病历/]];
const topic=text=>topics.find(([,re])=>re.test(text))?.[0];
const checks=[];
for(const file of (await readdir('sessions_data')).sort()){
 if(!/^message_\d+\.json$/.test(file))continue;
 const records=JSON.parse((await readFile('sessions_data/'+file,'utf8')).replace(/^\uFEFF/,''));
 for(const [id,rows] of Object.entries(records)){
  const key=hash(id).slice(0,10);
  if(seen.has(key))continue;
  seen.add(key);sessions++;
  for(const {current:t,previous,prior} of decisions(rows)){
   eligible++;
   const q=t.text,prev=previous?.text??'';
   const ask=!!prior&&/[吗呢？?]$/.test(prior);
   const pending=ask&&!/^(可以|好的|是的|行的|对的|没问题)呢$/.test(prior);
   const group=t.images?(pending?'追问后仍缺图':q?'图文缺图':'只有图片'):
     printerFault(q)?'打印机损坏':confirmedStockQuestion(q)?'新到货':
     ask&&topic(prev)&&topic(q)&&topic(prev)!==topic(q)?'疑似换业务':
     previous?.images&&/^(这个|这里|怎么弄|怎么办|然后呢|这个呢|就是这个|下一步)[啊呢。？?]*$/.test(q)?'上轮有图本轮指代':undefined;
   if(!group)continue;
   const stats=counters[group]??={total:0,checked:0,actions:{},flags:0};
   stats.total++;
   if(group==='疑似换业务'&&stats.checked>=150)continue;
   const store=new InMemorySessionStore();
   const bot=new ReplyOrchestrator({config,store,kbRetriever,replyGenerator:generator});
   if(previous){
    bot.recordExchange(key,prev,prior,undefined,previous.images>0);
    if(pending)store.incrementClarificationCount(key);
   }
   const d=await bot.decide({sessionId:key,uid:'offline',userText:q,expectedImages:t.images});
   if(d.action==='handoff'&&/超时|异常，直接转接|模型复核失败/.test(d.reason))failures++;
   const action=d.action==='reply'?(d.source==='clarify'?'追问':'直接回答'):d.action==='handoff'?'转人工':'静默';
   stats.checked++;stats.actions[action]=(stats.actions[action]??0)+1;
   const text=d.replyText??'';
   const flag=t.images?!['转人工','追问'].includes(action):
    action==='直接回答'&&(group==='新到货'?!/采购入库/.test(text):
      group==='打印机损坏'?!/厂家/.test(text):group==='上轮有图本轮指代'||topic(text)===topic(prev)&&!topics.some(([name,re])=>name===topic(q)&&re.test(text)));
   if(process.argv.includes('--diagnose')&&(group==='疑似换业务'&&action==='直接回答'||group==='上轮有图本轮指代')){
    const words=/采购|打印机?|设置|小票|纸张|收费|门诊|药品|库存|入库|退费|接诊|零售|处方|上传|同步|发药|盘点|扫码|发票|退药|会员|报错|单据|项目|退货|病历|药师帮|挂号|收款|追溯码|看不到|找不到|诊疗|退回|下一步|就是这个|这个|这里|怎么办|怎么弄|然后呢|截图|图片|删除|修改|电脑|手机|页面|有线|无线/g;
    console.log(group,action,ask,[prev,prior,q,text].map(t=>t?.match(words)?.slice(0,10).join('/')??'-').join(' | '));
   }
   if(flag){
    stats.flags++;
    checks.push({group,action,closing:/还有什么问题/.test(prior),previous:topic(prev),current:topic(q),reply:topic(text)});
   }
  }
 }
}
await mkdir('drafts',{recursive:true});
const summary={sessions,eligible,counters,checks,failures};
await writeFile('drafts/history-routing.json',JSON.stringify(summary,null,2));
console.log({sessions,eligible,failures},JSON.stringify(counters),checks.slice(0,3));
