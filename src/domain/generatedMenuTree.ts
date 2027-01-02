/**
 * 光谱云诊真实菜单、路由、弹窗与跨端权限真值树
 *
 * 数据基线来源（只读静态核验，可由 `npm run codekb:scan-web` 自动刷新）：
 * - PC 端：`cms/web/cms-clinic-web`
 *   - 一级导航：`apps/cms-clinic-web/src/layout/menu.tsx`（共 18 项）
 *   - 权限码定义：`apps/cms-clinic-web/src/constants/system.ts`（`MENU_CODE_MAP`）
 *   - 库存二级 Tab：`apps/cms-clinic-web/src/pages/index/stock.tsx`（共 8 项）
 *   - 管理二级边栏：`apps/cms-clinic-web/src/pages/index/personal-center.tsx`（共 15 项）
 * - 移动端 App：`cms/web/cms-clinic-rn`
 *   - 首页常用功能与快捷入口：`src/app/(tabs)/index.tsx`
 */

export type ClinicTerminal = 'pc' | 'rn_app';

export interface ExtractedMenuNode {
  label: string;
  aliases?: readonly string[];
  route: string;
  parentLabel?: string;
  /** 若该二级菜单在导航层级中仅归属于固定的一级菜单，列出允许的父级名称用于防串台校验 */
  exclusiveParents?: readonly string[];
  permissionCode?: string;
  terminals: readonly ClinicTerminal[];
  visibilityNote?: string;
  modals?: readonly string[];
  keyControls?: readonly string[];
}

/** PC 端真实 18 个一级导航菜单（按 `apps/cms-clinic-web/src/layout/menu.tsx` 顺序） */
export const PC_FIRST_LEVEL_MENUS: readonly ExtractedMenuNode[] = [
  {
    label: '工作台',
    route: '/workbench',
    terminals: ['pc'],
    visibilityNote: '连锁总部账号隐藏工作台并将统计置顶',
    keyControls: ['收费看板'],
  },
  {
    label: '挂号预约',
    route: '/register-appointment',
    permissionCode: 'MENU_REGISTER_APPOINTMENT',
    terminals: ['pc', 'rn_app'],
    keyControls: ['打印', '保存', '退号'],
  },
  {
    label: '问诊',
    route: '/outpatient',
    permissionCode: 'MENU_OUTPATIENT',
    terminals: ['pc', 'rn_app'],
    keyControls: [
      '接诊', '复诊', '问诊模式', '过敏史', 'AI助手',
      '成药处方', '输注处方', '输液处方', '中药处方', '外治处方', '诊疗项目',
      '处方模板', '检验', '费用预览', '议价',
    ],
  },
  {
    label: '收费',
    route: '/charge-bill',
    permissionCode: 'MENU_CHARGE_BILL',
    terminals: ['pc', 'rn_app'],
    keyControls: ['问诊收费', '零售收费', '挂单', '组合收费', '整单议价', '全部收费', '退费', '重新收费', '收费看板'],
  },
  {
    label: '药房',
    route: '/dispense-bill',
    permissionCode: 'MENU_DISPENSE_BILL',
    terminals: ['pc', 'rn_app'],
    modals: ['以下药品库存不足，扣减失败'],
    keyControls: ['发药', '发药记录', '退药', '重新发药', '追溯码', '打印'],
  },
  {
    label: '执行',
    route: '/execute-bill',
    permissionCode: 'MENU_EXECUTE_BILL',
    terminals: ['pc', 'rn_app'],
    keyControls: ['撤销执行'],
  },
  {
    label: '检验',
    route: '/inspection-bill',
    permissionCode: 'MENU_INSPECTION_BILL',
    terminals: ['pc'],
    keyControls: ['从光谱检验单导入', '查看结果', '打印报告'],
  },
  {
    label: '检查',
    route: '/examination-bill',
    permissionCode: 'MENU_EXAMINATION_BILL',
    terminals: ['pc'],
  },
  {
    label: '库存',
    aliases: ['库存管理'],
    route: '/stock',
    permissionCode: 'MENU_STOCK',
    terminals: ['pc', 'rn_app'],
  },
  {
    label: '采购',
    route: '/purchase-control',
    permissionCode: 'MENU_PURCHASE_MANAGEMENT',
    terminals: ['pc'],
  },
  {
    label: '患者',
    route: '/patients',
    permissionCode: 'MENU_PATIENT_MANAGEMENT',
    terminals: ['pc'],
  },
  {
    label: '微诊所',
    route: '/wechat-clinic',
    permissionCode: 'MENU_WE_CLINIC',
    terminals: ['pc'],
  },
  {
    label: '医保',
    route: '/medical-insurance',
    permissionCode: 'MENU_MEDICAL_INSURANCE',
    terminals: ['pc'],
    keyControls: ['进销存上传'],
  },
  {
    label: '营销',
    route: '/marketing',
    permissionCode: 'MENU_MARKETING',
    terminals: ['pc'],
    keyControls: ['会员设置', '积分规则', '卡项管理'],
  },
  {
    label: 'GSP',
    route: '/gsp',
    permissionCode: 'MENU_GSP',
    terminals: ['pc'],
  },
  {
    label: '码上放心',
    route: '/msfx',
    permissionCode: 'MENU_MSFX',
    terminals: ['pc', 'rn_app'],
  },
  {
    label: '统计',
    route: '/business-statistics',
    permissionCode: 'MENU_BUSINESS_STATISTICS',
    terminals: ['pc', 'rn_app'],
    keyControls: [
      '经营统计', '业绩统计', '库存统计', '营销统计', '提成报表',
      '经营概况', '收费明细', '利润统计', '收费概况', '收费日报', '财务报表', '门诊日志',
      '进销存统计', '拆零销售记录', '供应商统计', '收费统计',
    ],
  },
  {
    label: '管理',
    route: '/personal-center',
    permissionCode: 'MENU_PERSONAL_CENTER',
    terminals: ['pc'],
    visibilityNote: '子菜单按当前登录账号 menuCodeSet 权限动态过滤，无权限项不显示',
  },
] as const;

