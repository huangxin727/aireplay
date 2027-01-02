import { interpretScreenshot } from '../src/ai/screenshot.js';
import { mergeVisionStageResults, parseVision, shouldRunStage2Vision } from '../src/ai/vision.js';
import { billingFacts } from '../src/domain/billingProgress.js';
import { checkAnswer } from '../src/ai/answerCheck.js';
import { startsNewTask } from '../src/ai/conversation.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { confirmedGuidance, renewalRequest } from '../src/ai/confirmedGuidance.js';
import { ruleInstructions } from '../src/domain/supportPolicy.js';
import { loadCollectHandoffFlows, matchCollectHandoffFlow } from '../src/kb/collectHandoff.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { operationGuidance } from '../src/ai/operationGuidance.js';
import { stockScreenGuide } from '../src/ai/stockScreenGuide.js';
import type { VisionAnalysis } from '../src/ai/vision.js';
import { openingQuestion } from '../src/ai/turnBoundary.js';
import { loadConfig } from '../src/config/env.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';

const screen = (fields: Partial<VisionAnalysis>): VisionAnalysis => ({
  module: '库存管理',
  issueType: 'user_operation',
  reason: '',
  summary: '',
  errorText: '',
  ...fields,
});

function conversation(previous?: [string, string], observeVision?: (text?:string) => void) {
  const config = loadConfig();
  Object.assign(config.kb, { enabled: true, dir: '' });
  config.vision.enabled = true;
  const store = new InMemorySessionStore();
  let snapshot: VisionAnalysis | undefined;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: new KnowledgeBaseRetriever([{ id: 'guide', source: '手册', isFaq: false, content: '库存' }]),
    replyGenerator: {
      async generateReply() {
        return '';
      },
    },
    visionAnalyzer: {
      async analyze(input) {
        observeVision?.(input.userText);
        assert.ok(snapshot);
        return snapshot;
      },
    },
  });
  if (previous) bot.recordExchange('s', ...previous);
  return async (userText: string, image?: VisionAnalysis) => {
    snapshot = image;
    const d = await bot.decide({
      sessionId: 's',
      uid: 'same',
      userText,
      deferState: true,
      images: image ? ['data:image/png;base64,AA=='] : undefined,
      expectedImages: image ? 1 : 0,
    });
    if (d.action === 'reply')
      bot.recordExchange('s', userText, d.replyText, undefined, !!image, d.vision, {
        clarification: d.source === 'clarify',
        workflowIds: d.workflowIds,
        askedSlot: d.askedSlot,
        progressPatch: d.progressPatch,
      });
    return d;
  };
}

test('R19 采购单已入库完成的拦截不直接改其他订单状态',async()=>{
  const d=await conversation()('怎么处理',screen({page:'采购入库',popupErrorText:'该采购单已入库完成，不可重复入库'}));
  assert.match(d.replyText!,/别再提交.*变动记录.*批号/);
  assert.doesNotMatch(d.replyText!,/已手动入库|去录入/);
});

test('R78 按码上放心本单上传报错区分八类原因，不套用普通销售和其他平台',async()=>{
  for(const [error,expected] of [
    ['追溯码未激活',/供货方.*激活/],['追溯码已注销',/注销.*供货方/],
    ['追溯码格式错误（未通过码制校验）',/实物.*完整/],['同一单据内追溯码重复',/原单采集明细/],
    ['追溯码已销售',/销售记录.*拆零/],['同时上传上下级包装码',/整箱.*包装层级/],
    ['流向重复',/已有的流向记录/],['单据编号或内容重复',/已有单据和处理结果/],
  ] as const){
    const d=await conversation()('怎么处理',screen({pageTitle:'码上放心上传记录',popupErrorText:error}));
    assert.match(d.replyText!,expected);
    assert.match(d.replyText!,/先别直接删码.*代扫.*强制重传/);
  }
  for(const text of ['药品已销售漏扫追溯码','码上放心追溯码已销售后漏扫','普通采购单据编号重复','医保上传追溯码格式错误','怎么查码上放心已销售的追溯码'])
    assert.notEqual(confirmedGuidance({text})?.id,'R78');
});
test('R79 平台限流或没有最终结果不重传，核实仍不明转人工，换单不沿用',async()=>{
  for(const text of ['码上放心上传被限流了','码上放心平台服务暂时异常','追溯码上传暂未获取最终处理结果'])
    assert.equal(confirmedGuidance({text})?.id,'R79');
  const ask=conversation();
  const d=await ask('怎么办',screen({popupErrorText:'未能获取平台最终处理结果，不代表上传失败，请勿重复上传。'}));
  assert.match(d.replyText!,/不能认定上传失败.*不要重复上传.*稍后.*原单/);
  const e=await ask('核对过了，还是没有结果');
  assert.equal(e.action,'handoff');assert.match(e.replyText!,/原单.*转人工/);
  for(const text of ['支付平台限流','平台异常','医保上传平台异常','码上放心入驻审核暂时异常'])
    assert.notEqual(confirmedGuidance({text})?.id,'R79');
});

test('R75 入库数量录错不直接退货，确认实退给供应商才给单项退货步骤',async()=>{
  const ask=conversation();
  const d=await ask('拍照的盒数不对已经入库了，可以单个退货吗',screen({page:'采购入库',state:'已入库'}));
  assert.match(d.replyText,/核对原采购入库单.*先别操作退货/);
  assert.doesNotMatch(d.replyText,/点【退货】/);
  const e=await ask('确实要退给供应商');
  assert.match(e.replyText,/只退其中一项.*可退范围.*下一步.*扣减库存/);
  for(const text of ['患者退药怎么退','已经卖了还可以单个采购退货吗','采购退货怎么取消'])
    assert.notEqual(confirmedGuidance({text})?.id,'R75');
});
test('R76 自定义支付方式只作记录，不承诺平台到账',async()=>{
  const d=await conversation()('有个抖音平台收费，能否新增加收费方式');
  assert.match(d.replyText,/管理.*收费设置.*收费方式.*自定义.*启用.*保存.*不代表/);
  assert.notEqual(confirmedGuidance({text:'怎么添加支付方式并开通平台扣款'})?.id,'R76');
});
test('R77 仅普通自费单分两种方式支付，核清第一笔再收剩余款',async()=>{
  const d=await conversation()('收费设置在哪里 一笔费用使用两种支付方式如何进行收费');
  assert.match(d.replyText,/普通自费.*第一种.*收款成功.*部分收费.*继续收费.*只收剩余/);
  const partial=confirmedGuidance({text:'普通自费怎么用两种方式付款',image:screen({bill:{payment:'部分收费',rows:[],empty:false,paidListVisible:false}})});
  assert.ok(partial && 'text' in partial);
  assert.match(partial.text,/确认第一笔.*继续收费/);
  assert.doesNotMatch(partial.text,/先选第一种/);
  assert.notEqual(confirmedGuidance({text:'两种方式付款',image:screen({popupErrorText:'交易处理中'})})?.id,'R77');
  for (const head of ['欠费','已扣款但是不明','医保','要优惠','已经退费','手机','已收费','已付款','结果不明','交易处理中'])
    assert.notEqual(confirmedGuidance({text:head+'可以用两种支付方式吗'})?.id,'R77');
});
test('R71 药师帮原单先匹配再补码，不套用已入库和缺日期的场景',async()=>{
  const d=await conversation()('电脑药师帮订单没带追溯码怎么补齐');
  assert.match(d.replyText,/未完成.*非总部.*开启入库采码.*全部商品.*发货单.*不要另建/);
  const e=await conversation()('这个怎么操作',screen({page:'采购入库',errorText:'请先完成所有商品的库存匹配，再从码上放心补齐'}));
  assert.match(e.replyText,/匹配到库存档案/);
  assert.notEqual(confirmedGuidance({text:'药师帮订单缺批号怎么填',image:screen({state:'从码上放心补齐追溯码'})})?.id,'R71');
  for(const text of ['手机药师帮订单没带追溯码怎么补齐','药师帮已经入库了怎么补齐追溯码','药师帮订单没带出日期'])
    assert.notEqual(confirmedGuidance({text})?.id,'R71');
  assert.doesNotMatch((await conversation()('总部的药师帮订单怎么补齐追溯码')).replyText,/再点/);
});
test('R72 器械标识码最多十四位，药品仍按 R13，不指导换绑',async()=>{
  const d=await conversation()('库存档案里医疗器械的追溯码标识码也填前7位吗');
  assert.match(d.replyText,/最多 14 位.*药品档案才取前 7 位.*不能代替/);
  for(const text of ['药品标识码填几位','器械标识码已绑定怎么换绑'])assert.notEqual(confirmedGuidance({text})?.id,'R72');
});
test('R73 报损采码差异先核对实物和合计，仍不一致保留原单转人工',async()=>{
  const ask=conversation();
  const d=await ask('提示这个',screen({popupErrorText:'追溯码采集数量与报损数量不一致，请核对。'}));
  assert.match(d.replyText,/实物.*各追溯码.*相加.*其他盒.*不要重复/);
  const e=await ask('核对过了，还是对不上');
  assert.equal(e.action,'handoff');assert.match(e.replyText!,/保留.*报损单.*转人工/);
  assert.notEqual(confirmedGuidance({text:'盘点时账实数量不一致'})?.id,'R73');
});
test('R74 发药单明细归属拦截不走库存不足，原单仍不匹配转人工',async()=>{
  const ask=conversation();
  const d=await ask('发药单明细和发药单不匹配');
  assert.match(d.replyText,/别重复发药.*患者.*原发药单.*药品/);
  assert.doesNotMatch(d.replyText,/库存|入库|重新收费/);
  const e=await ask('核对了还是不匹配');
  assert.equal(e.action,'handoff');assert.match(e.replyText!,/保留原发药单/);
  assert.notEqual(confirmedGuidance({text:'发药按钮点不了'})?.id,'R74');
});

test('R66 采购单同药按批次分行，赠品进价为零，不要求退货或重复建档',async()=>{
  const ask=conversation();
  const d=await ask('采购入库单同一种药有两个批次，能添加两行吗？');
  assert.match(d.replyText,/多次添加.*每行对应一个批次.*批号.*进价.*数量/);
  assert.doesNotMatch(d.replyText,/退货|填 0/);
  const gift=await ask('那买赠的呢？');
  assert.match(gift.replyText,/赠品另加一行.*进价填 0/);
  const mixed=await conversation()('一张单子上两个一样的药，另一个不能入库，买赠怎么录？');
  assert.match(mixed.replyText,/同一张采购入库单.*不用重复建档.*同批次.*赠品.*进价填 0/);
  assert.doesNotMatch(mixed.replyText,/退货|作废/);
  for(const text of ['不同药品有两行怎么入库','另一个单子赠品进价如何填写','赠品已经入库了进价填错了','同一药品两行入库后如何退货','销售买赠怎么收费','同一种药分两行开处方'])
    assert.notEqual(confirmedGuidance({text})?.id,'R66');
});

test('R67 手机码上放心直接勾选发货单，不能跨端重复入库',async()=>{
  const ask=conversation(['有没有简单的入库方法','请问是哪种方式呢']);
  const d=await ask('手机入库可以对接马上放心平台一件入库吗');
  assert.match(d.replyText,/App【库存】→【码上放心入库】.*勾选.*发货单.*【导入选中订单】.*不要重复/);
  assert.doesNotMatch(d.replyText,/电脑|先手动|不支持|拍单入库/);
  assert.equal(confirmedGuidance({text:'码上放心发货单怎么导入',image:screen({terminal:'手机',page:'采购入库'})})?.id,'R67');
  assert.equal(confirmedGuidance({text:'手机端呢',state:{workflowId:'R33',updatedAt:1}})?.id,'R67');
  for(const text of ['电脑码上放心入库怎么导入发货单','手机码上放心入库找不到发货单','手机上已手动入库还要导入码上放心发货单吗','手机码上放心入库上传失败','手机药师帮发货单怎么导入'])
    assert.notEqual(confirmedGuidance({text})?.id,'R67');
});

test('R68 码上放心审核驳回先查失败原因并转人工，不重新收集资料',async()=>{
  const d=await conversation()('老师，码上放心的审核没有通过，能帮忙吗？');
  assert.equal(d.action,'handoff');
  assert.match(d.replyText!,/先查看.*失败原因.*转人工/);
  assert.doesNotMatch(d.replyText!,/请提供|发给我|营业执照|等待审核/);
  const s=await conversation()('这个怎么处理',screen({page:'码上放心',state:'码上放心入驻审核被驳回'}));
  assert.equal(s.action,'handoff');
  assert.match(s.replyText!,/失败原因.*转人工/);
  for(const text of ['码上放心还在等待审核','码上放心审核中还没通过','码上放心入驻怎么申请','码上放心绑定失败','码上放心入驻后绑定失败','码上放心审核通过后登录失败','药师帮审核被驳回','码上放心上传失败','码上放心入驻审核已经通过'])
    assert.notEqual(confirmedGuidance({text})?.id,'R68');
});

test('R68 已启动码上放心入驻收料，客户补充驳回状态后停止收料',async()=>{
  const config=loadConfig();
  config.kb.enabled=true;
  const store=new InMemorySessionStore();
  const bot=new ReplyOrchestrator({
    config,store,kbRetriever:new KnowledgeBaseRetriever([]),
    collectHandoffFlows:[{
      id:'mashang_onboarding_assist',title:'码上放心协助入驻',module:'码上放心',
      triggerKeywords:['申请入驻码上放心'],excludeKeywords:[],requiredMaterials:['证件','手机号'],
      collectPrompt:'申请入驻请提供资料',handoffConfirmReply:'已收',materialSignals:['证件'],
    }],
    replyGenerator:{async generateReply(){throw new Error('不应触发生成')}},
  });
  const input={sessionId:'review',uid:'u1',userText:'帮忙申请入驻码上放心'};
  // R99 改版前在途流程。
  bot.recordExchange('review',input.userText,'待审核',undefined,false,undefined,{clarification:true,collectHandoffId:'mashang_onboarding_assist'});
  const d=await bot.decide({...input,userText:'已经申请了，现在审核被驳回了，能帮忙吗'});
  assert.equal(d.action,'handoff');
  assert.match(d.replyText!,/查看.*失败原因.*转人工/);
  assert.equal(store.getDiagnosisState('review')?.collectHandoffId,undefined);
});

test('R62 期末库存可选日期导出，不能引导走其他报表',async()=>{
  const d=await conversation()('希望导出10月末库存数量和金额');
  assert.match(d.replyText,/统计】.*库存统计.*进销存统计.*筛选日期.*导出/);
  assert.doesNotMatch(d.replyText,/财务报表|完整自然月/);
  assert.notEqual(confirmedGuidance({text:'怎么导入盘点模板'} )?.id,'R62');
});
test('R63 零售不能选近效期批次，不能扩展到采购',async()=>{
  const d=await conversation()('零售收费扫码有两个批号怎么选近效期的');
  assert.match(d.replyText,/不能手动选择.*默认优先出库近效期/);
  assert.notEqual(confirmedGuidance({text:'采购入库怎么选择批号'})?.id,'R63');
});
test('R64 盘点采码的完整及裁切提示只核对实物批次',async()=>{
  for(const end of ['盘','盘点']){
    const d=await conversation()('这里如何添加追溯码',screen({page:'未知',popupErrorText:'如需采集追溯码，请指定批次'+end}));
    assert.match(d.replyText,/盘点.*实物.*批次.*采集.*不用重新入库/);
  }
  assert.notEqual(confirmedGuidance({text:'如何采集',image:screen({state:'未录入'})})?.id,'R64');
});
test('R65 手机药房旧图不能用来判断当前版本未开放',async()=>{
  const d=await conversation()('这个药房的功能为啥用不了？手机版的',screen({terminal:'手机',state:'药房显示敬请期待'}));
  assert.match(d.replyText,/当前版本.*App.*药房.*版本/);
  assert.doesNotMatch(d.replyText,/未开放|不支持|同时发药/);
  assert.match((await conversation()('App药房入口在哪')).replyText,/点【药房】/);
});
test('R65 未提供截图时不复述旧版药房的画面',async()=>{
  const d=await conversation()('手机APP 药房界面看不到');
  assert.match(d.replyText,/点【药房】.*版本/);
  assert.doesNotMatch(d.replyText,/敬请期待|图里|灰色|已收费/);
  assert.notEqual(confirmedGuidance({text:'手机药房看不到发药记录'})?.id,'R65');
});
test('R19 发货单已导入未提交与客户说已入库并存时先查变动',async()=>{
  const image=screen({page:'未知',state:'发货单已完成导入，但暂未提交入库'});
  const d=await conversation()('已经入库了怎么还提示这个',image);
  assert.match(d.replyText,/别再次提交.*变动记录.*日期.*批号.*数量/);
  assert.doesNotMatch(d.replyText,/已手动入库|去录入/);
});
test('R59 编码未匹配的提示指向药品名称时不虚构更换药品按钮',()=>{
  const image=screen({page:'采购入库',state:'多行编码未匹配，追溯码已采集',errorText:'存在未匹配编码，请点击对应【药品名称】进行更换药品。'});
  const d=operationGuidance('怎么入库不了',undefined,image);
  assert.ok(d);
  assert.match(d.text,/药品名称.*档案/);
  assert.doesNotMatch(d.text,/【更换药品】/);
});
test('R05 退药提示按实际数量办理，不能因付数录错且正处在收费页就退费',async()=>{
  const refund=await conversation()('退费怎么退',screen({page:'零售收费',terminal:'未知',errorText:'请先退药后再进行退费'}));
  assert.match(refund.replyText,/药房.*实际退回.*收费.*不要重复/);
  assert.doesNotMatch(refund.replyText,/顶部|右下角|肯定成功/);
  const qty=await conversation()('在收费页面，误把五付药打成一付药，怎么调整',screen({page:'未知',state:'多行单价和克数'}));
  assert.match(qty.replyText,/先别退费.*待收.*部分收费.*已收/);
});
test('R01 R37 药房要隐藏价格先分清界面与打印，待发单只处理待发药品',async()=>{
  assert.match((await conversation()('抓药的药房那里价格能去掉吗')).replyText,/发药页面.*打印/);
  assert.match((await conversation()('药房显示待发这个怎么发药')).replyText,/待发单.*核对.*已发过的不要再发/);
});
test('R38 R54 截图有效期空白和空白码列表保留正确操作入口',async()=>{
  const d=await conversation()('有效期怎么补上',screen({page:'库存信息',state:'部分行有效期为空'}));
  assert.match(d.replyText,/采购入库.*核对批次.*修改有效期/);
  const trace=await conversation()('每盒追溯码在哪里查询',screen({pageTitle:'追溯码',state:'全部 0，在库 0，已出库 0'}));
  assert.match(trace.replyText,/搜索.*选中.*在库/);
});
test('R28 R33 区分单位与平台核验、数量录入和逐盒采集，找不到发货单先核对筛选',async()=>{
  assert.match((await conversation()('码上放心担心率不达标或者异常，我按照支使用出库的')).replyText,/不能判断.*出库自验证率/);
  assert.match((await conversation()('每盒药都要手动入库吗')).replyText,/同一批次.*逐盒采码/);
  assert.match((await conversation()('不是药师帮的货，一键导入追溯码怎么操作')).replyText,/绑定.*发货单导入.*核对/);
  assert.match((await conversation()('码上放心点开没有进货信息呢')).replyText,/绑定.*日期.*供应商/);
});
test('R01 入库编码不匹配优先于已采集状态，避免跟视频问法走通用追问',()=>{
  const image=screen({page:'采购入库',state:'不匹配编码，请点击对应药品名称进行更换药品。已采集',formAnomaly:'编码不匹配'});
  const text='为什么入库不了，按视频操作的';
  assert.equal(confirmedGuidance({text,image}),undefined);
  const d=stockScreenGuide(text,undefined,image);
  assert.ok(d&&'text'in d&&/药品名称.*规格和厂家/.test(d.text));
});

