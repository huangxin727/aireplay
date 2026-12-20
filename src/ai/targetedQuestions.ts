// 缺少会改变处理方式的条件时，只问这一项。追问回复只在紧接着本程序的对应问题时解释。
const questions = {
  treatmentPair:'老师您好，单开针灸能保存，针灸和推拿一起开时，保存后病历里却看不到。两项一起保存时，页面提示保存成功、提示失败，还是没有任何提示？',
  prescriptionSave:'老师您好，您提到处方保存后在病历里看不到。点保存时，页面提示保存成功、提示失败，还是没有任何提示？',
  reBillStatus:'老师您好，重新收费前，先确认一下原收费单的状态。现在显示已退费，还是只在药房退了药、还没退费？',
  reBillButton:'老师您好，请问收费单现在显示什么状态？右下角的“重新收费”是没有显示、灰色点不了，还是点击后有提示？',
  stock:'老师您好，您在收费页面是输入药名搜不到，还是扫码识别不出来？如果能选到药品，请告诉我有没有提示“库存不足”。',
  clinician:'老师您好，您想在零售收费时选择接诊人，还是在挂号、问诊时设置接诊人？',
  pastVisit:'老师您好，您是想补录以前的处方、修改接诊时间，还是给已有的就诊记录补充病历内容？',
  wireless:'老师您好，您是用手机还是电脑打印？方便告诉我打印机的品牌和型号吗？我帮您核对是否需要蓝牙连接。',
  device:'老师您好，您用手机还是电脑连接这台打印机？',
  model:'老师您好，请问这台打印机的品牌和型号是什么？我帮您核对连接方式。',
  paper:'老师您好，您想打印的是小票、处方、标签还是医疗收费票据？也请告诉我打印机型号，方便核对适用的纸张规格。',
  paperType:'老师您好，您要打印的是小票、处方、标签还是医疗收费票据？',
  paperModel:'老师您好，请问打印机的品牌和型号是什么？我帮您核对适用的打印纸规格。',
  orderField:'明白了。请问是采购入库单上的哪个信息录错了？比如数量、有效期或进价。',
  duplicate:'老师您好，是同一笔采购做了两次入库，还是只做了一张入库单、数量填多了？',
} as const;
type Next={route?:string;reason?:string;ask?:string};
const reBill=/重新收(?:费|款)|重收|再收一次/;
const disabled=/不让|无法|不能|没有|没看到|没显示|灰色|灰的|变灰|不见|点不|找不到|看不到|未显示|不显示|没弹|失败|报错|异常|操作不了|没反应/;
const terminal=/电脑|手机|安卓|苹果|平板|移动端|客户端|windows|mac|iphone|ipad|pc端/i;
const model=/(?:[A-Za-z]{1,8}[- ]?\d{2,}|型号(?:是|为|[:：])[^什哪?？]{2,}|(?:惠普|得力|佳能|爱普生|联想|兄弟|汉印|佳博)\D{0,3}\d{2,})/i;
export const isTargetedQuestion=(text:string)=>Object.values(questions).some(prompt=>text===prompt);
const paperType=/处方|小票|标签|病历|医疗(?:收费)?票据|收据|收费单/;
const printer=/打印机|小票机|标签机|打印小票|打印处方/;
const fallbackDevice='具体机型的连接方式或耗材规格需核对厂家资料，不能按其他机型推断';

// 只根据客户文字识别保存与显示异常，不能从病历截图推断项目或保存结果。
export function missingSavedPrescription(text:string){
  const q=text.replace(/\s/g,'');
  return /处方/.test(q) && /保存|没存上|没存到|存不上/.test(q) &&
    /(?:没(?:有)?|未|无法|不能)(?:保)?存(?:上|到|进|在|入)?.{0,5}病历|病历.{0,8}(?:没有|没存|没显示|未显示|不显示|看不[见到]|找不到|查不到|没了|不见了|没同步)|(?:没显示|不显示|没有同步|没同步|不见了).{0,5}病历/.test(q) &&
    !/打印|模板|补录|另一个|另外|同时还|顺便|换个问题|保存(?:的)?(?:按钮|入口)|怎么开处方|处方怎么开/.test(q);
}

export function prescriptionSaveQuestion(text:string):Next {
  if(!missingSavedPrescription(text))return {};
  const q=text.replace(/\s/g,'');
  if(/提示[：:“「]|(?:提示|弹出|显示).{0,6}(?:成功|失败|错误)|报错|(?:没(?:有)?|无|未|不)(?:任何|什么)?(?:提示|弹窗|反应)|保存失败/.test(q))
    return {reason:'处方保存后病历未显示，客户已说明保存反馈，需要人工核对记录'};
  const pair=/针灸(?:跟|和|、|加|与|及|\+|还有)推拿|推拿(?:跟|和|、|加|与|及|\+|还有)针灸/.test(q);
  const single=/(?:单独|单|只)(?:写|开|录|填|选)?(?:一个|个)?针灸[，,。]?(?:刚才|就|是|也|都)*(?:能|可以|正常)(?:保存|存上|存下来)(?!不|失败)/.test(q);
  return {ask:pair&&single ? questions.treatmentPair : questions.prescriptionSave};
}