/** 【库存】模块 8 个二级页签（按 `apps/cms-clinic-web/src/pages/index/stock.tsx`） */
export const STOCK_SECOND_LEVEL_MENUS: readonly ExtractedMenuNode[] = [
  {
    label: '库存信息',
    route: '/stock/stock-control',
    parentLabel: '库存',
    exclusiveParents: ['库存', '库存管理'],
    terminals: ['pc', 'rn_app'],
    keyControls: ['库存详情', '批次信息', '变动记录', '可售库存', '解锁', '医保对码', '对码', '追溯码标识码', '条形码', '用药信息'],
  },
  {
    label: '采购入库',
    route: '/stock/purchase-receipt',
    parentLabel: '库存',
    exclusiveParents: ['库存', '库存管理', '采购'],
    permissionCode: 'MENU_PURCHASE_RECEIPT',
    terminals: ['pc', 'rn_app'],
    keyControls: ['新增采购入库', '手动入库', '拍单入库', 'Excel入库', '码上放心入库', '发货单导入', '采购退货', '退货', '已手动入库'],
  },
  {
    label: '盘点',
    route: '/stock/stock-taking',
    parentLabel: '库存',
    exclusiveParents: ['库存', '库存管理'],
    permissionCode: 'MENU_STOCK_TAKING',
    terminals: ['pc', 'rn_app'],
    modals: ['创建全量盘点'],
    keyControls: ['新增盘点', '临时盘点', '全量盘点'],
  },
  {
    label: '调拨',
    route: '/stock/stock-transfer',
    parentLabel: '库存',
    exclusiveParents: ['库存', '库存管理'],
    terminals: ['pc'],
  },
  {
    label: '领用',
    aliases: ['科室领用'],
    route: '/stock/stock-requisition',
    parentLabel: '库存',
    exclusiveParents: ['库存', '库存管理'],
    terminals: ['pc'],
    keyControls: ['新增领用'],
  },
  {
    label: '报损',
    route: '/stock/stock-loss',
    parentLabel: '库存',
    exclusiveParents: ['库存', '库存管理'],
    terminals: ['pc'],
  },
  {
    label: '追溯码',
    route: '/stock/trace-code',
    parentLabel: '库存',
    // 注：“追溯码”同时作为收费单、药房、批次信息中的通用按钮/列名出现，不做单一父级排他限制
    terminals: ['pc', 'rn_app'],
  },
  {
    label: '供应商',
    route: '/stock/stock-provider',
    parentLabel: '库存',
    exclusiveParents: ['库存', '库存管理', '采购'],
    terminals: ['pc'],
  },
] as const;

