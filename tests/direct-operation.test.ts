import { hasPriceWarning, salePackShortage, uploadCounts } from '../src/ai/screenEvidence.js';
import { billingNavigation } from '../src/ai/billingNavigation.js';
import { operationGuidance, stockBreakdown } from '../src/ai/operationGuidance.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { billingFacts, type BillingProgress } from '../src/domain/billingProgress.js';
import { billingOperation, billingStep } from '../src/ai/billingSupport.js';
import { directStockOperation, packExample } from '../src/ai/directStockOperation.js';
import { hasSpecificOperationalQuestion } from '../src/ai/screenshot.js';
import { checkAnswer } from '../src/ai/answerCheck.js';
import { parseVision, type VisionAnalysis } from '../src/ai/vision.js';
import { diagnosticFollowUp } from '../src/ai/diagnosticFollowUp.js';
import { registrationReply } from '../src/ai/registrationTicket.js';

test('R01 语音无法定位上传页面时只问一次，库存录屏旁白和文字不一致不直接改库存',()=>{
  const query={text:'[客户语音转文字]: 都显示上传未完成怎么回事',previous:''};
  const first=diagnosticFollowUp(query);
  assert.ok(first && 'slot' in first && first.slot==='voiceUploadPage');
  assert.equal(diagnosticFollowUp({...query,state:{updatedAt:1,askedSlots:['voiceUploadPage']}}),undefined);
  const image:VisionAnalysis={module:'库存管理',page:'库存信息',summary:'库存总量',reason:'',issueType:'user_operation',errorText:''};
  const match=diagnosticFollowUp({previous:'',text:'库存总数量怎么改？\n[录屏语音转文字]: 库存预警咋改呀。',image});
  assert.ok(match && 'question' in match && match.question.includes('提醒'));
});

test('R19 跨入口完成入库只改标记，余额和草稿不能证明同一笔已入库',()=>{
  const ask=(text:string)=>diagnosticFollowUp({text,previous:''});
  const manual=ask('药师帮订单已经通过拍单入库了，订单导入还是待入库');
  assert.ok(manual && 'guide' in manual);
  assert.match(manual.guide.text,/待入库.*已手动入库.*不用再入/);
  const uncertain=ask('入了库的，库存有数量，还是待入库');
  assert.ok(uncertain && 'guide' in uncertain);
  assert.match(uncertain.guide.text,/先别重复入库.*变动记录.*如果.*已手动入库/);
  for(const t of ['还没入库，库存有数量，药师帮待入库','药师帮待入库只存了草稿','拍单只入了一部分，药师帮还显示待入库','待入库了']) {
    const result=ask(t);
    assert.ok(!result || !('guide' in result) || result.guide.id!=='待入库查重');
  }
});

test('R20 发货单数量来源不清先问一次，两种差异在入库后盘点，已入库不再提交',()=>{
  const image:VisionAnalysis={module:'库存管理',page:'采购入库',pageTitle:'放心发货单',summary:'发货单列表',reason:'',issueType:'user_operation',errorText:'已导入未提交，点【去录入】'};
  const first=diagnosticFollowUp({text:'这个不能入库，数量不对',previous:'',image});
  assert.ok(first && 'slot' in first && first.slot==='deliveryQuantity');
  for(const text of ['跟实物不符','进货数量','[客户语音转文字]: 实际的。']) {
    const next=diagnosticFollowUp({text,previous:'数量不对',state:{updatedAt:1,askedSlots:[first.slot],lastReply:first.question}});
    assert.ok(next && 'guide' in next);
    assert.match(next.guide.text,/供应商维护.*入库后.*盘点.*实际数量/);
    assert.doesNotMatch(next.guide.text,/直接改|？/);
  }
  const ready=diagnosticFollowUp({text:'数量和实物不一样',previous:'',image});
  assert.ok(ready && 'guide' in ready && ready.guide.text.includes('去录入'));
  const posted=diagnosticFollowUp({text:'发货单已入库，进货数量不对',previous:''});
  assert.ok(posted && 'guide' in posted && !posted.guide.text.includes('去录入'));
  for(const text of ['发货单追溯码数量不对','发货单数量不对，货没到','发货单数量不对，单位填错','库存数量不对']) {
    const other=diagnosticFollowUp({text,previous:''});
    assert.ok(!other || ('guide' in other ? other.guide.id!=='发货单数量核对' : !('slot' in other) || other.slot!=='deliveryQuantity'));
  }
});

test('R01 不能用报损冲销多录的数量',()=>{
  const q='我把它全部入库了，库存都多了，柜台上没货';
  assert.match(operationGuidance(q)?.text ?? '',/变动记录.*没有后续业务.*原单/);
  assert.ok(checkAnswer('在库存报损里把多的数量减掉',['库存报损'],[],q));
  assert.equal(checkAnswer('先别报损，核对原单。',['原单'],[],q),undefined);
});

test('R01 录屏角标不证明未发药，商品已建档与重复入库分开处理',()=>{
  const image:VisionAnalysis={page:'药房',state:'药房红色数字角标',module:'药房',errorText:'',summary:'',issueType:'user_operation',reason:''};
  const badge=diagnosticFollowUp({image,previous:'',text:'怎么把这个标识去掉'});
  assert.ok(badge && 'guide' in badge);
  assert.match(badge.guide.text,/发药记录.*不要再发/);
  assert.doesNotMatch(badge.guide.text,/完成发药|点击发药|关掉/);
  const drug={...image,page:'库存信息' as const,state:'药品编辑',errorText:'该商品已建档'};
  const duplicate=diagnosticFollowUp({image:drug,previous:'',text:'显示药品重复'});
  assert.ok(duplicate && 'guide' in duplicate && duplicate.guide.id==='重复建档核对');
  const other=diagnosticFollowUp({image:drug,previous:'',text:'重复入库怎么退货'});
  assert.ok(!other || !('guide' in other) || other.guide.id!=='重复建档核对');
});

