import type { VisionAnalysis } from './vision.js';
import { isVagueUserQuery } from '../kb/synonyms.js';

export const requestDetail = '麻烦说一下您想完成的操作和提示文字，或者发一张清晰的完整页面/报错截图，我马上帮您看~';

export function buildImageOnlyClarification(knownPage: string): string {
  if (knownPage) {
    return `收到您发的【${knownPage}】页面截图啦~ 请问这一步您这边遇到什么问题了呢？`;
  }
  return '收到您发的图片啦~ 方便简单说一下您这边遇到什么问题吗，我马上帮您看~';
}

export function buildContextualScreenshotFallback(knownPage: string, text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim().replace(/[？?。！!]+$/, '');
  if (knownPage && clean && clean.length <= 24) {
    return `看到您发的【${knownPage}】画面啦~ 您问的「${clean}」，方便具体说一下是想怎么调整，或者希望最后呈现成什么效果吗？`;
  }
  if (knownPage) {
    return `看到您在【${knownPage}】页面啦，方便具体说一下这一步想实现什么效果，或者遇到了什么提示吗？`;
  }
  if (!clean) {
    return buildImageOnlyClarification('');
  }
  return requestDetail;
}

const SPECIFIC_QUESTION_PREDICATE_RE =
  /为什么|为啥|怎么回事|怎么|怎样|如何|在哪|哪里|能不能|可不可以|(?:能|可以|支持|会|要|需要)[^，。！？\n]{1,18}[吗嘛么]|是否|是不是|不能|不可以|无法|没法|调不出|搜不到|搜索不到|找不到|查不到|选不了|选不到|点不了|点不动|勾选不了|不显示|没显示|打不出|打印不出|登不上|进不去|不一样|不一致|对不上|(?:为|是|变成)0|为零|没了|没有了|冲突|失败|锁定|禁售/;

const SPECIFIC_DOMAIN_CONCEPT_RE =
  /处方|开方|药品|药房|发药|退药|收费|退费|结账|挂单|欠费|议价|进价|售价|库存|可售|入库|出库|盘点|报损|建档|拆零|最小包装|批次|效期|有效期|追溯码|条形码|标识码|码上放心|药师帮|医保|对码|打印|小票|化验单|检验|平板|ipad|鸿蒙|手机|电脑|客户端|网页|小程序|账号|管理员|成员|登录|密码|权限|模板|扫码/i;

/**
 * 判断客户文字是否已经明确提出了具体的系统业务问题或故障现象（而非仅发菜单名、纯指代词或空泛催问）。
 * 当客户问题已明确时，即使附带的截图没有红色报错弹窗（issueType 为 need_more_info/unknown），
 * 也应直接携带截图可见上下文进入流程匹配与知识库检索，避免无意义的前置反问。
 */
export function hasSpecificOperationalQuestion(text: string): boolean {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length < 6 || isVagueUserQuery(clean)) return false;
  const compact = clean.replace(/[\s，,。！!？?~～]/g, '');
  if (/^(?:请问|老师|您好|你好)*(?:这个|这里|这些|这两个|这块|这儿|这边|就是这种的?|就是这个|看下|帮忙看下|麻烦看下)/.test(compact) && compact.length <= 14 && !SPECIFIC_DOMAIN_CONCEPT_RE.test(compact)) {
    return false;
  }
  return (
    SPECIFIC_DOMAIN_CONCEPT_RE.test(clean) &&
    (SPECIFIC_QUESTION_PREDICATE_RE.test(clean) || /[？?]/.test(clean) && clean.length >= 10)
  );
}

