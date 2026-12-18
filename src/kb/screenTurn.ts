import {guide,type Screen} from './screenGuide.js';
import type {Mark} from './manualOcr.js';
import {confirmedStockQuestion,stockReply,printerFault,printerFaultReply} from '../domain/workflows.js';

export const lifetime=10*60_000;
export type ScreenContext={at:number;marks:Mark[];source?:string;goal?:string;step?:string};
const tips:Record<string,string>={
 '填写采购信息':'请先确认药品已建档，再到采购入库单核对进价、批号和效期。',
 '平台绑定':'请打开【管理】里的【诊所设置】，查看码上放心的绑定指引。',
 '打开导入入口':'绑定码上放心后，请点击【发货单导入】，查看可选的采购记录。',
 '选择发货单':'请先按采购日期筛选，看看列表里有没有对应供应商的发货单。',
 '绑定药师帮':'请在采购页面点击【立即绑定】，按页面提示自行绑定药师帮账号。请勿把密码发给客服。',
 '查看采购订单':'请先确认已绑定药师帮账号，稍等片刻后查看采购订单列表。',
 '选择订单入库':'请先在订单列表核对需要入库的订单，确认对应行是否有【入库】按钮。',
 '核对商品匹配':'如果订单里有未匹配的商品，请点击对应的药品框，搜索并核对库存资料。',
 '填写实际数量':'请先确认该药品有采购入库记录，再把实盘数量填入【实际数量】。',
 '选择盘点范围':'请先勾选这次要盘点的范围，核对是否包含需要盘点的药品。',
 '下载模板':'请点击【下载模板】，按药品或按批次选择需要的盘点表。',
 '填写盘点表':'请在盘点表中分别填写实际包装数量和实际拆零数量。两列都留空的项目不会导入。',
 '复核盘点数据':'请先检查实际包装数量和实际拆零数量是否都留空了，这样的项目不会导入。',
 '选择打印资料':'完成收费后，请点击【打印】，选择需要打印的资料。',
 '设置打印机和尺寸':'请点击【设置】，核对打印机和纸张规格是否与实际使用的一致。'
};
const vague=/^(?:然后呢|这里|这个|下一步|怎么弄|怎么办|接下来|现在呢|点哪里|这一步|怎么操作|接下来怎么做|这里怎么弄)?[呢啊？?。]*$/;
export function screenTurn(screens:Screen[],images:Mark[][],input:string,prior?:ScreenContext,now=Date.now()){
 const text=input.trim();
 const last=prior&&now-prior.at<lifetime?prior:undefined;
 const observations=images.length?images:last?[last.marks]:[];
 const raw=guide(screens,observations,text);
 const plain=(kind:string,message:string,draft?:string)=>({result:{kind,message,draft,evidence:raw.evidence},context:undefined});
 if(raw.kind==='人工核实')return {result:raw,context:undefined};
 if(/医保|退费|退药|退款|重新收费|扣款|交易结果|代办|权限|到账|是否成功|成功了吗|成功了没|生效了吗|入库了吗/.test(text))
   return plain('人工核实','需要人工核实实际状态，不能依据截图判断结果。');
 if(printerFault(text)||(!images.length&&last?.goal?.includes('打印')&&/^(无法开机|开不了机|不通电)$/.test(text)))
   return plain('坐席参考','明确硬件故障，建议联系厂家。',printerFaultReply);
 if(!observations.length)return plain('需确认','上轮截图已失效，请重新选择截图。');

 const reuse=last?.goal&&vague.test(text);
 if(!images.length&&!reuse&&!/入库|库存|到货|进货|盘点|采购|发货单|药师帮|码上放心|商品|订单|匹配|药品|追溯码|批号|供应商|绑定|实际数量|包装|拆零|模板|打印|纸张|设置/.test(text))
   return plain('需确认','请补充当前要办理的业务，或重新发送对应页面的脱敏截图。');
 const r=reuse?guide(screens,observations,last.goal+'，下一步怎么操作？'):raw;
 const ref='ref' in r?r.ref:undefined;
 const source=ref&&screens.find(s=>s.section===ref.id&&s.step===ref.step&&s.image===ref.image);
 const title=source?.title.split('（')[0];
 if(reuse&&title&&last.goal!==title)return plain('需确认','新截图与上轮业务不同，请重新确认操作目标。');
 const related=last?.goal&&last.goal===title;
 const changed=images.length&&last?.goal&&!related;
 const step=source?.task;
 if(source&&/退费|退药/.test(source.title))return plain('人工核实','请人工核实退费、退药及实际收费状态。');
 if(source&&(/打印/.test(text)&&!title?.includes('打印')||/盘点/.test(text)&&!title?.includes('盘点')||
   /入库|新到货|补货/.test(text)&&!title?.includes('入库')||/全量盘点/.test(text)&&title==='临时盘点'||/临时盘点/.test(text)&&title==='全量盘点'))
   return plain('需确认','目标与截图不一致，请确认当前业务并补充对应截图。');
 if(!images.length&&last?.source&&last.source!==source?.id&&!('basis' in r))
   return plain('需确认','上轮定位已变化，请重新选择对应截图。');
 const menu='options' in r&&Array.isArray(r.options)?r.options:undefined;
 const goal=step&&(r.kind!=='需确认'||related)?title:undefined;
 const context:ScreenContext|undefined=(source||menu)&&r.kind!=='人工核实'
   ?{at:now,marks:observations.at(-1)!,goal,source:source?.id,step}:undefined;
 let draft:string|undefined;
 if(menu&&confirmedStockQuestion(text)){
   if(!menu.some(o=>o.label==='手动入库'))return plain('需确认','新到货需要采购入库，请补充采购入库页面截图。',stockReply);
   draft=stockReply+'您准备用哪种方式入库？';
 }
 else if(menu)draft=r.message;
 else if(r.kind==='坐席参考'&&step&&(reuse||/怎么|如何|哪里|哪个|什么|下一步|哪儿|点哪|未匹配|选哪|填哪/.test(text))&&!/失败|异常|没反应|报错|无法|不能|不对|损坏|了吗|成功|已经|完成了/.test(text))draft=tips[step];
 const previous=related?last?.step:undefined;
 const transition=changed?'新图未沿用上轮目标':previous&&previous!==step?'上轮候选「'+previous+'」 → 本轮「'+step+'」':
   !images.length?'沿用上轮截图':related?'同一业务，已按新图重新定位':undefined;
 const message=r.kind==='坐席参考'?(draft?'请先对照原图核实当前步骤。':'请先核实客户问题和当前步骤，暂不生成操作草稿。'):r.message;
 return {result:{...r,message,transition,draft},context};
}
