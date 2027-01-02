import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { checkAnswer } from '../src/ai/answerCheck.js';
import { CLINIC_SYSTEM_MENU_MAP } from '../src/ai/clinicMenuMap.js';
import {
  ADMIN_SECOND_LEVEL_MENUS,
  PC_FIRST_LEVEL_MENUS,
  STATISTICS_SECOND_LEVEL_MENUS,
  STOCK_SECOND_LEVEL_MENUS,
  VERIFIED_CLINIC_UI_TERMS,
  validateMenuPathInAnswer,
} from '../src/domain/generatedMenuTree.js';
import { confirmedFive } from '../scripts/code-kb/confirmed-five.js';
import { mergeCards } from '../scripts/code-kb/sync-confirmed.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { matchesConfirmedTopic } from '../src/kb/confirmedTopics.js';
import { codeFactToKnowledgeItem, loadApprovedCodeFacts, validateCodeFactCard } from '../src/kb/codeFacts.js';
import { extractJavaExceptionsFromSource, runJavaScan } from '../scripts/code-kb/scan-java.js';
import { extractWebFactsFromSource, runWebScan } from '../scripts/code-kb/scan-web.js';
import { auditReleaseSources, exportCodeFactsReviewExcel, importCodeFactsReviewExcel } from '../scripts/code-kb/review-workflow.js';

test('源码核验区分同名仓、仅快照、路径失效、真实变更和空扫描目录', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'crm-source-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const repo = path.join(root,'cms-clinic-web');
  const file = 'apps/cms-clinic-web/src/stock.tsx';
  await fs.mkdir(path.dirname(path.join(repo,file)),{recursive:true});
  const git = (...args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim();
  git('init','-q');
  const save = async (label:string)=>{
    await fs.writeFile(path.join(repo,file),"const rule = {message:'"+label+"'};");
    git('add',file);
    git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','sample');
    return git('rev-parse','HEAD');
  };
  const first=await save('请核对待发药数量');
  const second=await save('请核对可售库存数量');
  const scan=await runWebScan(root,path.join(root,'scan.json'));
  assert.deepEqual(scan.coverage.map(p=>[p.files,p.facts]),[[1,1],[0,0],[0,0]]);
  const card=(commit:string, filePath=file, repo='cms/web/cms-clinic-web')=>({
    id:'test', title:'来源测试',sourceTrace:{repo,file:filePath,commit},
  });
  const approved=path.join(root,'approved.json');
  await fs.mkdir(path.join(root,'cms-clinic-web-java'));
  await fs.writeFile(approved,JSON.stringify([card(first),card(second),card(second,'missing.tsx'),
    card(second,file,'cms/java/cms-clinic-web'),card('')]));
  const rows=await auditReleaseSources(root,approved);
  assert.deepEqual(rows.map(row=>row.status),['changed','unchanged','unverified','unverified','unverified']);
  await assert.rejects(auditReleaseSources(root,path.join(root,'missing.json')));
});

test('入库和盘点的同文报错保留独立来源，注释中的旧校验不参与提取',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'crm-java-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'cms-asset-server');
  await fs.mkdir(dir);
  const sample='throw new BusinessException("以下药品资料已被删除，请调整");';
  for(const name of ['Purchase.java','Stocktaking.java'])
    await fs.writeFile(path.join(dir,name),'// '+sample+'\n/* '+sample+' */\n'+sample);
  const rows=await runJavaScan(root,path.join(root,'raw.json'));
  assert.equal(rows.length,2);
  assert.equal(new Set(rows.map(x=>x.id)).size,2);
  assert.ok(rows.every(x=>x.sourceTrace?.line===3 && !x.approved));
});