test('R01 录屏只有当前处方明确标记已退费时才引导核对原单',()=>{
  const image:VisionAnalysis={page:'问诊',state:'输注处方已退费',module:'问诊',errorText:'',summary:'',issueType:'user_operation',reason:''};
  const text='修改不了。\n[客户录屏抽帧，按时间顺序，只依据可见内容判断]';
  const result=billingNavigation(text,undefined,image);
  assert.ok(result && 'text' in result && /待收.*整单已退费.*药品未发或已退回/.test(result.text));
  const recorded='当前选中输液处方1中的马来酸氯苯那敏注射液行，该处方及下方输液处方2均显示“已退费”标签';
  const parsed=parseVision(JSON.stringify({...image,state:recorded}),2);
  assert.equal(parsed.state,recorded);
  assert.deepEqual(billingNavigation(text,undefined,parsed),result);
  for (const state of ['处方未见已退费','处方退费中','处方部分退费','处方','当前处方待收，另一张处方已退费',recorded+'，当前处方待收']) {
    assert.equal(billingNavigation(text,undefined,{...image,state,summary:'已退费'}),undefined);
  }
});

test('R01 收费截图中的打印与选药分开处理，禁用按钮不套用正常步骤',()=>{
  const image:VisionAnalysis={module:'收费与药房',page:'收费单',summary:'已收',state:'打印菜单',reason:'',issueType:'user_operation',errorText:''};
  const t='输液注射单怎么打印出来';
  assert.equal(operationGuidance(t,undefined,image)?.text,'在当前打印菜单里点【输液注射单】。');
  assert.equal(operationGuidance(t,undefined,{...image,disabledOrMissingControls:['打印']}),undefined);
  assert.match(operationGuidance('扫码枪扫不起',undefined,{...image,page:'零售收费',state:'药品搜索框'})?.text ?? '',/输入药名.*完整追溯码/);
});

test('R16 转写标签不影响挂号凭证判断，实际语音病历问题不转挂号',()=>{
  assert.match(registrationReply('[客户语音转文字]: 挂号小票能改成80吗') ?? '',/58 mm/);
  assert.equal(registrationReply('[客户语音转文字]: 挂号小票和语音病历有关系吗'),undefined);
});

test('R01 短指代有具体操作时继续检索，问题中的名称不充当菜单证据',()=>{
  assert.equal(hasSpecificOperationalQuestion('这个退费按钮怎么点不了'),true);
  assert.equal(hasSpecificOperationalQuestion('这个怎么弄'),false);
  assert.ok(checkAnswer('请点击【一键免单】',['原单查询'],[],'一键免单在哪里'));
  for (const t of ['不需要核对就可以直接删除','不会影响库存直接退药','不代表删不了就可以作废'])
    assert.ok(checkAnswer(t,['已收单查询'],[]));
  assert.equal(checkAnswer('不需要重复退药',['查询原单'],[]),undefined);
});

