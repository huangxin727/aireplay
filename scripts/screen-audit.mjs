// 合成页面只验证界面词识别和分流。不会写入坐席的审核记录。
import {chromium} from 'playwright';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {guide,locate,pilotTask} from '../dist/kb/screenGuide.js';
import {readMarks} from '../dist/kb/manualOcr.js';
import {manualChapters} from '../dist/kb/manual.js';
import {loadKnowledgeDirectory} from '../dist/kb/loader.js';
import {loadConfig} from '../dist/config/env.js';
const sections=manualChapters(await loadKnowledgeDirectory(loadConfig().kb.dir));
const {rows,version}=JSON.parse(await readFile('drafts/manual-index.json','utf8'));
const screens=rows.map(row=>{
 const s=sections.find(c=>c.id===row.section);
 const offset=s.steps.slice(0,row.step).flatMap(t=>t.images).length+row.image;
 return {...row,title:s.title,text:s.steps[row.step].text,task:pilotTask(s.title,offset),
  review:{status:'approved',updated:1,controls:row.marks.map(m=>m.label)}};
});
const pilot=screens.filter(s=>s.task);
const originals=pilot.map(s=>{
 const best=locate(screens,s.marks);
 return {id:s.id,task:s.task,result:!best?'不确定':best.screen.id===s.id&&!best.tie?'一致':'需复查'};
});
const clarified=pilot.filter((s,i)=>originals[i].result==='不确定').map(s=>{
 const r=guide(screens,[s.marks],'我想做'+s.title.split('（')[0]);
 const pass=r.kind==='候选参考'&&r.ref?.id===s.section&&r.ref.step===s.step&&r.ref.image===s.image;
 return {task:s.task,title:s.title,pass};
});
console.log('补充目标后',clarified);
const templates=[
 [25,0,'药师帮 绑定药师帮 立即绑定','如何绑定药师帮订单'],
 [25,0,'采购商品 订单日期 订单状态 暂不入库 供应商','药师帮订单如何同步'],
 [25,2,'订单商品 药师帮订单 采购入库 匹配关系 药品框','商品未匹配怎么办'],
 [24,0,'诊所设置 码上放心设置 绑定诊所','码上放心怎么设置'],
 [24,2,'发货单导入 关联库存信息 未匹配 采购入库','发货单未匹配怎么办'],
 [26,1,'新建盘点单 账面数量 实际数量','临时盘点填什么'],
 [27,2,'全量盘点 下载模板 按批次','全量盘点如何下载模板'],
 [27,3,'全量盘点 下载模板 实际数量 完成盘点','全量盘点填完了怎么核对'],
 [57,1,'打印设置 默认打印机 收费单 选择尺寸','收费单纸张怎么设置'],
 [58,0,'退费退药权限设置 收费设置 退药 退费','退费设置'],
 [58,2,'发药数量 退药数量 退药','如何退药'],
 [27,1,'创建全量盘点 全量盘点 库存信息','盘点范围怎么选']
];
const cases=[];
for(const t of templates)for(const size of [23,30])cases.push({group:'明确',labels:t[2],text:t[3],section:t[0],step:t[1],size});
for(const labels of ['库存信息 采购入库','订单号 商品名称','未匹配','供应商 批号','采购入库单 保存草稿','门诊收费 收费详情']){
 for(const size of [22,28])cases.push({group:'相似',labels,text:'下一步怎么操作',size});
}
for(const t of templates.slice(0,8)){
 cases.push({group:'冲突',labels:t[2],text:t[0]===25?'码上放心如何入库':'药师帮订单怎么入库',size:26});
 cases.push({group:'不足',labels:'当前页面 确定 返回',text:t[3],size:18+cases.length%7});
 cases.push({group:'人工',labels:t[2],text:['转人工','已经扣款了吗 已扣款','医保是否提交','系统异常','支付失败','交易状态','接口超时','帮我代办'][templates.indexOf(t)],size:24});
}
const dir=await mkdtemp(join(tmpdir(),'screen-audit-'));
const browser=await chromium.launch({channel:'msedge',headless:true});
const files=[];
try{
 const p=await browser.newPage({viewport:{width:900,height:480}});
 for(const [i,c] of cases.entries()){
  const parts=c.labels.split(' ');
  const html='<style>body{font:'+c.size+'px Microsoft YaHei;background:#eef4f8;margin:0}header{background:#155654;color:white;padding:22px}div{display:inline-block;background:white;padding:14px;margin:20px}</style><header>光谱云诊　'+parts.shift()+'</header>'+parts.map(t=>'<div>'+t+'</div>').join('');
  await p.setContent(html);
  const file=join(dir,i+'.png');files.push(file);
  await p.screenshot({path:file});
 }
 const observations=await readMarks(files);
 const tests=cases.map((c,i)=>{
   const r=guide(screens,[observations[i]],c.text);
   const pass=c.group==='明确'?r.ref?.id===c.section&&r.ref?.step===c.step:
      c.group==='人工'?r.kind==='人工核实':r.kind==='需确认';
   return {...c,pass,kind:r.kind,ref:r.ref,evidence:r.evidence};
 });
 const count=Object.fromEntries([...new Set(tests.map(t=>t.group))].map(group=>{
  const batch=tests.filter(t=>t.group===group);
  return [group,[batch.filter(t=>t.pass).length,batch.length]];
 }));
 console.log(count);
 if(tests.some(t=>!t.pass)||clarified.some(t=>!t.pass)||originals.some(t=>t.result==='需复查'))process.exitCode=1;
 await writeFile('drafts/screen-audit.json',JSON.stringify({version,synthetic:true,count,originals,clarified,tests},null,2));
}finally{await browser.close();await rm(dir,{recursive:true,force:true})}
