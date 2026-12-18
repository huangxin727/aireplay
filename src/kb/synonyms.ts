/**
 * 光谱云诊业务同义词与高频语音/手打错别字纠错表：
 * - 第一阶段：直接纠正错别字（如“追索码”->“追溯码”、“马上放心”->“码上放心”）
 * - 第二阶段：将诊所口语俗称扩展为系统标准术语，检索时与原句并行打分取最高分，不稀释精准命中
 */

const TYPO_REPLACEMENTS: Array<[RegExp, string]> = [
  [/追[索塑朔锁]码/g, '追溯码'],
  [/马上去放心|马上放心|码上坊心|马上坊心/g, '码上放心'],
  [/挂帐/g, '挂账'],
  [/退要/g, '退药'],
  [/船单/g, '传单'],
  [/病例/g, '病历'],
  [/入哭/g, '入库'],
  [/出哭/g, '出库'],
  [/扫码强/g, '扫码枪'],
  [/拆灵|拆令/g, '拆零'],
  [/医宝|医报/g, '医保'],
  [/处坊/g, '处方'],
];

const COLLOQUIAL_RULES: Array<{ pattern: RegExp; canonical: string }> = [
  { pattern: /吊水|打针|点滴|静滴|雾化|肌注/i, canonical: '输注处方 静脉滴注 输液' },
  { pattern: /散卖|拆开卖|拆包|按粒卖|按片卖|最小包装/i, canonical: '拆零 最小包装数量' },
  { pattern: /成本价|进货价|拿货价|底价/i, canonical: '进价' },
  { pattern: /换号码|改手机号|换绑|两个诊所|两家诊所/i, canonical: '换绑手机号 两家诊所' },
  { pattern: /搜不到药|找不到药|开不出药|没这个药|查不到药/i, canonical: '开处方找不到药品 药品类型' },
  { pattern: /换电脑|新电脑|重装软件|装软件|安装包/i, canonical: '客户端下载 安装' },
  { pattern: /两台电脑|多台电脑|一起登|同时用/i, canonical: '多台电脑 同时登录' },
  { pattern: /扫不出来|扫不了|扫码没反应|扫不上/i, canonical: '扫码枪 条形码 追溯码' },
  { pattern: /不走医保|不报销|不刷卡/i, canonical: '不刷医保 暂不对码' },
  { pattern: /零库存|没库存|库存为0|库存0/i, canonical: '0库存 库存不足 隐藏' },
  { pattern: /手签|医生签字|医师签字/i, canonical: '医师签名 打印设置' },
  { pattern: /隐藏进价|不看进价|屏蔽进价/i, canonical: '说明书不显示进价 数据权限' },
  { pattern: /对码|医保码|医保编码|D开头/i, canonical: '医保对码 医保编码' },
  { pattern: /改库存|调库存|库存不对|数量错了|库存对不上|账实不符|库存不一致/i, canonical: '修改库存数量 盘点 临时盘点 全量盘点 采购入库' },
  { pattern: /药师帮/i, canonical: '码上放心 发货单 供应商' },
  { pattern: /已.{0,2}接诊.{0,8}删|删.{0,8}已.{0,2}接诊|接诊记录.{0,6}删/i, canonical: '接诊记录 删除 处方 退号' },
  { pattern: /退钱|退款|撤单|取消收费/i, canonical: '退费 退药 取消收费单' },
  { pattern: /拍单|拍照入库|随货单/i, canonical: '拍单入库 采购入库' },
  { pattern: /颗粒机|药柜没/i, canonical: '颗粒机 传单报错 HIS编码' },
  { pattern: /不显示医嘱|医嘱打不出/i, canonical: '处方打印 医嘱 打印设置' },
  { pattern: /解绑码上放心|取消绑定码上放心|关掉码上放心/i, canonical: '码上放心 解绑' },
];

/** 纠正高频语音/手打错别字 */
export function normalizeClinicTypos(text: string): string {
  let out = text.trim();
  for (const [re, replacement] of TYPO_REPLACEMENTS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/**
 * 如果命中诊所口语表达，返回补充了系统标准词的扩展查询串；未命中则返回 null。
 */
export function expandColloquialQuery(correctedQuery: string): string | null {
  const additions: string[] = [];
  for (const rule of COLLOQUIAL_RULES) {
    if (rule.pattern.test(correctedQuery)) {
      additions.push(rule.canonical);
    }
  }
  if (additions.length === 0) return null;
  return `${correctedQuery} ${additions.join(' ')}`;
}

/**
 * 判断客户输入是否为纯寒暄/开场白（如“在吗”“你好”“老师在吗”），
 * 避免严格模式下因检索词全是停用词而直接误转人工。
 */
export function isGreetingQuery(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 18) return false;
  return /^(?:(?:老师|老板|客服|美女|帅哥|工作人员|朋友|您好|你好|请问|哈喽|嗨|hi|hello)[，,、\s]*)?(?:你好|您好|在吗|在嘛|在不在|有人吗|有人在吗|请问在吗|在呢吗|早上好|上午好|中午好|下午好|晚上好|哈喽|嗨|hi|hello|打扰一下|麻烦问一下|咨询一下|请教一下)(?:[，,。！!？?~～\s]|老师|您好|你好|啊|呀|哦|哈|呢|吗)*$/i.test(
    clean,
  );
}

/** 针对纯寒暄开场白的友好引导话术（不消耗追问次数） */
export function buildGreetingReply(): string {
  return '老师您好，在的呀~ 请问您这边遇到什么问题了呢？直接发文字或者把完整的页面/报错截图发给我，我马上帮您看！';
}

/**
 * 判断客户提问是否过于模糊/省略主语（适合先友好追问 1 句，而不是立刻盲目转人工）。
 */
export function isVagueUserQuery(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 20) return false;

  return /^(打不出来|打印不了|打印不出来|扫不了|扫不出来|登不上|登录不了|进不去|弄不了|用不了|不行|没反应|报错了?|出错了?|怎么弄|怎么改|改不了|删不掉|找不到|搜不到|不对|看不了|打不开|卡住了?|怎么回事|怎么操作|怎么设置)[吗呢啊呀？?！!。.]*$/.test(
    clean,
  );
}

/** 根据模糊提问的线索生成 1 句有针对性的礼貌追问 */
export function buildClarifyingQuestion(text: string): string {
  const clean = text.trim();
  if (/打印|打不出/.test(clean)) {
    return '老师您好，别急哈，请问您是处方单打印不出来，还是收费小票/检验检查单打印不了呢？方便的话直接发一张完整的页面或报错截图给我，我马上帮您排查~';
  }
  if (/扫/.test(clean)) {
    return '老师您好，请问是扫码枪扫条形码/追溯码没反应，还是系统提示“条形码/追溯码不存在”呀？方便的话发一张完整的报错截图或提示文字，我马上帮您看~';
  }
  if (/登|进不去|打不开/.test(clean)) {
    return '老师您好，请问是光谱云诊客户端/网页版打不开、登录不上，还是码上放心平台遇到问题呀？方便的话把完整的报错截图发我看看，我马上帮您排查~';
  }
  if (/改|删|找不|搜不/.test(clean)) {
    return '老师您好，请问您是在【问诊开处方】、【库存入库】还是【收费/药房】页面遇到这个问题呀？麻烦说一下具体操作，或者直接发一张完整的页面截图给我，我马上帮您找对应步骤~';
  }
  return '老师您好，方便告诉我一下您是在哪个页面（比如问诊、库存入库、收费、医保或码上放心）遇到的问题吗？也可以直接发一张完整的页面或报错截图给我，我马上帮您看看~';
}
