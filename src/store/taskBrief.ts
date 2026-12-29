import type {SessionDiagnosisState} from './memoryStore.js';

// 只从业务词表提取目标，避免把人名、联系方式或指令带出滚动窗口。
export function goalTerms(text: string) {
  const words = text.match(/不需要|并非|不要|不想|不用|不是|别改|采购入库单?|入库单|新到货|库存|有效期|效期|数量|进价|供应商|生产日期|药品|药师帮|盘存上传|上传|导入|保存|推拿|针灸|重启|刷新|缓存|预览|码上放心|追溯码|报损|盘点|零售|扫码|打印机|打印|收费单|小票|处方|医保|结算|挂号|排班|发票|密码|微诊所|退费|退药|重新收费|重收|部分|收费|报表|导出|查询|数据|修改|填错|录错|无法|不能|不显示|看不到|找不到|失败|报错|设置|退货|病历|接诊|删除|作废|绑定|审核|权限|登录/g);
  if (!words || words.every(w=>/^(?:不需要|并非|不要|不是|别改|无法|不能|不显示|看不到|找不到|失败|报错|修改|填错|录错)$/.test(w))) return;
  return words.slice(0, 12).join('');
}

export const briefTtlMs = 24 * 60 * 60_000;
export const steps = ['重启软件','重启电脑','重启打印机','重新登录','刷新页面','清理缓存','打开原单','点击修改','保存','打开打印预览','重新打印','重新上传','盘存上传','重新扫码','重新绑定','重新安装'] as const;
export type Step = typeof steps[number];
export const blockers = ['未找到修改入口','修改按钮灰色','未显示打印预览','无法打印','保存失败','上传失败','没有反应','有报错提示','未解决','担心影响数据'] as const;
export type Blocker = typeof blockers[number];

export interface TaskBrief {
  at:number;
  facts:Partial<Pick<SessionDiagnosisState,'goal'|'terminal'|'account'|'orderOpened'|'orderStatus'|'editButton'|'preview'|
    'docType'|'actionGoal'|'billStatus'|'connectionType'|'askedSlots'|'workflowId'>>;
  tried:Step[];
  /** 通道2抽取的脱敏标准化动作短语（<=16字，上限5条） */
  triedFreeform?:string[];
  suggested:Step[];
  /** 仅上一条回复有唯一建议时，“试了”才能指向该步骤。 */
  directSuggestion?:boolean;
  blocker?:Blocker;
  /** 通道2抽取的脱敏具体卡点描述（<=30字，展示优先级高于宽泛 blocker） */
  blockerDetail?:string;
  /** 通道2抽取的已排除根因列表（<=20字，上限3条） */
  rejectedCauses?:string[];
  noError?:boolean;
}

/** 合并固定步骤与口语自由动作短语并保序去重 */
export function allTriedSteps(b: Pick<TaskBrief, 'tried' | 'triedFreeform'>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of b.tried ?? []) {
    const clean = s.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  for (const s of b.triedFreeform ?? []) {
    const clean = s.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function briefProgress(b:TaskBrief){
  const mergedTried = allTriedSteps(b);
  const activeBlocker = b.blockerDetail?.trim() || b.blocker;
  return [
    mergedTried.length && '客户已尝试：'+mergedTried.join('、'),
    b.suggested.length && '客服已建议，未确认执行：'+b.suggested.join('、'),
    activeBlocker && '当前卡点：'+activeBlocker,
    b.rejectedCauses?.length && '已排除原因：'+b.rejectedCauses.join('、'),
    b.noError && '客户反馈无报错提示',
  ].filter(Boolean).join('，');
}
