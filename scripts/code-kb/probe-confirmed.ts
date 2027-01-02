import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadKnowledgeDirectory } from '../../src/kb/loader.js';
import { KnowledgeBaseRetriever } from '../../src/kb/retriever.js';
import { codeFactToKnowledgeItem } from '../../src/kb/codeFacts.js';
import { confirmedFive } from './confirmed-five.js';

const probes=`02 总库存还有很多但是可售数量少了，锁定在哪里查
14 有过拆零记录，修改最小包装数量被限制了
27 实物清点只有九个，账面库存十个，盘点填差额吗
32 药快到期提前几个月预警哪里设置
37 科室要内部领用物资怎么出库
38 有个药入库时忘了填有效期，现在在哪里补
45 中药柜号在盘点的时候能显示吗
62 月底库存数量和金额从什么报表导出来
64 如需采集追溯码，请指定批次盘点
73 追溯码采集数量与报损数量不一致，请核对
11 采购入库时盒和支选反了现在能修改吗
19:repeat 提示该采购单已入库完成不可重复入库怎么查
20:quantity 这张发货单导入数量和实际到货数量不符怎么办
28 我们的出库自验证率不到百分百在哪里看未上传明细
30 对接码上放心后云诊采购入库还要两边都录吗
78:inactive 码上放心显示追溯码未激活
78:cancelled 码上放心提示追溯码已注销找谁
78:format 追溯码上传未通过码制校验怎么办
78:repeated 码上放心报同一单据内追溯码重复
78:sold 码上放心上传失败提示追溯码已销售
78:package 提示同时上传上下级包装码怎么弄
78:flow 码上放心一直说流向重复
78:bill 码上放心单据编号或内容重复要重传吗
79 码上放心上传限流提示暂未获取最终处理结果
19 拍单已经入库，为什么导入订单里还是待入库
20 发货单已导入暂未提交无法勾选，去录入是什么意思
26 药师帮订单怎么没自动带出来批号和生产日期
29 用手机给纸质进货单拍照怎么入库
33 电脑端能把上个月的码上放心发货单一起导进来吗
59 手动入库商品没有找到能当场新增吗
66 一张入库单同一种药分两行还有赠品怎么填价格
67 手机怎么从码上放心批量导入发货单
69 医疗器械必须拍单吗，手动新增在哪建档
71 药师帮导入订单还缺追溯码，怎么从码上放心补
07 拆零卖药上一盒不够要拆第二盒，追溯码数量怎么分配
08 已收费也采了码，怎么核对销售是否上传到码上放心
13 药品追溯码前七位相同需要每盒都在档案里录吗
24 手机零售用追溯码选了药，还要重新扫一遍吗
34 手机采集了追溯码后点确定没反应
41 采集追溯码时显示未对码是不是没采成功
49 原单已经退费退药，码的可用量会恢复吗
60 单盒为什么扫成中包装了，是入库单位不对吗
72 医疗器械档案里的追溯码标识码输入几位
04 零售已经挂单了要加药，原单在哪里调出来
05 已发药，请先退药后再进行退费
06 原来想给病人便宜点改了实收，显示欠费，怎么重新议价
09 0元项目退费后那一行怎么还在
23 手机上现金收费实收输完又变成零
36 手机待收单比处方多了一行重复的药怎么删
39 手机上快速收费能新增诊疗项目吗
42 零售收费的时候如何看到进货价
63 零售扫码收费可以手动选近效期批次么
70 收费单有代煎中药又多了一条加工费，是重复的吗
05:sync 退费的时候同时退药在哪打开
40 退费以后医保进销存商品销售退货上传失败
48 码上放心发货单的供应商和实际送货单位不一致
50 用平板入库还用去电脑上再录一遍吗
68 码上放心入驻审核没有通过能帮忙看吗
07:pending 客户已经付了钱还没发药，漏扫的追溯码怎么采
07:sold 药已经发给患者了，忘扫追溯码如何补采
37:dispense 开完处方收费了，怎么查到底有没有发药
05:return 患者只退一部分药，药房在哪里选退药数量
10 药退了还没退费，又不想退了能再发吗
61 开处方签字人和药房调配审核人员分别在哪设置
65 手机 App 里从哪里进入药房页面
75 采购入库只想退一种药怎么按单项退货
76 收费方式能不能新增抖音这样的自定义项
77 自费的一笔费用能用两种方式付款吗
74 发药单明细和发药单不匹配`.split('\n');
const dir=path.resolve('knowledge');
const cwd=process.cwd();
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'five-kb-'));
const items=await (async()=>{
  try { process.chdir(tmp); return await loadKnowledgeDirectory(dir) }
  finally { process.chdir(cwd); fs.rmSync(tmp,{recursive:true,force:true}); }
})();
const extra=confirmedFive.map(x=>codeFactToKnowledgeItem(x.record));
const ids=new Set(extra.map(x=>x.id));
const baseline=items.filter(x=>!ids.has(x.id));
const installed=items.length-baseline.length;
const docs=process.argv.includes('--preview')?[...baseline,...extra]:items;
const retriever=new KnowledgeBaseRetriever(docs);
let first=0,top3=0,top5=0;
const tested=new Set<string>();
for(const line of probes){
  const suffix=line.slice(0,line.indexOf(' '));
  const q=line.slice(suffix.length+1);
  const id='code:confirmed:r'+suffix;
  if(!ids.has(id)||tested.has(id))throw Error(id);
  tested.add(id);
  const hits=retriever.search(q,5);
  if(process.argv.includes('--detail')&&!hits.slice(0,3).some(h=>h.item.id===id)){
    const all=retriever.search(q,100);
    console.log('ranking',suffix,all.slice(0,5).map(h=>h.score),all.find(h=>h.item.id===id)?.score);
  }
  const rank=hits.findIndex(h=>h.item.id===id)+1;
  if(rank===1)first++;
  if(rank && rank<=3)top3++;
  if(rank)top5++;
  if(rank!==1)console.log(suffix,rank||'>5',hits[0]?.item.question?.slice(0,32)||hits[0]?.item.id);
}
console.log({baseline:baseline.length,installed,total:docs.length,probes:tested.size,first,top3,top5});
if(tested.size!==ids.size||top3<tested.size)process.exitCode=1;