test('三端菜单真值树与 CLINIC_SYSTEM_MENU_MAP 完整对齐真实前端源码', () => {
  assert.equal(PC_FIRST_LEVEL_MENUS.length, 18, 'PC 一级菜单应为 18 项（含检查）');
  assert.equal(STOCK_SECOND_LEVEL_MENUS.length, 8, '【库存】顶栏二级页签应为 8 项');
  assert.equal(ADMIN_SECOND_LEVEL_MENUS.length, 15, '【管理】左侧二级设置菜单应为 15 项');
  assert.equal(STATISTICS_SECOND_LEVEL_MENUS.length, 5, '【统计】顶栏二级页签应为 5 项');

  for (const label of [
    '检查', '库存设置', '追溯码设置', '科室设置', '操作日志', '调拨', '领用', '供应商',
    '经营统计', '库存统计', '进销存统计', '财务报表', '导入选中订单',
  ]) {
    assert.ok(CLINIC_SYSTEM_MENU_MAP.includes(label), `常驻菜单地图应包含真实菜单：${label}`);
    assert.ok(VERIFIED_CLINIC_UI_TERMS.has(label), `UI 白名单集合应包含真实菜单：${label}`);
  }
});

test('通用菜单父子路径校验：放行真实路径与跨句跳转，精准拦截跨模块串台', () => {
  // 真实父子菜单与多步跳转放行
  assert.equal(validateMenuPathInAnswer('请打开【管理】→【库存设置】调整【预警周期】后点击【保存】。'), undefined);
  assert.equal(validateMenuPathInAnswer('进入【库存】→【领用】→【新增领用】选择物资。'), undefined);
  assert.equal(validateMenuPathInAnswer('可在【问诊】右侧点击【检验】，或在【问诊】→【诊疗项目】添加。'), undefined);
  assert.equal(validateMenuPathInAnswer('先到【库存】→【采购入库】补足库存，再回【药房】勾选发药。'), undefined);
  assert.equal(validateMenuPathInAnswer('电脑端进入【统计】→【库存统计】→【进销存统计】筛选日期后点【导出】。'), undefined);
  assert.equal(validateMenuPathInAnswer('打开 App【库存】→【码上放心入库】，勾选发货单点【导入选中订单】。'), undefined);

  // 跨模块串台精准拦截
  assert.equal(
    validateMenuPathInAnswer('请打开【库存】→【库存统计】查看月末库存金额。'),
    '库存统计位于【统计】模块下，不能从【库存】进入',
  );
  assert.equal(
    validateMenuPathInAnswer('请打开【库存】→【库存设置】修改效期预警周期。'),
    '库存设置位于【管理】模块下，不能从【库存】进入',
  );
  assert.equal(
    validateMenuPathInAnswer('请进入【收费-收费设置】勾选允许欠费。'),
    '收费设置位于【管理】模块下，不能从【收费】进入',
  );
  assert.equal(
    validateMenuPathInAnswer('在【药房】下的【盘点】调整数量。'),
    '盘点位于【库存】模块下，不能从【药房】进入',
  );
  assert.equal(
    validateMenuPathInAnswer('到【码上放心】→【追溯码设置】开启开关。'),
    '追溯码设置位于【管理】模块下，不能从【码上放心】进入',
  );

  // checkAnswer 集成验证：否定劝阻语境不误杀，正向串台必拦截，新菜单白名单不误报“缺少资料依据”
  const sources = ['药品效期默认提前三个月提醒，可在管理下的库存设置调整预警周期并保存。'];
  assert.equal(
    checkAnswer('不要在【库存】里找设置，请到【管理】→【库存设置】修改【预警周期】并点【保存】。', sources, []),
    undefined,
  );
  assert.equal(
    checkAnswer('请打开【库存】→【库存设置】修改【预警周期】。', sources, []),
    '库存设置位于【管理】模块下，不能从【库存】进入',
  );
});