/** 【管理】模块 15 个二级设置菜单（按 `apps/cms-clinic-web/src/pages/index/personal-center.tsx`） */
export const ADMIN_SECOND_LEVEL_MENUS: readonly ExtractedMenuNode[] = [
  {
    label: '诊所设置',
    route: '/personal-center/clinic-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
    keyControls: ['码上放心设置', 'POCT设置', 'POCT设备绑定'],
  },
  {
    label: '科室设置',
    route: '/personal-center/department-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
  {
    label: '成员管理',
    route: '/personal-center/member-management',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
    keyControls: ['邀请成员', '+ 邀请成员'],
  },
  {
    label: '诊疗项目',
    route: '/personal-center/clinic-project',
    parentLabel: '管理',
    // 注：“诊疗项目”同时也是【问诊】开处方页签名称，不做单一父级排他限制
    terminals: ['pc'],
  },
  {
    label: '连锁管理',
    route: '/personal-center/chain-management',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
  {
    label: '预约设置',
    route: '/personal-center/reservation-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
  {
    label: '问诊设置',
    route: '/personal-center/outpatient-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
  {
    label: '收费设置',
    route: '/personal-center/charge-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
    keyControls: ['退费同时退药', '允许欠费'],
  },
  {
    label: '库存设置',
    route: '/personal-center/stock-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
    keyControls: ['预警周期', '出库设置', '开出设置'],
  },
  {
    label: '追溯码设置',
    route: '/personal-center/trace-code-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    permissionCode: 'MENU_TRACE_CODE_SETTING',
    terminals: ['pc'],
  },
  {
    label: '打印设置',
    route: '/personal-center/print-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    permissionCode: 'MENU_PRINT_SETTING',
    terminals: ['pc'],
    keyControls: ['多个处方打印一张'],
  },
  {
    label: '叫号设置',
    route: '/personal-center/call-setting',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
  {
    label: '数据权限',
    route: '/personal-center/data-permission',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
  {
    label: '操作日志',
    route: '/personal-center/opt-log',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
  {
    label: '产品服务',
    route: '/personal-center/product-service',
    parentLabel: '管理',
    exclusiveParents: ['管理'],
    terminals: ['pc'],
  },
] as const;

/** 【统计】模块 5 个二级页签（按 `apps/cms-clinic-web/src/pages/index/business-statistics.tsx`） */
export const STATISTICS_SECOND_LEVEL_MENUS: readonly ExtractedMenuNode[] = [
  {
    label: '经营统计',
    route: '/business-statistics/business-operational-statistics',
    parentLabel: '统计',
    exclusiveParents: ['统计'],
    permissionCode: 'MENU_BUSINESS_OPERATIONAL_STATISTICS',
    terminals: ['pc'],
    keyControls: ['经营概况', '收费明细', '利润统计', '收费概况', '收费日报', '财务报表', '门诊日志'],
  },
  {
    label: '业绩统计',
    route: '/business-statistics/achievement-statistics',
    parentLabel: '统计',
    exclusiveParents: ['统计'],
    permissionCode: 'MENU_ACHIEVEMENT_STATISTICS',
    terminals: ['pc'],
  },
  {
    label: '库存统计',
    route: '/business-statistics/stock-statistics',
    parentLabel: '统计',
    exclusiveParents: ['统计'],
    permissionCode: 'MENU_STOCK_STATISTICS',
    terminals: ['pc'],
    keyControls: ['进销存统计', '拆零销售记录', '供应商统计'],
  },
  {
    label: '营销统计',
    route: '/business-statistics/marketing-statistics',
    parentLabel: '统计',
    exclusiveParents: ['统计'],
    permissionCode: 'MENU_MARKETING_STATISTICS',
    terminals: ['pc'],
  },
  {
    label: '提成报表',
    route: '/business-statistics/commission-statistics',
    parentLabel: '统计',
    exclusiveParents: ['统计'],
    permissionCode: 'MENU_COMMISSION_STATISTICS',
    terminals: ['pc'],
  },
] as const;

/** 移动端 App 首页（`cms-clinic-rn/src/app/(tabs)/index.tsx`）快捷入口与独立能力名 */
export const MOBILE_RN_QUICK_ENTRIES: readonly string[] = [
  '一键接诊',
  '快速收费',
  '手动入库',
  '临时盘点',
  '拍单入库',
] as const;

export const ALL_EXTRACTED_MENU_NODES: readonly ExtractedMenuNode[] = [
  ...PC_FIRST_LEVEL_MENUS,
  ...STOCK_SECOND_LEVEL_MENUS,
  ...ADMIN_SECOND_LEVEL_MENUS,
  ...STATISTICS_SECOND_LEVEL_MENUS,
];

/**
 * 汇总所有已核实的纯导航菜单、设置页签与无风险通用基础控件白名单（供 `answerCheck.ts` 复用）。
 * 注意：`解锁`、`可售库存`、`重新发药`、`撤销执行`、`整单议价`、`退货` 等依赖单据状态的条件动作按钮
 * 严禁放入此无条件白名单，必须由命中的 `sources` 原文或专属 `rules` 授权放行（如 R02 保护 `【解锁】`）。
 */
export const VERIFIED_CLINIC_UI_TERMS: ReadonlySet<string> = (() => {
  const set = new Set<string>([
    '光谱云诊', '工作台', '挂号预约', '问诊', '收费', '药房', '执行', '检验', '检查', '库存', '采购', '患者',
    '微诊所', '医保', '营销', 'GSP', '码上放心', '统计', '管理', '诊所设置', '预约设置', '问诊设置',
    '诊疗项目', '打印设置', '收费设置', '数据权限', '成员管理', '库存信息', '采购入库', '盘点',
    '临时盘点', '全量盘点', '报损', '科室领用', '调拨', '领用', '新增领用', '供应商',
    '科室设置', '连锁管理', '库存设置', '追溯码设置', '叫号设置', '操作日志', '产品服务',
    '接诊', '复诊', 'AI助手', '成药处方', '输注处方', '输液处方',
    '中药处方', '外治处方', '处方模板', '问诊收费', '零售收费', '挂单', '组合收费', '退费', '重新收费',
    '收费看板', '发药记录', '退药', '经营统计', '库存统计', '营销统计', '提成报表',
    '经营概况', '收费明细', '收费概况', '收费日报', '财务报表', '门诊日志', '业绩统计', '利润统计',
    '进销存统计', '拆零销售记录', '供应商统计', '收费统计',
    '会员设置', '积分规则', '卡项管理', '批次信息', '变动记录', '库存详情', '手动入库', '拍单入库',
    'Excel入库', '码上放心入库', '发货单导入', '导入选中订单', '采购退货', '医保对码', '同时发药', '退费同时退药',
    '允许欠费', '追溯码', '条形码', '追溯码标识码', '检查检验单', '保存', '确定', '取消', '修改',
    '编辑', '查看', '打印', '设置', '搜索', '新增', '新增采购入库', '绑定', '同步', '导出',
    '操作指引', '验证码登录', '密码登录', '预警周期', '多个处方打印一张',
    '在库', '已出库', '去绑定', '省内异地刷卡退费', '执行详情', '医保（统筹）', '医保（个账）',
    '药品', '物资', '商品', '加工', '代加工',
    '码上放心设置', 'POCT设置', 'POCT设备绑定', '销售发药', '出库设置', 'Excel导入', '药师帮订单导入',
    ...MOBILE_RN_QUICK_ENTRIES,
  ]);
  for (const node of ALL_EXTRACTED_MENU_NODES) {
    set.add(node.label);
    for (const alias of node.aliases ?? []) set.add(alias);
  }
  return set;
})();

const FIRST_LEVEL_LABEL_SET: ReadonlySet<string> = (() => {
  const s = new Set<string>();
  for (const node of PC_FIRST_LEVEL_MENUS) {
    s.add(node.label);
    for (const alias of node.aliases ?? []) s.add(alias);
  }
  return s;
})();

const EXCLUSIVE_CHILD_TO_PARENTS: ReadonlyMap<string, { canonicalParent: string; allowed: ReadonlySet<string> }> = (() => {
  const map = new Map<string, { canonicalParent: string; allowed: ReadonlySet<string> }>();
  for (const node of [...STOCK_SECOND_LEVEL_MENUS, ...ADMIN_SECOND_LEVEL_MENUS, ...STATISTICS_SECOND_LEVEL_MENUS]) {
    if (!node.exclusiveParents?.length || !node.parentLabel) continue;
    const entry = {
      canonicalParent: node.parentLabel,
      allowed: new Set(node.exclusiveParents),
    };
    map.set(node.label, entry);
    for (const alias of node.aliases ?? []) map.set(alias, entry);
  }
  return map;
})();

function stripUiNounSuffix(step: string): string {
  const stripped = step.trim().replace(/(?:按钮|页面|菜单|选项|模块|入口|功能|界面|设置项|开关|区域|列表|窗口|弹窗|页签|栏)$/u, '');
  return stripped.length >= 2 ? stripped : step.trim();
}

/**
 * 基于真实前端路由树校验回复中的连续父子菜单链（如 `【药房】→【采购入库】`、`【收费-收费设置】`、`打开【问诊】下的【打印设置】`）：
 * - 仅针对肯定语境下的直接父子导航关系（遇到跨句标点或“再回/再到/然后去”等顺序跳转词不视为父子层级）；
 * - 若父节点为真实一级菜单、子节点为排他性二级菜单且不属于该父节点，立即返回精确纠偏提示。
 */
export function validateMenuPathInAnswer(affirmativeText: string): string | undefined {
  if (!affirmativeText) return undefined;

  const checkPair = (rawParent: string, rawChild: string): string | undefined => {
    const parent = stripUiNounSuffix(rawParent);
    const child = stripUiNounSuffix(rawChild);
    if (!parent || !child || parent === child) return undefined;
    if (!FIRST_LEVEL_LABEL_SET.has(parent)) return undefined;
    const rule = EXCLUSIVE_CHILD_TO_PARENTS.get(child);
    if (!rule) return undefined;
    if (!rule.allowed.has(parent)) {
      return `${child}位于【${rule.canonicalParent}】模块下，不能从【${parent}】进入`;
    }
    return undefined;
  };

  // 1. 同一括号内的路径链，例如：【药房 → 采购入库】、【收费-收费设置】
  for (const [, inside] of affirmativeText.matchAll(/[【「]([^】」]+)[】」]/g)) {
    const parts = inside.split(/\s*(?:→|>|-|\/|—)\s*/).filter(Boolean);
    for (let i = 0; i + 1 < parts.length; i += 1) {
      const err = checkPair(parts[i], parts[i + 1]);
      if (err) return err;
    }
  }

  // 2. 相邻括号间的直接父子连接，例如：【药房】→【库存信息】、【问诊】下的【打印设置】
  // 排除任何含句读或“再/回/然后/接着”的跨步跳转（如“先在【药房】退药，再到【库存】”）
  const directChainRe =
    /[【「]([^】」]{1,16})[】」](?:菜单|模块|页面)?(?:\s*(?:→|>|-|—)\s*|(?:的|下的|里的|中的|内|左侧|上方|顶部|点击|打开|进入|选择|找到){1,3})[【「]([^】」]{1,16})[】」]/g;
  for (const match of affirmativeText.matchAll(directChainRe)) {
    const err = checkPair(match[1], match[2]);
    if (err) return err;
  }

  return undefined;
}