const bill: VisionAnalysis = {
  page: '收费单',
  module: '收费与药房',
  issueType: 'user_operation',
  errorText: '',
  reason: '',
  summary: '',
  state: '已收费，已发药',
  disabledOrMissingControls: ['退费（灰色）'],
};
const partial = {
  ...bill,
  state: '部分收费,未发药,应收140.00,实收100.00,剩余待收40.00',
  disabledOrMissingControls: ['整单议价（灰色）'],
};
test('R05 纯截图可识别退费按钮，已退药和未发药不重复退药', () => {
  const step = billingOperation('', undefined, bill);
  assert.ok(step && 'text' in step);
  assert.match(step.text, /【药房】.*【退药】.*【收费】.*【退费】/);
  assert.doesNotMatch(step.text, /[?？]/);
  for (const state of ['已退药', '未发药']) {
    const next = billingOperation('退费点不了', undefined, { ...bill, state: '已收费，' + state });
    assert.ok(next && 'text' in next && next.text.includes('不用再退药'));
  }
  for (const patch of [
    { conflict: true },
    { stepTransition: 'unrelated' as const },
    { state: '已执行' },
    { state: '欠费' },
    { disabledOrMissingControls: ['退费（缺失）'] },
    { errorText: '权限不足' },
  ])
    assert.equal(billingOperation('', undefined, { ...bill, ...patch }), undefined);
});
test('R05 同时退药只读明确勾选状态，不把未选中或标签当成开启', () => {
  for (const mode of ['未勾选退费同时退药', '退费同时退药：未勾选', '退费同时退药已关闭', '退费同时退药']) {
    const d = billingOperation('', undefined, {...bill,state:'已收费，已发药，'+mode});
    assert.ok(d && 'text'in d && /先退药再退费/.test(d.text),mode);
  }
  const d = billingOperation('退费点不了', undefined, {...bill,state:'已收费，已发药，退费同时退药：已勾选'});
  assert.ok(d && 'text'in d && /不要再单独退药/.test(d.text));
  const next = billingOperation('退费同时退药未勾选，退费点不了', {updatedAt:1,billing:{task:'refund',medicine:'issued',simultaneous:true}});
  assert.ok(next && 'text'in next && /先退药再退费/.test(next.text));
});
test('R06 修改实收的部分收费单只收差额，按收齐、退药、退费逐步推进', () => {
  const t = '实收改了想优惠，怎么弄';
  const guide = billingOperation(t, undefined, partial);
  assert.ok(guide && 'text' in guide);
  assert.match(guide.text, /全部收费.*只收剩余[\s\S]*退费退药[\s\S]*重新收费.*整单议价/);
  assert.doesNotMatch(guide.text, /欠费|[？?]/);
  let billing: BillingProgress | undefined = billingFacts(undefined, t, partial.state)?.state;
  assert.deepEqual(billing, { task: 'reprice', payment: 'partial', medicine: 'pending' });
  for (const [reply, match, skip] of [
    ['收齐了', /药房.*退药.*收费.*退费/, /全部收费/],
    ['已退药', /不用再退药.*点【退费】/, /先到【药房】/],
    ['已退费', /重新收费.*整单议价/, /点【退费】/],
  ] as const) {
    const next = billingStep(reply, { updatedAt: 1, billing });
    assert.ok(next && 'text' in next);
    assert.match(next.text, match);
    assert.doesNotMatch(next.text, skip);
    billing = billingFacts(billing, reply)?.state;
  }
});
test('R06 差额、筛选文本和冲突状态不直接引导补收', () => {
  for (const state of ['应收140实收100', '筛选：部分收费', '部分收费，欠费', '部分收费，已退费', '未收费']) {
    const r = billingOperation('实收改了想优惠', undefined, { ...partial, state });
    if (r && 'text' in r) assert.doesNotMatch(r.text, /全部收费/);
  }
  assert.ok(checkAnswer('直接修改实收金额，产生了40元欠费', [], [], '想改实收'));
  const blocked = billingOperation('我改了实收但已经付了', undefined, partial);
  assert.ok(blocked && 'reason' in blocked);
});
test('包装换算保留大小单位，不用药品规格或矛盾的总数计算', () => {
  for (const t of ['每板12粒，两板就是24粒', '一盒两板，每板12粒', '12粒×2板'])
    assert.match(packExample(t) ?? '', /最小包装数量填 24.*粒.*盒/);
  assert.match(packExample('一大包里面有30小袋') ?? '', /30.*小袋.*大包/);
  for (const t of ['12粒两板共30粒', '每天2粒一板', '0粒两板', '12mg两板', '0.5粒一板', '一盒24粒两板'])
    assert.equal(packExample(t), undefined);
});
test('R14 拆零锁定需明确修改意图和拆零记录，退货选择与负号核查分开', () => {
  const locked = directStockOperation(
    '改不了',
    { updatedAt: 1, workflowId: '拆零字段说明' },
    { ...bill, page: '库存信息', state: '', errorText: '有过拆零记录不支持修改最小包装数量' },
  );
  assert.ok(locked && 'text' in locked && locked.id === '拆零字段锁定');
  assert.match(locked.text,/记下.*数量.*盘点.*旧档库存调为0.*确认旧档库存为0.*删除旧档案.*重新建档.*采购入库/);
  const chapters=['最小包装数量修改','库存数量调整与盘点','拆零入库'];
  assert.match(checkAnswer(locked.text,[],[locked.id],'改不了')!,/缺少正式资料/);
  assert.equal(checkAnswer(locked.text,chapters,[locked.id],'改不了'),undefined);
  assert.ok(checkAnswer(locked.text,chapters,[],'改不了'));
  assert.ok(checkAnswer(locked.text+'直接删除旧档案。',chapters,[locked.id],'改不了'));
  for (const [t,errorText] of [
    ['改不了','最小包装禁止修改'],
    ['不想改','有过拆零记录不支持修改最小包装数量'],
    ['有待发药','有过拆零记录不支持修改最小包装数量'],
    ['改不了','没有拆零记录，不支持修改最小包装数量'],
  ] as const){
    const item=directStockOperation(t,current('拆零字段说明'),{...inventory,errorText});
    assert.ok(item&&'text'in item&&!/盘点|删除|重新建档/.test(item.text));
  }
  const first = directStockOperation('退货出库在哪里');
  assert.ok(first && 'id' in first);
  for (const [t, match] of [
    ['与入库一样?', /单号/],
    ['单个药退也行', /只勾/],
    ['数量为负数就成功了吗', /变动记录/],
  ] as const) {
    const next = directStockOperation(t, { updatedAt: 1, workflowId: first.id });
    assert.ok(next && 'text' in next);
    assert.match(next.text, match);
  }
  assert.equal(directStockOperation('已售出的怎么采购退货'), undefined);
});
test('R08 已收费采集自动上传，失败时分流并沿用最近一步，不能根据绑定或未验证判成功', () => {
  const a = directStockOperation('已经收费且追溯码已采集，怎么查看上传记录');
  assert.ok(a && 'text' in a && /自动上传.*码上放心.*上传记录/.test(a.text));
  assert.doesNotMatch(a.text, /[？?]/);
  assert.equal(directStockOperation('已收费但未采集追溯码会自动上传吗'), undefined);
  const b = directStockOperation('码上放心上传失败');
  assert.ok(b && 'id' in b && /失败原因/.test(b.text));
  const c = directStockOperation('还是失败', { updatedAt: 1, workflowId: b.id });
  assert.ok(c && 'reason' in c && /回执/.test(c.reason));
  const d = directStockOperation('码上放心上传失败，供应商名称错误');
  assert.ok(d && 'id' in d && /供应商全称/.test(d.text));
  const v = directStockOperation('追溯码部分验证是没出库吗');
  assert.ok(v && 'text' in v && /不能推断/.test(v.text));
});

const current = (workflowId: string) => ({ updatedAt: 1, workflowId });
const inventory: VisionAnalysis = {
  module: '库存管理', page: '库存信息', state: '', errorText: '', summary: '', reason: '', issueType: 'user_operation',
};

test('R02 可售差额取同一明细四项，缺失、混合单位和算术冲突均不能猜', () => {
  const state='在库19袋 禁售0袋 锁定1袋 可售18袋';
  assert.match(stockBreakdown(state)??'', /禁售0袋，锁定1袋.*可售18袋/);
  for(const input of [state.replace('19','18'),state.replace('禁售0袋',''),state.replace('袋','盒'),state+' 在库10袋',state.replace('19','1.9')])
    assert.equal(stockBreakdown(input),undefined);
  const r=operationGuidance('禁售了，我点解锁就好',current('可售库存占用'),{...inventory,state});
  assert.equal(r?.id,'可售库存明细');
  assert.doesNotMatch(r!.text,/点解锁|已经发药|[？?]/);
  assert.equal(operationGuidance('',undefined,{...inventory,summary:state}),undefined);
});

test('库存不足、零价、入库后为零是三个不同的证据',()=>{
  const sale={...inventory,page:'零售收费' as const};
  assert.match(operationGuidance('',undefined,{...sale,errorText:'库存不足'})!.text,/别提交收费/);
  assert.match(operationGuidance('',undefined,{...sale,formAnomaly:'单价为0，感叹号'})!.text,/不能判断缺货/);
  for(const price of ['10','0.50','0.001'])
    assert.equal(operationGuidance('',undefined,{...sale,formAnomaly:'单价为'+price+'，感叹号'}),undefined);
  assert.match(operationGuidance('入库后库存显示0',undefined,inventory)!.text,/别再入.*变动记录/);
  assert.equal(operationGuidance('入库后库存显示0.5',undefined,inventory),undefined);
  for(const patch of [{conflict:true},{state:'无权限'},{stepTransition:'unrelated' as const},{issueType:'system_bug' as const},{errorText:'服务器错误'}])
    assert.equal(operationGuidance('入库后库存为0',undefined,{...inventory,...patch}),undefined);
});

