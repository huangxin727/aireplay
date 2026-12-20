import { isGreetingQuery } from '../kb/synonyms.js';
import { pages } from './vision.js';
import type { SearchPlanMissing } from './clinicIntent.js';

export const waitingReply = '在的，老师。您接着上一条说就好，我在看。';

export function isWaitingPing(text: string) {
  return isGreetingQuery(text) || /^(?:老师|客服|请问)?(?:还在吗|还在不在|有人回复吗|有人看吗|在不在呀|有人没|有人嘛|[?？]+)[呀啊呢吗？?!！。~～]*$/.test(text.replace(/\s/g, ''));
}

const split = /分开|拆开|拆分|分成|分一分|分出来|分着打|不要.{0,4}(?:放|在|打)一起/;
const separatePages = /多张|两张|几张|不同.{0,4}(?:纸|处方)|分[页张]|分开打|分[两二]页|单独打|各打|每种.{0,4}一张/;
const samePage = /同一张|一张纸|分行|分栏|分开显示|分组显示|字段|排版/;
const splitQuestion = '老师您好，您是想把药品分成多张处方打印，还是在同一张处方上分行显示？';
const paperQuestion = '明白了，您说的是药品。最后想把这些药品打在一张纸上，还是分成几张打印？';
const groupingQuestion = '明白了，您想分开打印。是每种药单独打一张，还是想把几种药分成一组打印？';
const drugObject = /药品|药物|药名|中药|西药|这[几两俩个些种项]+药|的药|把药|药怎么|药能/;
const objectOnly = /^(?:嗯|对|就是|是|我想把|把|想把|说的是|指的是|上面的|这里的|处方上的|这[两几俩个些种项]+)*(?:药品|药|药物|药名|中药|西药)(?:分开|拆开|拆分)?(?:的|呀|啊|呢)?$/;
const outsidePrint = /定制|开发|后台|转接|人工|投诉|权限|收费|退款|退费|发药|退药|入库|处方费|用药|服用|怎么吃|怎么用|剂量|配伍|禁忌|副作用|治疗|不良反应|另外|换个问题|报错|失败/;

// 保留三个独立事实：操作所在页面、客户点名的对象、客户已经明确的预期效果。
// 可以确认“药品”而尚未确认“多张打印”，两者不能互相推导。
export function printSplitIntent(text: string, page?: string) {
  const q = text.replace(/\s/g, '');
  if (page && page !== '未知' && page !== '处方打印') return;
  if (page !== '处方打印' && !/处方.{0,8}(打印|预览)|打印.{0,6}处方/.test(q)) return;
  if (outsidePrint.test(q) || !split.test(q)) return;
  const object = drugObject.test(q) ? '药品' : undefined;
  if (!object && !/这个|这[俩两几些]|上面|这里|处方|这边|这块|怎么分开/.test(q)) return;
  // “现在挤在一张纸上”描述的是现状。只在客户提出的目标中判断纸张和版式。
  const goal = q.split(/我想|希望|需要|想要|怎么|如何|能不能|可不可以/).at(-1)!;
  const desired = /目前|现在|原来|不要|不想|不是|不需要|还是|或者/.test(goal) ? '' : goal;
  const layout = /分行|分栏|分开显示|分组显示|同一张.{0,6}分开/.test(desired);
  const multiple = /分成.{0,2}张|多张|两张|不同的?纸|分页|每种.{0,6}一张|各打.{0,2}张/.test(desired);
  const effect = layout === multiple ? undefined : layout ? '同一张处方分开显示' : '分多张打印';
  return {object, effect};
}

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

const DOMAIN_GUESS_TERMS = [
  '处方', '药品', '药物', '中药', '西药', '打印', '小票', '入库', '出库',
  '退费', '退药', '收费', '库存', '盘点', '报损', '医保', '追溯码', '码上放心',
  '药师帮', '挂号', '排班', '病历', '药房', '发药', '单据', '账单', '模板', '发票',
];