test('R59 手动入库先搜索再新增，分店不显示新增入口',async()=>{
  const ask=conversation();
  const d=await ask('手动入库怎么自行添加商品',screen({page:'采购入库',terminal:'电脑',state:'列表暂无数据'}));
  assert.match(d.replyText,/搜索框.*已有档案.*没有对应档案.*下拉.*【新增】.*分店不显示/);
  const branch=await ask('我们是分店');
  assert.match(branch.replyText,/分店.*不显示.*【新增】/);
  assert.doesNotMatch(branch.replyText,/点.*新增/);
  for(const text of ['手机手动入库怎么新增商品','手动入库怎么添加商品追溯码','拍单怎么新增药品','手动入库添加商品没有权限'])
    assert.notEqual(confirmedGuidance({text})?.id,'R59');
});

test('R60 单盒识别为中包装，询问采码窗口还是数量栏，续答按实际位置处理',async()=>{
  for(const answer of ['追溯码','数量单位填错了']){
    const ask=conversation();
    const d=await ask('单盒识别成中包装，入不了库',screen({page:'采购入库',state:'数量2441支，已采集'}));
    assert.match(d.replyText,/采集窗口.*数量单位栏/);
    assert.doesNotMatch(d.replyText,/切换|改为|改成|下拉|补扫/);
    const next=await ask(answer);
    if(answer==='追溯码'){
      assert.equal(next.action,'handoff');
      assert.match(next.replyText,/保留原包装.*遮住完整码/);
    }else assert.match(next.replyText,/实物.*采购入库.*不要重复扫/);
  }
  assert.notEqual(confirmedGuidance({text:'销售发药时把单盒识别为中包装'})?.id,'R60');
  assert.notEqual(confirmedGuidance({text:'数量单位填错了'})?.id,'R60');
});

test('R61 开方医师与药房审核调配分开，每位患者独立设置',async()=>{
  const ask=conversation();
  const d=await ask('请问开方和发药在哪里更改签字人');
  assert.match(d.replyText,/接诊人.*开这张处方的医生.*审核和调配.*药房.*当前患者.*重新设置/);
  assert.doesNotMatch(d.replyText,/永久生效|自动沿用|修改接诊人/);
  for(const text of ['怎么代签医师签名','电子签章证书失败','历史处方签字人改成别人','检验报告每个患者都要设置审核人吗'])
    assert.notEqual(confirmedGuidance({text})?.id,'R61');
});

test('R05 未收费是对同一处方的更正，不能沿用坐席退费建议或引导退号',async()=>{
  const previous='处方开好后患者不输液了，怎么删除';
  const d=await conversation([previous,'您先退药退费再点重新收费'])('还没有收费');
  assert.match(d.replyText,/不用退费.*已执行.*执行详情.*撤销.*未执行.*跳过.*问诊.*修改原处方/);
  assert.doesNotMatch(d.replyText,/退号|重新收费|全部删除|清空/);
  for(const prior of ['挂号记录怎么删除','已收费的处方如何修改','这个处方模板怎么删除','怎么修改打印的处方']){
    assert.notEqual(confirmedGuidance({text:'还没收费',previous:prior})?.id,'R05');
  }
});

test('R01 R03 发药数量截图不能当作已发药，也不预设一定有弹窗',async()=>{
  const d=await conversation()('有库存也收了费，但是发不了药',screen({page:'未知',module:'药房',state:'发药数量可见',issueType:'need_more_info'}));
  assert.match(d.replyText,/勾选.*整单.*有弹窗/);
  assert.doesNotMatch(d.replyText,/直接补足|已发药|重新收费/);
  const shown=confirmedGuidance({text:'有库存发不了药',image:screen({page:'药房',errorText:'该发药单已关闭'})});
  assert.ok(shown&&'text'in shown&&shown.text.includes('已关闭'));
});

test('R01 已采集局部截图不能臆造未匹配，明确错误仍留给专项排障',async()=>{
  const text='怎么没办法入库，要求视频教会我';
  const image=screen({page:'采购入库',terminal:'电脑',state:'已采集，入库后可编辑'});
  const d=await conversation()(text,image);
  assert.match(d.replyText,/已采集.*教程.*灰色.*有提示/);
  assert.doesNotMatch(d.replyText,/未匹配|建档|https/);
  assert.notEqual(confirmedGuidance({text,image:{...image,formAnomaly:'编码未匹配'}})?.id,'R01');
});

test('R01 统筹和个账同时可见或识别冲突时只答入口，不推断选中或已结算',async()=>{
  const text='要如何进行医保收费，是选择医保统筹吗？';
  const image=screen({page:'零售收费',module:'收费与药房',terminal:'电脑',state:'应收100，实收100，选中医保(统筹)'});
  const d=await conversation()(text,image);
  assert.match(d.replyText,/统筹结算入口.*核对页面实际选中.*别重复提交/);
  assert.doesNotMatch(d.replyText,/身份证|返回顶部|已结算成功/);
  for(const state of ['医保(统筹)','未选中医保(统筹)','选中医保(统筹)和医保(个账)','医保(个账)与医保(统筹)可见，无法确认选中状态，会员卡与欠费置灰']){
    const x=confirmedGuidance({text,image:{...image,state}});
    assert.ok(x&&'text'in x&&x.text.includes('统筹结算入口'));
    assert.doesNotMatch(x.text,/图中选中|已选中|已经选好|同时选中|点【完成收费】/);
  }
  for(const state of ['已支付，选中医保(统筹)','选中医保(统筹)，处理中','医保(统筹)灰色','医保(统筹)按钮置灰','已扣款，医保(统筹)']){
    const x=confirmedGuidance({text,image:{...image,state}});
    if(x&&'text'in x)assert.doesNotMatch(x.text,/统筹结算入口/);
  }
});

test('R01 R19 R28 拍单查重看变动记录，厂商纠正不套用改入库单位，低验证率先看明细',async()=>{
  const d=await conversation()('怎么知道有没有入过库，拍出来不显示');
  assert.match(d.replyText,/档案不能证明.*变动记录.*日期、批号和数量/);
  const wrong=await conversation()('药品厂家选错了，已经入库怎么修改');
  assert.equal(wrong.action,'handoff');
  assert.doesNotMatch(wrong.replyText,/点【修改】/);
  const rate=await conversation()('入库验证率很低，以前的怎么验证导入',screen({page:'码上放心',state:'入库自验证率28%，出库自验证率100%'}));
  assert.match(rate.replyText,/入库自验证率.*药品品种数据概况.*未上传的明细.*不要.*重复导入/);
});

test('R01 R22 R42 重复码未定位不删码，价格显示问题不引导发药，旧库存不重复入库',async()=>{
  const d=await conversation()('有重复的追溯码，怎么办');
  assert.match(d.replyText,/先别删码.*入库采集.*收费发药/);
  assert.doesNotMatch(d.replyText,/点.*去重/);
  assert.match((await conversation()('要按发药才能看到成本价')).replyText,/不要.*点发药.*药房/);
  assert.match((await conversation()('旧库存的药能开处方吗')).replyText,/先别.*入库.*药品档案/);
  assert.match((await conversation()('库存0怎么直接添加',screen({page:'库存信息',state:'库存总量与可售库存，含0盒/0盒项'}))).replyText,/新到货.*之前录过/);
});

test('R19 历史建议不是入库失败证据，待入库也不表示可以直接提交',async()=>{
  const ask=conversation(['昨天入库了，库存没有变化','可以试试删除重录']);
  assert.match((await ask('那我删除再入库吗')).replyText,/先别删除.*变动记录.*日期、批号和数量/);
  const pending=await conversation()('显示待入库，直接入库可以吧');
  assert.match(pending.replyText,/先别.*变动记录/);
  assert.doesNotMatch(pending.replyText,/改成|提交/);
  assert.notEqual(confirmedGuidance({text:'只保存了草稿，删除再入库吗'})?.id,'R19');
});

test('R01 R02 R37 零库存不推断锁定，退货先区分方向，卖出未出库不建议盘点',async()=>{
  const empty=await conversation()('可售库存如何修改',screen({page:'库存信息',state:'库存总量与可售库存均为0'}));
  assert.match(empty.replyText,/刚到货.*已经入库/);
  assert.doesNotMatch(empty.replyText,/解锁/);
  const ret=await conversation()('这批货退货怎么出库');
  assert.match(ret.replyText,/供应商.*患者/);
  assert.doesNotMatch(ret.replyText,/领用/);
  assert.match((await conversation()('药卖掉了没出库')).replyText,/先别盘点.*原单/);
});

test('R03 R37 R28 库存有量不能发药先区分控件，同时发药和验证率分别回答',async()=>{
  for (const [feedback,expected] of [['那一行勾不了',/规格、厂家.*可售/],['是整单发药按钮',/先别补库.*状态/]] as const) {
    const ask=conversation();
    assert.match((await ask('有库存但发不了药')).replyText,/勾选.*整单/);
    assert.match((await ask(feedback)).replyText,expected);
  }
  const both=await conversation()('收费同时发药就出库了吗，哪里能看出库验证率');
  assert.match(both.replyText,/发药出库成功.*扣库存.*码上放心/);
  assert.match((await conversation()('临时盘点完成怎么发药')).replyText,/不用再建盘点单.*药房.*待发/);
});

test('R07 拆零按实际包装可用量分录，合计只等于本次销量',async()=>{
  for(const n of [8,10,13]){
    const d=await conversation()('这盒剩了2片，想卖'+n+'片，能直接用这剩2片药盒的追溯码扫吗');
    assert.match(d.replyText,new RegExp('旧盒录2片.*剩下'+(n-2)+'片.*新盒'));
    assert.doesNotMatch(d.replyText,/入库还是|手机还是/);
  }
  for(const t of ['剩2支要卖8片','剩3片另一盒剩2片卖8片','剩2片想卖8片或者卖10片','已发药剩2片卖8片']){
    const d=confirmedGuidance({text:t+'追溯码怎么扫'});
    if(d&&'text'in d)assert.doesNotMatch(d.text,/剩下\d+片/);
  }
});

test('R07 R58 区分出库判定和出库受阻，已手输不能再照搬手输步骤',async()=>{
  assert.match((await conversation()('非要收费采集追溯码才算出库吗')).replyText,/漏扫.*实际出库数量/);
  assert.match((await conversation()('追溯码入库时可以不扫吗')).replyText,/漏扫.*正常出入库/);
  const d=await conversation()('入库手动输入的追溯码，出库复制追溯码不能出库');
  assert.match(d.replyText,/无法确认.*已经采集.*提示原文/);
  assert.doesNotMatch(d.replyText,/回车/);
});

test('R29 手机整单入库指向拍单入口，不保证整单匹配成功',async()=>{
  const d=await conversation()('手机上怎么入库，一个单子全部入库可以吗');
  assert.match(d.replyText,/【库存】.*【拍单入库】.*逐行核对/);
  assert.doesNotMatch(d.replyText,/采购入库|自动匹配/);
});

test('R01 首句只给称呼或问进度时不猜订单，挂号补图接续，结算变更才交人工', async () => {
  for (const text of ['张小明吧','陈伟','[姓名]吧','完事了？','处理好了吗']) {
    const ask=conversation();
    const d=await ask(text);
    assert.equal(d.source,'clarify',text);
    assert.doesNotMatch(d.replyText!,/订单|单号|截图|张小明|陈伟|已处理|转人工/);
    assert.match((await ask('库存资料里没有货位这一栏')).replyText!,/库存信息/);
  }
  let visualText:string|undefined;
  const ask=conversation(undefined,text=>{visualText=text});
  await ask('张小明吧');
  const d=await ask('以前是这个',screen({module:'挂号预约',pageTitle:'挂号预约列表',state:'已选医生'}));
  assert.equal(visualText,'以前是这个');
  assert.match(d.replyText!,/挂号/);
  assert.equal((await ask('这个不退了，以后结算的话改成这个')).action,'handoff');
  for (const t of ['退费吧','转人工吧','重复扣款','付款吧','处理好了','挂号','打印吧','投诉'])
    assert.equal(openingQuestion(t),undefined,t);
});

test('R27 实物已空系统还有库存，接续盘点，不追问页面或删除记录', async () => {
  const ask = conversation(['然后有一些药，我怎么可以删了它','您是在问诊还是库存里？']);
  const d = await ask('上面显示有库存,不能删除\n其实是早已经没有的了');
  assert.match(d.replyText!,/库存.*盘点.*实际/);
  assert.doesNotMatch(d.replyText!,/哪个|截图|填0|清零|删除档案/);
  assert.match((await ask('填多少')).replyText!,/实际.*差额/);
  const previous='系统还有库存，删不了';
  assert.equal(confirmedGuidance({text:'实物没了',previous})?.id,'R27');
  assert.equal(confirmedGuidance({text:'实物没有了，系统里还显示有库存，删不掉'})?.id,'R27');
  for (const text of ['其实是没有权限','实物没有少','其实没有记录','实际没有库存吗','这批已报损，实物没了',
    '实际没有库存，系统也没了','采购入库录错了，实物没了','还没发药，实物没有了','过期了，实物没有了','可能实物没了'])
    assert.notEqual(confirmedGuidance({text,previous})?.id,'R27',text);
  assert.notEqual(confirmedGuidance({text:'实物没有了',previous:'销售单出库失败，系统还有库存'})?.id,'R27');
});

test('R01 R29 开场介绍同事不臆测患者业务，补充工作范围后只问进出方向',async()=>{
  const ask=conversation();
  const intro=await ask('我们有个同事，有的不懂，他想问问');
  assert.equal(intro.askedSlot,'openingGoal');
  assert.match((await ask('药，主要是她负责进出的')).replyText!,/入库存.*出库/);
  assert.match((await ask('他想手机拍照入库')).replyText!,/库存.*拍单入库/);
});

test('R34 行内应采差异不再触发额外生成，区分真实报错、扣款与重启失败', async () => {
  const v=screen({terminal:'手机',module:'医保与追溯码',pageTitle:'追溯码采集',
    errorText:'当前商品应采数量和已采数量不相等请核对 应采：3支0ml 已采：0支0ml',state:'未录入'});
  const ask=conversation();
  await ask('注射器和输液器也要追溯码吗，录不进去就结不了账');
  const text='点击确定不行，直接点了没反应\n点了没反应';
  const d=await ask(text,v);
  assert.equal(d.source,'kb_faq_direct');
  assert.match(d.replyText!,/应采.*已采.*重启.*别重复收费/);
  assert.doesNotMatch(d.replyText!,/强制|关闭|必须|取消/);
  assert.equal((await ask('重启了还是不行')).action,'handoff');
  for (const image of [{...v,errorText:v.errorText+'，上传失败'},{...v,popupErrorText:'支付失败'},
      {...v,hasErrorPopup:true},{...v,state:'已收费'},{...v,terminal:'电脑' as const},{...v,conflict:true},
      {...v,issueType:'system_bug' as const},{...v,pageTitle:'其他页面',errorText:''}])
    assert.notEqual(confirmedGuidance({text,image,state:{updatedAt:1,workflowId:'R34'}})?.id,'R34');
});

test('R01 只说明设置了打印或说明收费截图来源，不补充无关操作和配图',async()=>{
  const ask=conversation();
  await ask('',screen({page:'打印设置',module:'收费与药房'}));
  const d=await ask('设置打印了');
  assert.match(d.replyText!,/哪一项/);
  assert.doesNotMatch(d.replyText!,/签名|保存|审核/);
  assert.equal((await ask('保存了，打印完没有后记')).action,'handoff');
  const bill=conversation();
  await bill('',screen({page:'问诊',pageTitle:'门诊详情',module:'问诊',issueType:'need_more_info'}));
  const follow=await bill('这个是ABC 的收费');
  assert.match(follow.replyText!,/什么操作/);
  assert.equal(follow.replyImages?.length??0,0);
  assert.equal((await bill('把之前的结算数据导入过来')).action,'handoff');
});

test('R21 软件操作分方开具，追问才展开打印设置，临床用药仍拦截', async () => {
  const ask = conversation();
  assert.match((await ask('口服和针剂不能开一张处方，我怎么操作')).replyText!, /成药处方.*输液处方.*默认分开打印/);
  const next = await ask('还是打在一张纸上');
  assert.match(next.replyText!, /管理.*打印设置.*取消.*多个处方打印一张.*保存/);
  assert.doesNotMatch(next.replyText!, /成药处方/);
  assert.equal((await conversation()('口服药和针剂分开开处方，有没有配伍禁忌？')).action, 'handoff');
});

test('R22 删除追溯码只问页面，不再重复追问，定位后不猜删除条件', async () => {
  const ask = conversation();
  const first = await ask('那药品的追溯码能删除吗？');
  assert.equal(first.askedSlot, 'traceDeletePage');
  const more = await ask('因为有些药品用完了追溯码还保留着');
  assert.equal(more.askedSlot, undefined);
  assert.match(more.replyText!, /页面顶部/);
  const known = await ask('药品档案');
  assert.equal(known.action, 'handoff');
  assert.match(known.replyText!, /药品档案.*保留/);
});

test('R22 页面可见就不再询问，平台报错保留原单核实', async () => {
  const d = await conversation()('这里的追溯码能删吗', screen({ page: '库存信息', pageTitle: '药品档案' }));
  assert.equal(d.action, 'handoff');
  assert.match(d.replyText!, /药品档案.*保留/);
  const risky = await conversation()('追溯码上传失败，能删除重新建单吗');
  assert.equal(risky.action, 'handoff');
  assert.match(risky.replyText!, /原单/);
  for (const text of ['药卖出去了追溯码没有扫码，怎么把追溯码删掉', '已销售出库漏扫追溯码，能把码删掉吗']) {
    assert.equal((await conversation()(text)).action, 'handoff');
  }
  assert.equal(
    confirmedGuidance({ text: '追溯码能删吗', state: { updatedAt: 1, trace: { task: 'sale' } } }),
    undefined,
  );
  assert.equal(confirmedGuidance({ text: '怎么删除病历', previous: '追溯码还能删吗' }), undefined);
});

test('R23 手机现金收费实收变零，置灰的欠费选项不代表已欠费', async () => {
  const ask = conversation();
  assert.match((await ask('手机APP上现金收费，输入金额怎么不变动？')).replyText!, /可以修改.*零售价/);
  const picture = screen({
    module: '收费与药房',
    page: '零售收费',
    terminal: '手机',
    state: '现金收款，实收金额为0，会员和欠费选项置灰',
    formAnomaly: '总金额0元',
  });
  const second = await ask('', picture);
  assert.deepEqual(second.workflowIds, ['R23']);
  assert.match(second.replyText!, /零售价.*没填.*补/);
  assert.doesNotMatch(second.replyText!, /没选|没有商品|不能改|？/);
  assert.match((await ask('输入数字不行，马上输入后立即变0')).replyText!, /零售价.*已经设置/);
  for (const state of ['部分收费', '已扣款', '已欠费', '已退费']) {
    assert.equal(confirmedGuidance({ text: '手机现金收费金额变0', image: { ...picture, state } }), undefined);
  }
  assert.equal(confirmedGuidance({ text: '电脑现金收费金额归零' }), undefined);
  assert.equal(
    confirmedGuidance({
      text: '手机现金收费实收归零',
      state: { updatedAt: 1, billing: { task: 'debt', payment: 'owed' } },
    }),
    undefined,
  );
  assert.equal(confirmedGuidance({ text: '手机现金收费实收能改吗' })?.id, 'R23');
});