test('连续搜药失败先核类型再查流水，不建议重建或换药',()=>{
  const v={...inventory,page:'问诊' as const};
  const a=operationGuidance('刚才开还有，现在库存都没了',undefined,v)!;
  const b=operationGuidance('怎么又没了',current(a.id),v)!;
  const c=operationGuidance('刚才还开了',current(b.id))!;
  assert.match(b.text,/成药处方.*饮片/);
  assert.match(c.text,/变动记录/);
  for(const r of [a,b,c])assert.doesNotMatch(r.text,/删|重新入库|[?？]/);
  const herb=operationGuidance('有库存，开方调不出来',undefined,{...inventory,state:'类型 中药饮片'});
  assert.equal(herb?.id,'饮片处方入口');
  assert.equal(operationGuidance('换个问题，开方调不出来',current(a.id),v),undefined);
});

test('盘点截图与填表说明逐步推进，未匹配时不能直接入库',()=>{
  const range=operationGuidance('导入不了怎么办',undefined,{...inventory,errorText:'该库存不在盘点范围内'})!;
  const sheet=operationGuidance('',current(range.id),{...inventory,summary:'Excel 表格，实际包装数量'})!;
  const done=operationGuidance('填写过实际包装数量了',current(sheet.id))!;
  assert.match(done.text,/不用再发图/);
  assert.doesNotMatch(range.text+sheet.text+done.text,/[?？]/);
  const v={...inventory,page:'采购入库' as const,state:'未匹配'};
  const match=operationGuidance('怎么匹配',undefined,v)!;
  assert.match(operationGuidance('点保存？',current(match.id),v)!.text,/先点药名/);
  assert.match(operationGuidance('点保存？',current(match.id),{...v,state:''})!.text,/保存草稿不会完成入库/);
  assert.equal(operationGuidance('点保存？',undefined,v),undefined);
});

test('短追问绑定当前业务，授权和未证实的设备能力不越界',()=>{
  assert.equal(operationGuidance('什么信息啊'),undefined);
  const bind=operationGuidance('怎么对接码上放心')!;
  const next=operationGuidance('已入驻',current(bind.id))!;
  assert.match(operationGuidance('什么信息啊',current(next.id))!.text,/企业名称.*不用把账号或密钥/);
  assert.equal(operationGuidance('还没入驻',current(bind.id)),undefined);
  assert.equal(operationGuidance('绑定失败',current(bind.id)),undefined);
  assert.match(operationGuidance('平板能打印吗')!.text,/安卓.*不需要在电脑上设置型号.*苹果.*鸿蒙.*适配性/);
  assert.match(operationGuidance('怎么连接',current('平板打印'))!.text,/不需要在电脑上设置打印机型号.*直接用您的安卓平板或安卓手机连接上打印机/);
  assert.match(operationGuidance('iPad能连接打印机打印吗')!.text,/苹果平板（iPad）不支持.*不需要在电脑上设置型号/);
  assert.match(operationGuidance('鸿蒙平板可以打印吗')!.text,/鸿蒙系统的平板需要看系统适配性/);
  assert.match(operationGuidance('20×40',current('标签纸张'))!.text,/无法确认/);
  assert.equal(operationGuidance('怎么连接',current('标签纸张')),undefined);
  assert.equal(operationGuidance('小程序管理员怎么登录',undefined,inventory),undefined);
  assert.match(operationGuidance('小程序管理员怎么登录',undefined,{...inventory,page:'未知',summary:'检测下单 我的设备'})!.text,/检测.*光谱云诊/);
});

test('只读到锁定明细时不编造可售数字，缺单位和锁定超量均不采纳', () => {
  const check = (state:string) => operationGuidance('',undefined,{...inventory,state});
  const a=check('在库12盒 禁售0盒 锁定2盒');
  assert.match(a!.text,/锁定了 2盒/);
  assert.doesNotMatch(a!.text,/10盒/);
  assert.equal(check('在库12盒 禁售0盒 锁定13盒'),undefined);
  assert.equal(check('在库12盒 禁售0盒 锁定2'),undefined);
  assert.equal(check('在库12盒 禁售0盒 锁定2支'),undefined);
});
test('取消同时发药只说明下一笔设置，原单不撤回',()=>{
  const a=operationGuidance('完成收费后为什么自动发药');
  assert.equal(a?.id,'收费发药联动');
  const b=operationGuidance('怎么取消',current(a!.id));
  assert.match(b!.text,/下次.*勾去掉.*不会撤回/);
  assert.equal(operationGuidance('已经发了怎么取消',current(a!.id)),undefined);
  assert.equal(operationGuidance('怎么取消'),undefined);
});

test('问诊扫码从开方过渡到待收单，已收与补扫不套用新单路径', () => {
  const v = {...inventory,page:'问诊' as const};
  const start=operationGuidance('注射液怎么扫追溯码',undefined,v)!;
  assert.equal(start.id,'开方扫码入口');
  const partial = {...v, page:'未知' as const, module:'问诊', pageTitle:'输注处方'};
  assert.equal(operationGuidance('注射液怎么扫追溯码',undefined,partial)?.id,start.id);
  for (const screen of [{...partial,module:'收费'},{...partial,pageTitle:''},{...partial,state:'已收费'},{...partial,conflict:true}])
    assert.equal(operationGuidance('注射液怎么扫追溯码',undefined,screen),undefined);
  const middle=operationGuidance('没有入口',current(start.id))!;
  assert.match(middle.text,/电脑端.*手机端/);
  assert.match(operationGuidance('开方怎么扫',current(middle.id))!.text,/不用扫.*自动上传/);
  for(const prefix of ['已收费','已发药','入库','已售','拆零','权限不足'])
    assert.equal(operationGuidance(prefix+'怎么扫追溯码',undefined,v),undefined);
});

