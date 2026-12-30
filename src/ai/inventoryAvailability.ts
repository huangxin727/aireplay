import { availabilityAction, mentions } from '../domain/supportPolicy.js';
import type { VisionAnalysis } from './vision.js';
import type { StockChapter } from './stockEvidence.js';

// 只读同一行的悬浮明细。可售数没有拍到时保留已读信息，不补算。
function readAmounts(state: string) {
  const read = (label: string) => [
    ...state.matchAll(
      new RegExp(label + '(?:库存量?|数量|总量)?[:：\\s为]*(\\d{1,7})\\s*([盒瓶袋支粒片包件套板管贴])', 'g'),
    ),
  ];
  const [stock, banned, locked, available] = [
    read('在库'),
    read('禁售'),
    read('锁定'),
    read('可售'),
  ] as const;
  if ([stock, banned, locked].some((a) => a.length !== 1) || available.length > 1) return;
  const unit = stock[0]![2]!;
  if ([...banned, ...locked, ...available].some((m) => m[2] !== unit)) return;
  const all = Number(stock[0]![1]),
    ban = Number(banned[0]![1]),
    lock = Number(locked[0]![1]);
  const sale = available.length ? Number(available[0]![1]) : undefined;
  if (all < ban + lock || (sale !== undefined && all !== ban + lock + sale)) return;
  return { all, ban, lock, sale, unit };
}

export function stockBreakdown(state: string) {
  const a = readAmounts(state);
  if (!a || a.sale === undefined || a.all === a.sale) return;
  return `图里在库${a.all}${a.unit}，禁售${a.ban}${a.unit}，锁定${a.lock}${a.unit}，所以可售${a.sale}${a.unit}。`;
}

const guide = (id: string, text: string) => ({
  id,
  text,
  chapters: ['库存变动', '单据锁定', '出库设置'] satisfies StockChapter[],
});
const pendingQuestion = '这款药有待发药或待收费的单子吗？';
const hover = '在【库存信息】里，把鼠标移到这款药的【可售库存】数字上';
const unlock = '有锁定数量就点蓝色【解锁】。';
const checkBoth = '先看【药房】有没有这款药待发，再看【收费】有没有这款药待收。';
export const checkAvailability = checkBoth + '两边都没有，' + hover + '，看禁售和锁定的数量。';
const pending = '还有待发药或待收费的单子，先别解锁。等这笔业务处理完，再看可售库存。';

