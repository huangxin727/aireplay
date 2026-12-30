import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPLEX_VISION_MODULES,
  CORE_VISION_PROMPT,
  MODULE_CHECKLISTS,
  buildLegacyVisionSystemPrompt,
  buildVisionSystemPrompt,
  predictVisionModule,
} from '../src/ai/visionChecklists.js';
import {
  LEGACY_VISION_SYSTEM_PROMPT,
  OpenAiVisionAnalyzer,
  VISION_JSON_SCHEMA_PROMPT,
  shouldRunStage2Vision,
  type VisionAnalysis,
} from '../src/ai/vision.js';
import { loadConfig } from '../src/config/env.js';

const DUMMY_IMG = 'data:image/png;base64,AA==';

function makeVisionConfig(overrides?: Partial<ReturnType<typeof loadConfig>['vision']>) {
  return {
    enabled: true,
    apiKey: 'mock-key',
    baseUrl: 'https://mock.local',
    model: 'mock-vl',
    timeoutMs: 500,
    dynamicChecklist: true,
    visionDynamicChecklist: true,
    ...overrides,
  };
}

test('predictVisionModule：覆盖 4 个复杂模块关键词预测、上轮模块回退与未知返回 undefined', () => {
  // 1. 文字关键词预测 4 个复杂模块
  assert.equal(predictVisionModule('码上放心追溯码上传失败，前7位标识码提示异常'), '医保与追溯码');
  assert.equal(predictVisionModule('已收费处方单想部分退费，退药按钮是灰色的'), '收费与药房');
  assert.equal(predictVisionModule('采购入库单拆零包装单位录错了，库存不对'), '库存管理');
  assert.equal(predictVisionModule('门诊挂号排队小票怎么打印，医生排班看不到'), '挂号预约');

  // 2. 纯发图无文字或中性文字时，回退至上轮复杂视觉模块
  assert.equal(predictVisionModule('', { module: '收费与药房' }), '收费与药房');
  assert.equal(predictVisionModule('看下这张图', { module: '库存管理' }), '库存管理');
  assert.equal(predictVisionModule(undefined, { module: '医保与追溯码' }), '医保与追溯码');
  assert.equal(predictVisionModule('又拍了一张', { module: '挂号预约' }), '挂号预约');

  // 3. 文字未命中且无上轮复杂模块（或上轮为简单模块）-> 返回 undefined
  assert.equal(predictVisionModule('', undefined), undefined);
  assert.equal(predictVisionModule('客户端怎么登录', { module: '安装和登录' }), undefined);
  assert.equal(predictVisionModule('看下这个界面', { module: '未知' }), undefined);
});

test('buildVisionSystemPrompt 与 4 个模块专属清单：保留 R01–R20 关键视觉核对要点且显著短于全量 Prompt', () => {
  assert.deepEqual([...COMPLEX_VISION_MODULES].sort(), [
    '医保与追溯码',
    '库存管理',
    '挂号预约',
    '收费与药房',
  ]);

  // 关键视觉业务规则核对（R01–R20 绝不丢失）
  assert.match(MODULE_CHECKLISTS['收费与药房'], /退费（灰色）/);
  assert.match(MODULE_CHECKLISTS['收费与药房'], /退费同时退药/);
  assert.match(MODULE_CHECKLISTS['收费与药房'], /药品勾选框置灰/);
  assert.match(MODULE_CHECKLISTS['收费与药房'], /零元单价/);
  assert.match(MODULE_CHECKLISTS['库存管理'], /在库库存量、禁售库存量、锁定库存量/);
  assert.match(MODULE_CHECKLISTS['库存管理'], /拆零锁定/);
  assert.match(MODULE_CHECKLISTS['库存管理'], /前7位/);
  assert.match(MODULE_CHECKLISTS['医保与追溯码'], /销售发药/);
  assert.match(MODULE_CHECKLISTS['医保与追溯码'], /追溯码入库/);
  assert.match(MODULE_CHECKLISTS['医保与追溯码'], /switched_page/);
  assert.match(MODULE_CHECKLISTS['挂号预约'], /门诊挂号凭证/);
  assert.match(MODULE_CHECKLISTS['挂号预约'], /排队小票/);
  assert.match(MODULE_CHECKLISTS['挂号预约'], /【打印】/);

  const baseOnly = buildVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT);
  assert.ok(baseOnly.includes(CORE_VISION_PROMPT));
  assert.ok(baseOnly.includes(VISION_JSON_SCHEMA_PROMPT));
  assert.ok(!baseOnly.includes('【收费与药房核对清单】'));

  const billingPrompt = buildVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT, '收费与药房');
  assert.ok(billingPrompt.includes('【收费与药房核对清单】'));
  assert.ok(!billingPrompt.includes('【库存管理核对清单】'));
  assert.ok(!billingPrompt.includes('【挂号预约核对清单】'));

  const legacy = buildLegacyVisionSystemPrompt(VISION_JSON_SCHEMA_PROMPT);
  assert.equal(legacy, LEGACY_VISION_SYSTEM_PROMPT);
  assert.ok(legacy.includes('【收费与药房核对清单】'));
  assert.ok(legacy.includes('【库存管理核对清单】'));
  assert.ok(legacy.includes('【医保与追溯码核对清单】'));
  assert.ok(legacy.includes('【挂号预约核对清单】'));
  assert.ok(billingPrompt.length < legacy.length, '单模块快路径 Prompt 应显著短于全量 Prompt');
});