test('R24 手机按当前单核对已采明细和数量，电脑不套用手机提示', async () => {
  const ask = conversation(['老师，有顾客急着买药回去，这个平台怎样操作方便省时？', '到【收费】新建零售单选药。']);
  const scan = await ask('追溯码和条形码不用扫了吗？');
  assert.match(scan.replyText!, /手机.*核对.*已采明细和数量.*已带出.*不用重扫.*未带出.*再扫.*绑定.*开启.*自动上传/);
  assert.doesNotMatch(scan.replyText!, /采购|不会自动回填/);
  const mobile=conversation();
  const d=await mobile('手机零售扫追溯码选药，已经带出来了还要扫吗');
  assert.match(d.replyText!,/已带出.*不用重扫/);
  const follow=await mobile('那没带出呢？');
  assert.match(follow.replyText!,/未带出.*对应药盒/);
  const pc = await conversation()('电脑零售收费时条形码和追溯码怎么扫');
  assert.match(pc.replyText!, /识别药品/);
  assert.doesNotMatch(pc.replyText!, /手机|回填/);
  assert.equal(confirmedGuidance({ text: '手机采购入库扫条形码还是追溯码' }), undefined);
  assert.equal(confirmedGuidance({ text: '手机零售已出库漏扫追溯码怎么扫' }), undefined);
  assert.equal(confirmedGuidance({ text: '手机零售扫条形码还是追溯码', image: screen({ conflict: true }) }), undefined);
});

test('R25 软件有效期和续费转人工，不干扰药品效期查询', async () => {
  for (const t of ['云诊续费在哪？怎么看有效期？', '软件打不开了怎么续费', '系统使用期限在哪查']) {
    const d = await conversation()(t);
    assert.equal(d.action, 'handoff');
    assert.match(d.replyText!, /售后/);
  }
  assert.equal(renewalRequest('系统里怎么查库存批号有效期'), false);
});

test('R26 药师帮缺失批号等供应商字段，其他订单正常不重复排障', async () => {
  const ask = conversation();
  const d = await ask(
    '这一单药师帮入库的，不能自动识别',
    screen({ page: '采购入库', formAnomaly: '生产日期、批号、有效期空白' }),
  );
  assert.match(d.replyText!, /供应商.*自动带出.*补齐/);
  assert.match((await ask('大部分都会显示。')).replyText!, /其他订单不用改/);
  for (const text of [
    '药师帮追溯码没带出',
    '药师帮入库数量对不上',
    '药师帮入库不能自动匹配药品',
    '药师帮订单显示待入库',
  ]) {
    assert.equal(confirmedGuidance({ text }), undefined);
  }
});

test('R27 盘亏填实物数，盘点报损不重复，区分过期和原单异常', async () => {
  const ask = conversation();
  assert.match((await conversation()('中药库存账多货少怎么调整呢')).replyText!, /盘亏.*盘点.*实际/);
  assert.match((await ask('中药饮片电脑库存多，实货少，是不是盘亏？')).replyText!, /盘亏.*盘点.*实际/);
  assert.match((await ask('数量是不是还是原来那个')).replyText!, /不填原来/);
  assert.match((await ask('然后是不是还要报损')).replyText!, /不用再报损/);
  assert.match((await conversation()('药品过期了，报损还是盘点？')).replyText!, /过期.*报损.*不要再报损/);
  for (const text of [
    '中药库存账多货少已经盘点了',
    '待发药，库存比实物多',
    '库存实物多，系统少',
    '采购入库录错，库存实物少',
    '没有过期药，怎么报损',
    '可售库存比实物多',
  ]) {
    assert.equal(confirmedGuidance({ text }), undefined);
  }
});

test('R28 客户问出入库率后连续补图，沿用查看目标，不询问重复信息', async()=>{
  const ask=conversation();
  const start=await ask('我想问一下从我这边能看见出入库率吗');
  assert.match(start.replyText,/云诊里看不到.*码上放心/);
  const rate=screen({module:'医保与追溯码',page:'码上放心',state:'入库自验证率 6.24% 出库自验证率 97.1%'});
  const first=await ask('',rate);
  assert.match(first.replyText,/追溯码合规中心.*药品品种数据概况.*未上传/);
  const second=await ask('',{...rate,stepTransition:'next_step',pageTitle:'药品品种数据概况'});
  assert.equal(second.action,'reply',second.reason);
  assert.notEqual(first.replyText,second.replyText);
  assert.doesNotMatch(second.replyText,/？|上传记录|商品盘存/);
});

test('R28 出库率不套入库指标，客户纠正数字后不倒推上传结论',async()=>{
  const ask=conversation();
  const first=await ask('这个本企业出库自验证率按正常应该是100%呀，我查了我都入库了');
  assert.match(first.replyText,/出库自验证率.*药品品种数据概况/);
  const next=await ask('不是，是97那个，97.1%');
  assert.equal(next.action,'reply',next.reason);
  assert.doesNotMatch(next.replyText,/入库自验证率|说明.*上传|补传/);
  const inbound=conversation();
  assert.match((await inbound('码上放心入库自验证率怎么提升')).replyText,/入库自验证率/);
  assert.match((await inbound('都是扫码出库为什么还提升不了')).replyText,/出库自验证率.*未上传明细/);
  for (const text of ['单笔上传记录怎么看','上传失败如何重新上传','库存周转率','自验证率低能不能删除单据'])
    assert.equal(confirmedGuidance({text}),undefined,text);
});

test('R29 从职责追问到手机拍照入库，不引入盘点或电脑端路径',async()=>{
  const ask=conversation();
  const first=await ask('药，主要是她负责进出的');
  assert.equal(first.askedSlot,'actionGoal');
  const next=await ask('他想手机拍照入库');
  assert.match(next.replyText,/手机.*【库存】.*【拍单入库】/);
  assert.doesNotMatch(next.replyText,/电脑|盘点|采购入库|？/);
  for(const text of ['手机拍照入库失败','手机拍单入库已入库了想修改','手机拍单入库重复入库'])
    assert.equal(confirmedGuidance({text}),undefined,text);
});

test('R28 从未验证筛选页进入概况，记住查看比例的目标，不套单笔上传', async()=>{
  const ask=conversation();
  await ask('我想问一下从我这边能看见出入库率吗');
  const list=await ask('',screen({module:'医保与追溯码',page:'码上放心',pageTitle:'上下游出入库单',state:'筛选条件 未验证',summary:'左侧有追溯合规中心'}));
  assert.match(list.replyText,/追溯合规中心.*药品品种数据概况/);
  assert.doesNotMatch(list.replyText,/商品销售|上传记录/);
  const ratio=await ask('',screen({page:'码上放心',state:'本企业出库自验证率',pageTitle:'药品品种数据概况'}));
  assert.match(ratio.replyText,/未上传明细/);
  assert.doesNotMatch(ratio.replyText,/云诊里看不到/);
  assert.equal(confirmedGuidance({text:'',state:{workflowId:'R28',updatedAt:1},image:screen({page:'码上放心',popupErrorText:'上传失败'})}),undefined);
});

test('R01 纯问候不转接，不抢带有实际问题的消息',async()=>{
  const ask=conversation();
  assert.equal((await ask('有老师在吗')).source,'greeting');
  assert.match((await ask('码上放心入库自验证率怎么提升')).replyText,/药品品种数据概况/);
  assert.notEqual((await conversation()('有老师在吗，手机怎么拍单入库')).source,'greeting');
});

test('R01 打印改名仅给姓名不能推定已收费，退货类型不明不指导患者退药',async()=>{
  const ask=conversation();
  const one=await ask('打印结果，怎么把名字修改一下，重新打印');
  assert.equal(one.askedSlot,'docType');
  const next=await ask('原姓名改成新姓名');
  assert.equal(next.action,'handoff');
  assert.doesNotMatch(next.replyText||'',/重新收费|退药|退费/);
  const refund=await conversation()('退货收到，可以退款了吧？');
  assert.equal(refund.source,'clarify');
  assert.match(refund.replyText,/患者.*供应商.*设备/);
});

test('R30 只在码上放心网页入库可补录，追问同一笔去重不重复问状态', async () => {
  const ask = conversation();
  const first = await ask('我这个单号已经在码上放心网页成功入库了，你们平台的上游推送单还是显示未入库');
  assert.match(first.replyText!, /云诊还没入库.*补录.*去重/);
  const next = await ask('那会不会出现同一批药品两个单据？');
  assert.match(next.replyText!, /同步到码上放心.*平台会去重/);
  assert.notEqual(next.replyText, first.replyText);
  assert.match((await conversation()('云诊入库后还要在码上放心入库吗？')).replyText!, /只需在云诊入库.*同步到码上放心/);
  const supplier = conversation();
  await supplier('云诊入库后还要在码上放心入库吗？');
  assert.match((await supplier('我还没有入，大部分是药师帮入库')).replyText!, /药师帮.*供应商维护.*补齐/);
});

test('R30 云诊已入库、单据报错和关闭同步不承诺去重或重复录入', () => {
  for (const text of ['云诊已经入库，码上放心网页显示未入库', '码上放心网页已经入库，云诊同步失败',
    '关闭了追溯码入库开关还会同步到码上放心吗', '码上放心批量同步历史库存怎么入库']) {
    assert.notEqual(confirmedGuidance({text})?.id, 'R30');
  }
});

test('R31 问诊字段只解释设置，混合临床和明确转人工需求保留拦截', async () => {
  const both = await conversation()('系统问诊，没有填写过敏史那位置，也没有智能审方，药开的冲突或者剂量不对，都有提示');
  assert.match(both.replyText!, /问诊模式.*勾选.*过敏史.*智能审方默认开启/);
  assert.doesNotMatch((await conversation()('问诊过敏史在哪填写')).replyText!, /智能审方/);
  assert.match((await conversation()('智能审方默认开启吗')).replyText!, /^智能审方默认开启/);
  for (const text of ['问诊过敏史在哪填写，有过敏史能吃什么药？','有过敏史可以用阿莫西林吗',
    '问诊过敏史怎么显示，帮我转人工','智能审方怎么开启，儿童用量多少合适？']) {
    assert.equal((await conversation()(text)).action, 'handoff', text);
  }
});

test('R01 客户表示好了但没用熟练时结束引导，保留未解决及换题', async () => {
  const ask = conversation();
  await ask('问诊过敏史在哪里填写');
  assert.equal((await ask('好了,谢谢,还是没用熟练[抱拳]')).action, 'silent');
  const {classifyResolutionFeedback} = await import('../src/ai/resolutionFeedback.js');
  assert.equal(classifyResolutionFeedback('试过了，还是没用'), 'explicit_unresolved');
  assert.notEqual(classifyResolutionFeedback('谢谢，我还没用熟练，怎么打印？'), 'ack_thanks');
});

test('R32 效期预警统一设置，不把截图角标当成预警天数或更改批次效期', async () => {
  const ask = conversation();
  const first = await ask('效期武警能设置吗？设置三个月提示', screen({pageTitle:'库存信息',summary:'最近有效期 30'}));
  assert.match(first.replyText!, /默认.*三个月.*统一.*管理.*库存设置.*预警周期.*保存/);
  assert.doesNotMatch(first.replyText!, /30天|单个药品/);
  assert.match((await ask('怎样设置')).replyText!, /已经是三个月.*不用改/);
  assert.notEqual(confirmedGuidance({text:'怎么改最近有效期'})?.id,'R32');
});

test('R33 历史库存按原发货单导入，不能和单笔去重或已入库混淆', async () => {
  const ask = conversation();
  assert.match((await ask('码上放心的库存怎么与光谱同步？')).replyText!, /发货单导入.*同一供应商/);
  assert.match((await ask('码上放心的订单在哪里下载')).replyText!, /供应商和日期.*云诊没入库/);
  assert.match((await ask('没有新采购，想把码上放心平台的货跟光谱库存同步')).replyText!, /原来的货.*拦截重复上传/);
  assert.notEqual(confirmedGuidance({text:'云诊已经入库了，码上放心历史库存一起入库吗'})?.id,'R33');
});

test('R34 有码采集，手机卡住重启后仍失败转人工，电脑不套用', async () => {
  const ask = conversation();
  assert.match((await ask('注射器和输液器也要追溯码吗，录不进去就结不了账')).replyText!, /有追溯码.*可以扫/);
  assert.match((await ask('点确定没反应',screen({terminal:'手机',module:'医保与追溯码'}))).replyText!, /重启.*App/);
  assert.equal((await ask('手机重启了还是不行')).action, 'handoff');
  const again = conversation();
  await again('手机上注射器追溯码点确定没反应');
  assert.match((await again('手机不行，电脑可以')).replyText!, /重启后/);
  assert.equal((await again('是的')).action, 'handoff');
  assert.notEqual(confirmedGuidance({text:'电脑上输液器追溯码点不动'})?.id,'R34');
  assert.notEqual(confirmedGuidance({text:'注射器追溯码点不动，手机已经扣款'})?.id,'R34');
});

test('R35 问诊关联→已有项目导入→没有订单核对账号，不把检查项目当诊断',async()=>{
  const ask=conversation();
  assert.match((await ask('我今天化验了一个病人，但是写问诊还是看不到化验结果，是不是没对接好')).replyText!,/问诊.*检验.*关联/);
  assert.match((await ask('化验的甲流，C反应，支原体')).replyText!,/右下角.*从光谱检验单导入/);
  assert.match((await ask('没有对应的订单')).replyText!,/管理.*诊所设置.*账号/);
  assert.match((await conversation()('能在云诊下单做POCT检测吗')).replyText!,/不能直接下单/);
});

test('R35 设备检测和报告打印归 POCT，不能让客户去设置云诊打印机',async()=>{
  const ask=conversation();
  const v=screen({pageTitle:'检测页',state:'SAA+CRP已完成，血常规(五分类)等待中',module:'未知'});
  const d=await ask('试剂卡出来了，但是一直显示是检测中，然后结果打印不出来，什么原因',v);
  assert.match(d.replyText!,/血常规.*等待中.*POCT 售后/);
  assert.doesNotMatch(d.replyText!,/重检|打印机|问诊|绑定/);
  const other=conversation();
  assert.match((await other('测血常规跟C反应蛋白这个结果出不来')).replyText!,/检测仪.*云诊/);
  assert.match((await other('以前这个黄灯都不亮啊。')).replyText!,/POCT 售后/);
  assert.match((await other('前面那个患者都出不来。没打印出来呀。')).replyText!,/打印情况/);
});

test('R36 手机待收单多出的可编辑行才长按删除，不能删除转人工',async()=>{
  const ask=conversation();
  const v=screen({module:'收费',terminal:'手机',pageTitle:'问诊收费',state:'待收，同款药品两行各1瓶，第二行可编辑',difference:'原处方只有一行1瓶'});
  const d=await ask('你好\n老师',v);
  assert.match(d.replyText!,/长按.*可编辑.*保留原处方/);
  assert.equal((await ask('这个病人我开处方开了一瓶，收费时候显示两瓶怎么回事，删不掉')).action,'handoff');
  assert.equal((await conversation()('已收费，处方数量不对，收费数量不一致',v)).action,'handoff');
  assert.equal((await conversation()('处方开一瓶收费显示两瓶，可以给病人吃两瓶吗')).action,'handoff');
  const n=await conversation()('处方开一瓶收费显示两瓶怎么办');
  assert.doesNotMatch(n.replyText!,/长按|退费/);
  assert.match(n.replyText!,/待收/);
});

test('R37 出库不是只能扫码，区分零售、处方与内部领用',async()=>{
  const ask=conversation();
  const d=await ask('这个系统只能入库不能出库吗?');
  assert.match(d.replyText!,/零售.*处方.*领用/);
  assert.doesNotMatch(d.replyText!,/报损/);
  assert.match((await ask('哦,好的,谢谢,原来必须用扫码枪扫出库')).replyText!,/不用扫码枪.*搜索药品/);
  assert.match((await ask('卖药时,以及处方发药时,可以用吗?')).replyText!,/零售.*药房.*发药单/);
  assert.match((await ask('内部领用怎么出库')).replyText!,/新增领用.*领用人/);
  for (const text of ['扫码枪扫不出来','扫码枪怎么设置','出库怎么上传追溯码','采购入库扫码枪能用吗'])
    assert.notEqual(confirmedGuidance({text})?.id,'R37');
});

test('R36 跨页矛盾、电脑或仅单行数量不同不指引长按，远程凭据不进入后续生成', async () => {
  const text = '处方开了一瓶收费显示两瓶怎么回事';
  const image = screen({terminal:'手机', state:'待收，同款两行，第二行可编辑', difference:'处方一行'});
  for (const other of [{conflict:true}, {terminal:'电脑' as const}, {state:'待收，单行两瓶可编辑'}]) {
    const step = confirmedGuidance({text, image:{...image,...other}});
    if (step && 'text' in step) assert.doesNotMatch(step.text, /长按/);
  }
  const d = await conversation()('有呢',screen({pageTitle:'ToDesk 远程控制',summary:'设备代码和临时密码 SensitiveValue'}));
  assert.equal(d.action,'handoff');
  assert.doesNotMatch(JSON.stringify(d), /SensitiveValue/);
});

test('R35 检测页换到仪器报告不询问云诊打印机，换题时不带入设备问题',async()=>{
  const ask=conversation();
  await ask('试剂卡出来了，一直显示检测中',screen({pageTitle:'检测页',state:'血常规等待中'}));
  const d=await ask('结果出来了，打不出打印报告',screen({
    module:'未知',pageTitle:'血球仪',visibleActions:['打印报告'],stepTransition:'unrelated',
  }));
  assert.match(d.replyText!,/仪器已有结果.*POCT/);
  assert.notEqual((await ask('怎么打印挂号小票')).workflowIds?.[0],'R35');
});

test('R36 手机双图已能看出处方一行、待收同款两行，编辑状态未读出也只给有条件的引导',async()=>{
  const d=await conversation()('你好\n老师',screen({
    terminal:'手机', pageTitle:'收费单', state:'待收；问诊页已诊，成药处方1行1瓶；收费单同款药2行各1瓶',
    difference:'图1收费单2行各1瓶；图2问诊处方仅1行1瓶',visibleActions:['修改','收费']
  }));
  assert.match(d.replyText!,/处方.*一行.*待收.*两行.*如果确认.*长按.*可编辑/);
  assert.doesNotMatch(d.replyText!,/第二行|能编辑吗/);
});

test('R35 未明确检验结果的对接要求不能套用检验单导入',()=>{
  for (const text of ['码上放心还有poct都对接一下','poct怎么绑定','怎么对接poct']) {
    const step=confirmedGuidance({text});
    if (step && 'text' in step) assert.doesNotMatch(step.text,/从光谱检验单导入|关联这位患者/);
  }
});

test('R13 包装序列号与标识码不能按档案前缀推导拼码操作',async()=>{
  const d=await conversation()('瓶盖追溯码扫不出，是输标识码还是序列号？', screen({module:'医保与追溯码',summary:'药品外包装'}));
  assert.equal(d.action,'handoff');
  assert.doesNotMatch(d.replyText!,/拼起来|拼成|拼接成/);
});