/** 检测追问是否凭空猜出了客户原话/历史/截图中从未提及的具体业务对象 */
export function hasUnmentionedDomainGuess(question: string, contextText: string): boolean {
  for (const term of DOMAIN_GUESS_TERMS) {
    if (question.includes(term) && !contextText.includes(term)) {
      return true;
    }
  }
  return false;
}

// 只从客户表达和受控页面名提取意图，不把视觉摘要中推测的需求当成客户事实。
export function ambiguousOperation(text: string, page?: string) {
  const q = text.replace(/[\s，,。！!？?~～]/g, '');
  const print = printSplitIntent(text, page);
  if (print) {
    if (print.effect) return;
    return {action:'分开', printSplit:true, needsContext:false, object:print.object, question:splitQuestion};
  }
  if (q.length > 40) return;
  const match = q.match(/^(?:请问|老师|您好|你好|麻烦|我想|想问下|帮忙|看下){0,4}(这个|这里|这些|这两个|这几个|上面这个|下面这个|这块|这一块|这儿|这边|处方打印|打印预览|这张处方|这张单子)?(?:怎么才能|怎么能|怎么|怎样|如何|能不能|可不可以|可以|能|想|要|把它){0,3}(分开|拆开|拆分|合并|去掉|隐藏|移除|删除|删掉|删|取消|调整|修改|改掉|改|设置|调|操作|处理|弄)(?:一下|呢|吗|啊|呀|下|的)*$/);
  if (!match) return;
  const action = match[2];
  const known = page && page !== '未知' && pages.some(p => p === page) ? page : undefined;
  const prescription = known === '处方打印' || /处方打印/.test(q);
  const printPreview = known === '打印设置' || /打印预览/.test(q);
  const needsContext = !known && !prescription && !printPreview;
  if (split.test(action)) {
    if (prescription || printPreview) {
      return {action, printSplit:true, needsContext:false, question:prescription ? splitQuestion :
        '老师您好，您是想分成几张纸打印，还是在同一张纸上把内容分开显示？'};
    }
    if (known) {
      return {action, needsContext:false, question:`老师您好，看您发的是【${known}】页面，请问您想把里面的哪一项内容分开呢？`};
    }
    return {action, needsContext:true, question:'老师您好，请问您具体想分开什么内容呢？方便说一下对应的页面或场景，也可以顺手发张截图给我看看~'};
  }
  if (/去掉|隐藏|移除|删/.test(action)) {
    if (prescription || printPreview) {
      return {action, needsContext:false, question:'老师您好，您想让哪一项在打印时不显示？只改打印样式，还是还想修改原记录？'};
    }
    if (known) {
      return {action, needsContext:false, question:`老师您好，看您发的是【${known}】页面，请问您想去掉或删除里面的哪一项呢？`};
    }
    return {action, needsContext:true, question:'老师您好，请问您具体想去掉或删除哪一项内容呢？方便说一下对应的页面或场景，也可以顺手发张截图给我看看~'};
  }
  if (action === '合并') {
    if (known) {
      return {action, needsContext:false, question:`老师您好，看您发的是【${known}】页面，请问您想合并里面的哪两项内容呢？`};
    }
    return {action, needsContext:true, question:'老师您好，请问您具体想合并哪两项内容呢？方便说一下对应的页面或场景，也可以顺手发张截图给我看看~'};
  }
  if (action === '取消') {
    if (known) {
      return {action, needsContext:false, question:`老师您好，看您发的是【${known}】页面，请问您具体想取消里面的哪一项操作呢？`};
    }
    return {action, needsContext:true, question:'老师您好，请问您具体想取消哪一项操作呢？方便说一下对应的页面或场景，也可以顺手发张截图给我看看~'};
  }
  if (known) {
    return {action, needsContext:false, question:`老师您好，看您发的是【${known}】页面，请问您想调整哪一项内容，调整后希望是什么效果呢？`};
  }
  return {action, needsContext:true, question:'老师您好，请问您具体想处理或调整哪一项内容、希望改完是什么效果呢？方便说一下对应的页面或场景，也可以顺手发张截图给我看看~'};
}