test('OpenAiVisionAnalyzer 快路径：前置命中复杂模块时仅调用 1 次模型并只注入该模块清单', async () => {
  const calls: Array<{ stage: 1 | 2; systemPrompt: string; maxTokens?: number }> = [];
  const analyzer = new OpenAiVisionAnalyzer(makeVisionConfig(), async (params) => {
    calls.push({ stage: params.stage, systemPrompt: params.systemPrompt, maxTokens: params.maxTokens });
    return JSON.stringify({
      module: '库存管理',
      page: '库存信息',
      pageTitle: '库存信息悬浮框',
      terminal: '电脑',
      state: '在库20袋 禁售0袋 锁定5袋 可售15袋',
      issueType: 'user_operation',
      summary: '库存信息页悬浮框显示锁定5袋',
      reason: '存在锁定库存',
    });
  });

  const res = await analyzer.analyze({
    images: [DUMMY_IMG],
    userText: '帮我看下这个药品库存为什么锁住了',
  });

  assert.equal(calls.length, 1, '命中前置预测模块应走快路径仅调用 1 次模型');
  assert.equal(calls[0].stage, 1);
  assert.ok(calls[0].systemPrompt.includes('【库存管理核对清单】'));
  assert.ok(!calls[0].systemPrompt.includes('【挂号预约核对清单】'));
  assert.equal(res.module, '库存管理');
  assert.match(res.state ?? '', /锁定5袋/);
});

test('OpenAiVisionAnalyzer 纯发图两阶段兜底：命中复杂模块跑 Stage 2，简单模块/need_more_info 不跑，Stage 2 异常安全回退', async () => {
  // 1. 纯发图无文字 -> Stage 1 轻定位命中“收费与药房” -> 触发 Stage 2 精读并合并
  const twoStageCalls: Array<{ stage: 1 | 2; systemPrompt: string; maxTokens?: number }> = [];
  const analyzerTwoStage = new OpenAiVisionAnalyzer(makeVisionConfig(), async (params) => {
    twoStageCalls.push({ stage: params.stage, systemPrompt: params.systemPrompt, maxTokens: params.maxTokens });
    if (params.stage === 1) {
      return JSON.stringify({
        module: '收费与药房',
        page: '药房',
        terminal: '电脑',
        hasErrorPopup: false,
        issueType: 'user_operation',
        summary: '药房待发药界面',
        reason: '发药核对',
      });
    }
    return JSON.stringify({
      module: '收费与药房',
      page: '药房',
      terminal: '电脑',
      state: '待发药',
      disabledOrMissingControls: ['药品勾选框置灰'],
      issueType: 'user_operation',
      summary: '药房待发药药品勾选框置灰',
      reason: '库存不足或状态限制',
    });
  });

  const merged = await analyzerTwoStage.analyze({ images: [DUMMY_IMG] });
  assert.equal(twoStageCalls.length, 2);
  assert.equal(twoStageCalls[0].stage, 1);
  assert.ok((twoStageCalls[0].maxTokens ?? 0) > 0 && (twoStageCalls[0].maxTokens ?? 999) <= 300);
  assert.ok(!twoStageCalls[0].systemPrompt.includes('【收费与药房核对清单】'));
  assert.equal(twoStageCalls[1].stage, 2);
  assert.ok(twoStageCalls[1].systemPrompt.includes('【收费与药房核对清单】'));
  assert.deepEqual(merged.disabledOrMissingControls, ['药品勾选框置灰']);

  // 2. 纯发图命中非复杂模块（安装和登录）-> 仅跑 Stage 1
  let simpleCount = 0;
  const analyzerSimple = new OpenAiVisionAnalyzer(makeVisionConfig(), async () => {
    simpleCount += 1;
    return JSON.stringify({
      module: '安装和登录',
      page: '登录',
      terminal: '电脑',
      issueType: 'user_operation',
      summary: '登录页',
      reason: '常规登录',
    });
  });
  await analyzerSimple.analyze({ images: [DUMMY_IMG] });
  assert.equal(simpleCount, 1);

  // 3. 纯发图命中复杂模块但 issueType=need_more_info（模糊/非系统图）-> 不跑 Stage 2
  let blurryCount = 0;
  const analyzerBlurry = new OpenAiVisionAnalyzer(makeVisionConfig(), async () => {
    blurryCount += 1;
    return JSON.stringify({
      module: '收费与药房',
      page: '未知',
      terminal: '未知',
      issueType: 'need_more_info',
      summary: '图片过模糊无法辨认',
      reason: '需重新拍照',
    });
  });
  const blurryRes = await analyzerBlurry.analyze({ images: [DUMMY_IMG] });
  assert.equal(blurryCount, 1);
  assert.equal(blurryRes.issueType, 'need_more_info');
  assert.equal(
    shouldRunStage2Vision({
      module: '收费与药房',
      page: '收费单',
      terminal: '电脑',
      errorText: '',
      issueType: 'need_more_info',
      summary: '模糊',
      reason: '模糊',
    } as VisionAnalysis),
    false,
  );

  // 4. Stage 2 抛错时安全回退保留 Stage 1 结果
  const analyzerFallback = new OpenAiVisionAnalyzer(makeVisionConfig(), async ({ stage }) => {
    if (stage === 1) {
      return JSON.stringify({
        module: '挂号预约',
        page: '未知',
        pageTitle: '门诊挂号凭证',
        terminal: '未知',
        issueType: 'user_operation',
        summary: '门诊挂号凭证实物照',
        reason: '挂号凭证核对',
      });
    }
    throw new Error('Stage 2 timeout');
  });
  const fallbackRes = await analyzerFallback.analyze({ images: [DUMMY_IMG] });
  assert.equal(fallbackRes.module, '挂号预约');
  assert.equal(fallbackRes.pageTitle, '门诊挂号凭证');
});

