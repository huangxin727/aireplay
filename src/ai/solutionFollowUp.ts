import { switchesTask } from './conversation.js';

// Only product terms may cross the DOM/decision boundary. Never import the old
// transcript as instructions, customer facts or a source of verified answers.
export interface SolutionHint {
  steps: string[];
  reopened: boolean;
}

const operations = /清(?:理|除|空)(?:本地|系统|浏览器)?缓存|清(?:空|除)数据|(?:重新|手动|一键)?(?:同步|备份|恢复|刷新|修复|重建|更新)(?:库存|医保|药品|本地)?数据|数据(?:同步|备份|恢复|重建|修复|初始化)|库存(?:初始化|校准|盘点|同步)|(?:重新|批量)?(?:导入|导出)(?:库存|药品|数据|发货单)|(?:重新|退出)登[录陆]|重启(?:软件|系统|客户端)|(?:修改|作废|删除|撤销|审核)(?:采购)?入库单|采购入库|报损(?:出库)?|采购退货|退货|领用(?:出库)?|拆零|改价|调价|调拨|临时盘点|全量盘点|盘点|退药|退费|打印设置|打印预览|重新打印|重新结算|重新收费|撤销结算|取消挂号|重新上传|重新下载|重新安装|恢复默认设置|恢复出厂设置|重置密码|重置系统|初始化|清除本地数据|一键修复|重新计算|重新同步|一键同步/g;
const button = /[【“「](清理|清除|同步|刷新|重置|修复|恢复|导入|导出|上传|下载|备份|更新|盘点|报损|保存|修改|删除|作废|撤销|结算|退费|退药|补传|纠错|重算|提交|月末结转|月结|日结)[】”」]/g;

export function solutionSteps(text: string): string[] {
  const terms = [...text.matchAll(operations), ...text.matchAll(button), ...text.matchAll(/盘存上传/g)]
    .filter(m => !/(?:不要|不需要|不用|不是|别|不能)(?:点(?:击)?|选择)?$/.test(text.slice(0,m.index).trim()))
    .sort((a,b) => a.index - b.index).map(m => m[1] || m[0]);
  return [...new Set(terms)].slice(-3);
}

export function isOperationConcern(text: string) {
  const compact = text.replace(/\s/g, '');
  // 漏扫对正常扣库的影响有明确业务规则。仍保留改码、退款和数据风险的核实流程。
  if (/追[溯索朔]码/.test(compact) && /漏扫|漏采|忘.{0,3}(?:扫|采)|没(?:有)?(?:扫|采集)/.test(compact) &&
      /影响.{0,4}库存|库存.{0,4}受影响/.test(compact) &&
      !/退|改|删|撤销|重复|覆盖|清空|数据|丢|风险|权限|上传|同步|不敢/.test(compact)) return false;
  // 问追溯码是否自动上报库存变动时，“变动”是记录名称，不是顾虑数据被改动。
  if (/追[溯索朔]码/.test(compact) && /自动上传|自动同步/.test(compact) && /库存变动/.test(compact) &&
      !/影响|清空|覆盖|丢失|删除|风险|不敢|误操作|重复/.test(compact)) return false;
  // 客户明确点名高频常规业务动作（如“报损的话影响剩余库存的出售吗”），且无清空/覆盖/不敢再点等高危恐慌时，
  // 交由主流程云端大模型结合知识库直接解答，绝不强行截胡反问历史按钮名。
  if (/报损|退货|领用|拆零|改价|调价|调拨/.test(compact) &&
      !/不敢|重复点|再点|多点|清空|清掉|覆盖|丢失|删掉|被删|被清|权限|盘存上传|初始化|恢复出厂|不可恢复/.test(compact)) {
    return false;
  }
  return !switchesTask(compact) && (
    /(?:影响|改动|覆盖|清掉|清空|删掉|丢失).{0,8}(?:数据|记录|库存|账目|单据)|(?:数据|记录|库存|账目|单据).{0,8}(?:受影响|丢失|没了|被删|被清|覆盖|变动(?!记录))/.test(compact) ||
    /不敢(?:再)?(?:点|按|操作)|(?:这样|这么|再点|多点|重复点|点一次|点了).{0,8}(?:有影响|有问题|有风险|安全吗|有关系吗)/.test(compact)
  );
}

export function solutionFollowUp(text: string) {
  return !switchesTask(text) && (isOperationConcern(text) ||
    /按(?:您|你)说的|照着做|刚才那|这一步|刚刚说的|点完|点了以后|操作之后|还是不行|接下来呢|下一步呢|多久点一次|要经常点/.test(text));
}

export function confirmsStep(text: string, prompt: string, named: string[]) {
  if (prompt.includes('您指的是前面提到的') && /^(?:是的?|对的?|没错|就是这个|就是这个按钮)[。！!\s]*$/.test(text.trim())) return true;
  return named.length === 1 && /^(?:就是|是|按钮叫|按钮是)?$/.test(text.replace(named[0], '').replace(/[【】“”\s。！!]/g, ''));
}

// Match the precise follow-up only. Do not turn a stated frequency into a
// generic "is it safe" question, or a one-off FAQ into a recurring instruction.
export function impactQuery(text: string, step: string) {
  const core = text.replace(/^(?:老师|您好|你好|请问|那|这个|这样|刚才|前面说的|[，,。\s])+/g, '')
    .replace(/[，,。？?\s]*(?:搞[得的])?(?:我都?)?不敢(?:再)?点了[。！!\s]*$/, '')
    .replace(/[【】“”]/g, '').trim();
  if (!core) return;
  if (core.includes(step)) return core;
  return step + core;
}

export function concernQuestion(text: string, hint?: SolutionHint) {
  const current = solutionSteps(text);
  const steps = current.length ? current : hint?.steps ?? [];
  const subject = /数据|记录|库存|账目|单据/.test(text) ? '影响已有数据' : '有影响';
  const concern = '老师，您是担心' + (/重复|再点|多点|每.{0,3}一次/.test(text) ? '重复操作会' : '操作后会') + subject + '，先别重复点击。';
  if (!steps.length) return concern + '您指的是哪个按钮？告诉我按钮名称就好，不用再点进去。';
  if (steps.length > 1) return concern + '您担心的是' + steps.map(s => '【' + s + '】').join('还是') + '这一步？';
  const name = '【' + steps[0] + '】';
  if (!current.length && hint?.reopened) return concern + '您指的是前面提到的' + name + '这一步吗？';
  if (steps[0]==='盘存上传') return concern+'上一次【盘存上传】后显示成功、失败还是重复提示？';
  return '老师，您担心的是' + name + '会不会' + subject + '。先别重复操作，当前页面有没有提示会修改或覆盖哪些数据？';
}
