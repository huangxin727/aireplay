import { serviceRules } from '../domain/confirmedRules.js';
import { mentions } from '../domain/supportPolicy.js';
import type { Advice, Turn } from './confirmedGuidance.js';
import { registrationComparison } from './visionChecklists.js';

const { R35,R44,R45,R46,R47,R48,R49,R50,R51,R52,R54,R55,R56 } = serviceRules;
const has = mentions;
const exportGoal = (t:string)=>has(t.toLowerCase(),['导出','excel','exel','出表格','备份','留存']);
const templateQuestion = '您想导出的是处方模板，还是其他模板？';
const deviceDetails = '不用继续更换试剂来排查。请把已更换的次数和报错画面告诉 POCT 售后，由他们核对。';
const webShortcut = '可以把常用网页放到桌面。用电脑上的 Chrome 打开您平时使用的官网首页，点右上角【⋮】→【投放、保存和分享】→【创建快捷方式】，确认名称后点【创建】。';

// 旧系统的结算流水不能套用药品库存表格收集流程。
export function settlementImport(text:string) {
  return has(text,['导入','迁移','转入','转过来','导过来','搬过来']) &&
    has(text,['结算数据','结算流水','收费流水','收费数据','历史结算','收款明细','历史收费']);
}

// R68 只读当前轮的失败状态，前文只能补充平台，不能把上次驳回当成当前状态。
export function rejectedOnboarding(text:string, priorPlatform = false) {
  const t = text.replace(/\s/g,'');
  if (!priorPlatform && !/[码马]上放心/.test(t)) return false;
  if (/(?:注册|入驻)(?:码上放心)?(?:申请|审核)?(?:被|已)?退回/.test(t) &&
      !/医保|药师帮|处方|支付|发货单|销售|退货|审核中|待审核|已通过|如果|假如/.test(t)) return true;
  if (/医保|药师帮|处方|支付|上传|发货单|销售|退货|审核中|等待审核|待审核|重新提交中|已(?:经)?(?:审核)?通过|如果|假如/.test(t)) return false;
  return /(?:入驻|注册|审核|审批)(?:申请|结果|状态|显示|提示|又|还是|一直|已|被|为|[:：，,]){0,4}(?:驳回|未(?:能)?通过|没(?:有)?通过|没过|未过|不通过|失败)|(?:被?驳回|未通过|没通过)(?:了)?(?:入驻|审核)/.test(t);
}

// 升级条件先于通用流程，不能让知识检索用一张其他系统的截图猜测清算入口。
export function confirmedEscalation({text,previous='',image}:Turn):Extract<Advice,{reason:string}> | undefined {
  const screen=[image?.pageTitle,image?.state,image?.summary,image?.errorText,image?.popupErrorText].join(' ');
  if (rejectedOnboarding(text+' '+screen, /[码马]上放心/.test(previous) && !image))
    return {id:'R68',...serviceRules.R68};
  if (has(text+screen,['暂时无法获取地纬退费状态','医保局此单已撤销','医保已撤销，云诊记账未确认']))
    return {id:'R55',...R55.abnormal};
  if (text.includes('医保') && text.includes('明细') && has(text,['打印','导出']) &&
      has(text,['整年','全年','一年','年度','去年','今年','年的医保','年的结算']) &&
      !has(text,['单笔','一笔','小票','退费','退款','某位患者','那笔']))
    return {id:'R52',...R52};
  if (has(text,['供应商','供货方','供货商']) && has(text,['不一样','不符','不一致','对不上','不同','入错供应商','入错供货方']) &&
      has(text+previous+screen,['药师帮','码上放心','发货单','随货同行单']) &&
      !has(text,['数量','批号','效期','日期','价格','单位','规格']))
    return {id:'R48',...R48};
  if (has(text,['月度清算','月清算','按月清算','医保清算','医保月结']) &&
      (has(text+screen,['医保','银海']) || previous.includes('医保'))) return {id:'R47',...R47};
  if ((text.includes('后记') || (previous.includes('后记') && has(text,['还是','仍然','依旧']))) &&
      has(text,['没有','没打','不显示','不出','没出来','缺少','不打印']) &&
      has(text+previous,['保存了','已保存','设置后','设置之后','设置了','设置打印后','设置好了','已设置']) &&
      has(text+previous+screen,['打印','处方笺','试打'])) return {id:'R46',...R46};
}

