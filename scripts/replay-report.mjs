import {readFile,writeFile} from 'node:fs/promises';
import {labels} from '../dist/evaluation/replaySet.js';
import {summarize} from '../dist/evaluation/replayMetrics.js';
const run=JSON.parse(await readFile('drafts/replay-run.json','utf8'));
const baseline=await readFile('drafts/replay-baseline.json','utf8').then(JSON.parse).catch(e=>{if(e.code!=='ENOENT')throw e});
const same=baseline && ['digest','kbHash','model','vector'].every(k=>run[k]===baseline[k]);
const before=same?summarize(baseline.results):null;
const after=summarize(run.results);
const pct=(x,n)=>n?(100*x/n).toFixed(1)+'%':'—';
const line=(name,m)=>[name,m.pass+'/'+labels.length,m.answer.pass+'/'+m.answer.total,m.clarify.pass+'/'+m.clarify.total,
  m.handoff.pass+'/'+m.handoff.total,pct(m.handoff.total,labels.length),m.median,m.p95].join(' | ');
const actions={answer:'回答',clarify:'追问',handoff:'转人工',silent:'静默'};
const clean=s=>s.replace(/\|/g,'／').replace(/</g,'＜').replace(/>/g,'＞').replace(/\s+/g,' ').trim();
const md=[
'# 光谱云诊 · 七鱼历史文字回放',
'',
'按 25 个会话、30 个判断点计分。每题要求动作符合预期，回答和追问还需命中关键内容。转人工只评价决策，不验证转接是否送达。此表采用规则判分，不代替客服主管审核。',
'',
'版本 | 通过 | 回答通过/实际回答 | 追问通过/实际追问 | 转接符合预期/转接 | 转接率 | 中位毫秒 | P95 毫秒',
'---|---:|---:|---:|---:|---:|---:|---:',
before?line('修复前',before):'',line('本次',after),'',
'预期回答 '+after.answer.expected+' 题，追问 '+after.clarify.expected+' 题，转人工 '+after.handoff.expected+' 题。耗时从进入决策器至返回结果，含模型冷启动，不含建索引、七鱼轮询、消息等待、截图或实际发送。0 毫秒表示四舍五入后不足 1 毫秒。','',
'## 需要复核的题目','',
...run.results.flatMap((r,i)=>after.scores[i].pass?[]:['- 第 '+(i+1)+' 题，预期'+actions[labels[i][1]]+'，实际'+actions[r.action]+'。'+labels[i][2]]),
'','## 逐条对照','',
'序号 | 客户问题 | 参考要点 | 预期 | 原动作 | 本次动作 | 判分 | 毫秒 | 候选答复或原因',
'---:|---|---|---|---|---|---|---:|---',
...run.results.map((r,i)=>[i+1,(r.second?'（第二轮）':'')+clean(r.question),labels[i][2],actions[labels[i][1]],before?actions[baseline.results[i].action]:'—',actions[r.action],after.scores[i].pass?'通过':'复核',r.ms,clean(r.text)].join(' | ')),
'','## 适用范围','',
'本机模型 '+run.model+'，向量索引'+(run.vector?'开启':'关闭')+'，正式资料 '+run.docs+' 条。评测时排除已审核案例，移除与测试语句相同的关键词 '+run.removed+' 项，规范化标题相同 '+run.results.filter(r=>r.duplicate).length+' 项。未排除历史资料中的近义改写。',
'',
'人工挑选有文字参考的场景，排除含图输入、明显敏感内容及候选案例。每轮使用独立会话，5 个第二轮样例只加入此前真实问答。参考判断来自现有资料及原客服动作，遇到冲突按现行资料判断。初测后针对同批问题改过规则，复测只能作为回归结果，不能外推线上准确率。主要判分依据在回放前固定。初测第 1 题初筛误判通过，补充了盘点误导排除条件，对两版统一重算。',
'','输入摘要 '+run.digest,'','知识库摘要 '+run.kbHash,
];
await writeFile('drafts/七鱼历史回放报告.md',md.join('\n')+'\n');
console.log(md.slice(4,8).join('\n'));
