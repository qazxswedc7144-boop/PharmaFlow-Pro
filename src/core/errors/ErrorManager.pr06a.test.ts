import { describe, expect, it } from 'vitest';
import { ErrorManager } from './ErrorManager';
import { ErrorCode } from './errorCodes';

describe('PR-06A business error normalization', () => {
  it('translates a wrapped price override code without leaking the raw token', () => {
    const result = ErrorManager.normalizeError(
      new Error('فشل التحقق من قواعد العمل للعملية [ترحيل فاتورة مبيعات (آلي)]: PRICE_OVERRIDE_FORBIDDEN')
    );
    expect(result.code).toBe(ErrorCode.ERR_PERMISSION_DENIED);
    expect(result.arabicMessage).toBe('ليس لديك صلاحية تعديل سعر البيع يدوياً.');
    expect(result.arabicMessage).not.toContain('PRICE_OVERRIDE_FORBIDDEN');
  });

  it('matches business codes case-insensitively inside string errors', () => {
    const result = ErrorManager.normalizeError('sales policy unavailable offline: sales_policy_unavailable_offline');
    expect(result.arabicMessage).toBe('سياسة المبيعات غير متاحة أثناء العمل دون اتصال.');
  });

  it('keeps the four accounting-period failures distinct', () => {
    const cases = [
      ['ACCOUNTING_PERIOD_LOCKED', 'الفترة المحاسبية مغلقة ولا يمكن التعديل أو الترحيل فيها.'],
      ['ACCOUNTING_PERIOD_NOT_CONFIGURED', 'لا توجد فترة محاسبية مهيأة لهذا التاريخ.'],
      ['ACCOUNTING_PERIOD_AMBIGUOUS', 'يوجد تداخل بين أكثر من فترة محاسبية لهذا التاريخ.'],
      ['ACCOUNTING_PERIOD_DATE_INVALID', 'تاريخ الفترة المحاسبية غير صالح.']
    ] as const;
    const normalized = cases.map(([code]) => ErrorManager.normalizeError(new Error(code)));
    expect(normalized.map(error => error.arabicMessage)).toEqual(cases.map(([, message]) => message));
    expect(new Set(normalized.map(error => error.arabicMessage)).size).toBe(4);
  });

  it.each([
    'P2002: Unique constraint failed',
    'SELECT * FROM users',
    'TypeError: Cannot read properties of undefined',
    'DexieError: IndexedDB transaction failed',
    'Error: failed\n    at postInvoice (src/server.ts:12:4)',
    '{"error":"INTERNAL","stack":"secret"}',
    'TRUSTED_TENANT_CONTEXT_REQUIRED',
    'CROSS_TENANT_BRANCH_ACCESS'
  ])('does not expose technical or security detail: %s', (raw) => {
    const result = ErrorManager.normalizeError(raw);
    expect(result.code).toBe(ErrorCode.ERR_UNKNOWN);
    expect(result.arabicMessage).toBe('حدث خطأ غير متوقع، يرجى المحاولة مرة أخرى.');
    expect(result.message).toContain(raw);
  });

  it('translates the permission phrase and common stock/document codes', () => {
    expect(ErrorManager.normalizeError('غير مصرح لك بـ تعديل السعر').arabicMessage)
      .toBe('ليس لديك الصلاحية الكافية لتنفيذ هذه العملية.');
    expect(ErrorManager.normalizeError(new Error('ERR_INSUFFICIENT_STOCK')).arabicMessage)
      .toBe('الكمية المطلوبة غير متوفرة في المخزون.');
    expect(ErrorManager.normalizeError('DUPLICATE_INVOICE_NUMBER').arabicMessage)
      .toBe('رقم الفاتورة مستخدم من قبل.');
  });
});