export function targetedQuestion(text:string,previous=''):Next{
  const q=text.replace(/\s/g,'');
  if(/另一个|另外|同时还|顺便|换个问题/.test(q))return {};
  if(reBill.test(q)&&/退费|退了?药|药.{0,3}退了|退款|退过药/.test(q)&&!/整单议价|部分收费|追溯码|医保|到账|支付失败/.test(q)){
    if(/退费失败|退费没成功|退费未完成|已扣款/.test(q))
      return {reason:'退费交易存在异常，需人工核对收费单状态，避免重复收款'};
    if(/只退.{0,3}药|退费.{0,6}(?:弄不好|没成功|失败|没退|未完成)|没退费|未退费|还没退钱/.test(q) ||
        !/退费|退款/.test(q))return {ask:questions.reBillStatus};
    if(disabled.test(q)){
      if(/(?:已退费|退费成功|已退款|未退费)/.test(q))return {reason:'已说明单据状态但重新收费入口异常，需要核实单据及权限'};
      return {ask:questions.reBillButton};
    }
  }
  if(/库存.{0,7}(?:有|够|充足)|有(?:货|库存)|有现货/.test(q)&&/收费|收款|零售/.test(q)&&
     /搜不|找不|查不|选不|看不|没有|不显示|未显示|显示不出|出不来|不出来/.test(q)&&
     !/退费|退药|库存不足|库存.{0,8}(?:没有变|没变|没有减|没减|未减少|没扣)|追溯码|条形码|条码|医保|接诊人|权限|报表|打印|价格|扫码|扫不|出库记录/.test(q)){
    if(/输入.{0,4}(?:药名|名称)|按(?:药名|名称)|手动搜|打字搜/.test(q))
      return {reason:'库存有货但收费按名称查不到，需核对当前商品档案和收费页面，不能套用扫码排查'};
    return {ask:questions.stock};
  }
  if(/接诊人/.test(q)&&/设置|设定|勾选|选择|怎么选|在哪选|如何选|怎么改|怎么换|在哪里选|在哪勾|在哪儿选|在哪里勾|怎么指定/.test(q)&&
      !/零售|问诊|挂号|接诊页面|统计|业绩|默认|固定|权限|打印|签名/.test(q))return {ask:questions.clinician};
  if(/接诊|问诊|就诊/.test(q)&&/以前|之前|上次|昨天|昨日|前天|过去|前几天|历史|漏了|漏掉/.test(q)&&
     /补一下|补上|补回|补录|补登|补个|补记|补做|补填/.test(q)&&!/病历|处方|时间|日期|收费|退费|挂号/.test(q))
    return {ask:questions.pastVisit};
  const context=/这款|这一款|这个|也要|那款|这台|那台/.test(q)&&printer.test(previous)?previous:'';
  const deviceFacts=q+' '+context;
  if((printer.test(q)||printer.test(context))&&/蓝牙/.test(q)&&/需不需要|要不要|用不用|需要|必须|要连|得连|要用|得用|用蓝牙|连蓝牙吗|接蓝牙吗|支持蓝牙|可以连|要开蓝牙/.test(q)&&
      !/失败|连不上|连不起来|报错|搜不到|断开|已经|坏了|没有反应|不通电/.test(q)){
    if(terminal.test(deviceFacts)&&model.test(deviceFacts))return {reason:fallbackDevice};
    return {ask:terminal.test(deviceFacts)?questions.model:model.test(deviceFacts)?questions.device:questions.wireless};
  }
  if(/打印纸|小票纸|热敏纸|用.{0,5}纸(?:啊|呢|吗|[？?]|$)|打印机.{0,8}纸张/.test(q)&&
     /用什么|用哪|哪种|什么纸|多宽|多大|规格|尺寸|什么样|配什么|几毫米/.test(q)&&
     !/设置|调整|修改|换纸|卡纸|偏移|医疗(?:收费)?票据|在哪买|哪里买|链接/.test(q)){
    if(model.test(deviceFacts)&&paperType.test(deviceFacts))return {reason:fallbackDevice};
    return {ask:model.test(deviceFacts)?questions.paperType:paperType.test(deviceFacts)?questions.paperModel:questions.paper};
  }
  if(/入库/.test(q)&&/多入了|入多了|入库多了|多录了|录多了|多加了/.test(q)&&
     !/两次|两遍|重复|数量|退货|退药|已卖|已售|已出库|已经卖|批次错误/.test(q))
    return {ask:questions.duplicate};
  return {};
}