export function focusedQuestion(
  question: string,
  intent: NonNullable<ReturnType<typeof ambiguousOperation>>,
  contextText = '',
) {
  if (/发.{0,5}(?:姓名|电话|身份证)|点击|进入【|https?:/i.test(question)) return false;
  if (!intent.needsContext && /截图|补图|重发|发.{0,4}图片/i.test(question)) return false;
  if (intent.printSplit) return separatePages.test(question) && samePage.test(question) && /还是|或者/.test(question);
  if (intent.needsContext && hasUnmentionedDomainGuess(question, contextText)) return false;
  return question.length >= 12 && (question.includes(intent.action) || /分开|拆开|去掉|隐藏|删除|合并|取消|调整|修改|处理|操作|哪|什么/.test(question)) && /哪|什么|还是|或者/.test(question);
}

// 检索和人工经验审核使用同一份选项解释。按实际发送顺序判定，不能由序号直接猜测。
export function printChoice(prior: string, current: string) {
  const answer = current.replace(/[\s，,。！!？?~～]/g, '');
  if (!/^(?:是|要|选|想要)?(?:第?[一二12][个种项]|[12]|前者|后者)$/.test(answer)) return;
  const chooseFirst = /一|1|前者/.test(answer);
  if (prior === groupingQuestion)
    return chooseFirst ? '处方打印 每种药单独打一张' : '处方打印 几种药分组打印';
  const options = prior.split(/还是|或者/);
  if (options.length !== 2) return;
  const directions = options.map(option => Number(separatePages.test(option)) - Number(samePage.test(option)));
  if (directions[0] * directions[1] !== -1) return;
  return directions[chooseFirst ? 0 : 1] === 1 ? '处方打印 药品分多张打印' : '处方打印 同一张处方分开显示';
}

export function learnedPrintChoice(prior: string, current: string) {
  if (prior !== paperQuestion && prior !== groupingQuestion && !/处方/.test(prior)) return;
  return printChoice(prior,current);
}

// 已发送的问题可能经坐席编辑。只在本次处方打印追问里解释短答，不猜测“第一个”的含义。
export function printSplitFollowUp(original: string, prior: string, current: string, page?: string) {
  if (page !== '处方打印' || !split.test(original) || !/分|拆|打在一张/.test(prior) || outsidePrint.test(current)) return;
  const q = current.replace(/[\s，,。！!？?~～]/g, '');
  const hasChoice = separatePages.test(prior) && samePage.test(prior) && /还是|或者/.test(prior);
  if (isWaitingPing(current)) {
    if (!hasChoice && !/几张|分组|每种|每个/.test(prior))
      return {question:splitQuestion.replace('老师您好，','在的，老师。')};
    return;
  }
  if (q.length <= 32 && objectOnly.test(q)) {
    if (prior === groupingQuestion) return {unresolved:'已确认要分开打印药品，还需核实如何分组'};
    return {question:hasChoice ? paperQuestion : splitQuestion,
      unresolved:'已确认要分开的是药品，还需核实同页分行还是分多张打印'};
  }
  const choice = printChoice(prior,current);
  if (choice) return {route:choice};
  if (hasChoice && /^(?:只要|就|要|打|同)?一张(?:纸|就好|就行)?$/.test(q))
    return {route:'处方打印 同一张处方分开显示'};
  if (/^(?:想要|想|要|就是|是)?(?:把药品|药品)?(?:分开打|分开打印|分多张打印|分成几张打印)$/.test(q) && !/每种|每个|按什么|按哪/.test(prior))
    return {question:groupingQuestion};
  if (separatePages.test(q) || samePage.test(q) || /每种药|每个药|一药一张|一张一[个种]|一组/.test(q))
    return {route:'处方打印 '+current};
}
