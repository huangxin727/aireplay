// 前一轮已经问过，只有缺少不同的业务条件才继续追问。
interface MissingDetail {
  scene: RegExp;
  detail: RegExp;
  known: RegExp;
  question: string;
}

const details:MissingDetail[]=[
  {scene:/入库|采购/,detail:/收费.{0,12}(?:没有|看不到|不显示|找不到)追[溯遡朔索塑]码/,known:/扫码入口|扫码框|已采集的码|具体报错/,
   question:'老师您好，请问您在收费时是找不到追溯码扫码入口，还是能看到入口、但没显示入库时采集的码呀？方便的话发张完整截图给我看看~'},
  {scene:/蓝牙.*打印机|打印机.*蓝牙/,detail:/连接失败|找不到打印机|搜不到/,known:/型号|机型|安卓|苹果|iOS|Windows/i,
   question:'老师您好，方便告诉我一下您用的是安卓手机、苹果手机还是电脑，以及打印机的型号吗？我好帮您对应排查~'},
  {scene:/整件码|大包装|整箱码/,detail:/不解析|识别不了|扫不了|扫不出/,known:/提示文字|具体报错|小包装|单盒/,
   question:'老师您好，请问扫单盒追溯码能正常识别吗？扫整件码时页面弹出什么提示呀，方便的话直接发一张完整的报错截图给我看看~'},
  {scene:/码上放心|马上放心/,detail:/啥也没有|什么都没有|空白|没有数据/,known:/发货单|采购记录|上传记录|绑定页面/,
   question:'老师您好，请问您是打开发货单导入后看不到采购记录，还是码上放心的绑定页面没有内容呀？方便的话发张完整截图给我看看~'},
  {scene:/收费错|收错费|收费有误/,detail:/改|更正/,known:/支付|已收费|未收费|金额|项目|数量|退费|医保/,
   question:'老师您好，想确认一下这笔单据目前是否已经收款了呀？需要调整的是收费项目、数量还是金额呢？'},
  {scene:/统计.*分类|分类.*统计/,detail:/分细|细分|细点/,known:/报表名称|收费统计|药品统计|业绩统计/,
   question:'老师您好，方便告诉我一下您看的统计报表名称，以及想把“其他”拆成哪些类别吗？'},
  {scene:/小票.*时间|打印时间|收费时间/,detail:/打印机?设置/,known:/预览|实际出纸/,
   question:'老师您好，麻烦帮忙核对一下打印预览和实际小票：时间是在预览里也显示，还是只有打印出来才显示呀？'},
  {scene:/结算/,detail:/很慢|太慢|慢|卡顿/,known:/其他页面|所有页面|其他功能|医保|支付失败|扣款/,
   question:'老师抱歉让您久等了，请问是打开结算页面时比较慢，还是点击收款后慢呀？其他页面打开速度还正常吗？'},
  {scene:/建档|入库/,detail:/单号搜不到|搜不到单号/,known:/发货单导入|采购入库页面|药品档案页面/,
   question:'老师您好，请问您输入单号时是在哪个页面呀？是发货单导入、采购入库，还是药品建档呢？'},
  {scene:/码上放心.*入库|入库.*码上放心/,detail:/重复/,known:/查过|已有入库单|搜过|没有入库单|已经重复/,
   question:'老师先别急着重复录入哦~ 麻烦先在光谱云诊的采购入库里搜一下对应药品，看看能不能找到这批货的入库单呢？'},
];

export function missingDetail(previous:string,prior:string,current:string){
  if(!current.trim()||current.length>120)return;
  const combined=(previous+current).replace(/\s+/g,'');
  if(/其他问题|换个问题|另外|还想问|顺便|转人工|退费|医保|扣款|支付失败|退药|撤销|报损/.test(combined))return;
  return details.find(d=>d.scene.test(combined)&&d.detail.test(current)&&!d.known.test(combined)&&
    !d.known.test(prior)&&d.question!==prior)?.question;
}
export function wasDetailQuestion(text:string){
  return details.some(d=>d.question===text);
}

// 仅识别客户确认删除就诊记录的对话，不把删除处方或医疗咨询视为同一问题。
export function confirmedVisitRemoval(previous:string,prior:string,current:string){
  const q=previous.replace(/\s+/g,'');
  return /(?:就诊|接诊|病历)/.test(q)&&/删/.test(q)&&
    /^(?:您|你)?(?:是|指|想|要|删除|删掉|这个|的|吗|请问)*(?:接诊|就诊)记录[吗呢嘛?？。]*$/.test(prior.replace(/\s+/g,''))&&
    /^(?:嗯+|是的?|对的?|没错|看过[了的]?(?:但是没拿药)?对)[。！!]*$/.test(current.replace(/\s+/g,''))&&
    !/未接诊|候诊|没看|还没|退费|收费|药品|用药|服药|剂量|怎么吃|撤销|恢复|另外|顺便/.test(q);
}