// 仅做设备归口，无需将错误文本当成云诊操作资料。
export function deviceFault({text:t,image:v,state}:Turn):Advice | undefined {
  if (has(t,['退款','退货','退费','投诉','用药','结果解读','绑定','同步','导入','关联','报告打印','采购','入库','收费','库存'])) return;
  if (!v && state?.workflowId === 'R35' && has(t,['试剂','试纸','试条'])) {
    if (state.lastReply === deviceDetails && has(t,['批次','新到','拆开']))
      return {id:'R35',text:'把这批试纸的批号和拆封时的情况也一并告诉 POCT 售后，方便他们排查。'};
    if (state.lastReply?.includes(R35.device) && has(t,['换了','更换过','试过','换过']))
      return {id:'R35',text:deviceDetails};
  }
  if (!v) return;
  const screen=[v.pageTitle,v.state,v.summary,v.errorText,v.popupErrorText,v.difference].join(' ').toLowerCase();
  if (has(screen,['poct','小方盒','检测仪','试剂卡','检测页','光谱即时检验']) &&
      has(screen,['检测异常','异常信号','报错','e-ch','仪器故障','检测失败'])) {
    return {id:'R35',text:'图里是检测设备的异常提示。'+R35.device+'请把报错画面和出现次数一并告诉他们。'};
  }
}

