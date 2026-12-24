export type PurchasePaymentMethod = 'Cash' | 'Credit';
const CASH_PAYMENT_VALUES = new Set(['cash', 'paid', 'settled', 'fully_paid', 'fully paid', 'نقد', 'نقدي', 'مدفوع', 'مدفوعة']);
const CREDIT_PAYMENT_VALUES = new Set(['credit', 'unpaid', 'pending', 'partially_paid', 'partially paid', 'آجل', 'اجل', 'غير مدفوع', 'غير مدفوعة']);

/** Resolve persisted payment fields before generic document status values such as POSTED. */
export function resolvePurchasePaymentMethod(invoice: unknown): PurchasePaymentMethod {
  if (!invoice || typeof invoice !== 'object') return 'Credit';
  const record = invoice as Record<string, unknown>;
  const candidates = [record.paymentStatus, record.payment_status, record.financialStatus, record.financial_status, record.status];
  for (const candidate of candidates) {
    const value = String(candidate ?? '').trim().toLocaleLowerCase();
    if (!value) continue;
    if (CASH_PAYMENT_VALUES.has(value)) return 'Cash';
    if (CREDIT_PAYMENT_VALUES.has(value)) return 'Credit';
  }
  return 'Credit';
}
