import type {LongDialogScenario} from './longDialogSet.js';

// 人工构造的独立两轮用例。第一轮必须追问，第二轮核对补充信息是否被使用。
const pairs:[string,[string,string|null,RegExp]][]=[
 ['入库多录了怎么办',['同一笔做了两次','重复入库退货',/采购入库.*变动记录/]],
 ['药退了，怎么重新收费',['已经退费了','重新收费',/右下角/]],
 ['已经退了药，如何重新收费',['只退了药还没退费','收费与药房',/收费页面.*退费/]],
 ['库存有药，收费选不到',['扫码识别不了','收费扫码识别药品',/输入药品名称|条形码/]],
 ['库存有货，收费显示不出来',['显示库存不足','有库存提示库存不足',/规格.*厂家/]],
 ['昨天接诊忘了补录',['以前的处方','补录历史处方',/不能补录/]],
 ['接诊人怎么选',['零售收费','零售选择接诊人',/零售收费.*接诊人/]],
 ['打印机配什么打印纸',['医疗收费票据','医疗收费票据打印',/票据纸.*针式/]],
 ['这台打印机必须连蓝牙吗',['我用的是电脑',null,/型号/]],
];

export const TARGETED_SCENARIOS:LongDialogScenario[]=pairs.map(([question,[next,workflow,required]],i)=>({
  id:'target'+i,category:'correction',title:'追问跟进 · '+(workflow??'打印机型号'),
  turns:[
    {userText:question,expect:{action:'clarify',blocked:/截图/,dimensions:['action_accuracy'],note:'询问影响处理方式的条件'}},
    {userText:next,expect:{action:workflow?'answer':'clarify',workflow:workflow??undefined,
      required,blocked:/截图/,dimensions:['action_accuracy','no_repeat_ask'],note:'使用客户补充的信息，不重复询问'}}
  ]
}));