test('R01 退费后已追问过退药，改问查码时不重复询问',async()=>{
  const ask=conversation();
  await ask('退费后码没有回到库存里面，库存里面有药但没有码了咋办？');
  const d=await ask('退回的追溯码在哪里能查到',screen({page:'库存信息'}));
  assert.doesNotMatch(d.replyText!,/只在收费|还是也在药房/);
});

test('R01 客户只问未售出的码，不能从采集数为零推断漏采或建议补录',()=>{
  const d = stockScreenGuide('没有呀，看不见没有售出的追溯码！？', '', screen({
    page:'库存信息',terminal:'电脑',summary:'库存信息列表',state:'追溯码数量0',
  }));
  assert.ok(d && 'text' in d);
  assert.match(d.text,/批次信息.*采集记录.*不能判断/);
  assert.doesNotMatch(d.text,/直接补|没扫过|未售出筛选/);
});

test('R01 结束致谢不继续检索配图，致谢中有新问题仍接续',async()=>{
  for(const text of ['好的谢谢,麻烦你了','哦哦\n那就这样吧']) {
    const d = await conversation(['怎样查采集记录','请核对批次信息。'])(text);
    assert.equal(d.action,'silent');
  }
  assert.equal((await conversation()('哦，好的，谢谢，原来必须用扫码枪扫出库')).action,'reply');
});

test('R08 追问扣库存和上传同时说明两套前提，不假定诊所已绑定',async()=>{
  const ask=conversation(['显示未对码','先别修改档案。']);
  const d=await ask('录入系统的追溯码可以扣除库存直接上传到码上放心平台吗？');
  assert.match(d.replyText!,/发药出库.*单独录入追溯码不会扣库存.*绑定.*开启.*已收费且已采码.*关闭.*上传记录/);
  assert.notEqual(confirmedGuidance({text:'发药后库存没扣，追溯码上传失败'})?.id,'R08');
});

test('R05 零售单项目已退，药品另行核对，补图时不重复原步骤', async () => {
  const ask=conversation();
  const bill=screen({module:'收费与药房',page:'零售收费',terminal:'电脑',state:'整单已收；项目行已退费；药品行未见退费标记'});
  const d=await ask('药品开错人了怎么退费',bill);
  assert.match(d.replyText!,/项目已经退费.*已实际退回.*药房.*退药.*收费/);
  const second=await ask('',{...bill,disabledOrMissingControls:['退费灰色'],state:bill.state+'，整单议价'});
  assert.match(second.replyText!,/默认关闭.*管理.*收费设置.*保存.*退费/);
  assert.notEqual(d.replyText,second.replyText);
  const third=await ask('我是直接在收费栏里开的药收的费',bill);
  assert.match(third.replyText!,/零售单.*只勾选可退的药品/);
  const sync=await conversation()('退费同时退药在哪里设置');
  assert.match(sync.replyText!,/默认关闭.*管理.*收费设置/);
  const returned=await conversation()('怎么退费',{...bill,state:bill.state+'；已退药'});
  assert.match(returned.replyText!,/不用另办退药/);
  const active=await conversation()('怎么退费',{...bill,state:bill.state+'；退费同时退药：已勾选'});
  assert.match(active.replyText!,/不用另办退药/);
  for (const state of ['项目行已退费，药品行已退费','整单已退费','项目行已退费；药品行未见退费标记；退费中'])
    assert.notEqual(confirmedGuidance({text:'怎么退费',image:{...bill,state}})?.id,'R05');
});

test('R05 仅退费退药或修改处方涉及已执行项目时说明撤销入口', async()=>{
  for(const t of ['输液已执行怎么退费','已执行了要修改处方','已执行了怎么退药']){
    const d=await conversation()(t);
    assert.match(d.replyText!,/【执行】.*执行详情.*鼠标.*已执行记录.*撤销/);
  }
  for(const text of ['执行记录在哪里','输液未执行怎么退费','没有可退费的项目','已撤销执行怎么退费','已执行项目退费失败','输液器怎么退费','输液已执行，不退费了']){
    assert.notEqual(confirmedGuidance({text})?.id,'R05');
  }
});

test('R38 最近效期按批次修改，失败后定位卡点，不套预警周期、停用或最小包装限制', async()=>{
  const ask=conversation();
  const d=await ask('怎么把他的那个最近有效期改了',screen({terminal:'手机',pageTitle:'库存列表',state:'两款已停用，显示最近有效期'}));
  assert.match(d.replyText!,/所有批次.*采购入库.*批次.*三端同步/);
  assert.doesNotMatch(d.replyText!,/先启用|只能电脑|预警周期/);
  assert.match((await ask('不了，改不了')).replyText!,/找不到.*入库单.*打开/);
  assert.match((await ask('打开入库单还是改不了')).replyText!,/提示文字/);
  assert.equal(confirmedGuidance({text:'最近有效期预警提前三个月怎么设置'})?.id,'R32');
  assert.notEqual(confirmedGuidance({text:'有出库记录，最小包装单位改不了'})?.id,'R38');
});

test('R39 手机可选已有项目，新增走电脑，续问不让客户在手机找管理',async()=>{
  const ask=conversation();
  assert.match((await ask('老师好，我做针灸。针灸项目收费怎么能加上呢？')).replyText!,/电脑.*管理.*诊疗项目/);
  const d=await ask('先点那一项',screen({terminal:'手机',pageTitle:'首页',module:'未知',state:'收费、快速收费'}));
  assert.match(d.replyText!,/手机首页.*收费.*快速收费.*搜索/);
  assert.match((await ask('你帮我添加下行吗？')).replyText!,/不能代.*电脑.*诊疗项目/);
  assert.match((await conversation()('手机怎么新增项目')).replyText!,/手机端暂时不能新增/);
  assert.notEqual(confirmedGuidance({text:'手机挂单如何加收费项目'})?.id,'R39');
});

test('R40 退费后医保进销存上传失败直接转接，不能当作仅追溯码上传失败',async()=>{
  const img=screen({module:'医保与追溯码',pageTitle:'医保进销存上传',state:'商品销售退货，上传失败，查看日志'});
  const d=await conversation()('都是退费后就变成这样的 退费单',img);
  assert.equal(d.action,'handoff');
  assert.match(d.reason!,/医保进销存/);
  assert.doesNotMatch(d.replyText!,/点击.*上传|请重试/);
  assert.equal((await conversation()('没有开通医保，退费后医保进销存上传失败')).action,'handoff');
  assert.notEqual(confirmedGuidance({text:'退费后码上放心上传失败'})?.id,'R40');
});

test('R41 采码页未对码分医保状态，未录入与库存上传不混淆',async()=>{
  const ask=conversation();
  const img=screen({module:'医保与追溯码',pageTitle:'追溯码采集',state:'未对码，未录入'});
  const d=await ask('今天新录的这个药怎么显示未对码',img);
  assert.match(d.replyText!,/没用云诊刷医保.*忽略.*库存信息.*右下角.*对码/);
  assert.doesNotMatch(d.replyText!,/前7位|药房|上传成功/);
  assert.match((await ask('我们没有开通医保')).replyText!,/忽略/);
  assert.match((await conversation()('已开通医保，追溯码采集显示未对码怎么办')).replyText!,/库存信息.*右下角/);
  const popup=await conversation()('不在云诊刷医保，这个怎么处理',{...img,state:'',popupErrorText:'未对码',hasErrorPopup:true});
  assert.match(popup.replyText!,/忽略/);
  assert.doesNotMatch(popup.replyText!,/库存信息/);
  assert.notEqual(confirmedGuidance({text:'这个未对码',image:{...img,popupErrorText:'未对码',errorText:'上传失败'}})?.id,'R41');
  for(const text of ['未对码','采码时未录入','追溯码采集上传失败','医保对码失败'])
    assert.notEqual(confirmedGuidance({text})?.id,'R41');
});

test('R41 采码截图隔一轮追问进货原因，不重复对码路径',async()=>{
  const ask=conversation();
  const img=screen({module:'医保与追溯码',pageTitle:'追溯码采集',state:'未对码，未录入'});
  await ask('今天新录的这个药怎么显示未对码',img);
  assert.match((await ask('录入系统的追溯码可以扣除库存直接上传到码上放心平台吗?')).replyText!,/发药出库/);
  const next=await ask('这个是不是之前进货没有追溯码录入的原因?',img);
  assert.match(next.replyText!,/不能据此判断进货/);
  assert.doesNotMatch(next.replyText!,/库存信息/);
});

test('R42 零售来货价不走扫码出库，问诊同样支持悬停，权限不能绕过',async()=>{
  const ask=conversation();
  assert.match((await ask('在零售收费版面中，扫上追溯码后要怎样显示此药的来货价？')).replyText!,/鼠标.*进价.*管理员/);
  assert.match((await ask('还是看不到')).replyText!,/进价查看权限/);
  assert.match((await conversation()('问诊的时候进价在哪里看')).replyText!,/鼠标/);
  for(const text of ['手机零售在哪里看进价','采购进价输错了','如何在问诊隐藏进价'])
    assert.notEqual(confirmedGuidance({text})?.id,'R42');
});

test('R43 共用热敏打印机逐台验证系统打印，保留平板适配限制',async()=>{
  const ask=conversation();
  assert.match((await ask('你好,想用软件打印收费小票,怎么配热敏打印机')).replyText!,/测试页/);
  const d=await ask('没呢，我是多个电脑，想连接一个热敏打印机');
  assert.match(d.replyText!,/每台电脑.*系统.*打印/);
  assert.match((await ask('打印机有什么要求？我还没买呢')).replyText!,/商家.*共用/);
  const tablet=conversation(['咱家的系统有没有使用平板电脑连接打印处方的','平板打印分系统。']);
  assert.match((await tablet('有的话推荐一款可以用的打印机')).replyText!,/安卓.*iPad 不支持.*鸿蒙/);
  assert.match((await tablet('这个打印机是只能用电脑吗？我想用平板')).replyText!,/平板可以直接连.*不必再配电脑/);
  assert.notEqual(confirmedGuidance({text:'挂号小票打印机如何设置'})?.id,'R43');
});

test('R01 药店版追问进价后只表达理解时静默，带新问题仍继续答', async()=>{
  const ask=conversation();
  await ask('零售收费如何显示来货价？');
  assert.match((await ask('药店版本的就可以的？不知道来货价，老是要重新查')).replyText!,/零售收费.*不用退出/);
  assert.equal((await ask('好的,这样也行。学到[握手]')).action,'silent');
  assert.match((await ask('学到了，还有个问题，手机怎么新增诊疗项目？')).replyText!,/电脑.*诊疗项目/);
});


test('R05 退费明细只取枚举，项目行标记不得当成整单退完，连续补图不重退',async()=>{
  const bill = {payment:'已收',rows:[{kind:'药品',refund:'未见标记',name:'隐私字段'},{kind:'项目',refund:'已退费'}]};
  const screenOf = (fields:object)=>parseVision(JSON.stringify({module:'收费与药房',page:'零售收费',pageTitle:'收费',issueType:'user_operation',bill,...fields}));
  const ask=conversation();
  const first=screenOf({state:'整单已收费；项目1某药未见退费标记；项目2诊疗已退费'});
  assert.equal(JSON.stringify(first).includes('隐私字段'),false);
  assert.equal(billingFacts(undefined,'药品开错人了怎么退费',first.state)?.conflict,false);
  assert.match((await ask('药品开错人了怎么退费',first)).replyText!,/项目已经退费.*药房/);
  assert.match((await ask('',screenOf({disabledOrMissingControls:['退费灰色']}))).replyText!,/管理.*收费设置/);
  assert.match((await ask('我是直接在收费栏里开的药收的费',first)).replyText!,/零售单/);
  const legacy=await conversation()('药品开错人了怎么退费',{...first,bill:undefined});
  assert.match(legacy.replyText!,/可退数量/);
  const invalid=screenOf({bill:{payment:'已收',rows:[{kind:'未知',refund:'未见标记'},{kind:'项目',refund:'已退费'}]}});
  assert.doesNotMatch((await conversation()('怎么退费',invalid)).replyText!,/退药|同步退/);
  assert.equal(billingFacts(undefined,'怎么退费','整单已收费；整单已退费')?.conflict,true);
  assert.notEqual(confirmedGuidance({text:'退费',image:{...first,conflict:true}})?.id,'R05');
});

test('R05 空白草稿与可见已收入口均明确时直接定位原单',async()=>{
  const ask=conversation(['老师，退费在哪退','到【收费】选已收原单点【退费】。']);
  const v=screen({module:'收费与药房',page:'收费单',pageTitle:'收费',state:'当前为空白草稿',bill:{payment:'草稿',empty:true,paidListVisible:true,rows:[]}});
  assert.equal(shouldRunStage2Vision(v),false);
  const cropped={...v,bill:{...v.bill!,paidListVisible:false}};
  assert.equal(shouldRunStage2Vision(cropped),false);
  assert.equal(shouldRunStage2Vision({...cropped,conflict:true}),true);
  assert.equal(shouldRunStage2Vision({...cropped,disabledOrMissingControls:['退费']}),true);
  assert.equal(shouldRunStage2Vision({...v,errorText:'失败'}),true);
  assert.match((await ask('没有啊',v)).replyText!,/空白草稿.*左边.*已收.*退费/);
  assert.notEqual(confirmedGuidance({text:'怎么退费',image:{...v,bill:{...v.bill!,paidListVisible:false}}})?.id,'R05');
});

test('R06 金额不一致先识别交易，不直接改实收或收费，已扣款人工核查',async()=>{
  const ask=conversation();
  const first=await ask('显示1799支付怎么是1899');
  assert.match(first.replyText!,/先别.*诊所.*软件/);
  assert.equal((await ask('银行卡已经扣了1899')).action,'handoff');
  assert.equal((await conversation()('应付100实际扣款120')).action,'handoff');
  assert.ok(checkAnswer('把实收改为1799，点完成收费。',[],[],'显示1799支付怎么是1899'));
  const image=screen({page:'收费单',state:'显示99实际支付120，已收费'});
  assert.equal((await conversation()('这个怎么回事',image)).action,'handoff');
  assert.equal(confirmedGuidance({text:'部分收费改价如何操作'})?.id,undefined);
});

test('R01 从收费切到检验含义时隔离旧目标，软件操作可问',async()=>{
  const ask=conversation();
  await ask('显示的金额和支付不一样');
  const meaning=await ask('SAA是检查什么的');
  assert.equal(meaning.action,'handoff');
  assert.doesNotMatch(meaning.replyText??'',/新建|收费|改实收/);
  assert.equal(startsNewTask([{role:'user',content:'收费',timestamp:Date.now()},{role:'assistant',content:'看原单',timestamp:Date.now()}],'crp?'),true);
  assert.match((await conversation()('问诊怎么关联SAA检验结果')).replyText!,/检验/);
});

test('R44 模板导出只问类型，确认处方模板后告知云端留存',async()=>{
  const ask=conversation();
  assert.match((await ask('可以把模板出Exel表吗')).replyText!,/哪|其他模板/);
  assert.match((await ask('处方模板')).replyText!,/不能导出.*云端.*备份/);
  assert.match((await ask('意思是导出表格，方便保存')).replyText!,/不用另外导出/);
  assert.notEqual(confirmedGuidance({text:'采购入库怎么导入Excel模板'})?.id,'R44');
});

test('R45 中药柜号只在电脑药品详情维护，盘点不可见',async()=>{
  const ask=conversation();
  assert.match((await ask('手机没办法看柜号吗')).replyText!,/盘点.*电脑.*库存信息/);
  assert.match((await ask('自己填写的柜号，中药在柜子里的位置')).replyText!,/电脑/);
  assert.match((await ask('我觉得手机盘点需要显示柜号')).replyText!,/盘点.*不能显示/);
});

test('R46 处方后记已设置并试打仍无直接转人工，不假设设置入口',async()=>{
  const d=await conversation()('这个是设置打印后，打印的，没有后记，保存了打印完没有后记',screen({page:'处方打印'}));
  assert.equal(d.action,'handoff');
  assert.match(d.reason!,/后记/);
  assert.notEqual(confirmedGuidance({text:'怎么设置打印处方后记'})?.id,'R46');
});

test('R47 医保月度清算转人工，不凭其他平台的截图推定入口',async()=>{
  const d=await conversation()('没有看到医保清算的画面，每个月去哪里申请',screen({module:'医保与追溯码',pageTitle:'清算复核'}));
  assert.equal(d.action,'handoff');
  assert.match(d.reason!,/清算/);
  assert.notEqual(confirmedGuidance({text:'医保对码在哪里'})?.id,'R47');
});

test('R35 设备检测异常归口，不能用报错推断重测或更换试剂',async()=>{
  const d=await conversation()('今天检测都是这个',screen({module:'未知',pageTitle:'检测页',state:'检测异常，小方盒已连接',errorText:'E-CH06 异常信号'}));
  assert.match(d.replyText!,/POCT 售后/);
  assert.doesNotMatch(d.replyText!,/重测|更换试剂/);
});

test('R05 两轮识别的收款状态矛盾时不能直接退药，同义状态可兼容',()=>{
  const read=(payment:string)=>parseVision(JSON.stringify({bill:{payment,rows:[{kind:'药品',medicine:'已发药'}]}}));
  assert.ok(mergeVisionStageResults(read('已收费'),read('待收')).conflict);
  assert.equal(mergeVisionStageResults(read('已收费'),read('已收')).conflict,false);
  assert.equal(confirmedGuidance({text:'药品怎么退费',image:mergeVisionStageResults(read('已收费'),read('已退费'))}),undefined);
});

test('R05 退费确认为零售，切到问诊页只指回原单，不推断新患者的状态',async()=>{
  const ask=conversation();
  const bill=screen({module:'收费与药房',page:'零售收费',pageTitle:'收费',state:'整单已收费；第1行药品未见退费标记，第2行项目已退费',
    bill:{payment:'已收',empty:false,paidListVisible:false,rows:[{kind:'药品',refund:'未见标记',medicine:'未知'},{kind:'项目',refund:'已退费',medicine:'未知'}]}});
  await ask('药品开错人了怎么退费',bill);
  await ask('',{...bill,stepTransition:'same_page'});
  const d=await ask('我是直接在收费栏里开的药收的费',screen({module:'问诊',page:'未知',stepTransition:'switched_page',state:'暂无接诊患者'}));
  assert.match(d.replyText!,/零售单.*已收.*原单/);
  assert.doesNotMatch(d.replyText!,/接诊|重新发药|退药|同步/);
});

test('R01 R45 未指明的货位不做写入建议，明确中药柜号后可接续位置反馈',async()=>{
  const ask=conversation();
  assert.match((await ask('库存资料里没有货位这一栏')).replyText!,/成药.*中药.*物资不支持/);
  assert.match((await ask('是中药柜号')).replyText!,/电脑.*库存信息/);
  assert.match((await ask('很有必要啊，有时候手机盘点就知道对应的位置')).replyText!,/盘点.*不能显示/);
});