test('visionDynamicChecklist=false：支持按轮次与配置级秒级回退旧版全量单体 Prompt', async () => {
  // 1. 轮次级 dynamicChecklist=false 覆盖 config.dynamicChecklist=true
  let seenPrompt = '';
  let callCount = 0;
  const analyzerTurnOff = new OpenAiVisionAnalyzer(
    makeVisionConfig({ dynamicChecklist: true }),
    async ({ systemPrompt }) => {
      callCount += 1;
      seenPrompt = systemPrompt;
      return JSON.stringify({
        module: '收费与药房',
        page: '收费单',
        terminal: '电脑',
        issueType: 'user_operation',
        summary: '收费单',
        reason: 'ok',
      });
    },
  );
  await analyzerTurnOff.analyze({
    images: [DUMMY_IMG],
    userText: '收费单退费怎么点不了',
    dynamicChecklist: false,
  });
  assert.equal(callCount, 1);
  assert.equal(seenPrompt, LEGACY_VISION_SYSTEM_PROMPT);

  // 2. 配置级 dynamicChecklist=false（未传轮次参数）同样回退旧版全量 Prompt
  let cfgPrompt = '';
  const analyzerCfgOff = new OpenAiVisionAnalyzer(
    makeVisionConfig({ dynamicChecklist: false, visionDynamicChecklist: false }),
    async ({ systemPrompt }) => {
      cfgPrompt = systemPrompt;
      return JSON.stringify({
        module: '库存管理',
        page: '采购入库',
        terminal: '电脑',
        issueType: 'user_operation',
        summary: '采购入库',
        reason: 'ok',
      });
    },
  );
  await analyzerCfgOff.analyze({ images: [DUMMY_IMG] });
  assert.equal(cfgPrompt, LEGACY_VISION_SYSTEM_PROMPT);

  // 3. loadConfig 默认开启 VISION_DYNAMIC_CHECKLIST
  const envCfg = loadConfig();
  assert.equal(typeof envCfg.vision.visionDynamicChecklist, 'boolean');
  assert.equal(typeof envCfg.ai.visionDynamicChecklist, 'boolean');
});