export function confirmsOldPrescription(prior:string,current:string){
  return prior===questions.pastVisit && /^(?:是|就是|想|要|补录|补|补登)*(?:以前|之前|昨天|上次|历史)?的?处方(?:记录)?[啊呀。！!？?]*$/.test(current.trim());
}

export function afterTargetedQuestion(prior:string,current:string):Next{
  const q=current.trim().replace(/[\s，,。！!？?~～]/g,'');
  if(!q||q.length>55||/另外|顺便|换个|再问|顺带|还有个|医保|追溯码上传|工单|投诉/.test(q))return {};
  if(prior===questions.reBillStatus||prior===questions.reBillButton){
    if(prior===questions.reBillStatus&&/^(?:不是已退费是)?(?:我)?(?:刚才|刚刚)?(?:看错了|说错了)?(?:我|现在|目前|就|只|在药房|药房)*(?:退了药|已(?:经)?退药了?|退药了)(?:还没退费|还没有退费|没有退费|未退费|没退费)$/.test(q))
      return {route:'已在药房完成退药但还未退费，怎么操作退费'};
    if(/没退费|未退费|未退款|没退钱|只退了?药|退费失败|还没退|待退费|没成功|没退完|退费中/.test(q))
      return {reason:'尚未确认完成退费，需核实原收费单状态，避免重复退费或收款'};
    if(disabled.test(q)||prior===questions.reBillButton)
      return {reason:'重新收费入口已反馈异常，需按收费单状态核实按钮可用条件'};
    if(/^(?:原收费单|收费单|单据|状态|显示|是|现在|已经|已|我|这边)*(?:已退费|退费成功|退费完成|退完费|退费了|钱已经退了)(?:了|的|怎么重收|怎么重新收费)*$/.test(q))
      return {route:'已退费后如何重新收费'};
  }
  if(prior===questions.stock){
    if(/提示库存不足|^库存不足$|显示库存不足/.test(q)&&!/不是|没提示|没有提示|不显示|没说|没有显示|已核对|一致|相同|锁定|冻结/.test(q))
      return {route:'库存有货但收费提示库存不足'};
    if(/^(?:是|就是|我|用|在收费时|扫的)*(?:扫码|扫条形码|扫条码|扫追溯码|扫不出来|扫码枪)(?:时|的|不行|没扫出来|扫不出来|识别不出|识别不了|没反应|找不到药|搜不到药|扫不到|没识别到|识别不到|药品)*$/.test(q))
      return {route:'收费时扫条形码识别不出药品'};
    if(/药名|手输|输入|名称|手动|打字|搜不出|不是扫码/.test(q))
      return {reason:'客户确认收费时按名称找不到商品，需核实商品档案与页面，不适用扫码故障说明'};
  }
  if(prior===questions.clinician){
    if(/零售/.test(q)&&!/不是|默认|固定|没有|不显示|找不到|权限|问诊|挂号|不能|无法|灰色/.test(q))
      return {route:'零售收费时怎么选择接诊人'};
    if(/问诊|挂号|零售|默认|固定/.test(q))return {reason:'已确认操作页面，现有统计资料无法说明接诊人设置及权限'};
  }
  if(prior===questions.pastVisit){
    if(/病历|病史|补充内容/.test(q))return {reason:'需确认已保存病历可补充的内容和权限，不能套用补录历史处方限制'};
    if(confirmsOldPrescription(prior,current)||/^(?:是|就是|想|要|改|修改)*(?:接诊时间|接诊日期)$/.test(q))
      return {route:'能否补录之前的处方记录和修改接诊时间'};
  }
  if([questions.paper,questions.paperType,questions.paperModel].some(v=>v===prior)){
    if(/医疗(?:收费)?票据/.test(q)&&!/不是|不打/.test(q))return {route:'打印医疗收费票据需要什么打印机'};
    if(prior===questions.paper){
      if(paperType.test(q)&&!model.test(q))return {ask:questions.paperModel};
      if(model.test(q)&&!paperType.test(q))return {ask:questions.paperType};
    }
    if(paperType.test(q)||model.test(q))return {reason:fallbackDevice};
  }
  if(prior===questions.wireless){
    if(terminal.test(q)&&!model.test(q))return {ask:questions.model};
    if(model.test(q)&&!terminal.test(q))return {ask:questions.device};
  }
  if([questions.wireless,questions.model,questions.device].some(v=>v===prior)&&
      (terminal.test(q)||model.test(q)))return {reason:fallbackDevice};
  if(prior===questions.orderField)return {reason:'已排除重复入库，仍需核对原单字段和修改条件'};
  if(prior===questions.duplicate){
    if(/已售|已出库|已经卖|发药|锁定|审核|权限|没法修改|无法修改|不能修改/.test(q))
      return {reason:'单据存在后续业务或修改限制，需核实状态，不能直接建议退货或修改'};
    if(/^(?:不是|没有|并非)(?:重复入库|入库重复|做了两次)$/.test(q))return {ask:questions.orderField};
    if(/数量.{0,5}(?:填多|多填|多录|录多|错)|只.{0,4}一张/.test(q)&&!/已售|出库|没有修改|权限|审核|不是|不能|显示|卖了|删|退货/.test(q))return {route:'采购入库单数量填错了怎么修改'};
    if(/^(?:是|同一笔|同一张|重复|做了|入了|入库了|两次|两遍|多了一张|多做了一张|的)+$/.test(q)&&/两次|两遍|多.{0,3}一张/.test(q))
      return {route:'采购重复入库了怎么办'};
  }
  return {};
}

