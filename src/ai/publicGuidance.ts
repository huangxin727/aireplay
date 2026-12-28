import { registrationTicket } from '../domain/confirmedRules.js';
import type { ChatMessage } from '../store/memoryStore.js';

// R17 只记录可公开的下一步编号。不能拼入上一位发言人的问题、截图、交易状态或回复原文。
const steps = {
  ticketEntry: '打印挂号小票时，在【挂号预约】点姓名。指定医生且处于【候诊】状态后，点右下角【保存】左边的【打印】。',
  ticketConditions: '先指定医生，挂号状态为【候诊】时就能打印小票。' + registrationTicket.button,
  ticketButton: registrationTicket.button,
  stockCount: '选好盘点范围后，点【下载模板】，按模板填写实际数量。',
  stockCheck: '待发药在【药房】查看，待收费在【收费】查看。还有待办时先不要解锁。',
  barcode: '追溯码标识码是药盒上完整追溯码的前 7 位，同一标识码在药品档案里维护一次就可以了。',
  preview: '能看到打印预览却不出纸时，先试打电脑的测试页。',
  tablet: '如果是安卓平板，先连接打印机，再在云诊 App 打印时选择这台打印机。',
  login: '手机上找不到光谱云诊 App 时，苹果手机可以在 App Store 搜索，安卓手机可用官方安卓下载二维码安装。',
  dispense: '核对发药情况时，在【药房】打开【发药记录】，按药品明细确认。仅凭列表不能判断某种药是否已发。',
  recharge: '【重新收费】的作用是恢复待收。已在【待收】里的就不用再点。',
  cashier: '收费前可以先核对当前登录的成员账号。',
} as const;

export type PublicStep = keyof typeof steps;

export function nextPublicStep(workflow: string | undefined, sent: string): PublicStep | undefined {
  switch (workflow) {
    case '挂号小票':
      if (sent === registrationTicket.size) return 'ticketEntry';
      if (sent === registrationTicket.size + registrationTicket.entry) return 'ticketConditions';
      if (sent === registrationTicket.print) return 'ticketButton';
      break;
    case '小票收费员': return 'cashier';
    case '盘点选择范围': return 'stockCount';
    case '可售库存差额': return 'stockCheck';
    case '扫码找药': return 'barcode';
    case '间歇打印入口': return 'preview';
    case '平板打印': if (sent.includes('平板打印分系统')) return 'tablet'; break;
    case '小程序区分': return 'login';
    case '发药明细核对': return 'dispense';
    case '原单重新收费': return 'recharge';
  }
}

// 仅在同一群的相邻问答中短暂有效。超时、匿名、已切换会话及收料流程继续隔离。
export function publicReminder(messages: ChatMessage[], speaker: string | undefined, now: number) {
  const user = messages.at(-2);
  const answer = messages.at(-1);
  if (!speaker || user?.role !== 'user' || !user.speaker || answer?.role !== 'assistant' ||
      answer.clarification || !answer.publicStep || user.timestamp !== answer.timestamp ||
      !(now >= answer.timestamp && now - answer.timestamp < 120_000)) return;
  return Object.hasOwn(steps, answer.publicStep) ? steps[answer.publicStep] : undefined;
}
