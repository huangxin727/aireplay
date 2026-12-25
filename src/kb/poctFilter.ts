/**
 * 光谱云诊（HIS SaaS）vs POCT 检验设备/耗材商城（光谱小屋）领域边界过滤器：
 * - 彻底拦截 POCT 硬件、检测试剂盒/试条、6840 器械资质、血球仪/慢病仪/小方盒、
 *   蓝牙热敏机返修/打印纸采购、耗材物流退货等非光谱云诊 SaaS 问题；
 * - 保护真实的光谱云诊软件内配置问题（如「管理→诊所设置→POCT设备绑定」、电脑端处方/小票打印、
 *   药品进销存、医保对码、码上放心等）。
 */

const CLOUD_CLINIC_POCT_BINDING_RE =
  /(?:管理.{0,6}诊所设置|诊所设置.{0,8}poct|poct.{0,8}设备绑定|poct.{0,8}(?:怎么|如何)(?:连接|绑定).{0,6}(?:系统|云诊)|问诊.{0,8}关联.{0,6}poct)/i;

const POCT_STRONG_OFF_DOMAIN_RE =
  /光谱小屋|小方盒|免疫荧光|荧光免疫|五分类|三分类|血球仪|慢病仪|干式生化|6840|试剂盒|检测试条|试条|试纸|检测卡|计数板|加样管|孵育|漏液|机舱|校正码|校准码|质控液|稀释液|溶血剂|甲乙流|甲流乙流|糖化血红蛋白|维生素d|维d检测|幽门螺杆菌|风湿四项|血脂四项|心肌标志物|降钙素原|crp检测|saa检测|佳博.*蓝牙|m23|热敏.*返修|蓝牙热敏机|快递面单|上门取件|塑封完好|耗材退货|耗材退款|未拆封视频|经营范围.*下单|资质不符.*耗材|无法购买耗材|购买血糖耗材|检验科.*退货|设备返修|小程序蓝牙打印机|打印纸购买渠道|热敏纸规格/i;

const CLOUD_CLINIC_CORE_RE =
  /码上放心|马上放心|医保对码|医保结算|追溯码|药师帮|采购入库|手动入库|拍单入库|全量盘点|临时盘点|报损出库|退费退药|重新收费|收费挂单|处方笺|处方模板|开处方|接诊记录|复诊|挂号预约|门诊日志|卫健对接|光谱云诊/;

export function isPoctOrOffDomain(text: string, moduleName?: string): boolean {
  const normalized = (text ?? '').normalize('NFKC').trim();
  if (!normalized && !moduleName) return false;

  // 1. 明确属于光谱云诊软件内的 POCT 绑定设置，必须放行
  if (CLOUD_CLINIC_POCT_BINDING_RE.test(normalized)) {
    return false;
  }

  // 2. 强命中 POCT 设备/耗材/商城/返修/检验项目特征词 -> 拦截
  if (POCT_STRONG_OFF_DOMAIN_RE.test(normalized)) {
    return true;
  }

  // 3. 模块名明确为检验POCT，且未命中云诊核心 SaaS 业务 -> 拦截
  if (moduleName === '检验POCT' && !CLOUD_CLINIC_CORE_RE.test(normalized)) {
    return true;
  }

  // 4. 文本含 POCT 关键字但非云诊绑定配置、也无核心云诊 SaaS 语境 -> 拦截
  if (/\bpoct\b/i.test(normalized) && !CLOUD_CLINIC_CORE_RE.test(normalized)) {
    return true;
  }

  return false;
}