// 只识别有完整新问题的换题，避免上一轮的“已经问过”阻止新问题追问。
export function leavesPrompt(prior:string,current:string){
  if(!isTargetedQuestion(prior)||/刚才|上面|那张|还是|不是|第[一二三123]|这个问题/.test(current))return false;
  const q=current.replace(/\s/g,'');
  if(!/怎么|如何|哪里|哪儿|在哪|要不要|需要|必须|一定要|吗|[?？]/.test(q))return false;
  const topics:[RegExp,string[]][]=[
    [/打印机|打印纸|小票机/,[questions.wireless,questions.model,questions.device,questions.paper,questions.paperType,questions.paperModel]],
    [/采购入库|入库单|重复入库|新到货/,[questions.duplicate,questions.orderField]],
    [/退费|退了?药|重新收费/,[questions.reBillStatus,questions.reBillButton]],
    [/接诊人|补录.{0,5}(?:接诊|处方|病历)/,[questions.clinician,questions.pastVisit]],
    [/库存.{0,8}(?:收费|收款)|(?:收费|收款).{0,8}库存/,[questions.stock]],
  ];
  const matches=topics.filter(([re])=>re.test(q));
  return matches.length===1&&!matches[0][1].includes(prior);
}

// 只有在相关业务的追问或答复后，客户明确改口且完整说出新事实，才替换旧判断。
// 整句匹配，附带“已售”“退费失败”等条件时不能丢掉条件并自动给步骤。
export function revisedOperation(prior:string,workflow:string|undefined,text:string){
  if(text.length>80)return;
  const q=text.replace(/[\s，,。！!；;]/g,'');
  const restated=q.replace(/^(?:我)?(?:刚才|刚刚)?(?:说错了|看错了|讲错了|搞错了|弄错了)/,'');
  if(prior===questions.duplicate||prior===questions.orderField||
      (workflow==='重复入库退货'||workflow==='采购入库纠错')&&/采购入库/.test(prior)){
    const field=restated.replace(/^(?:并非|不是)(?:重复入库|入库重复|做了两次|多入了一张|数量填错了?|有效期填错了?)/,'');
    if(field!==q||prior===questions.orderField){
      const match=field.match(/^(?:而?是|其实是|我说的是)?(?:只(?:有|做了|录了)一张(?:入库)?单)?(?:入库单上|单上|采购入库单上)?(?:把)?(数量|有效期|效期|进价)(?:填错|写错|录错|输错|填多|多填|多录|录多)了?$/);
      const name=match?.[1]??(prior===questions.orderField ? field.match(/^(?:是|就是)?(数量|有效期|效期|进价)$/)?.[1] : undefined);
      if(name)return '采购入库单'+(name==='效期'?'有效期':name)+'填错了怎么修改';
    }
    if(/^(?:不是数量(?:填错|填多|多填)了?|不是有效期填错了?)(?:而?是)?(?:同一笔|同一张单)?(?:做了两次|录了两次|入了两次|重复入库了?)$/.test(restated))
      return '采购重复入库了怎么办';
  }
  if(prior===questions.stock||workflow==='收费扫码识别药品'||workflow==='有库存提示库存不足'){
    if(/^(?:不是扫码|不是扫不出来|不是搜不到)(?:而?是)?(?:系统)?(?:显示|提示)?库存不足$/.test(restated))
      return '库存有货但收费提示库存不足';
    if(/^(?:不是库存不足|不是输入药名)(?:而?是)?扫码(?:识别不了|扫不出来|找不到药|没反应)$/.test(restated))
      return '收费时扫条形码识别不出药品';
  }
}

export function linkedPrompts(first:string,second:string){
  return first===questions.wireless&&(second===questions.model||second===questions.device)||
    first===questions.paper&&(second===questions.paperModel||second===questions.paperType)||
    first===questions.duplicate&&second===questions.orderField;
}