test('数据权限只解释可见范围，权限不足和其他模块不能触发',()=>{
  assert.match(operationGuidance('去掉管理员权限能屏蔽吗')!.text,/不受数据权限限制/);
  assert.equal(operationGuidance('管理员权限不足，怎么隐藏'),undefined);
  assert.equal(operationGuidance('就这个权限',current('入库后零库存')),undefined);
});

test('R02 库存悬浮框按同一行解释，先看两种待办，禁售和锁定分开处理',()=>{
  const v={...inventory,state:'在库库存量：20盒 禁售库存量：0盒 锁定库存量：1盒 可售库存：19盒'};
  const a=operationGuidance('为什么库存总量和可售库存不一样',undefined,v)!;
  assert.match(a.text,/锁定了 1盒.*待发药.*待收费.*都没有.*蓝色【解锁】/);
  assert.doesNotMatch(a.text,/采购入库|单价|批次|原单|进价/);
  assert.equal(checkAnswer(a.text,['库存信息'],[a.id]),undefined);
  assert.ok(checkAnswer('请点【解锁】',['库存信息'],[],'怎么解锁'));
  const b=operationGuidance('怎么处理',undefined,{...inventory,state:'在库20盒 禁售1盒 锁定0盒 可售19盒'})!;
  assert.doesNotMatch(b.text,/【解锁】/);
  assert.match(b.text,/禁售/);
  const c=operationGuidance('我点解锁就好了',current(a.id),v)!;
  assert.match(c.text,/不用再操作/);
  assert.doesNotMatch(c.text,/【解锁】/);
  for (const patch of [{conflict:true},{stepTransition:'unrelated' as const},{terminal:'手机' as const},{errorText:'权限不足'}])
    assert.equal(operationGuidance('库存锁定怎么解锁',undefined,{...v,...patch}),undefined);
});

test('R02 可售库存多轮排查承接短答，待办未排除不让客户点解锁',()=>{
  const start=operationGuidance('总库存和可售库存不一样')!;
  assert.match(start.text,/待发药.*待收费.*可售库存.*解锁/);
  const ctx=current(start.id);
  assert.match(operationGuidance('？',ctx)!.text,/药房.*收费/);
  for(const t of ['没有','都没有','待收费、待发药都没有','没有待收费也没有待发药','我查过了，待发药和待收费都没有啊','两边我都看了，都没单'])
    assert.match(operationGuidance(t,ctx)!.text,/库存信息.*鼠标.*可售库存.*蓝色【解锁】/);
  for(const t of ['有','有待收费的','待发药还有','没有待发药的，还有待收费的','不确定','找不到采购入库单'])
    assert.doesNotMatch(operationGuidance(t,ctx)!.text,/【解锁】/);
  const b=operationGuidance('没有待发药的',ctx)!;
  assert.match(b.text,/【收费】/);
  assert.doesNotMatch(b.text,/【解锁】/);
  assert.match(operationGuidance('也没有',current(b.id))!.text,/【解锁】/);
  assert.match(operationGuidance('没有待收费',current(b.id))!.text,/【解锁】/);
  assert.match(operationGuidance('待收费也没有',current(b.id))!.text,/【解锁】/);
  assert.doesNotMatch(operationGuidance('待收费还有一笔',current(b.id))!.text,/【解锁】/);
  assert.equal(operationGuidance('没有'),undefined);
  assert.equal(operationGuidance('没有',current('拍单匹配')),undefined);
});

test('入库后查不到库存优先按药名查流水，原采购单找不到也能继续',()=>{
  const a=operationGuidance('入库后库存怎么还是0')!;
  const b=operationGuidance('我找不到那张采购入库单',current(a.id))!;
  const c=directStockOperation('药师帮有数量，其他公司入库是0')!;
  for(const r of [a,b,c]){
    assert.ok('text' in r);
    assert.match(r.text,/库存信息.*药.*变动记录/);
    assert.doesNotMatch(r.text,/【采购入库】|找到原单/);
  }
});

test('R03 发药列表不等于某款药已发，禁止符号不触发退费或重复出库',()=>{
  const visit={...bill,page:'药房' as const,state:'成药处方',summary:'发药记录列表'};
  const a=billingNavigation('这盒药不能重新发药吗',undefined,visit);
  assert.ok(a&&'text'in a);
  assert.match(a.text,/发药记录.*已发过的药不要再发/);
  assert.doesNotMatch(a.text,/这项已发药|这款药已发|点【退费】/);
  const b=billingNavigation('勾选不了，鼠标显示禁止符号',current(a.workflow));
  assert.ok(b&&'text'in b);
  assert.match(b.text,/库存不足.*还没有这款药.*采购入库.*药房/);
  assert.doesNotMatch(b.text,/退费|退药|已发药|[?？]/);
  const c=billingNavigation('需要退费吗',current(b.workflow));
  assert.ok(c&&'text'in c);
  assert.match(c.text,/不用.*退费.*补足.*药房/);
  assert.doesNotMatch(c.text,/点【退费】|【退药】/);
  for(const [state,match] of [['已发药',/别再发/],['已收费，待发药',/待交付|未交付/]] as const){
    const r=billingNavigation('可以重新发药吗',undefined,{...visit,state});
    assert.ok(r&&'text'in r);
    assert.match(r.text,match);
  }
  assert.equal(billingNavigation('需要退费吗',current('挂单修改')),undefined);
});

test('R02 口述在库和可售差额，只问没排除的待办，零锁定不解锁',()=>{
  const first=operationGuidance('库存信息里在库20，可售19，锁定1，没有待收费')!;
  assert.match(first.text,/药房.*待发药/);
  assert.doesNotMatch(first.text,/待收费|【解锁】/);
  assert.match(operationGuidance('也没有待发药',current(first.id))!.text,/有锁定数量.*【解锁】/);
  assert.doesNotMatch(operationGuidance('在库20盒，可售19盒，锁定0')!.text,/【解锁】/);
  assert.equal(operationGuidance('在库20盒，可售20盒'),undefined);
  assert.equal(operationGuidance('在库20盒，可售19支'),undefined);
});

test('R03 已说明库存充足或截图显示可售足够时，先核对档案不重复采购',()=>{
  for(const result of [
    billingNavigation('药房待发药的药品勾选不了，库存充足'),
    billingNavigation('无法勾选',undefined,{...bill,page:'药房',state:'待发药，可售库存足够'}),
  ]) {
    assert.ok(result && 'text' in result);
    assert.match(result.text,/别重复入库.*规格.*厂家.*可售/);
    assert.doesNotMatch(result.text,/采购入库/);
  }
});