export function availability(t: string, last?: string, v?: VisionAnalysis) {
  const continuing = ['差额','明细','占用','待办','解锁','查待发','查待收'].some(stage => last === '可售库存' + stage);
  const stockPage = v?.page === '库存信息' || ((!v?.page || v.page === '未知') && v?.module === '库存管理');
  const details = stockPage ? readAmounts(v?.state ?? '') : undefined;
  const counts = /在库(?:数量|量)?[：:为]?(\d+)([盒瓶袋支粒片包件套板管贴]?)[，,、]可售(?:库存|数量|量)?[：:为]?(\d+)([盒瓶袋支粒片包件套板管贴]?)(?=[，,。？?]|$)/.exec(t);
  const quantified = counts && counts[2] === counts[4] && Number(counts[1]) > Number(counts[3]);
  const difference = quantified ||
    mentions(t, ['库存总量','总库存','在库','库存量','库存和可售']) &&
    t.includes('可售') &&
    mentions(t, ['不一','不同','对不上','差','少','区别','不符']);
  const lockQuestion =
    /库存.{0,5}(?:锁定|解锁|锁住)|(?:锁定|解锁).{0,4}库存/.test(t) && !/设置|自动锁定|最小包装/.test(t);
  if (!continuing && !difference && !lockQuestion && !details) return;
  if (v && !stockPage && ((v.page && v.page !== '未知') || !difference)) return;
  if (/换药|另一种|别的药|换了药|退货|批量|报损|盘点|拆零|追溯码|药品效期|解锁不了|不能解锁|无法解锁/.test(t))
    return;
  if (details && t && !continuing && !/库存|可售|禁售|锁定|解锁|怎么|为什么|点哪|待发药|待收费/.test(t))
    return;
  if (!details && /锁定(?:库存量?|数量|量)?[：:为是]?(?:0(?![\d.])|零)/.test(t))
    return guide('库存未锁定','锁定数量为零，不用解锁。把鼠标移到这款药的【可售库存】数字上，核对禁售数量。');
  if (details && !details.lock)
    return guide(
      '库存未锁定',
      details.ban
        ? '图里禁售了' + details.ban + details.unit + '，锁定为 0，不用解锁。请查看这款药的禁售批次。'
        : '图里没有锁定数量，不用解锁。',
    );

  const reply = t.replace(/[。！!，,、\s]/g, '').replace(/[啊呀呢哈啦]+$/, '');
  const answer = reply
    .replace(/^(?:我这边|我)?(?:已经|刚才|刚)?(?:查|看|核对)(?:过)?了/, '')
    .replace(/^(?:两边|两个|两项)我?都?[看查](?:过)?了/, '两边');
  // 菜单角标是全店计数，不能用于认定这款药有单或无单。
  const none =
    /^(?:两边|两个|两项)?(?:都|也)?(?:没有|没|无)(?:了|的|单子?|待发药和待收费|待收费和待发药)?$/.test(
      answer,
    ) ||
    /^(?:待收费和?待发药|待发药和?待收费)(?:都|也)?(?:没有|没了|无)$/.test(answer) ||
    /^(?:没有待收费也?没有待发药|没有待发药也?没有待收费)$/.test(answer);
  const yes =
    /^(?:有|还有|有一笔|有一个|都有)(?:的|呢|单子)?$/.test(reply) ||
    /(?:^|[^没无])有(?:一笔|一单|一个)?待(?:发药|收)|(?:待发药|待收费?)还?有|^(?:待发药|待收费)(?:的)?(?:一笔|一个)?$/.test(
      reply,
    );
  const status = answer.replace(/^也/, '');
  const noDispense = /^(?:没(?:有)?待发药的?|待发药的?也?没(?:有)?)了?$/.test(status) ||
    /(?:^|[，,。])(?:没有待发药|待发药没有)(?:的|单子?)?[，,。！!]*$/.test(t);
  const noCharge = /^(?:没(?:有)?待收费?的?|待收费?的?也?没(?:有)?)了?$/.test(status) ||
    /(?:^|[，,。])(?:没有待收费|待收费没有)(?:的|单子?)?[，,。！!]*$/.test(t);
  const anyPending = yes || /还有.{0,5}(?:待收|待发)|待发药的有|待收费的有/.test(reply);
  const both = none && (continuing || (t.includes('待发药') && t.includes('待收费')));
  const action = availabilityAction(
    anyPending ? 'pending' : both || noDispense || (noCharge && last === '可售库存查待收') ? 'clear' : 'unknown',
    anyPending ? 'pending' : both || noCharge || (noDispense && last === '可售库存查待发') ? 'clear' : 'unknown',
  );
  if (action === 'wait')
    return guide('可售库存待办', pending);
  if (
    stockPage &&
    !details &&
    /禁售.*锁定|锁定.*禁售/.test(v?.state ?? '') &&
    (difference || lockQuestion || continuing)
  )
    return guide('可售库存占用', checkBoth + '鼠标移到【可售库存】数字上，看“锁定库存量”这一行。');
  if (details && /已解锁|已经解锁|解锁后好了|点了?解锁就好了|恢复了/.test(t))
    return guide(
      '库存解锁反馈',
      '图里锁定了 ' + details.lock + details.unit + '。如果现在可售数量已恢复，就不用再操作了。',
    );

  if (
    continuing &&
    !v &&
    /^(?:已|已经|刚刚|刚才)?(?:点了?|按了?)?解锁(?:了|后好了|就好了|成功了?)$|^数量恢复了$/.test(reply)
  )
    return guide('库存解锁反馈', '可售数量恢复正常就可以了，不用再操作。');
  if (continuing && !v && /(?:找不到|没找到|查不到).{0,4}入库单/.test(reply))
    return guide('可售库存占用', '不用找采购入库单。' + checkBoth);
  if (
    continuing &&
    !v &&
    /^(?:[?？]+|为什么|怎么看|哪里看|不明白|怎么查|在哪看|没看懂|怎么操作|找不到单子|不确定|不知道|找不到)[?？]*$/.test(
      reply,
    )
  )
    return guide('可售库存占用', checkBoth + '有单就先别解锁。');

  if (action === 'checkCharge')
    return guide('可售库存查待收', '再看一下【收费】里有没有这款药待收费的单子。');
  if (action === 'checkDispense')
    return guide('可售库存查待发', '再看一下【药房】里有没有这款药待发药的单子。');
  const clear = action === 'checkLock';
  if (details) {
    const fact =
      '图里' +
      (details.ban ? '禁售了' + details.ban + details.unit + '，' : '') +
      '锁定了 ' +
      details.lock +
      details.unit +
      '。';
    const condition = clear
      ? ''
      : continuing || /解锁/.test(t)
        ? '待发药和待收费都没有，才'
        : pendingQuestion + '两边都没有，就';
    return guide('可售库存明细', fact + condition + '点“锁定库存量”右边的蓝色【解锁】。');
  }
  if (clear && last !== '可售库存解锁' && !v) return guide('可售库存解锁', hover + '，' + unlock);
  if (difference || lockQuestion)
    return guide(
      '可售库存差额',
      (difference ? '可能有药品被锁定了。' : '') +
        pendingQuestion +
        '两边都没有，就把鼠标移到【库存信息】里这款药的【可售库存】数字上，' +
        unlock,
    );
}