test('R35 POCT 异常持续反馈不重测、不判断试剂质量',async()=>{
  const ask=conversation();
  await ask('今天检测3个都这样',screen({module:'未知',pageTitle:'检测页',state:'检测异常，小方盒已连接',errorText:'E-CH06 异常信号'}));
  assert.match((await ask('换了3个试剂了')).replyText!,/已更换.*POCT/);
  assert.match((await ask('这批次试纸新到的拆开就这样')).replyText!,/批号.*POCT/);
});
test('R01 供货方不一致不猜测自动匹配规则，挂号截图不代客户确定操作目的',async()=>{
  const d=await conversation()('码上放心和实际供货方不一样');
  assert.equal(d.action,'handoff');
  const image=screen({module:'挂号预约',pageTitle:'挂号预约列表',state:'已选医生'});
  assert.match((await conversation()('以前是这个',image)).replyText!,/您想.*还是/);
});

test('R01 设备退换不重复问订单类型，供货方差异不被视觉冲突追问覆盖',async()=>{
  const ask=conversation();
  await ask('退款退货吧，厂家也不回复了');
  const d=await ask('换两台机器，换所有的试剂都是这样');
  assert.match(d.reason!,/设备或耗材/);
  const supplier=await conversation()('码上放心和实际供货方不一样',screen({conflict:true}));
  assert.match(supplier.reason!,/供货方/);
  assert.equal((await conversation()('平板怎么录药')).action,'reply');
  assert.notEqual((await conversation()('平板可以打印处方吗')).action,'handoff');
});
test('R34 采码状态被放进错误字段时可接续，真实支付报错不走重启指引',async()=>{
  const ask=conversation();
  await ask('为什么注射器也要追溯码');
  const image=screen({module:'医保与追溯码',pageTitle:'追溯码采集',terminal:'手机',errorText:'未录入'});
  assert.match((await ask('点击确定没反应',image)).replyText!,/重启/);
  assert.notEqual(confirmedGuidance({text:'点击确定没反应',image:{...image,errorText:'支付结果未知'},state:{workflowId:'R34',updatedAt:Date.now()}})?.id,'R34');
});

test('R45 R48 物资不维护货位，供货方不一致转人工，不误伤批号',()=>{
  const slot=confirmedGuidance({text:'物资可以设置货位吗'});
  assert.ok(slot && 'text' in slot && slot.text.includes('物资目前不支持'));
  assert.equal(confirmedGuidance({text:'码上放心和实际供货方不一样'})?.id,'R48');
  assert.notEqual(confirmedGuidance({text:'药师帮发货单供应商维护的批号不一样'})?.id,'R48');
});

test('R49 退费和退药后可用量恢复，查看采集记录不能证明已退药',async()=>{
  const ask=conversation();
  assert.match((await ask('退费后码没有回到库存里面，库存里面有药但没有码了咋办？')).replyText!,/退费和退药都完成后.*可用量会恢复/);
  assert.match((await ask('退回的追溯码在哪里能查到',screen({page:'库存信息',state:'发药出库、退药入库、采购入库'}))).replyText!,/批次信息.*采集记录/);
  assert.match((await ask('对，药在码没有了')).replyText!,/可用量会恢复/);
  assert.equal((await ask('码的可用量没恢复')).action,'handoff');
  assert.notEqual(confirmedGuidance({text:'退费后已上传的追溯码退回了吗'})?.id,'R49');
});
test('R50 平板和 iPad 使用 App 入库，不能套用打印限制',async()=>{
  const ask=conversation();
  assert.match((await ask('用平板怎么录药。')).replyText!,/iPad.*App.*库存/);
  assert.match((await ask('要下载光谱云诊app才可以?')).replyText!,/App/);
  assert.match((await ask('那平板入库也是一样的?')).replyText!,/库存.*同步/);
  assert.notEqual(confirmedGuidance({text:'iPad打印处方'})?.id,'R50');
});
test('R51 输液项目关联后提示添加，费项不印在处方上，只附对应视频',async()=>{
  const d=await conversation()('开单打印的模板有什么版本的\n还有就是,如果开输液的,会自动带上输液费治疗费的吗\n输液费和治疗费会显示在处方单上吗');
  assert.match(d.replyText!,/固定.*输液费和治疗费不会打印/);
  assert.match(d.replyText!,/设置关联.*提示.*AuemdehWi/s);
  assert.notEqual(confirmedGuidance({text:'输液费已收费怎么退费'})?.id,'R51');
});

test('R52 整年医保明细转人工，与地区单笔小票分开',async()=>{
  const d=await conversation()('你们的系统可以帮我打印出2024年的医保结算明细吗');
  assert.equal(d.action,'handoff');
  assert.match(d.reason!,/整年医保结算明细/);
  assert.notEqual(confirmedGuidance({text:'泰安医保打印去年的一笔结算明细小票'})?.id,'R52');
});
test('R41 仅圈出收费页未录入时不追问采购或收费，不推断医保对码',async()=>{
  const d=await conversation()('这个是不是之前进货没有追溯码录入的原因?',screen({module:'医保与追溯码',pageTitle:'收费',state:'未录入',focus:'红圈圈出的0瓶和未录入'}));
  assert.match(d.replyText!,/这次收费.*不能据此.*采集记录/);
  assert.doesNotMatch(d.replyText!,/还是|对码|医保/);
});

test('R01 创建网页快捷方式不转入平台绑定或误发安装材料',async()=>{
  const ask=conversation();
  const first=await ask('等一会儿把码上放心平台帮我放在电脑桌面上');
  assert.match(first.replyText!,/Chrome.*创建快捷方式/);
  assert.doesNotMatch(first.replyText!,/绑定|API|https/);
  const next=await ask('这个网址也可以创建在桌面上吧?');
  assert.match(next.replyText!,/双击桌面/);
  assert.notEqual(confirmedGuidance({text:'码上放心桌面图标打不开'})?.id,'R01');
});

test('R53 历史结算迁移不会进入药品 Excel 收料，不在群内索要完整文件',async()=>{
  const ask=conversation();
  const d=await ask('把以前的这些结算数据导入过来',screen({pageTitle:'病历处方'}));
  assert.equal(d.action,'handoff');
  assert.match(d.replyText!,/不要在群里/);
  assert.doesNotMatch(d.replyText!,/给我|资料收齐|导出成/);
});

test('R22 尚未出库的在库批次录错码可引导移除，总览页无删除入口，已出库或药品用完仍转人工', async () => {
  // 1. 尚未出库的批次信息录错码 -> 允许指导在【在库】页签移除保存
  const inStockAsk = conversation();
  assert.equal((await inStockAsk('刚录错的追溯码能删掉吗？')).askedSlot, 'traceDeletePage');
  const batchReply = await inStockAsk('批次信息里面，还没出库的');
  assert.equal(batchReply.action, 'reply');
  assert.match(batchReply.replyText!, /库存信息.*批次信息.*追溯码.*【在库】.*移除.*已出库.*不支持删除/);

  // 2. 【库存】→【追溯码】总览页 -> 说明总览页无删除按钮并指明在库批次移除位置
  const overviewReply = await conversation()('【库存】→【追溯码】页面里的追溯码怎么删除？');
  assert.equal(overviewReply.action, 'reply');
  assert.match(overviewReply.replyText!, /总览页没有删除按钮.*批次信息.*【在库】/);

  // 3. 批次信息但已出库或已用完 -> 不允许删除，保留记录转人工
  const usedBatch = await conversation()('批次信息里已出库的追溯码怎么删掉');
  assert.equal(usedBatch.action, 'handoff');
  assert.match(usedBatch.replyText!, /已出库.*不支持删除.*保留/);
});

test('R54 未售出在库追溯码说明两个筛选入口，不混入漏扫补采或报错流程', async () => {
  const d = await conversation()('还没卖出去的未售出追溯码在哪里筛选查看？');
  assert.equal(d.action, 'reply');
  assert.match(d.replyText!, /【库存】→【追溯码】.*搜索并选择具体药品.*【在库】.*【库存信息】.*【批次信息】/);
  assert.notEqual(confirmedGuidance({ text: '未售出的药漏扫追溯码怎么补录' })?.id, 'R54');
});

test('R55 云诊退费同步撤医保、省内异地二次点击退费、手机与外网限制及状态未知转人工', async () => {
  // 1. 咨询退费是否同步撤销医保 -> 说明双网整单条件及省内异地二次点击退费步骤
  const syncReply = await conversation()('在云诊退费的时候会同步撤销医保结算吗？');
  assert.equal(syncReply.action, 'reply');
  assert.match(syncReply.replyText!, /双网模式.*整单全选.*同步撤销医保结算.*省内异地刷卡.*刷新后的收费单.*再次点【退费】.*【省内异地刷卡退费】/);

  // 2. 单独询问省内异地刷卡退费 -> 直接指导主医保退完刷新后二次点击退费
  const gzydReply = await conversation()('这笔单有省内异地刷卡，怎么操作退费？');
  assert.equal(gzydReply.action, 'reply');
  assert.match(gzydReply.replyText!, /刷新后的收费单.*再次点【退费】.*【省内异地刷卡退费】/);

  // 3. 手机端或外网模式退医保单拦截 -> 明确引导至电脑客户端双网模式
  const mobileReply = await conversation()('手机app上医保单子怎么退费？');
  assert.equal(mobileReply.action, 'reply');
  assert.match(mobileReply.replyText!, /手机端和外网模式不支持医保退费.*电脑客户端双网模式/);

  // 4. 地纬状态未知或医保已撤但记账异常 -> 禁止重复操作并直接转人工
  const unknownEscalation = await conversation()('退费弹出提示暂时无法获取地纬退费状态怎么办');
  assert.equal(unknownEscalation.action, 'handoff');
  assert.match(unknownEscalation.replyText!, /不要刷新或重复操作.*保留.*转人工/);

  // 相近但不适用：退费后医保进销存上传失败仍走 R40
  assert.equal(confirmedGuidance({ text: '退费后医保进销存上传失败怎么处理' })?.id, 'R40');
});

test('R56 诊所设置同时绑定码上放心与 POCT，不套用检验单导入或入驻收料', async () => {
  const d = await conversation()('码上放心还有poct都对接绑定一下怎么操作');
  assert.equal(d.action, 'reply');
  assert.match(d.replyText!, /【管理】→【诊所设置】.*【码上放心设置】.*【去绑定】.*码上放心企业名称.*【POCT设置】.*药师帮手机号/);
  assert.doesNotMatch(d.replyText!, /从光谱检验单导入|关联这位患者/);
  assert.notEqual(confirmedGuidance({ text: '码上放心入驻正在审核中怎么绑定poct' })?.id, 'R56');
});

test('R19 订单待入库不代表没有入库，部分和全部入库的续答分开处理', async () => {
  const partial = conversation();
  const first = await partial('药师帮订单怎么还显示待入库，能直接入库吗');
  assert.match(first.replyText!,/先别重复入库.*变动记录.*日期.*批号.*数量/);
  const half = await partial('这笔只入了一半');
  assert.match(half.replyText!,/先别改整单.*变动记录/);
  assert.doesNotMatch(half.replyText!,/已手动入库|盘点/);
  const full = conversation();
  await full('发货单显示待入库，怎么核实入没入');
  assert.match((await full('已经全部入库了，批号数量都对')).replyText!,/改成【已手动入库】.*不用再入/);
  assert.notEqual(confirmedGuidance({text:'已经全部入库了'})?.id,'R19');
  assert.notEqual(confirmedGuidance({text:'发货单显示待入库，只是草稿能直接点吗'})?.id,'R19');
});

test('R19 导入报药品明细为空只核对同一发货单，平台有明细则升级', async () => {
  const popupErrorText='码上放心单据药品明细为空，无法导入。请在码上放心平台确认该单据是否存在有效药品明细';
  for (const withImage of [true,false]) {
    const ask=conversation();
    const first=withImage ? await ask('这咋办',screen({page:'采购入库',popupErrorText})) : await ask(popupErrorText);
    assert.match(first.replyText!,/先别反复导入.*码上放心.*同一张发货单.*明细/);
    const next=await ask('平台上这张单明细都有');
    assert.equal(next.action,'handoff');
    assert.match(next.replyText!,/保留.*先别重复入库/);
  }
  for(const image of [screen({page:'采购入库',state:'暂无数据'}),screen({page:'采购入库',conflict:true,popupErrorText})])
    assert.notEqual(confirmedGuidance({text:'看看',image})?.id,'R19');
});

test('R03 中药按组查库存，关闭发药单先核对交付，不能用来处理退药', async () => {
  assert.match((await conversation()('中药处方发药勾选不了')).replyText!,/按组.*同组.*可售库存/);
  const group=await conversation()('这里点不动',screen({module:'药房',page:'药房',state:'中药处方，待发药',disabledOrMissingControls:['中药勾选框置灰']}));
  assert.match(group.replyText!,/同组.*可售库存/);
  const closed=await conversation()('怎么操作',screen({module:'药房',page:'药房',popupErrorText:'该发药单已关闭。是否确认打开该发药单并重新发药？'}));
  assert.match(closed.replyText!,/已关闭.*先别重复发药.*发药记录/);
  assert.doesNotMatch(closed.replyText!,/采购入库|确认打开/);
  for(const text of ['中药处方退药时勾选不了','中药处方已发药无法勾选','手机中药处方发药勾选不了'])
    assert.notEqual(confirmedGuidance({text})?.id,'R03');
  const checked=await conversation()('发药勾选不了，同规格同厂家，可售库存也是够的');
  assert.equal(checked.action,'handoff');
  assert.match(checked.replyText!,/规格.*厂家.*可售.*别重复入库/);
});

test('R06 已推单和渠道处理中不代表收款成功，已扣款则直接核对流水', async () => {
  const ask=conversation();
  const first=await ask('收费显示已推单，不可操作');
  assert.match(first.replyText!,/先别重复收款.*收费看板.*是否已经扣款/);
  const image=screen({module:'收费',page:'收费单',popupErrorText:'此收费单有正在处理中的拉卡拉交易流水，请稍后再试'});
  assert.match((await conversation()('怎么办',image)).replyText!,/别重复收款/);
  const follow=conversation();
  await follow('收费显示已推单，不可操作');
  const paid=await follow('看这里',screen({module:'收费',page:'收费单',state:'支付成功'}));
  assert.equal(paid.action,'handoff');
  assert.match(paid.replyText!,/别再次收款/);
  for(const d of [await ask('患者那边已经扣款了'),await conversation()('患者已经扣款了，收费还提示已推单，不可操作'),
    await conversation()('患者已付了',image)]) {
    assert.equal(d.action,'handoff');
    assert.match(d.replyText!,/别再次收款.*保留原单和支付记录/);
    assert.doesNotMatch(d.replyText!,/重新收费|改实收|发.*截图/);
  }
});

test('R57 区分原因咨询和原单已核对无出库流水', async () => {
  const general=await conversation()('药房已发药但库存变动记录没有出库流水一般有哪些原因');
  assert.match(general.replyText!,/自备药.*自动发药.*套餐.*规格.*厂家/);
  const actual=await conversation()('药房已经发药，变动记录也查了没有出库流水');
  assert.equal(actual.action,'handoff');
  assert.match(actual.replyText!,/保留原单.*别重复发药或盘点.*售后/);
  for (const text of ['待发药没有出库流水','已发药但码上放心查不到变动记录','已收费没有变动记录'])
    assert.notEqual(confirmedGuidance({text})?.id,'R57');
});

test('R54 未售出列表空白接续选药，不套用手机和批次页面',async()=>{
  assert.notEqual(confirmedGuidance({text:'手机上怎么看未售出的追溯码'})?.id,'R54');
  const ask=conversation();
  await ask('电脑上怎么看未售出的追溯码');
  assert.match((await ask('列表是空的')).replyText!,/搜索并选中具体药品.*在库/);
  const screenshot=await conversation()('未售出的码怎么查',screen({
    page:'库存信息',pageTitle:'库存追溯码',state:'请在上方搜索并选择药品后查询',terminal:'电脑',
  }));
  assert.match(screenshot.replyText!,/先在上方搜索并选中具体药品/);
  for(const image of [screen({terminal:'手机',pageTitle:'追溯码'}),screen({pageTitle:'批次信息'})])
    assert.notEqual(confirmedGuidance({text:'列表是空的',image,state:{workflowId:'R54',updatedAt:1}})?.id,'R54');
});

test('R58 手输完整追溯码无需追问终端，只有序列号时不能拼码',async()=>{
  const d=await conversation()('追溯码扫不出，盒子上完整20位数字可以手动输入吗');
  assert.match(d.replyText!,/完整追溯码.*手动输入.*回车.*不用.*发/);
  const incomplete=await conversation()('瓶盖追溯码扫不出，只看到标识码和序列号，怎么录入');
  assert.equal(incomplete.action,'handoff');
  assert.match(incomplete.replyText!,/别自行拼码.*保留.*照片/);
  for(const text of ['已售漏扫追溯码能不能手动补采','药品条码扫不出可以手动输吗','追溯码手动输入后上传失败'])
    assert.notEqual(confirmedGuidance({text})?.id,'R58');
});

test('R68 码上放心入驻驳回与跨系统冲突咨询不触发首次入驻收料，采购入库注入阶段与端别约束', async () => {
  const ciFallbackFlow = {
    id: 'mashang_onboarding_assist',
    title: '码上放心协助申请入驻',
    module: '医保追溯码',
    triggerKeywords: ['申请入驻码上放心', '入驻码上放心', '码上放心怎么入驻'],
    excludeKeywords: ['已入驻', '怎么绑定'],
    requiredMaterials: ['营业执照、执业许可证或备案证', '入驻联系人手机号'],
    collectPrompt: '请发送入驻资料',
    handoffConfirmReply: '收到资料，马上转人工',
  };
  const localFlows = loadCollectHandoffFlows(path.resolve('knowledge'));
  for (const flows of [localFlows.length ? localFlows : [ciFallbackFlow], [ciFallbackFlow]]) {
    assert.equal(
      matchCollectHandoffFlow('之前在其他系统入驻码上放心了，现在绑定云诊会有冲突或有影响吗？', flows),
      null,
    );
    assert.equal(
      matchCollectHandoffFlow('申请入驻码上放心审核没通过被驳回了怎么办', flows),
      null,
    );
    assert.equal(
      matchCollectHandoffFlow('老师帮我申请入驻码上放心', flows)?.id,
      'mashang_onboarding_assist',
    );
  }

  const rejected = await conversation()('我们提交的码上放心入驻审核被驳回了怎么处理');
  assert.equal(rejected.action, 'handoff');
  assert.match(rejected.replyText!, /失败原因.*不用发送证件或手机号/);

  const purchaseGuards = ruleInstructions('采购入库同一张单子怎么加赠品和导入发货单').join('\n');
  assert.match(purchaseGuards, /正在录入.*已提交入库.*导入选中订单.*变动记录/);
  assert.equal(
    ruleInstructions('患者挂号费怎么退费').some((s) => s.includes('导入选中订单')),
    false,
  );
});