test('代码事实卡硬脱敏门禁与 .code-facts.approved.json 在线隔离加载', async () => {
  // 1. 拦截未审核、未替换占位符、驼峰变量/类名泄漏、违规关闭拦截指引
  assert.equal(
    validateCodeFactCard(
      {
        id: 'c1',
        category: 'error_prompt',
        module: '收费与药房',
        title: '部分收费退费提示',
        systemFact: '部分收费单只支持整单退费。',
        customerGuidance: '请先收齐剩余待收后再退费。',
        approved: false,
      },
      { requireApproved: true },
    ).ok,
    false,
  );

  const placeholderCheck = validateCodeFactCard({
    id: 'c2',
    category: 'error_prompt',
    module: '收费与药房',
    title: '商品【%s】未在私库创建',
    systemFact: '商品未建档。',
    customerGuidance: '请先建档。',
    approved: true,
  });
  assert.equal(placeholderCheck.ok, false);

  const codeLeakCheck = validateCodeFactCard({
    id: 'c3',
    category: 'ui_disabled',
    module: '收费与药房',
    title: '待发药品勾选框置灰',
    systemFact: '当 isDispenseStockShortage 为真时禁用勾选。',
    customerGuidance: '请先补足库存。',
    approved: true,
  });
  assert.equal(codeLeakCheck.ok, false);

  const bypassLeakCheck = validateCodeFactCard({
    id: 'c4',
    category: 'error_prompt',
    module: '医保与追溯码',
    title: '采码弹窗提示',
    systemFact: '存在应采追溯码提示。',
    customerGuidance: '可以到设置里关闭强制采码拦截后再结账。',
    approved: true,
  });
  assert.equal(bypassLeakCheck.ok, false);

  // 2. 合法已审卡片（含 App/Excel/POCT/iPad 等白名单英文词）正常通过，且加载后剥离 sourceTrace、固定 isFaq=false
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crm-codefacts-'));
  try {
    await fs.writeFile(
      path.join(tmpDir, '.code-facts.approved.json'),
      JSON.stringify({
        facts: [
          {
            id: 'charge-lakala-pending',
            category: 'error_prompt',
            module: '收费与药房',
            terminal: '通用',
            title: '收费单提示存在正在处理中的拉卡拉交易流水',
            triggerSignals: ['此收费单有正在处理中的拉卡拉交易流水，请稍后再试'],
            menuPath: '【收费】→【收费看板】',
            systemFact: '该收费单当前有未完结的通道交易流水（支持 App 与电脑端核对），系统锁定重复操作以防重复收款。',
            customerGuidance: '请先不要重复发起收款，先在【收费看板】核对当天收款记录；若状态长时间未更新，请保留原单转人工核实。',
            actionRisk: 'handoff_only',
            handoffCondition: '支付结果不明或已扣款未更新时转人工核查。',
            sourceTrace: {
              repo: 'cms/java/cms-charge-server',
              file: 'CgChargeBillServiceImpl.java',
              line: 412,
              commit: 'abc1234567',
            },
            approved: true,
          },
          {
            id: 'unapproved-draft',
            category: 'error_prompt',
            module: '库存管理',
            title: '未审核草稿不应被加载',
            systemFact: '测试事实',
            customerGuidance: '测试指引',
            approved: false,
          },
        ],
      }),
      'utf8',
    );

    const loaded = await loadApprovedCodeFacts(tmpDir);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'code:charge-lakala-pending');
    assert.equal(loaded[0].isFaq, false, '代码事实卡必须固定 isFaq=false，绝不跳过大模型直出');
    assert.ok(!loaded[0].content.includes('CgChargeBillServiceImpl'), '源码文件名严禁进入大模型上下文');
    assert.ok(!loaded[0].content.includes('abc1234567'), 'Git Commit 严禁进入大模型上下文');
    assert.ok(loaded[0].content.includes('拉卡拉交易流水'), '真实脱敏业务事实应完整保留');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('离线前后端源码提取器与 Excel 批审往返闭环验证', async () => {
  // 1. 前端 TSX AST 提取验证
  const sampleTsx = `
    import React from 'react';
    export function TakingView({ legalCheckedKeys }: { legalCheckedKeys: string[] }) {
      const openWarn = () => modal.warning({ title: '以下药品库存不足，扣减失败', okText: '我知道了' });
      return (
        <>
          <Modal title="创建全量盘点">
            <Form.Item name="range" rules={[{ required: true, message: '请选择盘点范围' }]} />
          </Modal>
          <Button disabled={!legalCheckedKeys.length} onClick={openWarn}>发药</Button>
        </>
      );
    }
  `;
  const webFacts = extractWebFactsFromSource(sampleTsx, {
    repo: 'cms/web/cms-clinic-web',
    file: 'src/pages/index/dispense-bill/record.tsx',
    commit: '1122334455',
  });
  assert.ok(webFacts.some((f) => f.kind === 'modal_title' && f.label === '创建全量盘点'));
  assert.ok(webFacts.some((f) => f.kind === 'modal_prompt' && f.label === '以下药品库存不足，扣减失败'));
  assert.ok(webFacts.some((f) => f.kind === 'form_rule' && f.label === '请选择盘点范围'));
  assert.ok(webFacts.some((f) => f.kind === 'disabled_expr' && f.label === '发药' && f.detail === '!legalCheckedKeys.length'));

  // 2. 后端 Java 异常提取与占位符自动脱敏验证
  const sampleJava = `
    public void checkRefund(CgChargeBill bill, String deleteOrDisableDrugNames) {
      if (bill.isArrears()) {
        throw new BusinessException("请先完成还款后再进行退费");
      }
      AssertUtils.must(deleteOrDisableDrugNames.isEmpty(),
        new BusinessException(CmsErrorCode.USER_ACK, "商品：【%s】已停用不可销售"));
    }
  `;
  const javaHits = extractJavaExceptionsFromSource(sampleJava, {
    repo: 'cms/java/cms-charge-server',
    file: 'CgChargeBillServiceImpl.java',
    commit: '9988776655',
  });
  assert.equal(javaHits.length, 2);
  assert.equal(javaHits[0].cleanedPrompt, '请先完成还款后再进行退费');
  assert.equal(javaHits[0].isPopupAck, false);
  assert.equal(javaHits[1].cleanedPrompt, '商品：【对应项目】已停用不可销售');
  assert.equal(javaHits[1].isPopupAck, true);

  // 3. Excel 导出 -> 业务负责人勾选“通过”并填写指引 -> 导回生成 .code-facts.approved.json
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crm-codekb-xlsx-'));
  try {
    const candidatesFile = path.join(tmpDir, 'candidates.json');
    const xlsxFile = path.join(tmpDir, 'review.xlsx');
    const approvedOut = path.join(tmpDir, '.code-facts.approved.json');

    await fs.writeFile(
      candidatesFile,
      JSON.stringify({
        facts: [
          {
            id: 'code:err:arrears-refund',
            category: 'error_prompt',
            module: '收费与药房',
            terminal: '通用',
            title: '系统提示“请先完成还款后再进行退费”的触发原因与处理',
            triggerSignals: ['请先完成还款后再进行退费'],
            menuPath: '【收费】',
            systemFact: '当收费单存在欠费未结清时，系统不允许直接退费。',
            customerGuidance: '【待业务负责人审核填写对客操作指引，或标注直接转人工】',
            actionRisk: 'write_high_impact',
            handoffCondition: '流水金额不符时转人工核查。',
            sourceTrace: {
              repo: 'cms/java/cms-charge-server',
              file: 'CgChargeBillServiceImpl.java',
              line: 4,
              commit: '9988776655',
            },
            approved: false,
          },
        ],
      }),
      'utf8',
    );

    const exportedCount = await exportCodeFactsReviewExcel(candidatesFile, xlsxFile);
    assert.equal(exportedCount, 1);

    // 模拟业务负责人在 Excel 中改为“通过”并填入正式对客指引
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsxFile);
    const ws = wb.worksheets[0]!;
    ws.getRow(2).getCell(1).value = '通过';
    ws.getRow(2).getCell(11).value = '请先在【收费】找到该笔欠费原单完成还款收齐余款后，再按实际需要办理退费。';
    await wb.xlsx.writeFile(xlsxFile);

    const imported = await importCodeFactsReviewExcel(xlsxFile, approvedOut);
    assert.equal(imported.rejected.length, 0);
    assert.equal(imported.approvedCount, 1);

    const finalItems = await loadApprovedCodeFacts(tmpDir);
    assert.equal(finalItems.length, 1);
    assert.ok(finalItems[0].content.includes('完成还款收齐余款后'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('正式知识库保留首批已审代码事实卡并支持盲区报错精准命中', async () => {
  const kbDir = path.resolve('knowledge');
  const exists = await fs
    .stat(path.join(kbDir, '.code-facts.approved.json'))
    .then((s) => s.isFile())
    .catch(() => false);
  if (!exists) return;

  const approvedItems = await loadApprovedCodeFacts(kbDir);
  assert.ok(approvedItems.length >= 18, `应至少加载 18 张已确认代码事实卡，实际加载 ${approvedItems.length} 张`);
  for (const item of approvedItems) {
    assert.equal(item.isFaq, false);
    assert.doesNotMatch(item.content, /ServiceImpl|\.java\b|\.tsx\b/);
  }
  const statsCard = approvedItems.find((item) => item.id === 'code:stats:date-range-and-monthly-report-limits');
  assert.ok(statsCard, '应包含统计报表日期范围与财务报表自然月边界卡');
  assert.match(statsCard!.content, /【统计】→【库存统计】→【进销存统计】.*完整自然月/s);
});

test('五模块源码卡绑定已确认规则，脱敏、幂等且不覆盖已审核内容', async()=>{
  const records=confirmedFive.map(x=>x.record);
  const docs=await fs.readFile('docs/光谱云诊客服业务规则.md','utf8');
  assert.equal(new Set(records.map(x=>x.id)).size,records.length);
  for(const card of records){
    assert.ok(docs.includes('### '+card.alignedRuleId+'　'));
    const valid=validateCodeFactCard(card,{requireApproved:true});
    assert.ok(valid.ok,card.id);
    const item=codeFactToKnowledgeItem(valid.record);
    assert.equal(item.isFaq,false);
    assert.doesNotMatch(JSON.stringify(item),/cms-clinic|cms-asset|cms-charge|sourceTrace|undefined|ServiceImpl|\.tsx?\b|\.java\b/);
  }
  const saved=JSON.parse(JSON.stringify(records));
  assert.deepEqual(mergeCards(saved,records),saved);
  assert.throws(()=>mergeCards([{...records[0],approved:false}],records),/人工核对/);
});

test('R24 R64 R67 R71–R79 检索优先识别场景，不能用相似词覆盖精确问答',async()=>{
  const items=confirmedFive.map(c=>codeFactToKnowledgeItem(c.record));
  const kb=new KnowledgeBaseRetriever(items);
  for(const [q,id] of [
    ['手机零售条形码追溯码都要扫吗','24'],['盘点时提示指定批次才能采码','64'],
    ['手机码上放心一键入库','67'],['药师帮订单没带追溯码怎么补码','71'],
    ['器械标识码要输几位','72'],['报损提示采集数量和实物不一致','73'],
    ['发药单和明细对不上','74'],['采购只退一项怎么退货','75'],
    ['该采购单已入库完成不可重复入库','19:repeat'],
    ['码上放心上传失败提示追溯码已销售','78:sold'],['码上放心上传限流','79'],
    ['新增支付方式抖音','76'],['普通收费能分两次支付吗','77'],
  ]){
    const expected='code:confirmed:r'+id;
    assert.equal(kb.search(q,1)[0]?.item.id,expected,q);
    assert.equal((await kb.searchAsync(q,1))[0]?.item.id,expected,q);
  }
  for(const [q,id] of [
    ['器械档案的标识码','13'],['电脑零售扫描追溯码','24'],['手机码上放心发货单导入','33'],
    ['电脑导入发货单','67'],['药师帮已入库追溯码漏扫怎么补','71'],
    ['医保分两种方式支付','77'],['两种支付方式扣款结果不明','77'],['普通自费欠费分两种支付方式','77'],
  ]) assert.equal(matchesConfirmedTopic('code:confirmed:r'+id,q),false,q);
  const exact={id:'exact',isFaq:true,question:'发药单明细和发药单不匹配',source:'专门答复',answer:'请核对原单',content:'请核对原单'};
  assert.equal(new KnowledgeBaseRetriever([...items,exact]).search(exact.question)[0].item.id,exact.id);
});