test('R03 发药缺货看勾选框和提示，补库存后回到原单，已有库存不重复入库',()=>{
  const image={...bill,page:'药房' as const,state:'待发药',disabledOrMissingControls:['药品勾选框置灰']};
  for(const [text,v] of [['',image],['发药时无法勾选',undefined],['这药没有库存怎么发药',undefined],
    ['',{...image,disabledOrMissingControls:[],popupErrorText:'库存不足'}]] as const){
    const a=billingNavigation(text,undefined,v);
    assert.ok(a&&'text'in a&&/采购入库.*药房/.test(a.text),text);
  }
  const f=current('发药勾选受限');
  const b=billingNavigation('怎么补库存',f);
  assert.ok(b&&'text'in b&&/新增采购入库.*实际到货/.test(b.text));
  const c=billingNavigation('已经入库了',current(b.workflow));
  assert.ok(c&&'text'in c&&/回【药房】/.test(c.text));
  const d=billingNavigation('明明有库存，还是勾不上',f);
  assert.ok(d&&'text'in d&&/别重复入库.*规格.*厂家/.test(d.text));
  const issued=billingNavigation('发药没法勾选',undefined,{...image,state:'已发药'});
  assert.ok(issued&&'text'in issued&&!/采购入库/.test(issued.text));
  for(const t of ['退药无法勾选','退费不能勾选','无法勾选','收费提示库存不足','库存不足要调价吗'])
    assert.equal(billingNavigation(t),undefined);
  assert.equal(billingNavigation('',undefined,{...image,conflict:true}),undefined);
  assert.equal(billingNavigation('患者不要了，需要退费吗',f),undefined);
  assert.equal(billingNavigation('发药按钮灰色',undefined,{...image,disabledOrMissingControls:['发药按钮灰色']}),undefined);
  assert.equal(billingNavigation('',undefined,{...image,errorText:'库存不足，权限异常'}),undefined);
});

test('R04 挂单按零售、处方、项目分流，连续短答沿用来源',()=>{
  const a=billingNavigation('挂单以后怎么提取？要修改');
  assert.ok(a&&'text'in a);
  assert.match(a.text,/零售.*挂单.*药品.*项目.*处方.*问诊/);
  const b=billingNavigation('零售开的单',current(a.workflow));
  assert.ok(b&&'text'in b);
  assert.match(b.text,/零售.*药品和项目.*挂单/);
  const more=billingNavigation('那再加药呢',current(b.workflow));
  assert.ok(more&&'text'in more);
  assert.doesNotMatch(more.text,/问诊|还款|重开/);
  const c=billingNavigation('是医生开的处方，要加个药',current(a.workflow));
  assert.ok(c&&'text'in c);
  assert.match(c.text,/问诊.*原处方.*保存/);
  const project=billingNavigation('那加个项目呢',current(c.workflow));
  assert.ok(project&&'text'in project);
  assert.match(project.text,/挂单.*项目/);
  assert.doesNotMatch(project.text,/问诊/);
  const back=billingNavigation('那加药呢',current(project.workflow));
  assert.ok(back&&'text'in back&&/问诊/.test(back.text));
  const pay=billingNavigation('挂单怎么继续收费');
  assert.ok(pay&&'text'in pay&&/继续收款/.test(pay.text));
  assert.equal(billingNavigation('欠费单能加药吗',current(a.workflow)),undefined);
  assert.equal(billingNavigation('挂单之后怎么修改金额'),undefined);
  assert.equal(billingNavigation('挂单提取要修改',undefined,{...bill,state:'已执行'}),undefined);
  assert.equal(billingNavigation('要加药',current('发药明细核对')),undefined);
});

test('R03 明确已补库存后仍打不上勾，检查同一药品的可售数',()=>{
  const a=billingNavigation('发药时这个药不能打勾')!;
  assert.match(a.text,/库存不足/);
  for(const t of ['补好了还是发不了','库存已经补了还是勾选不了']){
    const b=billingNavigation(t,current(a.workflow))!;
    assert.match(b.text,/别重复入库.*规格.*厂家.*可售库存/);
    assert.doesNotMatch(b.text,/采购入库/);
  }
});
test('R04 项目和药品切换时保留挂单来源',()=>{
  const project=billingNavigation('我只想加项目找不到',current('挂单处方修改'))!;
  assert.match(project.text,/收费.*挂单.*项目/);
  assert.doesNotMatch(project.text,/问诊/);
  assert.match(billingNavigation('那药呢',current(project.workflow))!.text,/问诊.*保存/);
  assert.doesNotMatch(billingNavigation('药品呢',current('挂单零售项目'))!.text,/问诊/);
});
test('R04 截图明确单据来源就直接指路，局部截图不推断零售',()=>{
  const v={...bill,page:'零售收费' as const,state:'已挂单',disabledOrMissingControls:[]};
  const retail=billingNavigation('能加药吗',undefined,v);
  assert.ok(retail&&'text'in retail&&/直接加药品和项目/.test(retail.text));
  assert.doesNotMatch(retail.text,/问诊/);
  const rx=billingNavigation('加药和项目怎么弄',undefined,{...v,state:'处方单，已挂单'});
  assert.ok(rx&&'text'in rx&&/问诊.*只能加项目.*不能加药/.test(rx.text));
  const cropped=billingNavigation('能加药吗',undefined,{...v,summary:'仅显示底部收费按钮'});
  assert.ok(cropped&&'text'in cropped&&/零售.*处方/.test(cropped.text));
  assert.ok(checkAnswer('到挂单里直接加药',[],[],'处方挂单怎么加药'));
});

