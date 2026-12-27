import type { SessionDiagnosisState } from '../store/memoryStore.js';

type Continuation =
  | { reason: string }
  | { id: string; route: string; draft?: string };

// 只接受紧接上一条指引的完整进度反馈。route 仍须命中同一个正式流程和资料。
export function workflowProgress(state: SessionDiagnosisState, input: string): Continuation | undefined {
  const text = input.trim().replace(/[。！!？?]+$/, '').replace(/[\s，,]/g, '');
  if (!text || text.length > 55) return;
  // 询问某状态是否成立，不等同于确认已达到该状态。
  if (/[?？]/.test(input) && !/下一步|然后|怎么|接下来/.test(text)) return;
  const prior = state.lastReply ?? '';
  const fact = text.replace(/(?:那|然后|接下来)?(?:下一步(?:怎么做|怎么操作)?|然后|怎么操作|接下来怎么做)[呢啊]?$/, '');
  switch (state.workflowId) {
    case '采购入库纠错': {
      if (!/修改/.test(prior) || !/效期/.test(state.goal ?? '') ||
          /数量|进价|生产日期|供应商|权限|审核|报错|失败|作废/.test(state.goal ?? '')) return;
      if (!/^(?:我|现在|已经|已|在|右边|右侧|打开了?(?:采购入库单|原单))*(?:看到了?|找到了?|有|出现了?)[“【]?修改[”】]?(?:按钮|入口)了?$/.test(fact)) return;
      if (state.orderStatus === '已审核' || state.errorText) return {reason:'原单有审核状态或异常提示，需核实能否修改有效期'};
      return {id:state.workflowId,route:'采购入库单有效期填错怎么修改',
        draft:'老师您好，点击右侧的“修改”，核对这批药品的有效期，改好后再点击“保存”。'};
    }
    case '收费与药房':
      if (state.billStatus !== '未退费' || !/重新收费|重收/.test(state.goal ?? '') ||
          /不要|不想|不用|并非|不是|不需要|部分|医保|失败|报错/.test(state.goal ?? '') || !/收费页面.*退费/.test(prior)) return;
      if (/退费失败|未到账|没到账|退费中|未退完|部分退费|重复扣款/.test(text))
        return {reason:'退费结果仍需人工核实，避免重复收款'};
      if (/^(?:原收费单|原单|收费单|单据|状态|现在|已经|显示|是|为)*(?:已退费|退费成功|退费完成)了?$/.test(fact))
        return {id:'重新收费',route:'已退费后如何重新收费'};
      return;
    case '收费后库存未变化':
      if (!/发药/.test(prior)) return;
      if (/^药房(?:是)?有的?$/.test(fact))
        return {id:state.workflowId,route:'收费后库存没变化，药房已找到记录',
          draft:'已找到药房记录，先核对这项的发药时间和数量。如果要查库存扣减，在【库存】→【库存信息】打开药品，查看【变动记录】里对应的发药出库明细，不要重复发药。'};
      if (/^(?:药房|我|这边|已经|已|查了|看了|显示|记录|是)*(?:已发药|已经发药|发药了|有发药记录)$/.test(fact))
        return {id:state.workflowId,route:'收费后库存没变化，药房已发药',
          draft:'老师您好，既然已确认发药，请进入【库存】里的【库存信息】，搜索并打开对应药品，在【变动记录】中核对这笔出库明细。'};
      if (/^变动记录(?:里|中)?(?:也|还是)?(?:没有|找不到|不对|不符|没有这笔出库记录)$/.test(fact))
        return {reason:'已核对库存变动记录仍有疑问，需要人工核对发药与出库明细'};
      return;
    case '有库存提示库存不足':
      if (/规格.*厂家|厂家.*规格/.test(prior) &&
          /^(?:核对过了|看了)?(?:规格和?(?:生产)?厂家|(?:生产)?厂家和?规格)(?:都|均|是|完全)*(?:一致|相同|一样)(?:的)?(?:还是|仍然|仍)(?:显示|提示)?(?:库存)?不足$/.test(text))
        return {reason:'已核对规格和生产厂家一致，仍提示库存不足，需要人工核对药品档案和库存记录'};
      return;
    case '复诊未生成新记录':
      if (!/保存|编辑/.test(prior)) return;
      if (/^(?:现在|右下角|按钮|显示|是|还是|变成)*[“「【]?保存[”」】]?了?$/.test(fact))
        return {id:state.workflowId,route:'复诊没有生成新的接诊记录',
          draft:'老师您好，右下角显示“保存”时，您还在编辑历史处方。先核对原记录，等右下角显示“编辑”后再点“复诊”，避免改到原记录。'};
      if (/^(?:现在|右下角|按钮|显示|是|已经|变成)*[“「【]?编辑[”」】]?了?$/.test(fact))
        return {id:state.workflowId,route:'复诊没有生成新的接诊记录',
          draft:'老师您好，右下角已显示“编辑”，现在可以点击“复诊”来生成新的接诊记录。'};
      return;
    case '处方医嘱打印':
      if (!/医嘱/.test(prior)) return;
      if (/^(?:已经|已|我|在|进入|打开|到|管理)*打印设置了?$/.test(fact))
        return {id:state.workflowId,route:'处方医嘱怎么打印',
          draft:'老师您好，请在处方打印配置里勾选“医嘱”，然后保存。'};
      if (/^(?:我|已经|已|医嘱|勾选了?|也|并|点了)*保存了?(?:还是|仍然|仍)(?:不显示|没有|看不到)医嘱$/.test(text))
        return {reason:'已保存处方打印设置但医嘱仍未显示，需要人工核对处方内容与打印预览'};
      return;
    case '医保对码入口':
      if (/对码/.test(prior) && /^(?:现在|这里|系统|对码时)*(?:提示|显示|出现了?)“?不合规(?:提醒)?”?(?:了|怎么办|怎么处理)?$/.test(fact))
        return {id:'医保对码提醒',route:'医保对码时提示不合规怎么办',
          draft:'老师您好，请先核对系统中的药品规格。规格正确时，再核对医保码对应的规格和生产厂家是否与药品一致。'};
      return;
  }
}
