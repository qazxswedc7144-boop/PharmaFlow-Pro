import { describe, expect, it, vi } from 'vitest';
vi.mock('@/services/system/diagnosticLogger', () => ({ writeDiagnosticLog: vi.fn().mockResolvedValue(undefined) }));
import { ErrorManager } from './ErrorManager';
import { BUSINESS_ERROR_ARABIC_MESSAGES, ErrorCode } from './errorCodes';
import { writeDiagnosticLog } from '@/services/system/diagnosticLogger';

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
    'TRUSTED_BRANCH_CONTEXT_REQUIRED',
    'CROSS_TENANT_BRANCH_ACCESS'
  ])('does not expose technical or security detail: %s', (raw) => {
    const result = ErrorManager.normalizeError(raw);
    expect(result.code).toBe(ErrorCode.ERR_UNKNOWN);
    expect(result.arabicMessage).toBe('حدث خطأ غير متوقع، يرجى المحاولة مرة أخرى.');
    expect(result.message).toContain(raw);
  });

  it('has explicit Arabic translations for every required business and authorization code', () => {
    const requiredCodes = [
      'PRICE_OVERRIDE_FORBIDDEN', 'DISCOUNT_LIMIT_EXCEEDED', 'DISCOUNT_ONLY_ALLOWED_ON_SALE',
      'SALES_POLICY_UNAVAILABLE', 'SALES_POLICY_UNAVAILABLE_OFFLINE', 'SALES_POLICY_FETCH_FAILED',
      'SALES_POLICY_RESPONSE_INVALID', 'INVALID_SALES_POLICY', 'SALES_PRICE_POLICY_MISMATCH',
      'LOCAL_PRODUCT_PRICE_UNAVAILABLE', 'LOCAL_PRODUCT_REFERENCE_UNAVAILABLE', 'INVALID_SALE_LINE_PRICE',
      'INVALID_SERVER_PRODUCT_PRICE', 'INVALID_SALE_QUANTITY', 'SALE_ITEMS_REQUIRED',
      'AUTHORIZATION_DENIED', 'PERMISSION_DENIED', 'UNAUTHENTICATED', 'BRANCH_INACTIVE_OR_FORBIDDEN',
      'BRANCH_MEMBERSHIP_REQUIRED', 'PAYMENT_REQUIRED', 'INSUFFICIENT_STOCK', 'ERR_INSUFFICIENT_STOCK',
      'EXPIRED_BATCH_REJECTED', 'BATCH_NOT_FOUND', 'PRODUCT_NOT_FOUND', 'PRODUCT_NOT_FOUND_OR_INACTIVE',
      'CUSTOMER_NOT_FOUND', 'SUPPLIER_NOT_FOUND', 'DUPLICATE_INVOICE_ID', 'DUPLICATE_INVOICE_NUMBER',
      'INVOICE_EXISTS', 'INVALID_PURCHASE_COST', 'SALES_RETURN_EXCEEDS_ORIGINAL_FIFO_QUANTITY',
      'ORIGINAL_SALE_NOT_FOUND', 'ORIGINAL_SALE_NOT_ELIGIBLE', 'FIFO_RETURN_COST_UNAVAILABLE',
      'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_PAYLOAD_MISMATCH', 'ACCOUNTING_PERIOD_LOCKED',
      'ACCOUNTING_PERIOD_NOT_CONFIGURED', 'ACCOUNTING_PERIOD_AMBIGUOUS', 'ACCOUNTING_PERIOD_DATE_INVALID'
    ];
    expect(Object.keys(BUSINESS_ERROR_ARABIC_MESSAGES)).toEqual(expect.arrayContaining(requiredCodes));
    requiredCodes.forEach(code => expect(BUSINESS_ERROR_ARABIC_MESSAGES[code]).toMatch(/[\u0600-\u06FF]/));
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

describe('PR-08 ErrorManager diagnostics hardening', () => {
  it('maps invoice validation failures without exposing internal details', () => {
    const result = ErrorManager.normalizeError(new Error('INVOICE_VALIDATION_FAILED: quantity invalid; secret-value'));
    expect(result.arabicMessage).toBe('بيانات الفاتورة غير مكتملة أو غير متطابقة، يرجى مراجعة الأصناف والإجمالي.');
    expect(result.arabicMessage).not.toContain('quantity');
    expect(result.arabicMessage).not.toContain('secret-value');
    expect(BUSINESS_ERROR_ARABIC_MESSAGES).not.toHaveProperty('TRUSTED_TENANT_CONTEXT_REQUIRED');
    expect(BUSINESS_ERROR_ARABIC_MESSAGES).not.toHaveProperty('TRUSTED_BRANCH_CONTEXT_REQUIRED');
  });
  it('writes a best-effort diagnostic with minimal context from handleError', () => {
    vi.mocked(writeDiagnosticLog).mockClear();
    const error = new Error('save failed');
    const result = ErrorManager.handleError(error, { module: 'SALES', action: 'SAVE_SALE', showToast: false });
    expect(writeDiagnosticLog).toHaveBeenCalledWith(expect.anything(), error, {
      operation: 'SALES:SAVE_SALE', context: { errorCode: result.code, module: 'SALES', action: 'SAVE_SALE' }
    });
  });
});