test('R07 已收费待发图引导药房采集，筛选、已发、部分收费或已采不套用',()=>{
  const v={...bill,state:'已收费，待发药，已采0',disabledOrMissingControls:[]};
  const a=directStockOperation('',undefined,v);
  assert.ok(a&&'text'in a&&/药房.*发药时.*扫/.test(a.text));
  const follow=directStockOperation('在哪扫',current(a.id));
  assert.ok(follow&&'text'in follow&&/药房/.test(follow.text));
  for (const state of ['部分收费，待发药','已收费，未发药，已采1','已收费，未发药，已采集','已收费，未发药，已采：2','已发药，已收费','筛选：已收费，未发药','已收费，未发药，部分已发药']){
    const r=directStockOperation('漏扫了追溯码',undefined,{...v,state});
    assert.ok(!r||!('id'in r)||r.id!=='药房发药采码',state);
  }
});

test('R08 绑定默认开启，销售发药关闭时不承诺自动上传',()=>{
  for(const t of ['码上放心绑定后会默认自动上传吗','追溯码开启自动上传是默认的吗']){
    const a=directStockOperation(t);
    assert.ok(a&&'text'in a&&/默认开启.*关闭后.*不会/.test(a.text),t);
  }
  const a=directStockOperation('已收费已采集追溯码，自动上传关了还能上传吗');
  assert.ok(a&&'text'in a&&/不会自动上传.*销售发药/.test(a.text));
  const off=directStockOperation('关了还会传吗', current('平台上传销售'));
  assert.ok(off&&'text'in off&&/不会自动上传/.test(off.text));
  const earlier=directStockOperation('我打开了，之前的会补传吗', current('平台上传关闭'));
  assert.ok(earlier&&'text'in earlier&&/码上放心.*原收费日期.*上传记录/.test(earlier.text));
  assert.doesNotMatch(earlier.text,/自动补传|一定会/);
  const missing=directStockOperation('已收费已采集，码上放心为什么没上传');
  assert.ok(missing&&'text'in missing&&/销售发药.*关闭后不会自动上传/.test(missing.text));
  const screen={...bill,page:'码上放心' as const,state:'销售发药：未勾选，追溯码入库：已勾选'};
  const b=directStockOperation('',undefined,screen);
  assert.ok(b&&'text'in b&&/不会自动上传/.test(b.text));
  const c=directStockOperation('',undefined,{...screen,state:'销售发药：已勾选，追溯码入库：未勾选'});
  assert.ok(!c||!('id'in c)||c.id!=='平台上传关闭');
});

test('R01 改处方先恢复待收，双处方不把未标注的项目当成待收',()=>{
  const a=billingNavigation('怎么修改处方，退费就是作废处方吗');
  assert.ok(a&&'text'in a);
  assert.match(a.text,/不会作废处方.*退药.*退费.*重新收费.*待收.*问诊.*保存/);
  const second={...bill,page:'问诊' as const,state:'成药处方1已退费，成药处方2未见标签'};
  const b=billingNavigation('能在原处改吗',current(a.workflow),second);
  assert.ok(b&&'text'in b);
  assert.match(b.text,/两张处方.*若另一张.*待收/);
  const short={...second,state:'成药处方1已退费，包含多项药品',summary:'问诊中有成药处方1和成药处方2'};
  const cropped=billingNavigation('重新下还是原来的地方可以改',current(a.workflow),short);
  assert.ok(cropped&&'text' in cropped);
  assert.equal(cropped.workflow,b.workflow);
  const unknown=billingNavigation('原处改吗',current(a.workflow),{...short,state:'',summary:'处方1已退费处方2待收'});
  assert.ok(unknown&&'text' in unknown);
  assert.doesNotMatch(unknown.text,/图里有两张|已经待收/);
  assert.doesNotMatch(b.text,/已经待收|处方2是待收|点【退费】/);
  const c=billingNavigation('改不了',current(b.workflow));
  assert.ok(c&&'text'in c);
  assert.match(c.text,/执行/);
  assert.doesNotMatch(c.text,/点【退费】|新开/);
  const d=billingNavigation('待收',current(a.workflow));
  assert.ok(d&&'text'in d);
  assert.doesNotMatch(d.text,/重新收费|点【退费】/);
  const stuck=billingNavigation('点了重新收费还是改不了',current(a.workflow));
  assert.ok(stuck&&'reason'in stuck);
});

test('收费导航不覆盖支付异常、换单、权限、退药撤回和重复提交',()=>{
  for (const t of ['退费后怎么重新收费，钱已经扣款','另一笔已收费怎么修改处方','已退药不退了怎么重新发药','退费后修改处方权限不足','部分收费怎么修改处方','退费中怎么重新收费','没有可退费的项目怎么重新收费','已收费改处方，怎么吃']) {
    assert.equal(billingNavigation(t),undefined,t);
  }
  for(const patch of [{conflict:true},{stepTransition:'unrelated' as const},{issueType:'system_bug' as const},{errorText:'服务器错误'}])
    assert.equal(billingNavigation('退费后重新收费',undefined,{...bill,...patch}),undefined);
  assert.equal(billingNavigation('退费后重新收费',{updatedAt:1,askedSlots:['paymentResult']}),undefined);
});

test('平板收费明细不展示用法时定位原处方，不回答用药问题',()=>{
  const a=billingNavigation('iPad上收费不显示处方');
  assert.ok(a&&'text'in a);
  const b=billingNavigation('就是这种的',current(a.workflow),{...bill,page:'未知',state:'',summary:'局部药品明细'});
  assert.ok(b&&'text'in b);
  const c=billingNavigation('不显示怎么服用',current(b.workflow));
  assert.ok(c&&'text'in c);
  assert.match(c.text,/原处方.*医生.*不要按收费数量推算/);
  assert.equal(billingNavigation('这个药怎么服用',current(b.workflow)),undefined);
  assert.equal(billingNavigation('不显示怎么服用',current('挂单说明')),undefined);
});

test('退费改方后只截问诊菜单也能继续指路，不能套用其他模块或推断已待收',()=>{
  const screen={...bill,page:'未知' as const,module:'问诊',state:'',summary:'导航栏红框标记了问诊菜单'};
  const a=billingNavigation('这里吗',current('原单处方修改'),screen);
  assert.ok(a&&'text'in a);
  assert.equal(a.workflow,'原单问诊入口');
  assert.match(a.text,/还显示“已退”/);
  assert.equal(billingNavigation('这里吗',current('原单处方修改'),{...screen,module:'收费'}),undefined);
  assert.equal(billingNavigation('这里吗',undefined,screen),undefined);
});

