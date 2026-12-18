import {anchors} from './screenAnchors.js';
import type {Mark,RecordImage} from './manualOcr.js';
import {evaluateMessageGuard} from '../ai/guard.js';

export type Review={status:'approved'|'disabled'|'pending';controls:string[];updated:number};
export type Screen=RecordImage&{title:string;module:string;text:string;review?:Review;task?:string};
const tasks:Record<string,string[]>={
 '手动入库':['采购入库入口','填写采购信息'],
 '码上放心一键入库':['平台绑定','追溯码入库','打开导入入口','选择发货单','确认匹配','关联库存信息'],
 '药师帮订单一键入库':['绑定药师帮','查看采购订单','药师帮订单入口','选择订单入库','核对商品匹配'],
 '临时盘点':['进入盘点','填写实际数量'],
 '全量盘点':['进入盘点','选择盘点范围','下载模板','填写盘点表','复核盘点数据'],
 '如何打印收费单等资料':['选择打印资料','设置打印机和尺寸'],
 '如何退费退药/重新收费':['核对退费设置','退费项目','退药项目','返回收费页','重新收费']
};
export function pilotTask(title:string,picture:number){
 return tasks[title.split('（')[0]]?.[picture];
}
const common=new Set('弹窗布局 侧栏布局 库存信息 采购入库 采购入库单 新增采购入库单 挂号预约 码上放心 药师帮 供应商 设置 发药 退药 退费 门诊收费 零售收费 商品名称 批号 进价 收费详情 收费单 订单号 保存草稿'.split(' '));
const markers=(s:Screen)=>s.review?.controls??s.marks.map(m=>m.label);
export function validControls(v:unknown):v is string[]{
 return Array.isArray(v)&&v.length<=anchors.length&&new Set(v).size===v.length&&v.every(t=>anchors.includes(t));
}
const entries=[
 {menu:'purchase',label:'手动入库',task:'采购入库入口',intent:/手动入库|手工入库/},
 {menu:'purchase',label:'码上放心',task:'追溯码入库',intent:/码上放心/},
 {menu:'purchase',label:'药师帮订单',task:'药师帮订单入口',intent:/药师帮/},
 {menu:'stocktake',label:'临时盘点',task:'进入盘点',intent:/临时盘点/},
 {menu:'stocktake',label:'全量盘点',task:'进入盘点',intent:/全量盘点/}
];
function sharedMenu(labels:Set<string>){
 const has=(label:string)=>labels.has(label);
 if(['新增采购入库单','采购入库单','未匹配','订单商品','匹配关系','订单日期','订单状态','药品框','实际数量','新建盘点单','下载模板'].some(has))return;
 if(has('新增盘点')&&(has('盈亏金额')||has('库存信息')))return 'stocktake';
 if(has('药师帮订单')&&has('采购入库')&&(has('库存信息')||has('供应商')))return 'purchase';
}
export function locate(screens:Screen[],marks:Mark[]){
 const target=new Set(marks.map(m=>m.label));
 if(sharedMenu(target))return;
 const results=screens.filter(s=>s.review?.status!=='disabled').map(screen=>{
   const overlap=markers(screen).filter(t=>target.has(t));
   const strong=overlap.filter(t=>!common.has(t));
   // 候选有更多专属控件却未出现在输入中时，降低该候选的优先级。
   const missing=markers(screen).filter(t=>!common.has(t)&&!target.has(t));
   const panel=markers(screen).find(t=>t.endsWith('布局'));
   const layout=panel?(target.has(panel)?2:-1):0;
   const score=layout+strong.length*4+Math.min(3,overlap.length-strong.length)-Math.min(4,missing.length);
   return {screen,overlap,score,strong};
 }).filter(x=>x.strong.length&&x.overlap.length>=2).sort((a,b)=>b.score-a.score);
 const best=results[0];
 if(!best)return;
 const second=results.find(r=>r.screen.section!==best.screen.section||r.screen.step!==best.screen.step);
 if(second&&best.score-second.score<2)return;
 const tie=results.some(r=>r!==best&&r.score===best.score);
 return {screen:best.screen,overlap:best.overlap,tie};
}