test('R69 医疗器械采购入库与物资类别建档，分店续答隐藏新增，不误指诊疗项目或干扰耗材采码与货位', async () => {
  const ask = conversation(['我的意思是这些药品里面没有器械', '这个需要拍单入库呢']);
  const first = await ask('器械只能拍单入库吗？');
  assert.equal(first.action, 'reply');
  assert.match(first.replyText!, /不是只能拍单入库.*【手动入库】.*【物资】.*不在【诊疗项目】.*【库存信息】/);

  const branchReply = await ask('我们是分店，没有新增');
  assert.equal(branchReply.action, 'reply');
  assert.match(branchReply.replyText!, /分店.*不显示【新增】.*【物资】.*不要建到【诊疗项目】/);

  assert.match(
    checkAnswer(
      '没建档的器械请先在电脑端【管理】→【诊疗项目】里新增后再手动入库。',
      ['手动入库可搜索已建档商品，也可在诊疗项目新增收费项目。'],
      [],
      '器械只能拍单入库吗？',
    ) ?? '',
    /医疗器械入库需在库存模块按物资建档/,
  );
  assert.equal(
    checkAnswer(
      '未建档的医疗器械不要在【诊疗项目】建档，请在【库存】→【库存信息】点【新增】→【物资】新增后再入库。',
      ['未建档的医疗器械请在库存信息点新增选物资建档后再入库，不要在诊疗项目建档。'],
      [],
      '器械只能拍单入库吗？',
    ),
    undefined,
  );

  // 相近但不适用：耗材扫追溯码走 R34、物资货位走 R45、普通诊疗项目收费走 R39
  assert.notEqual(confirmedGuidance({ text: '注射器医疗器械有追溯码怎么采集' })?.id, 'R69');
  assert.notEqual(confirmedGuidance({ text: '医疗器械可以设置货位吗' })?.id, 'R69');
  assert.equal(confirmedGuidance({ text: '针灸项目收费怎么加上' })?.id, 'R39');
});

test('R70 问诊截图夹带电脑清理通知，仅核对收费状态，不忽略业务报错',async()=>{
  const text='代煎已经收了钱，怎么又出现加工栏收费？';
  const image=screen({page:'问诊',state:'加工和代煎并列',errorText:'检测到 151 个无用大文件,占用大量磁盘空间'});
  const d=await conversation()(text,image);
  assert.match(d.replyText!,/待收.*已收.*先别/);
  for (const change of [{hasErrorPopup:true},{popupErrorText:'收费失败'},{errorText:'磁盘空间不足，收费失败'},{state:'整单已收'}])
    assert.notEqual(confirmedGuidance({text,image:{...image,...change}})?.id,'R70');
});

test('R70 中药加工费与代煎项目并列先核对收款状态，再按待收取消加工或已收单项退费分流', async () => {
  const outpatientImg = screen({
    module: '收费与药房',
    page: '问诊',
    pageTitle: '问诊',
    terminal: '电脑',
    state: '加工行¥3.00；代煎中药7剂¥6共¥42.00',
    summary: '问诊页同时出现加工费3元与代煎中药42元',
  });
  const ask = conversation();
  const checkFirst = await ask(
    '怎么多了三块钱收费，下面代煎中药已经收了42块钱了，上面又出现了一栏加工栏收三块钱呢？',
    outpatientImg,
  );
  assert.equal(checkFirst.action, 'reply');
  assert.match(checkFirst.replyText!, /开启【加工】.*另外添加.*先看这张单当前是“待收（未收费）”还是“已收”.*先别直接取消勾选或退费/);

  const unpaidNext = await ask('还没收费呢');
  assert.equal(unpaidNext.action, 'reply');
  assert.match(unpaidNext.replyText!, /取消勾选【加工】.*【代加工】弹窗.*无需加工.*删除该代煎项目/);

  const askPaid = conversation();
  await askPaid('上面有加工费下面又有代煎中药两项重复了怎么处理');
  const paidNext = await askPaid('已经收费了');
  assert.equal(paidNext.action, 'reply');
  assert.match(paidNext.replyText!, /不能直接取消勾选【加工】.*【收费】.*已收原单点【退费】.*只勾选需要退掉的那一项/);

  // 已知待收单可直接给调整入口；相近但不适用：医保退费、打印小票或配置规则不走 R70
  const directUnpaid = await conversation()('待收单里同时有加工费和代煎中药怎么去掉一个');
  assert.match(directUnpaid.replyText!, /取消勾选【加工】.*【代加工】/);
  assert.notEqual(confirmedGuidance({ text: '医保单的加工费和代煎费怎么退费' })?.id, 'R70');
  assert.notEqual(confirmedGuidance({ text: '收费小票怎么不打印加工和代煎明细' })?.id, 'R70');
});

test('R80 仅打印电子处方，共库有资料才可开方，不虚构库存',async()=>{
  const d=await conversation()('只想开电子处方打印，没有库存能不能开方');
  assert.match(d.replyText!,/共库.*没有入库.*打印.*退单/);
  assert.ok(checkAnswer('先手动入库一个数量，比如入一盒，使用虚拟库存。',[],[],'没有库存只打印处方'));
  for(const text of ['已收费库存没扣','自备药开方不扣库存吗','库存有药开不了处方'])assert.notEqual(confirmedGuidance({text})?.id,'R80');
});
test('R81 码上放心出库不倒扣云诊库存，云诊出库查销售上传记录',async()=>{
  const platform=await conversation()('只在码上放心平台做了出库，云诊库存没变');
  assert.match(platform.replyText!,/不会反向扣减.*原单.*变动记录.*别重复/);
  const clinic=await conversation()('云诊出库后码上放心平台库存数量没减少');
  assert.match(clinic.replyText!,/销售上传记录.*已收费.*已采集.*销售发药/);
  assert.doesNotMatch(clinic.replyText!,/发货单导入|重新出库/);
  for(const text of ['码上放心入库云诊库存怎么同步','云诊出库后码上放心上传失败提示流向重复'])
    assert.notEqual(confirmedGuidance({text})?.id,'R81');
});
test('R82 在库补采只改原采购入库单，查记录、移除和销售漏扫分开',async()=>{
  const ask=conversation();
  const d=await ask('已入库的药还在库，怎么补采追溯码？');
  assert.match(d.replyText!,/只能修改原采购入库单.*已采的不重扫/);
  assert.doesNotMatch(d.replyText!,/批次信息/);
  assert.equal((await ask('找不到原单')).action,'handoff');
  assert.ok(checkAnswer('请在批次信息点追溯码补录保存。',[],[],'已入库怎么补采追溯码'));
  for (const text of ['已发药出库后追溯码漏扫','删除在库的追溯码','在库追溯码在哪查','盘点怎么补采追溯码','还没入库要补扫追溯码吗'])
    assert.notEqual(confirmedGuidance({text})?.id,'R82');
});
test('R01 第三批库存重置、报损召回与收费闪退不建议改库或重收',async()=>{
  const d=await conversation()('库存想要全部清零重新入库');
  assert.match(d.replyText!,/先别.*退货.*盘零/);
  const loss=await conversation()('报损出库的药怎么召回重新销售');
  assert.equal(loss.action,'handoff');
  const cash=await conversation()('收费点不开，闪屏返回',screen({page:'零售收费',issueType:'need_more_info'}));
  assert.equal(cash.action,'handoff');assert.match(cash.replyText!,/别再次.*原单.*支付记录/);
  const badge=await conversation()('药房红点怎么去除',screen({page:'药房'}));
  assert.match(badge.replyText!,/角标.*核对.*不要为了消除/);
});
test('R03 R05 R37 R49 R61 第三批发药状态、退药与人员设置',async()=>{
  for(const text of ['发药不能够点','发药怎么发不出去'])
    assert.match((await conversation()(text)).replyText!,/勾选.*整单.*提示/);
  assert.match((await conversation()('点了收费以后，再去发药是吧')).replyText!,/药房.*状态.*重复/);
  assert.match((await conversation()('药品扫追溯码发药出库后患者退药，追溯码自动退回吗')).replyText!,/退费和退药.*可用量/);
  assert.match((await conversation()('勾选退费同时退药然后点击保存吗')).replyText!,/收费设置.*勾选.*保存/);
  assert.match((await conversation()('处方的审核调配人怎么加')).replyText!,/药房.*当前患者/);
  assert.match((await conversation()('退药这边根本没有这个药')).replyText!,/原发药单.*待发.*已发/);
});
test('R28 R71 已提交未验证不再导入，药师帮是否手动采码取决于已采记录',async()=>{
  const d=await conversation()('我刚提交完入库，去码上放心查还有未验证的',screen({terminal:'手机',pageTitle:'库存'}));
  assert.match(d.replyText!,/别重复导入.*上传记录/);
  assert.doesNotMatch(d.replyText!,/导入选中订单/);
  assert.match((await conversation()('药师帮入库还要手动采集追溯码吗')).replyText!,/已采.*不重扫.*补齐/);
});

test('R01 R57 对账先定位变动，实物售出不能证明系统已发药',async()=>{
  const sold=await conversation()('已经卖出多盒，库存为什么还有这么多');
  assert.match(sold.replyText!,/药房.*原单.*变动记录/);
  assert.match((await conversation()('库存是3盒2片，实际4盒2片，怎么查哪里不对')).replyText!,/整盒.*拆零.*变动记录/);
  assert.match((await conversation()('回填医保规格后最小包装数量变了')).replyText!,/别保存.*人工/);
});
test('R11 R19 R29 入库记录、修改受阻和拍单匹配不混用',async()=>{
  assert.match((await conversation()('上周入库，进价和单位都改不了')).replyText!,/原入库单.*修改.*提示/);
  assert.match((await conversation()('拍单入库需要建档吗')).replyText!,/匹配已有档案.*确认没有.*新增.*分店/);
  assert.match(confirmedGuidance({text:'那我先查昨天的入库记录吗',previous:'昨天有入库'})?.text??'',/原入库单.*变动记录/);
});
test('R01 R07 R08 R56 区分进货带码、销售漏扫与平台上传',async()=>{
  for(const [text,expected] of [
    ['入库可以批量上传追溯码吗',/发货单.*上传/],['追溯码怎么导入呢？',/入库.*补采.*发药/],
    ['部分已经卖出去，没入库，追溯码扫不了',/代扫.*变动记录.*发药记录/],
    ['关联码上放心平台后怎么一键出库',/销售出库.*自动上传.*不要.*重复出库/],
    ['码上放心怎么授权',/广州光谱健康有限公司.*去绑定/]
  ] as const) assert.match((await conversation()(text)).replyText!,expected,text);
});
test('R04 R05 R49 R61 核对退码、挂单目标与签字人范围',async()=>{
  assert.match((await conversation()('药房只有审核跟调配，没有核发的选项')).replyText!,/当前患者.*不要.*代替核发/);
  assert.match((await conversation()('退药了没退码，怎么退')).replyText!,/退费和退药.*批次信息.*不能单独证明/);
  assert.match((await conversation()('挂单患者怎么删除')).replyText!,/挂单.*患者档案/);
  assert.match((await conversation()('收费退费只能退诊金吗')).replyText!,/原单.*勾选诊金/);
});
test('R07 发药扫码与自动匹配共用同一业务场景',async()=>{
  const d=await conversation()('这个发药还要扫码吗？ 能不能自动匹配追溯码');
  assert.match(d.replyText!,/已采明细.*逐盒.*不重扫/);
  assert.doesNotMatch(d.replyText!,/入库绑定|标识码|视频/);
});

test('R83 电脑报损缺入口按批次和采码设置核对，不虚构数差',async()=>{
  const d=await conversation()('报损界面没有输追溯码的地方');
  assert.match(d.replyText!,/指定.*批次.*追溯码.*采码设置.*别重复报损/);
  assert.doesNotMatch(d.replyText!,/数量不一致/);
  for(const text of ['手机报损没有追溯码栏','报损提示追溯码采集数量与报损数量不一致','已报损后找不到追溯码'])
    assert.notEqual(confirmedGuidance({text})?.id,'R83');
});
test('R84 Excel 自助采购先建档，旧系统迁移可协助建档',async()=>{
  const excel=await conversation()('有电子表格，如何入库？');
  assert.match(excel.replyText!,/不要再导入.*先建好.*已有档案不用重复建.*Excel导入.*标准模板.*上传Excel.*匹配.*数量和单位/);
  const moved=await conversation()('旧系统库存Excel怎么导入');
  assert.equal(moved.action,'handoff');
  assert.match(moved.replyText!,/协助建档.*转人工/);
  assert.doesNotMatch(moved.replyText!,/上传Excel/);
  for(const text of ['采购入库Excel上传失败','手机Excel采购入库','如何导出库存Excel','拍单入库怎么转Excel'])
    assert.notEqual(confirmedGuidance({text})?.id,'R84');
});
test('R85 收费小票隐藏明细用单选，预览核实其他字段',async()=>{
  const d=await conversation()('收费小票不想打印明细，只显示金额和余额');
  assert.match(d.replyText!,/管理.*打印设置.*收费小票.*收费项目.*选择【不打印收费项目】.*保存.*预览/);
  assert.doesNotMatch(d.replyText!,/取消勾选|只剩|只显示/);
  for(const text of ['收费小票怎么隐藏收费员','手机收费小票不要明细','收费小票已经选了不打印收费项目还是显示明细'])
    assert.notEqual(confirmedGuidance({text})?.id,'R85');
});

test('R01 医保扫码入口与仅见医嘱明细时不假定按钮',async()=>{
  const med=await conversation()('医保收费今天无法到扫码环节怎么办');
  assert.match(med.replyText!,/别重复提交.*医保码.*追溯码.*提示/);
  assert.doesNotMatch(med.replyText!,/底部|点击/);
  const dispense=await conversation()('医嘱，发不了药怎么办？',screen({page:'未知',terminal:'电脑',issueType:'need_more_info',summary:'处方明细列表页，未见发药按钮或报错。'}));
  assert.match(dispense.replyText!,/明细.*药房.*原单.*提示/);
  const list=await conversation()('医嘱，发不了药怎么办？',screen({page:'未知',terminal:'电脑',issueType:'need_more_info',summary:'问诊处方列表页，截图未见报错及发药按钮。'}));
  assert.match(list.replyText!,/药房.*原单.*提示/);
});

test('R30 R78 R79 入库上传先看处理结果，已知异常不退回泛问',async()=>{
  const ask=conversation();
  assert.match((await ask('入库的药品怎么上传不了马上放心')).replyText!,/码上放心.*上传记录.*失败原因.*别重复入库/);
  assert.match((await ask('还在处理中')).replyText!,/不要重复上传/);
  assert.equal(confirmedGuidance({text:'码上放心入库上传失败提示流向重复'})?.id,'R78');
  assert.equal(confirmedGuidance({text:'码上放心入库上传失败未能获取平台最终处理结果'})?.id,'R79');
});
test('R19 R33 R67 一键入库先查重，再按来源与终端继续',async()=>{
  const ask=conversation();
  assert.match((await ask('已经入库的再一键入库会重复吗')).replyText!,/变动记录.*不要再导入/);
  const app=await ask('手机码上放心发货单');
  assert.match(app.replyText!,/库存.*码上放心入库.*导入选中订单/);
  assert.doesNotMatch(app.replyText!,/采购入库/);
});
test('R07 R82 批量上传和补采先问原单，不能对待发药单改采购单',async()=>{
  const ask=conversation();
  assert.match((await ask('入库的时候不能批量上传追溯码吗')).replyText!,/发货单.*补采.*上传/);
  assert.match((await ask('补采')).replyText!,/还在库.*收费/);
  assert.match((await ask('还在库')).replyText!,/只能修改原采购入库单/);
  const other=conversation();
  assert.match((await other('已入库的药忘了扫追溯码怎么办')).replyText!,/还在库.*发药/);
  const d=await other('已收费，未发药');
  assert.match(d.replyText!,/药房.*待发单/);
  assert.doesNotMatch(d.replyText!,/采购入库单/);
  for(const text of ['没有入库的药还在库，怎么补采追溯码','已卖出部分，剩下还在库的怎么补采追溯码','药师帮未提交入库怎么补齐追溯码'])
    assert.notEqual(confirmedGuidance({text})?.id,'R82');
});
test('R71 总部或关闭采码不直接引导选发货单补齐',()=>{
  for(const text of ['总部药师帮入库需要手动采集追溯码吗','药师帮入库关闭采码要手动扫追溯码吗']){
    const d=confirmedGuidance({text});
    assert.doesNotMatch(d&&'text' in d?d.text:'',/再点【从码上放心补齐/);
  }
});

test('R19 R71 R84 拦截云端生成的重复导入、错用补齐及自动建档承诺',()=>{
  assert.match(checkAnswer('请再点【导入选中订单】。',[],[],'云诊已入库，码上放心还待入库')??'',/R19/);
  assert.equal(checkAnswer('不要再点【导入选中订单】。',[],[],'云诊已入库，发货单显示待入库'),undefined);
  assert.match(checkAnswer('点【从码上放心补齐追溯码】。',[],[],'药师帮已完成入库')??'',/R71/);
  assert.match(checkAnswer('不需要先建档。',[],[],'Excel采购入库怎么做')??'',/R84/);
  assert.equal(checkAnswer('已有档案不用重复建档。',[],[],'Excel采购入库怎么做'),undefined);
});

test('R86 拍单按终端指路，同一张单清晰上传，分店不引导点新增',async()=>{
  assert.equal(confirmedGuidance({text:'电脑怎么拍单入库'})?.id,'R86');
  const pc=await conversation()('电脑如何使用拍单入库');
  assert.match(pc.replyText!,/新增采购入库.*拍单入库.*上传图片.*同一供应商同一张.*开始识别.*已有档案/);
  assert.doesNotMatch(pc.replyText!,/手机端/);
  assert.match((await conversation()('分店拍单入库显示未匹配怎么新增')).replyText!,/分店不显示.*不要随便匹配/);
  assert.doesNotMatch((await conversation()('手机拍单入库在哪里')).replyText!,/新增采购入库|开始识别/);
  for(const text of ['手动入库怎么新增','拍单入库识别失败','拍单入库已经入库怎么改','Excel导入需要建档吗'])
    assert.notEqual(confirmedGuidance({text})?.id,'R86');
});
test('R87 电脑收费扫码报错须核对启用和允许销售，不凭报错覆盖编码',async()=>{
  const d=await conversation()('出库扫码弹这个',screen({terminal:'电脑',page:'零售收费',popupErrorText:'条形码/追溯码未绑定商品档案',errorText:'条形码/追溯码未绑定商品档案'}));
  assert.match(d.replyText!,/规格.*厂家.*启用.*允许销售.*条形码.*前\s*7\s*位/);
  const ask=conversation();
  assert.match((await ask('电脑收费扫码提示条形码未绑定商品档案')).replyText!,/允许销售/);
  assert.equal((await ask('一致仍然报错')).action,'handoff');
});
test('R88 采购上传按来源查开关，失败原文优先，不推断补传',async()=>{
  const ask=conversation();
  await ask('入库的药品怎么上传不了码上放心');
  assert.match((await ask('没有这笔上传记录')).replyText!,/暂不上传.*固定勾选.*其他类型的采购入库.*不要改.*不能保证/);
  assert.equal(confirmedGuidance({text:'拍单入库后码上放心查不到上传记录'})?.id,'R88');
  assert.notEqual(confirmedGuidance({text:'销售发药后码上放心查不到上传记录'})?.id,'R88');
  assert.equal(confirmedGuidance({text:'码上放心采购入库上传失败提示单据编号重复'})?.id,'R78');
});
test('R89 成本核算只核对单据，不按扣库顺序推断',async()=>{
  const d=await conversation()('采购入库进价是按先进先出还是加权平均？');
  assert.equal(d.action,'handoff');
  assert.match(d.replyText!,/原采购入库单.*最近一次进价.*库存成本.*先别改/);
});