test('重收按钮受限与截图只有药品行分开处理，避免无依据重收',()=>{
  assert.equal(billingNavigation('退费后右下角的重新收费怎么点不了'),undefined);
  const v={...bill,state:'两项已退费',disabledOrMissingControls:['重新收费（灰色）']};
  const blocked=billingNavigation('这里吗',current('原单重新收费'),v);
  assert.ok(blocked&&'reason'in blocked);
  const lines=billingNavigation('',current('原单重新收费'),{...v,disabledOrMissingControls:[]});
  assert.ok(lines&&'text'in lines);
  assert.doesNotMatch(lines.text,/整单已退完|退费成功|已完成退药/);
});

test('连续图中自验证提示不会原样重复上一轮，检验下单不让客户发患者资料',()=>{
  const start=directStockOperation('未验证是追溯码未出库吗');
  assert.ok(start&&'id'in start);
  const r=directStockOperation('我验证了',current(start.id),{...inventory,page:'码上放心',state:'本企业入库自验证结果，若单据涉及追溯码拆零'});
  assert.ok(r&&'text'in r);
  assert.match(r.text,/包装层级/);
  assert.notEqual(r.text,start.text);
  const v={...inventory,page:'未知' as const,pageTitle:'检验下单',terminal:'手机' as const};
  const a=operationGuidance('另一部手机不能登录小程序')!;
  const b=operationGuidance('是',current(a.id),v)!;
  assert.match(b.text,/不用填患者资料/);
  assert.equal(operationGuidance('是',current(a.id),{...v,conflict:true}),undefined);
});

test('R01 零售价局部截图能继续排查，不把零价当缺货或把新话题当旧单',()=>{
  const v:VisionAnalysis={...bill,page:'未知',state:'药品单价￥0.00',formAnomaly:'有感叹号',disabledOrMissingControls:[]};
  assert.ok(hasPriceWarning(v));
  const a=operationGuidance('',undefined,v)!;
  assert.match(a.text,/单价为零.*可售数量/);
  assert.match(operationGuidance('库存里面又有',current(a.id))!.text,/批次/);
  for(const state of ['单价0.01','已收费，单价0','单价0，未见感叹号'])
    assert.equal(hasPriceWarning({...v,state}),false);
  assert.equal(operationGuidance('',undefined,{...v,stepTransition:'unrelated'}),undefined);
  assert.equal(operationGuidance('',undefined,{...v,conflict:true}),undefined);
});

test('R01 收费弹窗只用同一行的规格和可售数，不能跨行、跨单位比较',()=>{
  assert.match(salePackShortage('药品 24支/盒，可售库存为7支')!,/每盒24支.*7支.*不够一盒/);
  for(const text of ['30袋/包,可售30袋','30袋/包,可售6包','30袋/包,可售6袋,20袋/包','30袋/包，另一行可售6袋','30袋/包,可售6.5袋'])
    assert.equal(salePackShortage(text),undefined);
});

test('R01 同一收费项目的另一行不等于换单，未标记行不能推断整单已退',()=>{
  const v:VisionAnalysis={...bill,page:'未知',disabledOrMissingControls:[],state:'一行未见标签，另一行已退费'};
  const r=billingNavigation('',current('原单重新收费'),v);
  assert.ok(r&&'text'in r&&/已退费.*待收/.test(r.text)&&!/[？?]|整单已退/.test(r.text));
  assert.equal(billingNavigation('另一笔单',current('原单重新收费'),v),undefined);
});

test('R01 间歇打印按新增条件推进，不重复问预览，换题时结束',()=>{
  const a=operationGuidance('最近打印点不了，打印机没问题')!;
  const b=operationGuidance('有时点不动，打不出来',current(a.id))!;
  const c=operationGuidance('昨天也这个时间段打印不了',current(b.id))!;
  assert.match(b.text,/测试页/);
  assert.match(c.text,/具体时间/);
  assert.doesNotMatch(c.text,/预览|[？?]/);
  assert.equal(operationGuidance('换个问题，收费失败',current(c.id)),undefined);
});

test('R08 补图的上传和验证数量不能证明上传成功，开关条件不能漏',()=>{
  const v:VisionAnalysis={...inventory,page:'码上放心',state:'上传数量 3 已验证数量 2'};
  assert.equal(uploadCounts(v),true);
  const next=directStockOperation('',current('平台上传失败'),v);
  assert.ok(next&&'text'in next&&/失败.*提示/.test(next.text)&&!/换题|上传成功/.test(next.text));
  assert.equal(uploadCounts({...v,page:'库存信息'}),false);
  assert.equal(uploadCounts({...v,conflict:true}),false);
  assert.ok(checkAnswer('已收费且已采码的销售单会自动上传。',[],[],'码上放心怎么上传'));
  assert.equal(checkAnswer('开关开启时，已收费且已采码的销售单会自动上传。',[],[],'码上放心怎么上传'),undefined);
});

test('R12 对接设置和等待审核给下一步，不替监管端确认收件',()=>{
  const a=operationGuidance('码上放心能连接到当地药监局吗')!;
  const b=operationGuidance('怎么连？',current(a.id))!;
  const c=operationGuidance('入驻码上放心，在等待审核',current(b.id))!;
  assert.match(a.text,/可以对接.*对接设置/);
  assert.match(b.text,/平台.*开关/);
  assert.match(c.text,/等.*审核通过/);
  assert.doesNotMatch(c.text,/证件|手机号/);
  assert.equal(operationGuidance('码上放心对接药监局了但查不到记录'),undefined);
  assert.equal(operationGuidance('怎么连？'),undefined);
});

test('R13 档案标识码只维护一次，销售按实际药盒采集',()=>{
  const v:VisionAnalysis={...inventory,state:'追溯码标识码（前7位）已录入1'};
  const a=directStockOperation('每一盒都要扫吗',undefined,v);
  assert.ok(a&&'text'in a);
  assert.match(a.text,/维护一次.*新增.*完整追溯码/);
  assert.doesNotMatch(a.text,/[？?]/);
  assert.equal(directStockOperation('每一盒都要扫吗',undefined,{...v,state:'库存总量 1盒'}),undefined);
});
