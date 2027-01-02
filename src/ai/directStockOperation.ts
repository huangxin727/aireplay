import { serviceRules as confirmed } from '../domain/confirmedRules.js';
import { identifierTerms, mentions, pendingTraceAction } from '../domain/supportPolicy.js';
import { deliveryRules, identifierRule, rebuildPack } from '../domain/confirmedRules.js';
import { identifierField, uploadCounts } from './screenEvidence.js';
import { notIssued, pharmacyCollection, saleUpload, stockOnly, uploadSetting } from '../domain/confirmedRules.js';
import type { SessionDiagnosisState } from '../store/memoryStore.js';
import type { StockChapter } from './stockEvidence.js';
import type { VisionAnalysis } from './vision.js';
import { traceTaskChanged } from '../domain/traceProgress.js';

const step = (id: string, text: string, ...chapters: StockChapter[]) => ({ id, text, chapters });
const stop = (reason: string, notice: string) => ({ reason, notice });
const nums: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};
const count = (value: string) => nums[value] ?? Number(value);

// 只换算明确的包装层级，绝不把处方剂量、采购件数或药品规格当成拆零比例。
export function packExample(t: string) {
  if (/毫克|毫升|剂量|每次|每天|用法|服用|一天|mg|ml|[.．]\d|-[0-9]/i.test(t)) return;
  if (/\d{5}|\d+板.*\d+盒|\d+盒.*\d+盒|\d+盒[^粒片]*每板/.test(t.replace(/^1盒/, ''))) return;
  // “一盒24粒两板”中的 24 是整盒总量，不能再乘板数。
  if (
    /(?:盒|总共|共计|总计|合计|共)(?:里|内|有|装|含|是|为|共|计)*\d+(?:粒|片)[,，]?([一二两三四五六七八九十]|\d+)板/.test(
      t,
    )
  )
    return;
  const per = t.match(
    /(?:每板|一板|1板)?(?:有|装)?(\d{1,4})(粒|片)(?:一板)?[,，×x*]?([一二两三四五六七八九十]|\d{1,3})板/i,
  );
  const reversed = t.match(
    /(?:每盒|一盒|1盒)?(?:有|装)?([一二两三四五六七八九十]|\d{1,3})板[,，×x*]?(?:每板|一板|1板)(?:有|装)?(\d{1,4})(粒|片)/,
  );
  if (per || reversed) {
    const n = Number(per?.[1] ?? reversed?.[2]),
      u = per?.[2] ?? reversed?.[3],
      b = count(per?.[3] ?? reversed![1]);
    const total = t.match(/(?:共|合计|就是|总计)(\d+)(?:粒|片)/);
    if (!n || !b || !u || (total && Number(total[1]) !== n * b)) return;
    return (
      '按一盒' +
      b +
      '板、每板' +
      n +
      u +
      '算，' +
      n +
      ' × ' +
      b +
      ' = ' +
      n * b +
      u +
      '。最小包装数量填 ' +
      n * b +
      '，最小包装单位选“' +
      u +
      '”，包装单位选“盒”。'
    );
  }
  const single = t.match(
    /(?:每|一|1)(大包|盒|瓶|箱|包)(?:里面|里|内)?(?:装有|装|有|含|是|等于|=)?(\d{1,4})(小袋|小包|袋|支|瓶|粒|片|盒)/,
  );
  if (single && Number(single[2]) && single[1] !== single[3] && !/板/.test(t))
    return (
      '最小包装数量填 ' +
      Number(single[2]) +
      '，最小包装单位选“' +
      single[3] +
      '”，包装单位选“' +
      single[1] +
      '”。'
    );
}

const packPath = '打开【库存】→【库存信息】，点药品，勾选【拆零】。';
const returnPath = '电脑端打开【库存】→【采购入库】，搜药名，点原入库单号，右下角点【退货】。';
const record =
  '打开【码上放心】查看上传记录，按业务日期找这笔单。平台变动记录中，入库看“商品盘存”，销售看“商品销售”。';