export function interpretScreenshot(text: string, vision: VisionAnalysis, count: number): {
  question?: string;
  routingText: string;
  conflict?: boolean;
  unclear?: boolean;
  needsIntentClarify?: boolean;
} {
  const {page,terminal,issueType,errorText,focus,popupErrorText,pageTitle} = vision;
  const effectiveError = (popupErrorText || errorText || '').trim();
  const unclear = () => ({question:requestDetail, routingText:text, unclear:true});
  const knownPage = page && page!=='未知' ? page : '';
  const effectivePage = knownPage || (pageTitle && pageTitle !== '未知' ? pageTitle.trim() : '');
  const hasSubstantiveSummary = Boolean(
    vision.summary &&
      vision.summary.trim().length >= 8 &&
      !/^(?:不确定|无法确认|图片|截图)?(?:模糊|看不清|无法识别|不清晰|未知|无有效信息|不确定)/.test(
        vision.summary.trim(),
      ),
  );
  const mobile = /手机|安卓|iphone|移动端/i.test(text);
  const desktop = /电脑|PC端|Windows/i.test(text);
  const gsp = page==='GSP验收记录' || /验收记录|gsp/i.test(text);
  const differentTerminal = !gsp && ((terminal==='手机' && desktop && !mobile) ||
    (terminal==='电脑' && mobile && !desktop));
  const differentTask =
    (page==='采购入库' && /出库|零售收费|退费|退药/.test(text) && !/入库|采购/.test(text)) ||
    ((page==='零售收费'||page==='收费单') && /采购入库/.test(text) && !/收费|退费/.test(text));
  // 手机系统蓝牙配对页 → App/小程序“找不到设备”/打印机连接页属于同一排障链路的辅助截图，
  // 即使视觉模型将其误标为 conflict: true，也绝不误判冲突吐 0-token 死模板。
  const deviceLinkContext =
    /蓝牙|打印机|小票机|标签机|找不到设备|搜索不到设备|连不上设备|连接设备|设备连接|打印设备|已匹配|配对/.test(
      [text, effectivePage, effectiveError, vision.state, vision.summary, vision.reason].filter(Boolean).join(' '),
    );
  const effectiveVisionConflict = Boolean(vision.conflict) && !deviceLinkContext;
  // R07 冲突时不认定已发药，也不从空表推断漏采。先确认同笔原单。
  if (effectiveVisionConflict && count===1 && !differentTask && !differentTerminal && !effectiveError &&
      vision.stepTransition!=='unrelated' && /销售历史追溯码/.test(vision.pageTitle??'') &&
      /扫码|采集|补扫/.test(text) && !/退费|退药|医保|支付|投诉/.test(text))
    return {conflict:true,question:'先别点扫码。历史列表为空不能证明漏采，请核对原单的药品和已采记录。对应这一行是已发药还是待发药？已发药的先保留原单和原盒码，不要直接补扫。',routingText:text};
  if (effectiveVisionConflict || differentTask || differentTerminal) {
    return {conflict:true,question:'看截图和描述好像不太对应同一个操作，麻烦确认一下您现在要处理的是哪个页面、哪个终端上的问题呀？',routingText:text};
  }
  const trimmedText = text.trim();
  const pointingOnly = /^(这个|这里|这|咋回事|怎么回事|怎么办)[呢呀啊?？!！]*$/.test(trimmedText);
  // 视觉已识别出明确报错（errorText / popupErrorText）时，不再触发空泛索图或纯图反问，直接透传线索给主流程排障
  if ((issueType==='unknown' || issueType==='need_more_info') && !effectiveError) {
    if (!trimmedText) {
      return {
        question: buildImageOnlyClarification(effectivePage),
        routingText: effectivePage,
        unclear: !hasSubstantiveSummary && !effectivePage,
        needsIntentClarify: Boolean(effectivePage || hasSubstantiveSummary),
      };
    }
    if (effectivePage) {
      return {
        question: buildContextualScreenshotFallback(effectivePage, text),
        routingText: [text, effectivePage].filter(Boolean).join(' '),
        unclear: true,
        needsIntentClarify: true,
      };
    }
    return {
      ...unclear(),
      needsIntentClarify: Boolean(
        hasSubstantiveSummary || !pointingOnly,
      ),
    };
  }
  if (count>1 && !vision.difference && !trimmedText && !effectiveError) {
    return {
      question: buildImageOnlyClarification(effectivePage),
      routingText: effectivePage,
      unclear: !hasSubstantiveSummary && !effectivePage,
      needsIntentClarify: Boolean(effectivePage || hasSubstantiveSummary),
    };
  }
  const deicticShort =
    !effectiveError &&
    trimmedText.length > 0 &&
    trimmedText.length <= 16 &&
    /^(?:请问|老师|您好|你好)?(?:这个|这里|这些|这两个|这几个|上面这个|下面这个|这块|这一块|这儿|这边)/.test(
      trimmedText,
    ) &&
    !/(?:有效期|生产日期|进价|批号|追溯码|条形码|码上放心|药师帮|医保|盘点|报损|挂单|退费|退药|纸张|医嘱|删除|作废|审核|反审核|新建|建档|安装|登录|密码)/.test(
      trimmedText,
    );
  const vague =
    !trimmedText ||
    isVagueUserQuery(text) ||
    deicticShort ||
    pointingOnly;
  if (vague && !effectiveError) {
    if (!trimmedText) {
      return {
        question: buildImageOnlyClarification(effectivePage),
        routingText: effectivePage,
        needsIntentClarify: Boolean(effectivePage || hasSubstantiveSummary),
      };
    }
    return {
      question: buildContextualScreenshotFallback(effectivePage, text),
      routingText: [text, effectivePage].filter(Boolean).join(' '),
      needsIntentClarify: Boolean(effectivePage || trimmedText || hasSubstantiveSummary),
    };
  }
  if (!effectivePage && !effectiveError && !vision.summary) {
    return !trimmedText
      ? { question: buildImageOnlyClarification(''), routingText: '', unclear: true, needsIntentClarify: false }
      : unclear();
  }
  // 规则只接收受限页面、当前终端和可识别的界面词。摘要和模型推理不能作为操作事实。
  const terms: string[] = ([effectiveError, focus ?? '', vision.formAnomaly ?? ''].join(' ')).match(/追溯码|条形码|不合规|不存在|有效期|生产日期|进价|发货单|找不到设备|找不到|纸张|医嘱|调配人员|审核人员|验收记录|不显示|没有|修改|灰色|已审核|未审核|草稿|盘点|报损|退费|退药|挂单|处方|小票|打印|驱动|蓝牙|配对|定位|模板|权限|登录|密码|对码|编码|发药|入库|出库|建档|规格|厂家|库存不足|感叹号|锁定|禁售/g) ?? [];
  // 库存信息是医保对码弹窗的上级页面。仅在报错含规格或厂家线索时补充检索词。
  if (knownPage==='库存信息' && /不合规/.test(effectiveError) && /规格|生产厂家/.test(effectiveError)
      && /医保/.test(vision.module)) terms.push('医保对码');
  const device = !gsp && (terminal==='手机'||terminal==='电脑') ? terminal : '';
  return {question:undefined,routingText:[text,effectivePage,...new Set(terms),device].filter(Boolean).join(' ')};
}

export function screenshotData(v: VisionAnalysis, prev?: { page?: string; state?: string; errorText?: string; visibleActions?: string[] }) {
  return JSON.stringify({
    模块: v.module,
    页面: v.page,
    ...(v.pageTitle ? { 页面标题: v.pageTitle } : {}),
    终端: v.terminal,
    状态: v.state,
    ...(v.bill ? {当前收费单:v.bill} : {}),
    标注: v.focus,
    可见按钮: v.visibleActions,
    ...(v.disabledOrMissingControls?.length ? { 灰显或缺失控件: v.disabledOrMissingControls } : {}),
    ...(v.formAnomaly ? { 表单异常: v.formAnomaly } : {}),
    步骤变化: v.stepTransition,
    报错: v.popupErrorText || v.errorText,
    图间差异: v.difference,
    现象: v.summary,
    ...(prev
      ? {
          上轮截图参考: {
            页面: prev.page,
            状态: prev.state,
            可见按钮: prev.visibleActions,
            报错: prev.errorText,
          },
        }
      : {}),
  });
}
