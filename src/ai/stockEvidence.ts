import { soldTraceChapter, platformRecordChapter } from '../domain/traceability.js';
import { workflowHit } from '../domain/workflows.js';
import type { KnowledgeBaseRetriever } from '../kb/retriever.js';

// 只用于匹配已确定的排查步骤，不向通用检索增加可自动触发的工作流。
const phrases = '七鱼官方常用语知识库.xlsx[七鱼官方常用语]';
const standard = '光谱云诊标准常见回复库(图文版).docx';
const chapters = {
  已售追溯补采: soldTraceChapter,
  零售入口: [standard, '不开处方如何进行零售收费？', /收费[\s\S]*\+ 收费[\s\S]*零售收费/],
  手机平台: [
    'Playbook(医保追溯码)',
    '手机端码上放心功能无法使用或找不到入口',
    /电脑端绑定成功[\s\S]*无需单独开通[\s\S]*最新版本[\s\S]*重新登录/,
  ],
  订单空表: [
    'Playbook(库存管理)',
    '药师帮采购药品一键导入入库操作及无数据排障指引',
    /整个采购单[\s\S]*明细列表为空[\s\S]*绑定状态[\s\S]*重新进入/,
  ],
  收费识别: [
    phrases,
    '[库存] 收费时扫追溯码、条形码识别不出药品？',
    /输入药品名称[\s\S]*采集追溯码[\s\S]*标识码/,
  ],
  入库匹配: [
    standard,
    '采购入库提醒编码未匹配如何处理？',
    /未匹配[\s\S]*药品名称[\s\S]*下拉列表[\s\S]*新增[\s\S]*数字编码/,
  ],
  数量调整: [
    'Playbook(库存管理)',
    '药品库存数量录入错误、账实不符的修改与盘点指引',
    /采购入库记录[\s\S]*后续业务[\s\S]*临时盘点[\s\S]*实际数量/,
  ],
  档案标识: [
    standard,
    '药品追溯码标识码是什么？和追溯码有什么区别？建档时填写的标识码是否等同于采集追溯码？',
    /库存详情[\s\S]*前7位[\s\S]*保存[\s\S]*每盒药品唯一/,
  ],
  出库设置: ['光谱云诊系统操作手册.docx', '出库设置', /开出设置[\s\S]*允许开出[\s\S]*不允许开出/],
  追溯上传记录: platformRecordChapter,
  追溯批次补录: [phrases, '[追溯码] 批次信息补录追溯码', /批次信息[\s\S]*包装层级[\s\S]*回车[\s\S]*保存/],
  码上放心同步设置: [
    'Playbook(医保追溯码)',
    '如何对接绑定码上放心平台及追溯码自动同步说明',
    /诊所设置[\s\S]*自动上传设置[\s\S]*销售发药[\s\S]*追溯码入库[\s\S]*同步是单向/,
  ],
  发货单筛选: [
    'Playbook(库存管理)',
    '码上放心平台绑定、一键入库及发货单导入异常排查指引',
    /发货单导入[\s\S]*日期范围、供应商名称或追溯码[\s\S]*未匹配/,
  ],
  收费前采集: [
    'Playbook(医保追溯码)',
    '药品入库、出库及拆零场景下追溯码采集入口与操作指引',
    /历史查询[\s\S]*待收[\s\S]*收费[\s\S]*扫描追溯码/,
  ],
} as const;
export type StockChapter = keyof typeof chapters;
export function stockEvidence(index: KnowledgeBaseRetriever, chapter: StockChapter, minScore: number) {
  const [source, title, evidence] = chapters[chapter];
  return workflowHit(
    index,
    { id: chapter, source, title, evidence, boundary: '仅核对当前步骤', matches: () => false },
    minScore,
  );
}
