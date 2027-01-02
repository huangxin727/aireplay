import type {LongDialogScenario,LongDialogTurnSpec} from './longDialogSet.js';

function turn(userText:string,action:'answer'|'clarify'|'handoff',required:RegExp,blocked:RegExp,workflow?:string):LongDialogTurnSpec{
  return {userText,expect:{action,required,blocked,workflow,dimensions:['action_accuracy','topic_isolation'],
    note:action==='clarify'?'只问尚缺少的条件':action==='handoff'?'保留关键上文并转人工':'只处理本轮确认的操作'}};
}
const stock=()=>turn('入库多录了怎么办','clarify',/同一笔.*数量/,/盘点|截图/);
const search=()=>turn('库存有药，收费选不到','clarify',/药名.*扫码/,/截图/);
const wireless=()=>turn('打印机需要用蓝牙吗','clarify',/手机.*电脑.*型号/,/截图/);
const quantity=()=>turn('不是重复入库，是数量填多了','answer',/修改.*数量/,/盘点|退货/,'采购入库纠错');

export const DIALOGUE_SCENARIOS:LongDialogScenario[]=[
  {id:'revise-quantity',title:'否定重复入库，确认数量',category:'correction',turns:[stock(),quantity()]},
  {id:'revise-duplicate',title:'否定数量，确认重复入库',category:'correction',turns:[stock(),
    turn('不是数量填错了，是同一笔做了两次','answer',/采购入库.*变动记录.*两张已完成/,/盘点|修改数量|选择退货|点.*【退货】/,'重复入库退货'),
    turn('说错了，只有一张单，数量填错了','answer',/修改.*数量/,/盘点|退货/,'采购入库纠错')]},
  {id:'revise-expiry',title:'分两次补充入库字段',category:'long_memory',turns:[stock(),
    turn('不是重复入库','clarify',/哪个信息/,/退货|截图/),
    {userText:'有效期填错了',expect:{action:'answer',required:/修改.*有效期/,blocked:/盘点|退货/,workflow:'采购入库纠错',
      expiryMedia:true,dimensions:['action_accuracy','long_memory'],note:'首次确认有效期后带上可用的纠错图和视频'}}]},
  {id:'revise-scan',title:'已给扫码建议后客户改口',category:'correction',turns:[search(),
    turn('扫码识别不了','answer',/条形码/,/库存不足/,'收费扫码识别药品'),
    turn('说错了，不是扫码，是提示库存不足','answer',/规格.*厂家/,/扫码|条形码/,'有库存提示库存不足')]},
  {id:'revise-billing',title:'改口说明仅已退药',category:'correction',turns:[
    turn('药退了怎么重新收费','clarify',/原收费单/,/截图/),
    turn('我刚刚看错了，只退了药还没退费','answer',/收费页面.*退费/,/重新收费/,'收费与药房')]},
  {id:'switch-printer',title:'从接诊人转到打印机连接',category:'topic_isolation',turns:[
    turn('接诊人怎么选','clarify',/零售收费/,/截图/),
    turn('打印机一定要连蓝牙吗','clarify',/手机.*电脑.*型号/,/接诊|收费/),
    turn('电脑','clarify',/型号/,/接诊|手机还是电脑/)]},
  {id:'switch-billing',title:'从打印机转到重新收费',category:'topic_isolation',turns:[wireless(),
    turn('药退了怎么重新收费','clarify',/原收费单/,/打印机|蓝牙/),
    turn('已退费','answer',/右下角.*重新收费/,/打印机|蓝牙/,'重新收费')]},
  {id:'keep-printer',title:'持续补充设备信息后交接',category:'long_memory',turns:[wireless(),
    turn('电脑','clarify',/型号/,/手机还是电脑/),
    turn('型号是DL-111','handoff',/打印机需要用蓝牙吗.*电脑.*DL-111/,/肯定需要蓝牙/)]},
];