test('R19 R75 第四批疑似重复、想整单退、盘点为零均先查原单',async()=>{
  for(const text of ['重复入库如何删除','为啥会出现重复入库？时间是同时的','药品入库的需要作废重新入库吗','我们需要再手动入库一遍是吧']){
    const d=await conversation()(text);
    assert.match(d.replyText!,/变动记录/,text);
    assert.doesNotMatch(d.replyText!,/点.*【退货】|选择退货|再点入库/);
  }
  assert.match((await conversation()('从采购入库那里全部退了了吗')).replyText!,/整单.*供应商.*变动记录/);
  assert.match((await conversation()('库存盘点为0了，能在采购入库填写药品批号效期吗',screen({page:'采购入库'}))).replyText!,/先别.*变动记录.*新到货/);
  assert.match((await conversation()('不小心误点手动入库，怎么撤回',screen({page:'采购入库'}))).replyText!,/标记.*提交.*变动记录/);
  assert.ok(checkAnswer('直接选择【退货】即可',[],[],'重复入库怎么处理'));
});
test('R07 R71 药师帮与平台配合不重复入库，按已采明细核实',async()=>{
  for(const text of ['一次能不能码上放心+药师帮','药师帮订单入库，码上放心没查到商品，是否也有追索码进去']){
    const d=await conversation()(text);
    assert.match(d.replyText!,/只入库一次.*已采.*非总部.*补齐/,text);
  }
  assert.match((await conversation()('必须每一个追溯码都是扫吗？还是码上放心都有，不用扫')).replyText!,/已采明细.*独立码.*不能用一盒/);
});
test('R33 R48 R56 R81 核对平台渠道，区分供货方错误与查无发货单',async()=>{
  assert.match((await conversation()('如何马上放心入库')).replyText!,/新增采购入库.*发货单导入.*导入选中订单/);
  assert.match((await conversation()('码上放心如何连通')).replyText!,/广州光谱健康有限公司.*去绑定/);
  assert.match((await conversation()('码上放心平台上没查到一个供应商的数据')).replyText!,/日期范围.*供应商/);
  assert.equal((await conversation()('码上放心平台入库入错供应商了')).action,'handoff');
  assert.match((await conversation()('在码上放心平台已经出库了，怎么查是哪一盒')).replyText!,/不会反向扣减.*变动记录/);
});

test('R07 R19 R56 查单、采码、上传与绑定各自核实，不承诺历史补传',async()=>{
  const scanner=await conversation()('录药的时候可以直接扫码入库吗');
  assert.match(scanner.replyText!,/条形码.*盒码.*发货单/);
  const repeat=await conversation()('码上放心出库重复扫码会有提示吗');
  assert.match(repeat.replyText!,/核对.*拆零.*整盒/);
  const bound=await conversation()('你们不是和码上放心绑定了吗');
  assert.match(bound.replyText!,/诊所设置.*不能证明历史单据已上传/);
  assert.equal(confirmedGuidance({text:'码上放心已经入驻了，怎么绑定光谱云诊并导入发货单？'})?.id==='R56',false);
});

test('R01 R08 R88 追溯码分清录入、查单和平台上传，承接短答',async()=>{
  const ask=conversation();
  assert.match((await ask('追溯码怎么录')).replyText!,/采购入库.*收费发药/);
  assert.match((await ask('销售出库')).replyText!,/已采.*开关.*已收费.*上传记录/);
  const blank=conversation();
  assert.match((await blank('云诊里有个码上放心，怎么什么都看不到')).replyText!,/发货单.*追溯码.*上传记录/);
  assert.match((await blank('上传记录')).replyText!,/入库.*销售出库/);
  assert.match((await blank('采购入库')).replyText!,/暂不上传.*其他类型的采购入库/);
  assert.equal(confirmedGuidance({text:'码上放心上传失败，单据编号重复'})?.id,'R78');
});
test('R33 R56 R64 R67 多渠道进货不能重复导入，盘点采码只按实物批次',async()=>{
  assert.match((await conversation()('药师帮商家的订单不能通过码上放心平台入库吗')).replyText!,/有对应发货单.*还没.*入库.*只用一个入口/);
  assert.match((await conversation()('码上放心进货和出货怎么操作')).replyText!,/发货单导入.*只入库一次.*已收费.*已采码/);
  assert.match((await conversation()('盘点实物比系统库存少，追溯码怎么弄')).replyText!,/实际数量.*不填差额.*指定.*批次.*实物/);
  assert.match((await conversation()('码上放心注册好了吗')).replyText!,/审核状态.*不用重复提交/);
  assert.notEqual(confirmedGuidance({text:'码上放心审核驳回了怎么解决'})?.id,'R56');
});
test('R01 R22 R54 批量交接不收整份码表，截图只有部分记录不推断齐全',async()=>{
  const d=await conversation()('追溯码怎么扫到txt文档里发给你们');
  assert.equal(d.action,'handoff');
  assert.match(d.replyText!,/不要.*群里.*追溯码/);
  const part=await conversation()('追溯码这里面没有',screen({page:'未知',summary:'追溯码列表显示在库和可用量'}));
  assert.match(part.replyText!,/在库记录.*不能.*每盒/);
  const v=await conversation()('追溯码有没有快捷的方法录入',screen({page:'采购入库'}));
  assert.match(v.replyText!,/对应药品行.*已采.*不重扫/);
});

test('R90 R81 查单码去向与在库补采、删除分流',async()=>{
  const q=await conversation()('怎么查某盒追溯码是否已出库，码上放心显示出库了');
  assert.match(q.replyText!,/库存.*追溯码.*已出库.*使用详情.*余量.*不会反向/);
  for(const text of ['手机怎么查追溯码使用记录','怎么查已出库追溯码并删除','在库追溯码怎么补采'])
    assert.notEqual(confirmedGuidance({text})?.id,'R90');
});
test('R91 按可用量拦截，本单采码不同于平台重复上传',async()=>{
  assert.match((await conversation()('没有扫追溯码，出库重复了会提示吗')).replyText!,/可用量.*拦截.*拆零.*整盒/);
  const v=screen({hasErrorPopup:true,popupErrorText:'当前追溯码已采集，请修改已有行数量'});
  assert.equal(confirmedGuidance({text:'怎么处理',image:v})?.id,'R91');
  assert.notEqual(confirmedGuidance({text:'码上放心上传失败，重复流向'})?.id,'R91');
});
test('R92 卖完没有原码留原单，不能退费重开或代扫',async()=>{
  const d=await conversation()('已经卖完了，找不到原盒追溯码，如何出库');
  assert.equal(d.action,'handoff');
  assert.match(d.replyText!,/收费.*发药.*保留原单.*代扫.*不退费重开.*转人工/);
  assert.notEqual(confirmedGuidance({text:'已经卖完了，还有原盒追溯码，漏扫怎么补'})?.id,'R92');
});
test('R93 R94 发货单导入和 App 仅上传',async()=>{
  assert.match((await conversation()('扫一个追溯码可以带出整张发货单吗')).replyText!,/发货单导入.*已采.*不能保证/);
  assert.match((await conversation()('手机端的码上放心加上了吗')).replyText!,/首页.*只向.*不会增加.*库存.*导入选中订单.*不要重复/);
  const {currentTraceGuidance}=await import('../src/kb/currentTraceGuidance.js');
  const src={id:'old',source:'七鱼官方常用语知识库.xlsx',question:'码上放心一键入库',content:'扫一个自动采齐',isFaq:true};
  assert.match(currentTraceGuidance(src).content,/发货单导入.*不会增加/);
  assert.equal(src.content,'扫一个自动采齐');
});

test('R91 R93 不许代扫和承诺整单回填，保留否定提醒',async()=>{
  const {checkAnswer}=await import('../src/ai/answerCheck.js');
  const check=(s:string)=>checkAnswer(s,[],[],'追溯码怎么扫');
  assert.match(check('只扫一个就能自动回填整单。')!,/核对已采/);
  assert.match(check('可以用其他盒的码代扫。')!,/代扫/);
  assert.equal(check('不能拿其他盒的码代扫。'),undefined);
});

test('R81 R88 R93 进销同问保留反向扣库提醒，采购上传按单据来源',async()=>{
  assert.match((await conversation()('码上放心进货和出货怎么操作')).replyText!,/已采码.*不会反向扣减/);
  assert.match((await conversation()('云诊系统入库后是不是自动上传码上放心')).replyText!,/正常只需在云诊入库.*入库方式.*其他类型的采购入库.*暂不上传/);
  assert.match((await conversation()('之前说码上放心入库不用扫吗，会自动有追溯码吗')).replyText!,/不代表.*逐行.*原采购单/);
});
test('R07 R90 R91 已收费看发药状态，少采不同于超量',async()=>{
  assert.match((await conversation()('这个收费了没填追溯码，只能退费重开吗',screen({state:'已收费未填追溯码'}))).replyText!,/已收费.*待发药/);
  assert.match((await conversation()('零售卖两盒只扫了一个追溯码，让售卖吗')).replyText!,/漏扫.*正常出入库.*不能.*代扫/);
  assert.match((await conversation()('出库以后怎么查询出库药品追溯码')).replyText!,/已出库.*使用详情/);
  assert.match((await conversation()('一盒分给几个病人，扫追溯码会提示已扫完吗')).replyText!,/可用量.*扫码次数/);
});
test('R01 R68 R84 退回与概念咨询不收材料，Excel 混合追溯码问题仍需建档',async()=>{
  assert.match((await conversation()('注册码上放心退回，如何重新上传')).replyText!,/失败原因.*转人工/);
  assert.match((await conversation()('追塑码是卫健对接吗')).replyText!,/卫健平台.*不需要发证件/);
  assert.match((await conversation()('库存直接Excel导入，没有建档，能导入追溯码吗')).replyText!,/先建好.*Excel导入.*实物采码/);
  assert.notEqual(confirmedGuidance({text:'码上放心销售上传失败'})?.id,'R68');
});
test('R08 R56 R67 读图分清绑定、库存缺入口和销售上传失败',async()=>{
  assert.match((await conversation()('是不是已经接入码上放心平台了',screen({state:'已绑定'}))).replyText!,/显示【已绑定】.*企业名称/);
  assert.match((await conversation()('没有码上放心入库',screen({terminal:'手机',summary:'库存缺少入口'}))).replyText!,/版本是多少.*只上传.*转人工/);
  assert.match((await conversation()('追溯码上传不了',screen({state:'发药出库 上传失败'}))).replyText!,/发药出库上传失败.*原因.*销售发药/);
});

test('R95 R49 退货与退药均会自动退码，先分场景',async()=>{
  const ask=conversation();
  assert.match((await ask('我退货，追溯码自动退吗')).replyText!,/患者退药.*供应商退货.*自动退回/);
  assert.match((await ask('供应商退货')).replyText!,/采购退货.*对应.*实退/);
  assert.match((await conversation()('患者退药追溯码会自动退吗')).replyText!,/退费和退药都完成/);
});
test('R96 绑定 AppKey 在平台，云诊填企业名称',async()=>{
  assert.match((await conversation()('码上放心平台填的AppKey怎么填')).replyText!,/登录码上放心平台.*AppKey.*去绑定.*企业名称/);
});
test('R97 R98 手机待发单可编辑时采集，中药先开采码',async()=>{
  assert.match((await conversation()('手机已收费还没发药，怎么采追溯码')).replyText!,/可编辑.*App.*药房.*已发药/);
  assert.notEqual(confirmedGuidance({text:'手机已收费已发药怎么采追溯码'})?.id,'R97');
  assert.match((await conversation()('中药好像没有追溯码是吗')).replyText!,/先开启中药追溯码采集.*完整码/);
});
test('R99 R68 首次入驻、自助与退回分开',async()=>{
  assert.match((await conversation()('需要申请码上放心')).replyText!,/平台自行提交.*转人工.*请勿/);
  assert.equal((await conversation()('帮我申请入驻码上放心')).action,'handoff');
  assert.equal((await conversation()('注册码上放心被退回了，怎么上传')).action,'handoff');
});
test('R33 R07 发货单导入空表和收费少扫不推断原因',async()=>{
  assert.match((await conversation()('码上放心入库没东西呢',screen({pageTitle:'发货单导入',summary:'列表为空'}))).replyText!,/绑定.*日期.*供应商.*重复入库/);
  assert.match((await conversation()('不扫追溯能不能确认收费')).replyText!,/正常出入库/);
});

test('R93 R30 连续追问不拆成两个问题，供应商与历史入库分开',async()=>{
  const {splitMultiQuestions}=await import('../src/ai/multiQuestion.js');
  const q='之前不是说码上放心平台入库，不用扫吗？会自动有追溯码吗？';
  assert.deepEqual(splitMultiQuestions(q),[q]);
  assert.match((await conversation()(q)).replyText!,/不代表.*采齐/);
  const d=confirmedGuidance({text:'码上放心只录入了两个上游单位',previous:'之前入库的药需要重新入库吗'});
  assert.ok(d && 'text' in d && /已经入库的不要重新入库/.test(d.text));
});

test('R01 R08 R79 追溯图只取已知字段，两次识别冲突不拼接',()=>{
  const a=parseVision(JSON.stringify({trace:{view:'上传记录',business:'销售发药',upload:'上传失败',binding:'已勾选',number:'1234567890'}}));
  assert.deepEqual(a.trace,{view:'上传记录',business:'销售发药',upload:'上传失败'});
  const b=screen({trace:{view:'上传记录',upload:'上传成功'}});
  const conflict=mergeVisionStageResults(a,b);
  assert.equal(conflict.conflict,true);
  assert.equal(conflict.trace,undefined);
  assert.equal(confirmedGuidance({text:'这个怎么处理',image:conflict}),undefined);
  assert.equal(confirmedGuidance({text:'这个怎么处理',image:a})?.id,'R08');
  assert.equal(confirmedGuidance({text:'这个怎么处理',image:screen({trace:{view:'上传记录',upload:'处理中'}})})?.id,'R79');
  assert.notEqual(confirmedGuidance({text:'查上传记录',image:screen({state:'筛选上传失败',trace:{view:'上传记录'}})})?.id,'R08');
});
test('R01 R07 R97 单据已收费不等于已发药，可见按钮不证明该行可编辑',async()=>{
  const bill=screen({terminal:'手机',trace:{view:'追溯码采集'},bill:{payment:'已收',empty:false,paidListVisible:true,rows:[{kind:'药品',medicine:'未发药',refund:'未见标记'}]}});
  const q='这个追溯码怎么补扫';
  assert.match((await conversation()(q,bill)).replyText!,/药房.*不用退药/);
  assert.match((await conversation()(q,{...bill,trace:{view:'追溯码采集',editable:'可编辑'}})).replyText!,/可编辑.*App/);
  const mixed=structuredClone(bill);
  mixed.bill!.rows.push({...mixed.bill!.rows[0],medicine:'已发药'});
  assert.equal(confirmedGuidance({text:q,image:mixed})?.id,'R01');
  const ask=conversation();
  await ask('这个收费了没填追溯码，只能退费重开吗',screen({state:'已收费未填追溯码'}));
  assert.match((await ask('已经发药了')).replyText!,/原追溯码.*别退费/);
  assert.match((await ask('拿不到了')).replyText!,/保留原单.*转人工/);
  assert.notEqual(confirmedGuidance({text:'另一单拿不到了'})?.id,'R92');
});
test('R01 R33 R56 R88 空列表不归因，绑定不等于上传，采购失败不看销售',async()=>{
  const d=await conversation()('怎么办',screen({trace:{view:'发货单导入',list:'列表为空'}}));
  assert.match(d.replyText!,/绑定.*供应商.*重复入库/);
  const ok=confirmedGuidance({text:'这个呢',image:screen({trace:{view:'绑定设置',binding:'已绑定'}})});
  assert.ok(ok && 'text' in ok && /已绑定.*不代表/.test(ok.text));
  const fail=confirmedGuidance({text:'怎么办',image:screen({trace:{view:'上传记录',business:'采购入库',upload:'上传失败'}})});
  assert.equal(fail?.id,'R88');
  assert.notEqual(confirmedGuidance({text:'怎么办',image:screen({trace:{view:'上传记录',upload:'上传失败'},stepTransition:'unrelated'})})?.id,'R88');
});
test('R30 R37 R94 重复入库先核对原单，手机首页不作库存入口',async()=>{
  assert.match((await conversation()('码上放心入库的货还用重复入库吗')).replyText!,/原单.*不用重复/);
  assert.match((await conversation()('出库扫追朔码需要买什么枪')).replyText!,/不用扫码枪.*选药.*采集框/);
  assert.match((await conversation()('手机版没有马上放心模块')).replyText!,/只上传.*库存.*入口/);
});

test('R100 R101 R102 盘点未采不改余量、错绑转人工、无码器械不造码',async()=>{
  const d=await conversation()('只盘点数量不采码影响追溯码可用量吗');assert.match(d.replyText!,/不影响.*可用量/);
  assert.equal((await conversation()('码上放心对接错企业了')).action,'handoff');
  assert.match((await conversation()('器械没有追溯码怎么入库')).replyText!,/手动输入.*建档入库/);
  assert.notEqual(confirmedGuidance({text:'药品没有追溯码怎么入库'})?.id,'R102');
});

test('R01 R33 R56 R79 设置、验证状态和新增单按钮不算业务结果',()=>{
  const read=(state:string,trace:object,pageTitle='')=>parseVision(JSON.stringify({state,trace,pageTitle}))?.trace;
  assert.equal(read('未验证',{upload:'未获最终结果'}),undefined);
  assert.equal(read('已勾选',{binding:'已绑定'}),undefined);
  assert.equal(read('已采',{collection:'应采已采一致'}),undefined);
  assert.equal(read('应采≠已采强制拦截',{collection:'应采已采不一致'}),undefined);
  assert.equal(read('应采2 已采1',{collection:'应采已采不一致'})?.collection,'应采已采不一致');
  assert.equal(read('暂无数据',{view:'发货单导入',list:'列表为空'},'新增采购入库单'),undefined);
});
test('R07 R49 R58 已发药历史弹窗、退药完成和开方采码各自判断',async()=>{
  const img=screen({state:'已发药',pageTitle:'销售历史追溯码'});
  assert.equal(confirmedGuidance({text:'要点扫码采集吗',image:img})?.id,'R07');
  assert.equal(confirmedGuidance({text:'要点扫码采集吗',image:{...img,conflict:true}}),undefined);
  assert.equal(confirmedGuidance({text:'退费后重新销售能扫追溯码吗'})?.id,'R49');
  assert.equal(confirmedGuidance({text:'开处方自动生成追溯码吗'})?.id,'R58');
});
test('R99 R96 R94 R67 入驻申请和退款分开，手机入口按页面区分',async()=>{
  const refund=await conversation()('码上放心系统是当地认可的，你们系统不认可申请退款');
  assert.equal(refund.action,'handoff');
  assert.match(refund.replyText??'',/退款申请.*转人工核实/);
  assert.match((await conversation()('手机端没有码上放心')).replyText??'',/没看到入口.*只上传.*版本号/);
  assert.equal((await conversation()('把码上放心给对接好啊,今天')).action,'handoff');
  assert.equal(confirmedGuidance({text:'绑码上放心'})?.id,'R96');
  assert.equal(confirmedGuidance({text:'手机端没有码上放心',image:screen({terminal:'手机',state:'常用功能药房，未见码上放心入口'})})?.id,'R94');
  assert.equal(confirmedGuidance({text:'怎么没有码上放心入库',image:screen({terminal:'手机',pageTitle:'库存',summary:'未见码上放心入口'})})?.id,'R67');
});
test('R01 R30 R33 短答承接上轮客户问题，避免把刚申请当成首次申请',()=>{
  assert.equal(confirmedGuidance({text:'与医保有关系的',previous:'追溯码系统和智能监管系统建设'})?.id,'R01');
  assert.equal(confirmedGuidance({text:'无法确认啊',previous:'已经入库的可以重新入码上放心吗'})?.id,'R30');
  assert.equal(confirmedGuidance({text:'是今天才申请的码上放心吗',previous:'码上放心只有一个单'})?.id,'R33');
  assert.notEqual(confirmedGuidance({text:'无法确认啊',previous:'已入库后怎么查码上放心',image:screen({conflict:true})})?.id,'R30');
});