const traceStep = (id: string, text: string) => step(id, text, '码上放心同步设置', '追溯上传记录');
const failureHelp =
  '打开【码上放心】找到上传失败的那一行，先看失败原因。再到【管理】→【诊所设置】的码上放心设置，入库按原单来源核对采购入库选项，销售看“销售发药”。不要重复入库或发药。';

export function directStockOperation(text: string, state?: SessionDiagnosisState, image?: VisionAnalysis) {
  const t = text.replace(/\s/g, '').replace(/追[朔索]码/g, '追溯码');
  const last = state?.workflowId;
  const err = image?.popupErrorText || image?.errorText || '';
  const screen = [image?.pageTitle, image?.page, image?.state, image?.formAnomaly, err].join(' ');
  const q = t + ' ' + screen;
  if (
    image?.conflict ||
    image?.stepTransition === 'unrelated' ||
    image?.issueType === 'system_bug' ||
    traceTaskChanged(t) ||
    /转人工|投诉|密码|验证码|远程|帮我改|代操作|权限不足|换绑|解绑|删除|作废|支付|退款|扣款|欠费|医保|监管|药监|重复流向|已绑定其他|串码|另一笔|换个问题/.test(
      q,
    )
  )
    return;
  const mobile = /手机|小程序|平板|移动端|app/i.test(t + (image?.terminal ?? ''));
  if (!mobile && /药师帮.*(?:有数量|有库存|正常).*(?:其它|其他|别的).*(?:是0|为0|没有库存)/.test(t))
    return step(
      '其他采购渠道库存',
      '药师帮的不用动。在【库存信息】只看其他公司进的药。按厂家和规格选对那一行，点【变动记录】。有同名药时，留意是否入到了另一行。',
      '库存变动',
    );
  if (last === '其他采购渠道库存' && image?.page === '库存信息' && !t && !err &&
      /库存.*(?:为0|是0|均为0|都是0)/.test(screen + image.summary))
    return step(
      '其他采购渠道入库记录',
      '图里选库存为 0 的那行，点蓝色药品名。进货当天有增加，就往后看哪笔出库了。没有增加，先查原采购单是否完成入库，别重复录。',
      '库存变动',
    );
  const pack = last === '拆零包装换算' || last === '拆零字段说明';
  if (!mobile && !/追溯码|已发药|已收费|退药|退费|报损/.test(q)) {
    if (
      /拆零记录|不支持修改最小包装|最小包装.*(?:锁定|禁止修改)/.test(err + screen) ||
      (pack && /改不了|灰色|不能改|不让改|点不动/.test(t)) ||
      /拆零记录.*不支持修改最小包装/.test(t)
    ) {
      // R14 必须同时有修改意图和明确的拆零历史。禁止符号或普通库存问题不触发重建。
      const lock = err || t;
      if (/有过拆零记录|已有拆零记录|存在拆零记录/.test(lock) &&
          !/没有|未有|不存在|无拆零|未拆零|可售|待发药|锁定库存|库存不足|负库存|其他药|另一种|权限/.test(q) &&
          /不支持修改最小包装|最小包装.{0,8}(?:不能改|无法修改|禁止修改)/.test(lock) &&
          !/不想改|不用改|不需要改|别改|只查|换个|另外|已改好|不改了/.test(t) &&
          ((pack && !t) || /改不了|想改|怎么改|如何改|要修改|改包装|换单位|不能改/.test(t)) &&
          (!image || image.page === '库存信息' || (image.page === '未知' && image.module === '库存管理')))
        return step('拆零字段锁定', rebuildPack, '包装修改', '数量调整', '拆零入库');
      return step('拆零字段锁定', '先别改库存。把鼠标放到最小包装数量旁的提示图标上。有过拆零记录的原档案不能直接改比例。', '包装修改');
    }
    if (
      (pack || /最小包装|拆零|拆开卖|最小数量|包装换算/.test(t)) &&
      !err &&
      !/入错|下成|开成|库存不对|已售|退货|盘点/.test(t)
    ) {
      if (image && pack && !t && /库存管理/.test(image.module) &&
          /最小包装|包装单位/.test(screen + image.summary)) {
        const previous = state?.lastQuestion?.replace(/\s/g, '') ?? '';
        const outer = previous.match(/(?:一|1|每)(大包|盒|箱)(?:里面|里|内)?(?:装有|有|含|是|装)?(\d{1,4})(小袋|小包|袋|瓶|板)/);
        const inner = [image.state, image.formAnomaly, image.summary].join(' ').replace(/\s/g, '')
          .match(/最小包装数量[为是：:(（]*([1-9]\d{0,3})(片|粒|支)[，,）)、和与]*包装单位[是为：:(（]*(袋|包|瓶|板)/);
        if (outer && inner && outer[3]!.endsWith(inner[3]!) && packExample(previous))
          return step('拆零字段说明',
            '图里是每' + inner[3] + inner[1] + inner[2] + '，您说的是每' + outer[1] + outer[2] + outer[3] +
              '。这是两层包装，先别把' + inner[1] + '改成' + outer[2] + '。请先看最小包装数量旁的提示，核对要按哪一层拆零。',
            '包装单位', '拆零入库');
        return step('拆零字段说明', '先看最小包装数量旁的提示。要按小包装卖，先对照这里的包装单位和拆开后卖的单位。两层单位不同，别直接改数量。', '包装单位','拆零入库');
      }
      const example = packExample(t);
      if (!example && /板/.test(t) && /粒|片/.test(t) && /\d/.test(t))
        return step(
          '拆零字段说明',
          '按一整盒的总数填。盒上已写总粒数或总片数的，直接用这个数，不要再乘板数。只有标的是每板数量时才乘每盒板数。',
          '包装单位',
          '拆零入库',
        );
      if (example && /大包.{0,10}小袋/.test(t))
        return step('拆零包装换算', '先在【库存信息】点开药品，看包装单位。只有原档案按“大包”拆成“小袋”时，才按这个比例核对。' +
          example + ' 如果档案已经按袋拆成片，不要改原比例。', '包装单位', '拆零入库');
      if (example)
        return step(
          '拆零包装换算',
          packPath + '\n' + example + '\n保存后到【采购入库】，整包装和拆零单位选一种录入，别重复录。',
          '拆零入库',
          '包装单位',
        );
      if (/最小包装|包装单位|最小数量/.test(t) || (image && pack && !t))
        return step(
          '拆零字段说明',
          '最小包装数量填一整盒或一整包里能拆出的总数。最小包装单位选拆开卖的单位，包装单位选整包装。能编辑时改好点【保存】，回【采购入库】重新选择药品。',
          '包装单位',
          '拆零入库',
        );
    }
    const returning = last === '采购退货入口' || last === '采购退货选项';
    if (returning && /负数|负的|退成功|退好|成功了吗/.test(t))
      return step(
        '采购退货结果',
        '退货时按实际退回数量填写，不用手动加负号。单看正负号不能确认退货成功。打开【库存信息】里这款药的【变动记录】，对照刚才退货的时间、数量和批次。已有对应出库记录就不要再退。',
        '采购退货',
        '库存变动',
      );
    if (returning && /单个|只退|其中|一个药|一种药/.test(t))
      return step(
        '采购退货明细',
        '可以只退一种。打开原采购入库单，点【退货】，只勾要退的药，按实际退回的单位填退货数量，再点【下一步】。其他品种不要勾。',
        '采购退货',
        '包装修改',
      );
    if (returning && /没(?:有|看到|找到)|找不到|在哪|和入库一样|与入库一样|这里吗/.test(t))
      return step(
        '采购退货选项',
        '在同一个【采购入库】页面操作。点之前那笔入库单的单号，打开详情后看右下角的【退货】。不用新增入库单。没有整单选项时，在退货窗口逐项勾选实际要退的药。',
        '采购退货',
        '包装修改',
      );
    if (
      /退货出库|整单退货|采购退货|采购入库.*退货/.test(t) &&
      !/入错|录错|填错|输错|数量不对|盒数不对|识别错/.test(t) &&
      !/患者|零售|重复入库|供应商.*退款|已售|已卖|卖了|销售|已出库|已拆|已退|退过|退不了|已用|取消|审核|锁定|负数|失败|报错|找不到|没有|权限|同步|是否成功/.test(
        q,
      ) &&
      !err
    )
      return step(
        '采购退货入口',
        returnPath +
          '\n只勾实际要退的药品，按原单位填退货数量，点【下一步】。整单退就逐项勾选全部可退行。已卖出的部分不要按原数量退。',
        '采购退货',
        '包装修改',
      );
  }

  const syncing = last?.startsWith('平台上传');
  // 在档案里识别药品和销售时逐盒采集是两个任务，不能从档案记录推断本单已采。
  if (!mobile && !err && !/入库失败|漏扫|补采|未发药|退药|退费|拆零|已售|已发药|上传|代扫|未收费/.test(q)) {
    if ((image ? identifierField(image) : mentions(t, identifierTerms) || last === '档案标识解释') &&
        /每一?个|每一?盒|逐盒|都要扫|挨个|新增|几个|每次/.test(t) && /扫|采集|录|添加|维护|填/.test(t))
      return step('档案标识说明',
        (image ? '图里是药品档案，不用逐盒录。' : '档案里不用逐盒录。') + identifierRule, '档案标识', '收费前采集');
    if (image && /零售收费|收费单/.test(image.page ?? '') && /追溯码/.test(t) &&
        /搜不到|不能搜|不可以搜|搜索不了|搜不出/.test(t))
      return step('扫码找药', '在【库存信息】找到这款药，点药品名打开【库存详情】，核对条形码和“追溯码标识码（前7位）”。已填的先别重复录。', '档案标识', '收费识别');
    if (last === '扫码找药' && !image && /什么标识码|标识码.*(?:什么|在哪|哪个)|哪几位/.test(t))
      return step('档案标识解释', '就是药盒上完整追溯码的前7位。到【库存详情】找“追溯码标识码（前7位）”这一栏，别把整串码填进去。', '档案标识');
  }
  if (last === '平台上传失败' && image && !t && uploadCounts(image))
    return traceStep('平台上传明细', '图里是上传数量和已验证数量，单看这两列查不到失败原因。请回到刚才的上传记录，点开显示“上传失败”的那一行看提示，不用重新入库。');
  const checking = last === '平台验证说明';
  const paidFollow = state?.trace?.task === 'pending' && /已(?:经)?收费|收费了|收完费/.test(state.lastQuestion ?? '');
  const collecting = /追溯码/.test(q) && /扫|采集|补采|补录|已采[:：]?0|未采/.test(q);
  const facts = [t, image?.state].filter(Boolean).join(' ');
  if (last === '待发药库存扣减' && !err && !image && /^(?:那|现在|这个码)?(?:怎么|在哪|如何)补(?:采集?|扫|录)?(?:追溯码)?[呢吗?？。]*$/.test(t))
    return step('药房发药采码', pharmacyCollection, '发药方式');
  if (!err && collecting && notIssued.test(facts) && /已(?:经)?收费/.test(facts) &&
      /已(?:经)?采(?:了|集了?|码)|已(?:经)?扫过/.test(facts) && /再扫|重复扫|还要扫/.test(t) &&
      !/入库|部分|漏扫|未采|已采集?[：:]?\s*0|应采|筛选|列表|退药|退费|已发药|已出库/.test(q))
    return step('药房已采核对', '在【药房】打开这张待发单，核对这款药的已采数量。实际要发的药盒都已采齐，就不用重复扫。', '发药方式');
  if (!err && !state?.trace?.refunded && !state?.trace?.returned &&
      (collecting || paidFollow || (/已采[:：]?0|未采集/.test(screen) && /药房|收费单/.test(screen))) &&
      !mentions(q, ['上传','绑定','怎么退费'])) {
    const action = pendingTraceAction(t, facts, paidFollow);
    if (action) return step(action.intent === 'stock' ? '待发药库存扣减' : '药房发药采码', action.text, action.chapter);
  }
  if (last === '药房发药采码' && !err && !image && /^(?:那|还)?(?:在哪(?:里)?扫|哪里扫|怎么扫|怎么采集|下一步|需要退费吗|要退费吗)[?？。]*$/.test(t))
    return step('药房发药采码位置', (/退费/.test(t) ? '不用退费。' : '') +
      '打开【药房】选这笔待发单，在发药时扫这盒药的追溯码，核对数量后再确认发药。', '发药方式');
  const trace = /码上放心|追溯码/.test(q) || syncing || checking;
  // 关闭开关和本笔上传失败是不同情况。不能把入库开关当成销售发药开关。
  const salesSetting = (trace || /销售发药|销售自动上传/.test(q)) &&
    (!/入库/.test(q) || /销售发药/.test(q)) && !/监管|导入|供应商|发货单|重复流向/.test(q);
  if (!err && salesSetting && (last === '平台上传关闭' || /重新开|重新打|又开|再打开/.test(t)) &&
      /之前|以前|旧单|原来|漏传|补传|补上/.test(t) && !/入库|重复|失败|未绑定/.test(q))
    return traceStep('平台上传旧单', '之前的单据先到【码上放心】按原收费日期查上传记录。重新打开开关不能证明旧单已经上传，先别重复发药或提交。');
  const disabled = /(?:销售发药|自动上传|自动同步)(?:的?开关|设置|功能|选项)?[：:（( ]*(?:已?关(?:闭)?了?|未开[启]?|没开[启]?|没勾选|未勾选|取消勾选)|(?:关闭|关掉|关了|取消勾选|没开|未开启).{0,6}(?:销售发药|自动上传|自动同步)/;
  if (salesSetting && (disabled.test(t) || disabled.test(image?.state?.replace(/(?:追溯码入库|码上放心入库|其他类型的采购入库)[^，,。；;]*/g, '') ?? '') ||
    (syncing && /^(?:那|如果)?(?:关了|关闭了?|已关闭|没勾选|没开)(?:还会(?:上传|传|同步)吗|呢|怎么办)?[。！!？?]*$/.test(t))))
    return traceStep('平台上传关闭', '关闭“销售发药”后不会自动上传。要恢复，到【管理】→【诊所设置】→【码上放心设置】，勾选“销售发药”并保存。之前的单据先查上传记录，不要重复发药。');
  if (salesSetting && !err && /默认|绑定后|绑定之后|绑定就|开关|怎么开启|怎么打开/.test(t) &&
      /上传|同步/.test(t) && !/失败|没上传|未上传|查不到|没同步/.test(t))
    return traceStep('平台上传开关', uploadSetting + '已收费且已采集的销售单，可到【码上放心】查看上传记录。');
  if (salesSetting && !err && /已(?:经)?收费|销售发药/.test(q) && /已采集|已采码|采集了/.test(q) &&
      !/未采集|没采集|未绑定|已采集[:：]?0|未发药|已核对|已开启|已绑定|失败|报错/.test(q) &&
      /没(?:有)?上传|未上传|没同步|查不到/.test(t))
    return traceStep('平台上传明细', '到【管理】→【诊所设置】→【码上放心设置】看“销售发药”是否勾选。绑定后默认开启，关闭后不会自动上传。已开启就到【码上放心】按收费日期查看上传记录，不要重复发药。');
  // R08 仅提供核对入口。已销售、出库率及默认开关都不能证明某笔数据已上传。
  if (!err && !image && salesSetting && !mentions(t,['失败','报错','漏扫','补采','退药','退费','未绑定','拆零'])) {
    if (last==='平台上传销售核对' && mentions(t,['明天','今天','之前','历史','补传']) && mentions(t,['传','同步']))
      return traceStep('平台上传旧单','不能保证之前的单据会一起上传。请在【码上放心】按原收费日期查看上传记录，已上传的不用重复提交。');
    if (t.includes('出库率') && t.includes('码上放心'))
      return traceStep('平台上传销售核对', saleUpload + '先在【码上放心】按收费日期查上传记录，销售出库看“商品销售”。');
    if (mentions(t,['已销售','以销售']) && t.includes('追溯码') && mentions(t,['提示','显示','怎么会','怎么回事','为什么']) &&
        !mentions(t,['进货','在库','合计','数量','批次','修改','改码','删','重复','重新','漏采','补扫','录错']))
      return traceStep('平台上传销售核对','先别重复出库。“已销售”不能单独证明上传成功。在【码上放心】按原收费日期查上传记录，核对“商品销售”对应的这笔记录。');
  }
  if (trace && /供应商/.test(q) && /名称|名字/.test(q) && /错误|不一致|不符|不匹配/.test(q))
    return step(
      '平台上传供应商',
      '按发货单核对供应商全称，尤其是分公司、括号和后缀。名称一致仍然报错，请供应商在码上放心完善企业信息。先别重复入库。',
      '供应商名称',
    );
  if ((trace || last === '平台入库时间') && /入库时间.*上游.*出库时间.*超过/.test(err))
    return traceStep(
      '平台入库时间',
      '提示说入库时间和上游出库时间相隔超过一个月。按这批药真实的收货日期核对单据。填错了就返回修改，日期属实就保留原日期，不要为消除提示改成今天。',
    );
  if (last === '平台入库时间' && /时间|月份|月.*单|日期/.test(t))
    return traceStep(
      '平台入库日期',
      '补录以前的单据，入库时间按这批药实际入库的日期填写。上游出库时间按发货单核对，两者可以不同。日期对不上先别提交。',
    );
  if (last === '平台入库日期' && /月份|月.*单|日期/.test(t))
    return traceStep(
      '平台历史入库',
      '旧单先在云诊查同一张采购单，已有入库记录别再录一遍。确实漏录时按实际入库日期处理，保留对应的随货单。',
    );
  // R19：查询没有入库/未入库的单据时，先核对【库存信息】→【变动记录】避免重复入库，已全部入库再改【已手动入库】。
  if (!mobile && !err &&
      mentions(t,['哪里','在哪','哪儿','查找','怎么看','如何查']) &&
      mentions(t,['未入库','没有入库','没入库','待入库','还没入库']) &&
      mentions(t,['单据','发货单']) &&
      !mentions(t,['已入库','已经入库','已手动入库','药师帮','查不到','找不到','草稿','未提交','未到货','一部分','部分入库'])) {
    return step('未入库单据核对', deliveryRules.check, '库存变动');
  }
  if (last === '平台发货单导入' && /拍单|只能|还能.*导入/.test(t))
    return step(
      '平台发货单选项',
      '还可以用发货单导入。进入【采购入库】→【新增采购入库】→【码上放心入库】→【发货单导入】，按供应商和日期查找。已入库的不要再导一次。',
      '码上放心同步设置',
      '发货单筛选',
    );
  if (
    (last === '平台上传明细' || last === '平台上传失败') &&
    /^(?:已绑定|绑定了|已开启|都开了|设置好了|已采集|采集了|都采集了)[。！!]*$/.test(t)
  )
    return traceStep(
      '平台上传复核',
      '已做过的设置不用再改。打开【码上放心】按日期找原单，查看对应行的上传结果。已上传的不要再传，仍然失败就保留错误提示交售后查回执。',
    );
  if (
    /码上放心.*(?:上传到|导入到|传到).*云诊|平台上传.*不能采购入库|平台.*入库.*导入光谱/.test(t) ||
    (last === '平台发货单导入' && /验证了|拍单|导入|入库/.test(t))
  )
    return step(
      '平台发货单导入',
      last === '平台发货单导入'
        ? '平台验证不会把库存倒回云诊。先查原采购单，已入库的别重复录。缺单时可在【发货单导入】按日期和供应商找，找不到再联系供应商核对发货单，或按实际单据拍单入库。'
        : '在码上放心做入库不会自动增加云诊库存。先查云诊已有采购单，避免重复。未入库的到【库存】→【采购入库】→【新增采购入库】→【码上放心入库】，点【发货单导入】选供应商的发货单。',
      '码上放心同步设置',
      '发货单筛选',
    );
  if (syncing && /还是失败|核对过.*失败|反复失败|都开了.*失败|一直失败/.test(t))
    return stop(
      '已核对上传设置仍失败，需核实平台回执',
      '请保留原单和失败提示，别重复提交。我请同事核实上传回执，不用发送完整追溯码。',
    );
  if (trace && /上传失败|同步失败|上传报错|上报失败|上传异常/.test(q)) {
    if (/已核对|都开了|已经开启|一直失败|还是失败|仍失败|重试过|反复失败/.test(t) || last === '平台上传复核')
      return stop(
        '已核对上传设置仍失败，需核实平台回执',
        '先别重复上传或重开单。我请同事按原单时间和失败提示查平台回执，不用发送完整追溯码。',
      );
    if (syncing)
      return traceStep(
        '平台上传复核',
        '提示供应商名称不符，就对照随货单上的全称。提示未绑定，就到【管理】→【诊所设置】完成绑定。如果只有“上传失败”几个字，请保留原单时间和提示，方便查回执，不用重做出入库。',
      );
    if (image && /采购入库/.test(screen) && !/发药出库|销售发药/.test(screen))
      return traceStep('平台上传失败', '图里是采购入库上传失败。到【管理】→【诊所设置】→【码上放心设置】，核对原单来源对应的采购入库选项。点开失败记录看原因，别重复入库。');
    return traceStep('平台上传失败', failureHelp);
  }
  if (syncing && image && !t && !err && !/已上传|上传成功/.test(screen))
    return traceStep(
      '平台上传明细',
      '这一步看对应单据的上传结果。云诊里入库按来源核对采购入库选项，销售看“销售发药”。到码上放心按同一天和药品查变动记录，验证数量一栏不能代替上传结果。',
    );
  if (trace && /未验证|部分验证|入库自验证/.test(q) && !/不让勾选/.test(t)) {
    if (/部分验证/.test(t))
      return traceStep(
        '平台验证明细',
        '部分验证也不能推断还有几盒没出库。查实际销售数量，请按药品和日期看码上放心变动记录里的“商品销售”。不要照未验证数量再出库。',
      );
    if (image && /入库自验证|验证结果|码上放心/.test(screen) && /拆零|无法实时验证/.test(screen))
      return traceStep(
        '平台验证说明',
        '图里提示拆零时出入库的包装层级可能不同，验证结果不一定实时更新。请看同一药品的商品销售记录，别因为未验证再出一次库。',
      );
    if (checking && image && /入库自验证/.test(screen))
      return traceStep('平台验证页面','图里是入库自验证结果。查看这款药是否已经卖出，请看同一日期的“商品销售”记录。不用重复验证或出库。');
    return traceStep(
      '平台验证说明',
      (/入库/.test(t) ? '入库未验证不能说明上传失败。' : '未验证不等于没有出库，也不能用来判断上传成败。') +
        record +
        ' 找到对应记录就别重复操作。',
    );
  }
  if (checking && /不让勾选|不能勾选|勾选不了|灰色/.test(t))
    return traceStep(
      '平台上传筛选',
      '先看对应入库单的上传状态。显示已上传就不用再勾选，显示失败再点开该行看原因。',
    );
  if (trace && /已上传|上传成功/.test(screen) && !/未上传|上传失败|筛选|按钮/.test(screen))
    return traceStep(
      '平台上传结果',
      last === '平台上传筛选' ? '图里这行已上传，不用再勾选或重新入库。“未验证”不能说明没上传。' : '图里显示已上传，不用再勾选或重新入库。' + record + ' 若平台找不到对应记录，请保留原单交售后查回执。',
    );
  if (
    trace &&
    /码上放心.*(?:没有|查不到|看不到).*(?:成功|已上传)|上传成功.*码上放心.*(?:没有|查不到)/.test(t)
  )
    return traceStep(
      '平台上传结果',
      '云诊提示成功的单据先别重复传。' + record + ' 两边记录不符时请保留原单交售后查回执。',
    );
  if (syncing && last !== '平台上传关闭' && /多久|多长时间|几分钟/.test(t))
    return traceStep(
      '平台上传时限',
      '原单已提示上传成功就不用重复点。具体同步时长以平台显示为准。请刷新码上放心变动记录，按这笔业务的日期和药品查看。',
    );
  if (syncing && /就行了|这样可以|对吗|还是没有|查不到/.test(t))
    return traceStep(
      '平台上传对照',
      '查到对应药品、时间和数量就可以了，无需再传。云诊已上传但平台始终查不到时，保留原单请售后核实接收记录。',
    );
  if (
    !state?.trace &&
    !/漏|忘|未扫|没扫/.test(state?.lastQuestion ?? '') &&
    trace &&
    /已发药|已出库/.test(screen) &&
    /已采(?:集)?[:：]?\s*0(?!\d)|未采集/.test(screen) &&
    !/未发药|未出库|部分|筛选|列表/.test(screen) &&
    !/退药|退费|没有.*码|码丢/.test(t) && !stockOnly(t)
  )
    return step(
      '销售漏采补码',
      '图中已发药，已采数量为零。漏扫不影响正常扣库存。补采要用实际售出的原药盒码。原单已收费时，先退药、退费，再点【重新收费】→【追溯码】，采集原码，完成收费和发药出库。没有原码请先停下。',
      '已售追溯补采',
    );
  if (last === '销售补采出库' && /诊查费.*已退费/.test(screen))
    return step(
      '销售补采退费行',
      '截图里的已退费只对应标记的项目。请按原药品行操作，诊查费退了不能代替药品退费。原药品退药退费后才点【重新收费】采集原码。',
      '已售追溯补采',
    );
  if (
    trace &&
    /已开通|已绑定/.test(t) &&
    /已采集|采集了/.test(t) &&
    /仍然|还是/.test(t) &&
    /没上传|没同步|未上传|查不到/.test(t)
  )
    return stop(
      '已绑定、已采集仍无记录，需核实上传回执',
      '已采集的药品不要再扫。请保留原单时间和平台提示，我请同事核实上传回执。',
    );
  if (/出售时扫码|出售.*怎么扫|销售时怎么扫/.test(t) && /入库|追溯码/.test(t))
    return step(
      '销售扫码操作',
      '销售时在待收单点【收费】，打开【追溯码】，扫本次售出的药盒码，再完成收费和发药。销售发药自动上传开启后，可到【码上放心】查看上传记录。',
      '收费前采集',
      '码上放心同步设置',
    );
  if (last === '销售扫码操作' && /入库.*没用|没用.*入库|入库.*没扫/.test(t))
    return step(
      '销售扫码入库',
      confirmed.R82.amend+'销售时仍要采集实际售出药盒的码。',
      '追溯批次补录',
      '拆零入库',
      '收费前采集',
    );
  if (last === '销售扫码入库' && /找不到单|没.*单据/.test(t))
    return step(
      '销售扫码批次',
      confirmed.R82.blocked,
      '追溯批次补录',
      '拆零入库',
    );
  if (last === '销售漏采补码' && /怎么出|怎么弄|怎么扫|下一步/.test(t))
    return step(
      '销售补采出库',
      '先保留原药盒。原单完成退药和退费后，在【重新收费】页面点【追溯码】，扫这盒药的原码，再完成收费、发药出库。不能新开一笔出库。',
      '已售追溯补采',
    );
  if (
    /未绑定|没绑定|未开通|未开启|没开启|已关闭|漏扫|没扫|忘扫|没采|没有采|未采|补采|补扫|未发药|没发药|应采.*已采0|未收费|没收费|没收完|部分收费|退药|退费|没上传|未上传|无法上传|重复|失败|已售.*原码/.test(
      q,
    )
  )
    return;
  const saleFacts = /已(?:经)?收费|收费完成|收完费/.test(q) && /追溯码|采集|已采/.test(q);
  if (
    (saleFacts && /采集|已采|扫了|扫过/.test(q) && /上传|码上放心|同步|显示|记录/.test(t)) ||
    (/码上放心/.test(t) &&
      !/入库|发货单/.test(t) &&
      /扫上去|扫码|扫了|采集/.test(t) &&
      /会显示|能看到|会上传|能同步|会同步/.test(t)) ||
    (state?.askedSlots?.includes('traceDispense') && /会显示|自动上传|哪里看/.test(t))
  )
    return traceStep(
      '平台上传销售',
      saleUpload + '打开【码上放心】按收费日期查看上传记录，销售出库对应“商品销售”。',
    );
}