export function scopedOperation({text:t,previous='',image:v,state}:Turn):Advice | undefined {
  const follow = state?.workflowId;
  // 只补充了画面来源或操作进度，还没有给出需要修改的项目。
  if (!v && (state?.page === '打印设置' || state?.lastReply?.includes('打印设置')) &&
      ['设置打印了','打印设置了','已经设置打印了','打印设置好了'].includes(t) &&
      !state?.askedSlots?.includes('displayTarget') && !has(previous,['后记','签名','纸张','打印不全']))
    return {id:'R01',slot:'displayTarget',text:'设置后打印出来，具体是哪一项没显示，还是排版不对？'};
  if (!v && state?.visualTrail?.length && !previous.trim() && !state.askedSlots?.includes('actionGoal') &&
      /^(?:这|那)(?:个|张)?是[a-z0-9]{2,16}(?:系统)?的收费(?:页面|界面|单)?[。.]?$/i.test(t))
    return {id:'R01',slot:'actionGoal',text:'明白，这张图是收费页面。您想在云诊里完成什么操作？'};
  if (!v && has(t,['桌面','快捷方式']) && has(t,['网址','网页','码上放心','网站']) &&
      !has(t,['手机','平板','绑定','接入','上传','安装','报错','打不开','登录不了','远程','密码','验证码','链接失效','删除','取消','收藏夹','edge','火狐','微信'])) {
    return {id:'R01',text:state?.lastReply===webShortcut ?
      '可以，就用您已经打开的官网首页。创建时把名称填成方便记住的名字，以后双击桌面图标就能打开。' : webShortcut};
  }
  const traceReturn = has(t,['退回','退费','退药']) && has(t,['追溯码','码没','没有码','码不见','没退码']) &&
    has(t,['没退码','自动退回','会退回','没回','没有回','没有码','不见','没有了','没了','恢复','可用量','哪里','在哪','查到','怎么看']);
  const continuing = follow==='R49' && (has(t,['追溯码','可用量','药在','药回来了','药退了','已退药','码没有了']) ||
    ['哪里看','在哪里查','在哪查','怎么看','还是用不了','用不了'].includes(t));
  if ((traceReturn || continuing) && !has(t,['医保','上传','码上放心','采购','退货','重复扣','退款','失败','补采','删除','改价','重收','重新发药','撤销','支付','扣款','换绑','漏扫'])) {
    if (has(t,['用不了','不能用','可用量没恢复','可用量没变','无法使用']))
      return {id:'R49',reason:'需核对追溯码实际可用量',notice:R49.stillBlocked};
    if (has(t,['哪里','在哪','查到','怎么看'])) return {id:'R49',text:(follow==='R49'?'':R49.available)+R49.check+R49.limit};
    if (follow==='R49' && has(t,['药在','药回来了','药退了','已退药','码没有了'])) return {id:'R49',text:R49.returned};
    if (traceReturn) return {id:'R49',text:R49.available+(t.includes('没退码')?R49.check+R49.limit:'')};
  }
  if ((state?.billing?.task==='kind' || (previous.includes('退货') && previous.includes('退款'))) &&
      has(t,['机器','仪器','设备','试剂','试纸','耗材']) && !has(t,['采购入库','库存','患者','退药','上传']))
    return {id:'R01',reason:'已确认是设备或耗材退换诉求，需核实售后订单',notice:'了解了，是设备或耗材的退换问题。我帮您转人工跟进，先不用在云诊操作退药退费。'};
  const screenText = [v?.pageTitle, v?.state, v?.summary, v?.errorText, v?.popupErrorText].join(' ');
  if (has(t + screenText, ['该收费单已完成医保结算，手机端不可退费', '外网模式下不支持医保退费']) ||
      (has(t, ['手机', 'app']) && t.includes('医保') && t.includes('退费') && !has(t, ['进销存', '上传失败', '扣款', '多扣', '到账'])))
    return {id:'R55',text:R55.mobileOrExternal};
  if (t.includes('省内异地') && has(t, ['退费', '退医保', '刷卡']) && !has(t, ['失败', '报错', '异常', '未到账', '进销存']))
    return {id:'R55',text:R55.gzyd};
  if (t.includes('医保') && t.includes('退费') &&
      (has(t, ['同步撤销', '自动撤销', '一起撤销', '同步退', '会自动退医保', '医保也会退']) ||
        (t.includes('撤销') && has(t, ['会吗', '能不能', '可以吗', '哪些情况', '什么情况']))) &&
      !has(t, ['进销存', '上传失败', '已撤销', '撤销成功', '失败', '报错', '扣款', '多扣']))
    return {id:'R55',text:R55.sync + R55.gzyd + R55.mobileOrExternal};
  if (has(t,['删除','退费','退药','扣款','换绑','付款','授权','退款','支付','投诉','重收'])) return;
  if (!v && has(t, ['追溯码', '溯源码']) && has(t, ['未售出', '没卖出', '还没卖', '未销售', '在库追溯码','库存里每','库存中每']) &&
      has(t, ['在哪', '哪里', '怎么看', '怎么查', '筛选', '查看']) &&
      !has(t, ['漏扫', '补采', '补录', '上传失败', '报错', '手机', '移动端', '平板', 'app']))
    return {id:'R54',text:R54.entry};
  if (!v && has(t, ['码上放心', '马上放心']) && t.toLowerCase().includes('poct') &&
      has(t, ['绑定', '对接', '设置', '连接']) &&
      !has(t, ['入驻', '审核', '报错', '失败', '结果', '检验单']))
    return {id:'R56',text:R56.both};
  if ((has(t,['平板','ipad']) || follow==='R50') &&
      !has(t,['打印','提示','失败','重复','已入库','报错','批次','上传','没同步','不同步','鸿蒙','安装不了','下载不了'])) {
    if (follow==='R50' && has(t,['下载','安装','app']) && !t.includes('入库')) return {id:'R50',text:R50.app};
    if (has(t,['录药','入库']) && !has(t,['拍单','追溯码','药师帮','发货单','盘点','出库']))
      return {id:'R50',text:follow==='R50'?R50.sync:R50.open};
  }
  if (!has(t,['已收费','欠费','撤销','执行','报错','重复','打印不了','打印不出','不全','小票','后记'])) {
    const association = has(t,['处方关联项目','输液费','治疗费','注射费','关联诊疗项目']) &&
      has(t,['处方','输液','输注']) && has(t,['打印','处方单','关联','带上','自动','显示','计费']);
    const template = has(t,['处方打印','开单打印','打印处方']) && t.includes('模板');
    if (association || template || (follow==='R51' && (has(t,['怎么关联','手动加','操作视频']) || ['怎么设置','视频'].includes(t)))) {
      if (t.includes('手动加')) return {id:'R51',text:R51.manual};
      if (template && !association) return {id:'R51',text:'处方打印使用固定模板。'};
      const content = [has(t,['打印','处方单']) ? R51.print : '',follow==='R51' ? '' : R51.associate];
      if (!state?.lastReply?.includes(R51.video) || t.includes('视频')) content.push(R51.video);
      return {id:'R51',text:content.filter(Boolean).join('\n') || R51.associate};
    }
  }
  if (has(t,['模板','表格','导出','备份']) && !has(t,['导入','打印','发票','采购','病历','患者资料'])) {
    if (follow==='R44' && has(t,['保存','备份','留存']) && !has(t,['不能保存','保存不了','报错'])) return {id:'R44',text:R44.keep};
    if (t.includes('处方模板') && (exportGoal(t)||exportGoal(previous)||state?.lastReply===templateQuestion))
      return {id:'R44',text:R44.export};
    if (exportGoal(t) && t.includes('模板') && !t.includes('处方') && state?.lastReply!==templateQuestion)
      return {id:'R44',slot:'templateKind',text:templateQuestion};
  }
  if (follow==='R45' && t.includes('盘点') && has(t,['需要显示','希望','很有必要','能显示','位置']) &&
      !has(t,['数量','盘亏','保存','报错','失败','价格','效期','批号','西药','物资'])) return {id:'R45',text:R45.count};
  if ((has(t,['货位','柜号']) || (follow==='R45' && has(t,['物资','西药','成药']))) &&
      !has(t,['导入','打印','报错','权限','保存不了'])) {
    if (t.includes('物资')) return {id:'R45',text:R45.supplies};
    if (has(t,['货位','成药','西药']) && !t.includes('中药柜')) return {id:'R45',text:R45.scope};
  }
  if (has(t,['柜号','中药柜']) &&
      !has(t,['西药','物资','器械','打印','导入'])) {
    if (follow==='R45' && has(t,['手机','查看','显示'])) return {id:'R45',text:'您填的中药柜号在电脑端药品详情里维护，盘点时不显示。'};
    return {id:'R45',text:t.includes('手机') ? R45.phone : R45.cabinet};
  }
  if (!v && t.includes('耗材') && has(t,['没有耗材','没耗材','耗材不够','没有可用的耗材']) &&
      !has(t,['入库','领用','销售','采购','开单','库存','发货']) && !state?.askedSlots?.includes('supplyGoal'))
    return {id:'R01',slot:'supplyGoal',text:'您是手头已经没有耗材了，还是有实物、在系统里选不到？'};
  if (!v && t.includes('药师帮') && has(t,['有单子','有订单','有采购单']) &&
      !has(t,['怎么','如何','不一样','不同','已入库','导入','批号','日期']) && !state?.askedSlots?.includes('purchaseGoal'))
    return {id:'R01',slot:'purchaseGoal',text:'有采购单了，您是找不到这张单，还是单子上的供货方对不上？'};
  if ((state?.askedSlots?.includes('supplyGoal') || previous.includes('耗材')) && v && v.module==='未知' && has(t,['接入','接不上','接不了']))
    return {id:'R01',slot:'accessGoal',text:'您说的接入，是想让客服进群处理耗材问题，还是要连接设备？'};
  if (has(t,['群主','进群','拉群']) && has(t+previous,['账号','接入','耗材']) && !has(t,['管理权限','变更','修改']))
    return {id:'R01',reason:'群内接入或账号身份需要人工协调',notice:'我帮您转人工核对群内的接入情况。请不要在群里发账号密码。'};
  if (v && registrationComparison(t,v) && !state?.askedSlots?.includes('registrationGoal'))
    return {id:'R01',slot:'registrationGoal',text:'图里是挂号预约页面。您想改这次挂号的医生，还是以后默认显示的人员？不用发姓名。'};
  if (has(t,['结算','收款']) && has(t,['换成','改成','更换','改为']) && !has(t,['支付方式','付款方式','结算方式']))
    return {id:'R01',reason:'结算对象变更需授权核实',notice:'以后结算的变更需要核实具体对象和权限，我帮您转人工核对，请不要在群里发账号。'};
}