test('R01 R33 R56 二读后重查勾选和数量，不承诺采齐上传',()=>{
  const v=mergeVisionStageResults(screen({trace:{view:'绑定设置',binding:'已绑定'}}),screen({state:'销售发药已勾选',pageTitle:'码上放心设置'}));
  assert.equal(v.trace?.binding,undefined);
  assert.equal(confirmedGuidance({text:'都绑定了',image:v})?.id,'R56');
  assert.equal(confirmedGuidance({text:'追溯码默认别的了',image:screen({state:'应采≠已采强制拦截'})})?.id,'R01');
  assert.equal(confirmedGuidance({text:'码上放心入库打勾了',previous:'入库自动采集追溯码吗'})?.id,'R33');
});

test('R07 销售历史空表冲突保留追问，不能直接补扫',()=>{
  const v=screen({conflict:true,pageTitle:'销售历史追溯码',state:'背景已发药，弹窗暂无数据'});
  const d=interpretScreenshot('要点扫码采集吗',v,1);
  assert.ok(d.conflict);
  assert.match(d.question!,/原单.*已发药还是待发药/);
  assert.doesNotMatch(interpretScreenshot('要点扫码采集吗',v,2).question??'',/已发药还是待发药/);
});

test('R01 R91 同一行同单位才能判断应采已采，数字与结论矛盾时留空',()=>{
  const read=(state:string)=>parseVision(JSON.stringify({state,trace:{collection:'应采已采一致'}})).trace?.collection;
  assert.equal(read('应采2盒 已采2盒'),'应采已采一致');
  for(const s of ['应采2 已采1','应采2盒 已采2片','批号12 已采12','应采整0零1','应采1 已采1，应采2 已采1'])assert.equal(read(s),undefined);
});
test('R37 R58 R87 扫码无响应保留三轮客户线索，不猜未绑定，不重复提交',()=>{
 const recentUsers=['药品扫追溯码无反应','无任何提示','扫码枪正常 亮绿灯 入库都可以用'];
 const t={text:'不管是库存还是收费或者问诊都不行',previous:recentUsers[2],recentUsers};
 assert.equal(confirmedGuidance(t)?.id,'R37');
 assert.notEqual(confirmedGuidance({...t,recentUsers:recentUsers.slice(1)})?.id,'R37');
 assert.notEqual(confirmedGuidance({...t,recentUsers:[recentUsers[0],'另外一张单扫码',recentUsers[2]]})?.id,'R37');
 assert.equal(confirmedGuidance({text:'刷追溯码没有变化'})?.id,'R37');
 assert.notEqual(confirmedGuidance({text:'已发药扫追溯码没反应'})?.id,'R37');
});
test('R07 R33 缺发货单后续确认绑定，历史漏扫不推断已发药',()=>{
 assert.equal(confirmedGuidance({text:'绑定了',previous:'码上放心入库接收不到'})?.id,'R33');
 assert.equal(confirmedGuidance({text:'前期都没有扫出去',previous:'追溯码怎么扫'})?.id,'R07');
 assert.equal(confirmedGuidance({text:'进货和出货扫码在哪操作',previous:'要求扫追溯码'})?.id,'R07');
});

test('R01 R79 比例不等于回执，混合结果和未录入不推测',()=>{
 const read=(state:string,trace:object)=>parseVision(JSON.stringify({state,trace})).trace;
 assert.equal(read('出库比例6.6%未达标',{upload:'未获最终结果'}),undefined);
 assert.equal(read('部分处理中，部分上传成功',{upload:'处理中'}),undefined);
 assert.equal(read('批次信息',{collection:'未录入'}),undefined);
 assert.equal(read('未录入',{collection:'未录入'})?.collection,'未录入');
});
test('R58 R71 R78 R79 R88 R96 截图区分开关、未授权与上传，药师帮只给有条件的补齐入口',()=>{
 const ask=(text:string,state:string)=>confirmedGuidance({text,image:screen({state})});
 assert.equal(ask('码上放心入库选不上吗','销售发药已勾选，码上放心入库未勾选')?.id,'R88');
 assert.equal(ask('这样有影响吗','采购入库部分成功，流向重复')?.id,'R78');
 assert.equal(ask('码上放心这边','发药出库部分处理中，部分上传成功')?.id,'R79');
 assert.equal(ask('药师帮入库，追溯码自动同步吗','输入追溯码')?.id,'R71');
 assert.notEqual(ask('药师帮已入库，追溯码自动同步吗','已入库')?.id,'R71');
 assert.equal(confirmedGuidance({text:'追溯码入库怎么操作',image:screen({errorText:'未授权AppKey调用数据'})})?.id,'R96');
 assert.equal(confirmedGuidance({text:'码上放心要用扫码枪吗',image:screen({trace:{business:'采购入库',upload:'上传失败'}})})?.id,'R58');
});
test('R07 R81 R87 R96 开方与发药分开，扫出别的药不覆盖条码',()=>{
 assert.equal(confirmedGuidance({text:'药品追溯码怎么弄，开处方的'})?.id,'R07');
 assert.equal(confirmedGuidance({text:'上传到云诊再由云诊上传到码上放心吗'})?.id,'R81');
 assert.equal(confirmedGuidance({text:'为什么扫这个条形码出来的不是这个药'})?.id,'R87');
 assert.equal(confirmedGuidance({text:'码上放心哪里看绑定',image:screen({state:'首页常用功能，库存、药房'})})?.id,'R96');
});

test('R81 R96 同一平台开通和自动采集保留语境，独立发货单问题继续自助',async()=>{
 const d=await conversation()('这个就是码上放心吗？如果开通了这个，入库出库都会自动扫描追溯码？');
 assert.match(d.replyText!,/不能代替实物采码/);
 assert.notEqual(confirmedGuidance({text:'码上放心已经入驻了，怎么绑定光谱云诊并导入发货单？'})?.id,'R96');
});

test('R96 R93 缺标题的手机首页和空表不误诊，短答继承当前入库问题',()=>{
 const image=screen({terminal:'手机',pageTitle:'',state:'',summary:'小程序首页常用功能，未见码上放心入口'});
 assert.equal(confirmedGuidance({text:'码上放心哪里看绑定',image})?.id,'R96');
 assert.equal(confirmedGuidance({text:'登录进来了，码上放心对接谁负责',image})?.id,'R96');
 const empty=screen({state:'暂无数据',summary:'追溯码上传记录'});
 assert.equal(confirmedGuidance({text:'可以，怎么操作',previous:'我需要扫码入库',image:empty})?.id,'R93');
 assert.notEqual(confirmedGuidance({text:'可以，怎么操作',image:empty})?.id,'R93');
});
test('R28 R60 R67 R75 R81 只承接相关问题，退货与已验证不可推断已恢复',()=>{
 assert.equal(confirmedGuidance({text:'导入时整箱现在一瓶',previous:'追溯码入库',image:screen({state:'在库'})})?.id,'R60');
 assert.equal(confirmedGuidance({text:'扫码出库了为什么没扫码',image:screen({state:'出库单据'})})?.id,'R28');
 assert.equal(confirmedGuidance({text:'我现在先弄追溯码入库',previous:'手机上APP下载了'})?.id,'R67');
 assert.equal(confirmedGuidance({text:'码上放心已验证',previous:'操作错误给退货了'})?.id,'R75');
 assert.equal(confirmedGuidance({text:'扫描追溯码售出',previous:'还要网站出库吗'})?.id,'R81');
});

test('R01 R05 R07 R79 多轮跨子规则与关联模块持续跟踪业务状态，看图同义待定回执与确定性锚点不漂移', async () => {
  // 1. 看图稳定性：二阶段“处理中”与“未获最终结果”兼容不误判 conflict；对接设置、未提交发货单、提醒函比例及桌面面包屑确定性归一
  const stage1Pending = parseVision(JSON.stringify({ state: '发药出库：处理中', trace: { business: '销售发药', upload: '处理中' } }));
  const stage2Pending = parseVision(JSON.stringify({ state: '发药出库：暂未获取最终处理结果', trace: { business: '销售发药', upload: '未获最终结果' } }));
  const mergedPending = mergeVisionStageResults(stage1Pending, stage2Pending);
  assert.equal(mergedPending.conflict, false);
  assert.equal(mergedPending.trace?.upload, '未获最终结果');

  const settingVision = parseVision(JSON.stringify({ pageTitle: '码上放心对接设置', state: '销售发药已勾选' }));
  assert.equal(settingVision.trace?.view, '绑定设置');

  const draftImportVision = parseVision(JSON.stringify({ state: '发货单已完成导入，暂未提交入库' }));
  assert.equal(draftImportVision.trace?.receipt, '待入库');

  const ratioReminderVision = parseVision(
    JSON.stringify({
      pageTitle: '码上放心提醒函',
      state: '出库比例6.6%(要求≥30.0%)未达标',
      trace: { upload: '未获最终结果' },
    }),
  );
  assert.equal(ratioReminderVision.trace, undefined);

  const pcBreadcrumbPopup = parseVision(
    JSON.stringify({
      terminal: '手机',
      errorText: '追溯码请在关联入库单中补充。进入【库存】-【采购入库】打开单据后补充。',
      summary: '弹窗提示关联入库单补充',
    }),
  );
  assert.equal(pcBreadcrumbPopup.terminal, '未知');

  // 2. 多轮业务状态持续跟踪：R01 澄清 -> R07/R82 推进及跨关联模块（库存管理 <-> 医保与追溯码）不丢失终端、视觉枚举与收费/追溯进度，且注入云端生成上下文
  const config = loadConfig();
  config.ai.mode = 'llm';
  config.ai.inlineVerify = true;
  Object.assign(config.kb, { enabled: true, dir: '', strictMode: false });
  const store = new InMemorySessionStore();
  let lastRagContext = '';
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: new KnowledgeBaseRetriever([
      {
        id: 'doc-refund-modes',
        source: '光谱云诊标准常见回复库(图文版).docx > 退费退药有哪两种方式？请分别描述操作步骤。',
        isFaq: false,
        question: '退费退药有哪两种方式？请分别描述操作步骤。',
        content:
          '退费退药有哪两种方式？请分别描述操作步骤。\n退费同时进行退药会自动同步退药；未勾选时先到药房退药再退费，已执行的诊疗项目需先撤销执行。',
      },
      {
        id: 'doc-refund',
        source: '手册',
        isFaq: false,
        question: '收费看板按收款人筛选明细说明',
        content: '在收费页面的收费看板中可按收款人与日期筛选收费明细记录。',
      },
    ]),
    replyGenerator: {
      async generateReply({ knowledgeContext }) {
        lastRagContext = knowledgeContext ?? '';
        return '请先在【药房】办理退药，再回【收费】原单退费。';
      },
      async generateVerifiedReply({ knowledgeContext }) {
        lastRagContext = knowledgeContext ?? '';
        return {
          replyText: '请先在【药房】办理退药，再回【收费】原单退费。',
          verifiedSource: 0,
        };
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  // 第1轮：客户在电脑端发图询问漏扫追溯码（记录 terminal=电脑、trace 枚举、workflow=R07）
  const firstVision = parseVision(
    JSON.stringify({
      module: '库存管理',
      page: '收费单',
      terminal: '电脑',
      state: '已收费未填追溯码',
      trace: { view: '追溯码采集', collection: '未录入' },
      bill: { payment: '已收', empty: false, paidListVisible: true, rows: [{ kind: '药品', refund: '未见标记', medicine: '未知' }] },
    }),
  );
  bot.recordExchange(
    's-track',
    '我在电脑端这个收费了没填追溯码怎么弄',
    '入库和销售要分别核对本单已采明细，已带出的不重扫。已收费还不能确定是否发药，先别退费重开。这笔药已发药出库，还是待发药？',
    undefined,
    true,
    firstVision,
    { workflowIds: ['R07'], clarification: true, askedSlot: 'actionGoal' },
  );

  // 第2轮：客户回答“已经发药了”（模块在文本上偏向收费与药房，仍属同一笔业务推进，不能清空 terminal/visualTrail/trace/billing）
  bot.recordExchange(
    's-track',
    '已经发药了，原盒还在手上',
    '先确认原单已发药且确实漏采，原盒码与实物一致。需要补采时，在原单完成退费和退药，再点【重新收费】采集原盒码。',
    undefined,
    false,
    undefined,
    { workflowIds: ['R07'] },
  );

  const diagAfterTurn2 = store.getDiagnosisState('s-track');
  assert.equal(diagAfterTurn2?.terminal, '电脑', '跨关联子步骤推进不得清空已确认终端');
  assert.equal(diagAfterTurn2?.trace?.task, 'sale', '短答确认已发药后应推进 trace.task 为 sale');
  assert.equal(diagAfterTurn2?.trace?.issued, true);
  assert.equal(diagAfterTurn2?.trace?.original, true);
  assert.equal(diagAfterTurn2?.visualTrail?.at(-1)?.trace?.view, '追溯码采集', '隔轮视觉轨迹应保留受控 trace 枚举');
  assert.equal(diagAfterTurn2?.visualTrail?.at(-1)?.bill?.payment, '已收', '隔轮视觉轨迹应保留受控 bill 枚举');

  // 第3轮A：一般对话轮（无显式 workflowId）也能持续累积并保留 billing 结构化状态
  bot.recordExchange('s-billing', '电脑端已收费且已发药的单子想退费', '请先核对退药状态。');
  const savedBilling = store.getDiagnosisState('s-billing');
  assert.equal(savedBilling?.terminal, '电脑');
  assert.equal(savedBilling?.billing?.payment, 'paid');
  assert.equal(savedBilling?.billing?.medicine, 'issued');

  // 第3轮B：落入云端 RAG 生成的续问收到完整【当前会话已确认业务状态】锚点（终端+收款状态+发药状态+退费同时退药事实）
  await bot.decide({
    sessionId: 's-billing',
    uid: 'u-billing',
    userText: '仅退费未勾选同时退药，那在收费看板能按收款人筛选记录吗',
    deferState: true,
  });
  assert.match(lastRagContext, /【当前会话已确认业务状态（仅限已核实事实）】/);
  assert.match(lastRagContext, /终端：电脑/);
  assert.match(lastRagContext, /收款状态=已收费.*发药状态=已发药.*退费同时退药=未开启/);

  // 第4轮：多轮短答“已经入库了吗？ -> 没有”自动持久化 orderStatus=待入库，并拦截待入库单按已完成入库单点击【退货】（R75）
  bot.recordExchange('s-inbound', '发货单导入有一个药不是我们的怎么单独退货', '已经入库了吗？');
  bot.recordExchange('s-inbound', '没有', '提供图片看看');
  assert.equal(store.getDiagnosisState('s-inbound')?.orderStatus, '待入库');
  assert.equal(
    checkAnswer(
      '您直接在【库存】→【采购入库】打开单据，点【退货】勾选该药即可。',
      ['电脑端在【库存】→【采购入库】打开原单点【退货】。'],
      [],
      '公司让给退回去（当前单据状态：尚未入库）',
    ),
    '尚未入库的单据不能按已完成入库单点击退货扣减库存',
  );

  // 第5轮：R08/R96/R99 checkAnswer 精准区分安全劝阻与真实索密、同条多句开关前提与无条件承诺、真实设置页签与链接占位符
  assert.equal(
    checkAnswer(
      '请不要在群里发送证件、密码或验证码，注意信息安全。',
      ['首次入驻码上放心平台不要在群里发证件、手机号或验证码。'],
      [],
      '还没有入驻码上放心',
    ),
    undefined,
  );
  assert.equal(
    checkAnswer('请提供一下您的密码和验证码。', ['码上放心绑定说明'], [], '绑定不了'),
    '索取敏感信息',
  );
  assert.equal(
    checkAnswer(
      '绑定好码上放心后，系统默认开启“销售发药”自动上传开关。在这个开关开启的前提下，出入库记录会自动同步；销售单同时满足已收费且已采码，也会自动上传。',
      ['绑定码上放心后默认开启销售发药开关，已收费且已采码的销售单会自动上传。'],
      [],
      '对接码上放心后追溯码怎么上传',
    ),
    undefined,
  );
  assert.equal(
    checkAnswer(
      '进入【管理】→【诊所设置】→【码上放心设置】，确认【销售发药】已勾选。',
      ['在诊所设置查看销售发药开关。'],
      [],
      '上传后网页有记录吗',
    ),
    undefined,
  );
  assert.equal(
    checkAnswer('操作视频参考：[链接]', ['入库操作说明'], [], '怎么入库'),
    '包含未提供的服务或链接占位符',
  );
});

test('R01 R07 R60 R79 局部截图按目标核实，不能从查询条件推断上传状态',()=>{
 const q=parseVision(JSON.stringify({pageTitle:'本企业出库自验证结果',state:'查询条件为出库单据',trace:{upload:'未获最终结果'}}));
 assert.equal(q.trace?.upload,undefined);
 const ask=(text:string,v:Parameters<typeof screen>[0])=>confirmedGuidance({text,image:screen(v)});
 assert.equal(ask('怎么上传？',{state:'多行上传失败',trace:{upload:'上传失败'}})?.id,'R01');
 assert.equal(ask('中包装追溯码怎么转换成单盒',{state:'已采集5 入库后可拆解50'})?.id,'R60');
 assert.equal(ask('刚才卖的这盒药追溯码还在',{summary:'关联入库单'})?.id,'R07');
 assert.equal(ask('上传到码上放心就自动对码吗',{})?.id,'R01');
 assert.equal(ask('收费哪里点追溯码',{state:'暂无患者'})?.id,'R01');
});

test('R01 R07 R19 R87 错绑不删码，上传查记录，短答承接签到和少商品',()=>{
 assert.equal(confirmedGuidance({text:'追溯码扫到其他药然后绑定了'})?.id,'R87');
 assert.equal(confirmedGuidance({text:'出库还需不需要扫追溯码'})?.id,'R07');
 assert.equal(confirmedGuidance({text:'这个追溯码是不是上传了',image:screen({summary:'查询输入框'})})?.id,'R01');
 assert.equal(confirmedGuidance({text:'码上放心也有显示',previous:'导入只有三个商品'})?.id,'R19');
 assert.equal(confirmedGuidance({text:'网络没问题',previous:'上传追溯码不能签到'})?.id,'R01');
 assert.equal(confirmedGuidance({text:'没有上追溯码已经刷新了'})?.id,'R01');
});

test('R01 R07 R82 是不是这个不等于否定，入库单说明在弹窗或正文结果相同',()=>{
 const q='这样是不是这个追溯码就上传了';
 const image=screen({pageTitle:'质量看板',state:'追溯码输入框为空'});
 assert.equal(confirmedGuidance({text:q,image})?.id,'R01');
 const text='刚才卖的药追溯码还在',summary='追溯码请在关联入库单中补充';
 const ask=(errorText:string)=>confirmedGuidance({text,image:screen({summary,errorText,hasErrorPopup:!!errorText})});
 assert.equal(ask(summary)?.id,'R07');
 assert.deepEqual(ask(summary),ask(''));
 assert.notEqual(ask('上传失败')?.id,'R07');
});
