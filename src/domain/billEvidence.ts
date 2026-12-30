/** 当前选中单据的可见字段，不保留患者、商品名、金额或单号。未见标记不等于未退费。 */
const payments = ['草稿','待收','已收','部分收费','欠费','已退费','退费中','未知'] as const;
const kinds = ['药品','项目','未知'] as const;
const refunds = ['已退费','未见标记','未退费','未知'] as const;
const dispensing = ['已发药','已退药','未发药','未知'] as const;
export interface BillEvidence {
  payment: typeof payments[number];
  rows: { kind: typeof kinds[number]; refund: typeof refunds[number]; medicine: typeof dispensing[number] }[];
  paidListVisible: boolean;
  empty: boolean;
}
function oneOf<T extends string>(values: readonly T[], value: unknown): T {
  return values.find(x=>x===value) ?? values[values.length-1];
}
function record(value: unknown): value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function parseBill(value: unknown): BillEvidence | undefined {
  if (!record(value) || (value.rows !== undefined && !Array.isArray(value.rows))) return;
  const rows: BillEvidence['rows'] = [];
  if (Array.isArray(value.rows)) {
    if (value.rows.length > 24) return;
    for (const row of value.rows) {
      if (!record(row)) return;
      rows.push({kind:oneOf(kinds,row.kind),refund:oneOf(refunds,row.refund),medicine:oneOf(dispensing,row.medicine)});
    }
  }
  const payment = value.payment === '已收费' ? '已收' : value.payment === '待收费' ? '待收' : value.payment;
  return { payment:oneOf(payments,payment), rows, empty:value.empty===true, paidListVisible:value.paidListVisible===true };
}

/** 两次读图属于同一组图片。只比较明确的状态，不把不同长度的行按下标拼接。 */
export function conflictingBills(a?: BillEvidence, b?: BillEvidence): boolean {
  if (!a || !b) return false;
  const differs = (x: string, y: string) => x !== '未知' && y !== '未知' && x !== y;
  if (differs(a.payment, b.payment) || (a.empty && b.rows.length) || (b.empty && a.rows.length)) return true;
  return a.rows.length === b.rows.length && a.rows.some((row, index) => {
    const other = b.rows[index];
    return differs(row.kind, other.kind) || differs(row.medicine, other.medicine) ||
      (row.refund !== '未见标记' && other.refund !== '未见标记' && differs(row.refund, other.refund));
  });
}

export type RefundView = 'openPaidList' | 'mixed' | 'noReturn' | 'conflict' | 'hold';
export function refundView(bill: BillEvidence): RefundView | undefined {
  const {payment,rows,empty,paidListVisible}=bill;
  if (empty && rows.length) return 'conflict';
  if (payment==='草稿' && empty && paidListVisible) return 'openPaidList';
  const returned = rows.some(row=>row.refund==='已退费');
  if (!returned) return;
  if (payment==='已退费' && rows.some(r=>r.refund==='未退费')) return 'conflict';
  if (payment!=='已收' || !rows.some(r=>r.kind==='项目' && r.refund==='已退费')) return 'hold';
  const other = rows.filter(row=>row.refund!=='已退费');
  if (!other.length || other.some(row=>row.kind!=='药品'||row.refund==='未知')) return 'hold';
  return other.every(row=>row.medicine==='已退药'||row.medicine==='未发药') ? 'noReturn' : 'mixed';
}

// 兼容只返回 state 的旧视觉结果。分离有明确行号/行标签的明细，绝不从名称猜测药品类别。
export function splitBillText(value: string) {
  const bill:string[]=[], items:string[]=[];
  for (const part of value.split(/[；;，,。\n]/)) {
    const row = part.trim();
    if (/^(?:项目|药品|诊疗项目|药)(?:行|[一二三四五六七八九十\d]+)|^第[一二三四五六七八九十\d]+行/.test(row)) items.push(row);
    else bill.push(row);
  }
  return {header:bill.join('；'),items};
}