export function guide(screens:Screen[],observations:Mark[][],question:string){
 const matches=observations.map(m=>locate(screens,m));
 const current=matches.at(-1);
 const evidence=observations.map(m=>m.map(x=>x.label));
 const ask=(message:string)=>({kind:'需确认',message,evidence});
 if(evaluateMessageGuard(question).shouldHandoff||/医保|交易状态|支付失败|已扣款|退回了吗|代办|接口超时|白屏|系统异常/.test(question))
   return {kind:'人工核实',message:'需核实实际业务状态或错误信息，截图不能证明后台结果。',evidence};
 const menu=sharedMenu(new Set(evidence.at(-1)));
 if(menu){
   if(observations.length!==1)return ask('请确认以哪张截图为准。');
   if(/手机|安卓|苹果|iPhone|移动端/i.test(question))return ask('手册示例为电脑界面，请确认当前终端及菜单名称。');
   const goals=entries.filter(e=>e.intent.test(question));
   const options=entries.filter(e=>e.menu===menu).flatMap(e=>{
     const available=screens.filter(s=>s.title.startsWith(e.label)&&s.task===e.task&&s.review?.status!=='disabled');
     return available.length===1?[{entry:e,screen:available[0]}]:[];
   });
   const chosen=options.find(o=>o.entry===goals[0]);
   const conflict=/不|别|没|无需|取消|排除|禁止|无法|失败|异常|拍单|表格|Excel|打印|退费|退药|出库|收费|发药/i.test(question)||
     (menu==='purchase'?/盘点/.test(question):/入库|新到货|补货/.test(question));
   if(chosen&&goals.length===1&&!conflict){
     const s=chosen.screen;
     return {kind:'候选参考',basis:'客户目标',evidence,title:s.title.split('（')[0],task:s.task,
       ref:{id:s.section,step:s.step,image:s.image},message:'根据您描述的操作目标找到手册入口。截图无法证明已点击该入口或操作成功。'};
   }
   return {...ask(menu==='purchase'?'多个入库方式共用这个菜单，请确认您想用哪种方式入库？':'请确认您想做临时盘点还是全量盘点？'),
     options:options.map(({entry})=>({label:entry.label,question:'我要做'+entry.label}))};
 }
 if(!current&&evidence.at(-1)?.includes('药师帮订单')&&evidence.at(-1)?.includes('手动入库'))
   return ask('同一画面里有多个入库入口，您点的是药师帮订单、手动入库，还是拍单或表格导入？');
 if(!current)return ask('未能区分具体步骤。请告诉我当前页面标题、弹窗提示和想完成的操作。');
 const {screen:s,overlap,tie}=current;
 const name=s.title.split('（')[0];
 if(matches.some(m=>!m||m.screen.section!==s.section))
   return ask('两张截图未能确认在同一流程内，请说明以哪一张为准。');
 if(/手机|安卓|苹果|iPhone|移动端/i.test(question)&&s.task)return ask('手册示例为电脑界面，请确认当前终端及菜单名称。');
 if((/药师帮/.test(question)&&!name.includes('药师帮'))||
    (/码上放心/.test(question)&&!name.includes('码上放心'))||
    (/盘点/.test(question)&&/入库/.test(name))||(/新到货|补货/.test(question)&&/盘点/.test(name))||
    (/退费|退药/.test(question)&&!/退费/.test(name))||
    (/出库|发药|收费/.test(question)&&/入库/.test(name))||
    (/入库/.test(question)&&/收费|打印/.test(name)))
    return ask('文字与截图可能对应不同的操作，请确认当前页面和业务目标。');
 const ref={id:s.section,step:s.step,image:tie?undefined:s.image};
 const result={ref,evidence,overlap,title:name,task:tie?undefined:s.task,
   previous:matches.length>1?matches[0]?.screen.task:undefined};
 if(!question.trim()||/^(?:这个|这里|这一步|这个页面)?(?:怎么弄|怎么操作|怎么办|咋办)?[呢啊？?]*$/.test(question.trim()))
   return {...result,kind:'需确认',message:'您在这个页面想完成哪一步？有具体提示文字吗？'};
 if(/退费|退药/.test(name))return {...result,kind:'人工核实',message:'请核实收费、退药及权限状态，不依据截图执行交易。'};
 if(tie||s.review?.status!=='approved'||!s.task||overlap.filter(t=>!common.has(t)).length<2)
   return {...result,kind:'候选参考',message:'仅供坐席对照。需在试点范围内核准原图、命中至少两个专属控件并排除并列候选。'};
 return {...result,kind:'坐席参考',message:s.text};
}