test('R01 跨页对照只传一次图片，保留两页行差异，检验按钮可识别', async () => {
  let calls = 0;
  const analyzer = new OpenAiVisionAnalyzer(makeVisionConfig(), async ({systemPrompt, userContent}) => {
    calls++;
    assert.equal(userContent.filter(item=>item.type==='image_url').length, 2);
    assert.match(systemPrompt,/同款行数/);
    return JSON.stringify({module:'收费与药房', page:'收费单', state:'待收', difference:'收费两行，处方一行', issueType:'user_operation'});
  });
  const result = await analyzer.analyze({images:[DUMMY_IMG, DUMMY_IMG],userText:'你好'});
  assert.equal(calls,1);
  assert.equal(result.difference,'收费两行，处方一行');
  const report = new OpenAiVisionAnalyzer(makeVisionConfig(), async () => JSON.stringify({
    module:'检验',state:'结果已显示',visibleActions:['打印报告','查看检测','其他'],issueType:'user_operation'
  }));
  assert.deepEqual((await report.analyze({images:[DUMMY_IMG]})).visibleActions,['打印报告','查看检测']);
});

test('R28 自验证率两项均明确时不重复看图，缺字段、报错或冲突保留精读', () => {
  const facts: VisionAnalysis = {module:'医保与追溯码',page:'码上放心',pageTitle:'药品品种数据概况',
    issueType:'user_operation',state:'入库自验证率 95% 出库自验证率 97.1%',summary:'',errorText:'',reason:''};
  assert.equal(shouldRunStage2Vision(facts),false);
  for(const change of [{state:'入库自验证率 出库自验证率'},{state:'出库自验证率'},{conflict:true},{errorText:'上传失败'},{disabledOrMissingControls:['保存']}]){
    assert.equal(shouldRunStage2Vision({...facts,...change}),true);
  }
});

test('R01 指认旧挂号页时只定位，隐藏医生名，具体操作和异常保留精读',async()=>{
  let calls=0;
  const analyzer=new OpenAiVisionAnalyzer(makeVisionConfig(),async()=>{
    calls++;
    return JSON.stringify({module:'挂号预约',pageTitle:'挂号列表',state:'已选医生：测试医生，候诊',issueType:'user_operation'});
  });
  const v=await analyzer.analyze({images:[DUMMY_IMG],userText:'以前是这个'});
  assert.equal(calls,1);
  assert.doesNotMatch(v.state!,/测试医生/);
  assert.match(v.state!,/已选医生.*候诊/);
  assert.equal(shouldRunStage2Vision(v,undefined,'以前是这个，怎么换人'),true);
  assert.equal(shouldRunStage2Vision({...v,errorText:'失败'},undefined,'以前是这个'),true);
});

test('R01 只有真实药品行编码未匹配时省略采购单复读，空表提示和其他异常仍要精读',()=>{
  const v: VisionAnalysis={module:'库存管理',page:'采购入库',state:'药品行编码未匹配',
    issueType:'user_operation',summary:'药品未匹配',errorText:'',reason:''};
  assert.equal(shouldRunStage2Vision(v),false);
  assert.equal(shouldRunStage2Vision(v,undefined,'这笔已经入过库了'),true);
  for(const extra of [{state:'未匹配'},{summary:'暂无数据'},{errorText:'更换药品'},{formAnomaly:'批号必填'},
       {state:'药品行编码未匹配，未提交'},{conflict:true},{focus:'数量'}])
    assert.equal(shouldRunStage2Vision({...v,...extra}),true);
});

test('R01 R41 明确的打印设置页和未对码提示单次识别，异常保留复核',async()=>{
  const stages:number[]=[];
  const page:VisionAnalysis={module:'收费与药房',page:'打印设置',issueType:'unknown',summary:'',reason:'',errorText:''};
  const analyzer=new OpenAiVisionAnalyzer(makeVisionConfig(),async({stage})=>{
    stages.push(stage);
    return JSON.stringify(page);
  });
  await analyzer.analyze({images:[DUMMY_IMG]});
  assert.deepEqual(stages,[1]);
  assert.equal(predictVisionModule('今天新录的药怎么显示未对码？'),'医保与追溯码');
  for (const extra of [{conflict:true},{errorText:'加载失败'},{formAnomaly:'缺少打印机'},{disabledOrMissingControls:['保存']}])
    assert.equal(shouldRunStage2Vision({...page,...extra}),true);
});

test('R34 同任务的采码流程提示只用于选择精读清单，不填充截图状态',async()=>{
  let calls=0;
  const analyzer=new OpenAiVisionAnalyzer(makeVisionConfig(),async()=>{
    calls++;
    return JSON.stringify({module:'医保与追溯码',pageTitle:'追溯码采集',issueType:'user_operation',state:'未录入'});
  });
  const result=await analyzer.analyze({images:[DUMMY_IMG],userText:'点击确定没反应',checklistHint:'医保与追溯码'});
  assert.equal(result.state,'未录入');
  assert.equal(calls,1);
});
