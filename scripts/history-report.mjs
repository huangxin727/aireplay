import {readFile,writeFile} from 'node:fs/promises';
const read=async name=>JSON.parse(await readFile('drafts/'+name+'.json','utf8'));
const {model,results,pass}=await read('history-labelled');
const {sessions,eligible,counters,checks,failures}=await read('history-routing');
const count=n=>n.toLocaleString('zh-CN');
const buckets=Object.values(counters);
const checked=buckets.reduce((sum,b)=>sum+b.checked,0);
const callsFailed=failures+results.filter(x=>x.failure).length;
const action={answer:'回答',clarify:'追问',handoff:'转人工',silent:'静默'};
const lines=[
 '# 七鱼历史会话离线回放',
 '',
 '本机模型 '+model+'。关闭向量检索，排除学习案例及已纠正问答。未读取客户原图，未向七鱼发送消息。报告只保留业务分类和统计。',
 '',
 '## 已标注的判断点',
 '',
 '按预设动作、必要内容及禁止内容检查，通过 '+pass+' / '+results.length+'。其中第二轮 '+results.filter(r=>r.multi).length+' 个。以下为预设评分要点，未引用客户原话。',
 '',
 '| 评分要点 | 轮次 | 预期 | 实际 | 结果 |','|---|---|---|---|---|',
 ...results.map(r=>'| '+r.topic.replaceAll('|','／')+' | '+(r.multi?'第二轮':'首轮')+' | '+action[r.expected]+' | '+action[r.action]+' | '+(r.pass?'通过':'复核')+' |'),
 '',
 '## 其他历史会话的风险筛查',
 '',
 '去重并排除标注会话后扫描 '+count(sessions)+' 个会话。按同一客户连续消息合并，过滤自动语、敏感标记和不支持的消息后，获得 '+count(eligible)+' 个可筛查的客户轮次，实际回放其中 '+count(checked)+' 个。每个判断点只使用本轮和十分钟内紧邻的上一组问答。历史坐席回复以问号或“吗、呢”结尾时模拟追问状态，排除“可以呢”等明确肯定语。',
 '',
 '| 场景 | 命中 | 回放 | 回答 | 追问 | 转人工 | 静默 | 待查 |','|---|---:|---:|---:|---:|---:|---:|---:|',
 ...Object.entries(counters).map(([name,b])=>'| '+[name,b.total,b.checked,...['直接回答','追问','转人工','静默'].map(a=>b.actions[a]??0),b.flags].join(' | ')+' |'),
 '',
 '缺图检查是否追问或转人工。新到货及明确硬件损坏检查回答是否提到采购入库或厂家。上轮有图、本轮只说“这个”等指代词时，直接回答列入待查。疑似换业务按关键词筛选前后话题不同的追问，最多回放 150 轮，回答仅命中上一话题时列入待查。',
 '',
 '自动标记待查 '+checks.length+' 轮，识别到的模型调用失败 '+callsFailed+' 次。未标记不代表答案正确。历史导出只有图片链接，无法用本次结果衡量截图定位准确率或线上解决率。',
 ...checks.map(c=>'- '+c.group+'，上轮'+(c.previous??'未知')+'，本轮'+(c.current??'未知')+'，回答主题'+(c.reply??'待核对')),
 '',
 '## 复测',
 '',
 '在项目目录运行 `npm run history:replay`。依赖本机 Ollama 服务及已配置的模型。报告由每次完整运行重新生成。'
];
await writeFile('drafts/七鱼历史会话回放.md',lines.join('\n')+'\n');
console.log({pass,checked,callsFailed,flagged:checks.length});
if(callsFailed||pass!==results.length||checks.length)process.exitCode=1;
