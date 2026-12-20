import { isGreetingQuery } from '../kb/synonyms.js';
import { pages } from './vision.js';
import type { SearchPlanMissing } from './clinicIntent.js';

export const waitingReply = '在的，老师。您接着上一条说就好，我在看。';

export function isWaitingPing(text: string) {
  return isGreetingQuery(text) || /^(?:老师|客服|请问)?(?:还在吗|还在不在|有人回复吗|有人看吗|在不在呀|有人没|有人嘛|[?？]+)[呀啊呢吗？?!！。~～]*$/.test(text.replace(/\s/g, ''));
}

const split = /分开|拆开|拆分|分成/;
const separatePages = /多张|两张|几张|不同.{0,4}(?:纸|处方)|分[页张]|分开打|分[两二]页|单独打/;
const samePage = /同一张|一张纸|分行|分栏|分开显示|分组显示|字段|排版/;
const splitQuestion = '老师您好，您是想把药品分成多张处方打印，还是在同一张处方上分行显示？';
const groupingQuestion = '明白了，您想分开打印。是每种药单独打一张，还是想把几种药分成一组打印？';

// 第二次只核对新条件，沿用已确认的页面，不再让客户重发截图。
export function nextDetailQuestion(missing: SearchPlanMissing | undefined, page?: string) {
  const context = page && pages.some(p => p === page) && page !== '未知' ? `【${page}】` : '';
  switch (missing) {
    case 'terminal': return `您是在电脑客户端、网页还是手机上操作${context}的呢？`;
    case 'status': return `请帮我看一下，${context}这张单据现在显示的状态是什么？`;
    case 'error': return `刚才在${context || '页面上'}操作时，系统具体提示了什么？如果没有提示也可以直接告诉我。`;
    case 'page': return '您刚才操作的页面，顶部显示的名称是什么呢？';
    case 'document': return '您刚才操作的是哪一种单据？只说单据的名称就好。';
    case 'action': return `您希望${context || '这个页面'}上的哪一项发生变化，改完想看到什么效果呢？`;
  }
}

// 只从客户表达和受控页面名提取意图，不把视觉摘要中推测的需求当成客户事实。
export function ambiguousOperation(text: string, page?: string) {
  const q = text.replace(/[\s，,。！!？?~～]/g, '');
  if (q.length > 40) return;
  const match = q.match(/^(?:请问|老师|您好|你好|麻烦|我想|想问下|帮忙|看下){0,4}(这个|这里|这些|这两个|这几个|上面这个|下面这个|这块|这一块|这儿|这边|处方打印|打印预览|这张处方|这张单子)?(?:怎么才能|怎么能|怎么|怎样|如何|能不能|可不可以|可以|能|想|要|把它){0,3}(分开|拆开|拆分|合并|去掉|隐藏|调整|改|设置|移除|改掉|调)(?:一下|呢|吗|啊|呀|下|的)*$/);
  if (!match) return;
  const action = match[2];
  const known = page && page !== '未知' && pages.some(p => p === page) ? page : undefined;
  const prescription = known === '处方打印' || /处方打印/.test(q);
  const prefix = known ? `老师您好，您想在【${known}】里` : '老师您好，您想';
  if (split.test(action)) {
    if (prescription || known === '打印设置' || /打印预览/.test(q)) {
      return {action, printSplit:true, question:prescription ? splitQuestion :
        '老师您好，您是想分成几张纸打印，还是在同一张纸上把内容分开显示？'};
    }
    return {action, question:prefix + '把哪些内容分开？是要分成不同的记录，还是只想分开显示？'};
  }
  if (/去掉|隐藏|移除/.test(action)) {
    return {action, question:prescription || known === '打印设置'
      ? '老师您好，您想让哪一项在打印时不显示？只改打印样式，还是还想修改原记录？'
      : prefix + '去掉哪一项？是只想让它不显示，还是要删除原记录？'};
  }
  if (action === '合并') return {action, question:prefix + '合并哪两项内容？是想一起显示，还是要合成一张单据？'};
  return {action, question:prefix + '调整哪一项内容，调整后希望是什么样子呢？'};
}

export function focusedQuestion(question: string, intent: NonNullable<ReturnType<typeof ambiguousOperation>>) {
  if (/截图|补图|重发|发.{0,4}图片|发.{0,5}(?:姓名|电话|身份证)|点击|进入【|https?:/i.test(question)) return false;
  if (intent.printSplit) return separatePages.test(question) && samePage.test(question) && /还是|或者/.test(question);
  return question.length >= 15 && question.includes(intent.action) && /哪|什么|还是|或者/.test(question);
}

// 已发送的问题可能经坐席编辑。只在本次处方打印追问里解释短答，不猜测“第一个”的含义。
export function printSplitFollowUp(original: string, prior: string, current: string, page?: string) {
  if (page !== '处方打印' || !split.test(original) || !/分|拆/.test(prior)) return;
  const q = current.replace(/[\s，,。！!？?~～]/g, '');
  const hasChoice = separatePages.test(prior) && samePage.test(prior) && /还是|或者/.test(prior);
  if (isWaitingPing(current)) {
    if (!hasChoice && !/几张|分组|每种|每个/.test(prior))
      return {question:splitQuestion.replace('老师您好，','在的，老师。')};
    return;
  }
  if (/^(?:就是|是|我想把|把|想把)?(?:药品|药|药物|这两个药|这几种药|这两种药)(?:分开|拆开|拆分)?$/.test(q)) {
    if (!hasChoice) return {question:splitQuestion};
  }
  if ((hasChoice || prior === groupingQuestion) && /^(?:是|要|选|想要)?(?:第?[一二12]个|前者|后者)$/.test(q)) {
    const chooseFirst = /一|1|前者/.test(q);
    if (prior === groupingQuestion)
      return {route:chooseFirst ? '处方打印 每种药单独打一张' : '处方打印 几种药分组打印'};
    const [first, second] = prior.split(/还是|或者/);
    const choice = chooseFirst ? first : second;
    if (separatePages.test(choice) !== samePage.test(choice))
      return {route:separatePages.test(choice) ? '处方打印 药品分多张打印' : '处方打印 同一张处方分开显示'};
  }
  if (/^(?:想要|想|要|就是|是)?(?:把药品|药品)?(?:分开打|分开打印|分多张打印|分成几张打印)$/.test(q) && !/每种|每个|按什么|按哪/.test(prior))
    return {question:groupingQuestion};
  if (separatePages.test(q) || samePage.test(q) || /药品|每种药|每个药|一药一张|一张一[个种]|一组/.test(q))
    return {route:'处方打印 '+current};
}
