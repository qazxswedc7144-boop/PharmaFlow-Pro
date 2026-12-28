export interface FailedPurchaseRecoveryState {
  quarantinePersisted: boolean;
  operationArtifactsCleaned: boolean;
  activeDraftCleanupComplete: boolean;
}

/**
 * The purchase form may be reset only after every durable recovery artifact
 * has been verified. A quarantine alone does not make a stale active draft safe.
 */
export function canResetAfterFailedPurchase(
  state: FailedPurchaseRecoveryState
): boolean {
  return state.quarantinePersisted &&
    state.operationArtifactsCleaned &&
    state.activeDraftCleanupComplete;
}

/**
 * Preserve the business-level duplicate reason instead of collapsing it into
 * ErrorManager's generic ERR_DUPLICATE_DOCUMENT Arabic message.
 */
export function getPurchaseSaveFailureMessage(error: unknown): string | null {
  const errorMessage = error instanceof Error ? error.message : String(error ?? '');
  const arabicMessage = String((error as any)?.arabicMessage || '').trim();
  const errorCode = String((error as any)?.code || '');
  const raw = [
    errorMessage,
    (error as any)?.name || '',
    errorCode
  ].join(' ');
  if (/InsufficientStockError|INSUFFICIENT_FIFO_STOCK|ERR_INSUFFICIENT_STOCK/i.test(raw)) {
    if (arabicMessage) return arabicMessage;
    if (/[\u0600-\u06FF]/.test(errorMessage)) return errorMessage;
    return `تعذر تنفيذ حركة المخزون بسبب نقص الكمية. تفاصيل الخطأ: ${errorMessage || 'سبب نقص المخزون غير متاح'}`;
  }
  if (/PURCHASE_SYNC_DURABILITY_FAILED/i.test(raw)) {
    return 'تعذر التحقق من حفظ سجلي المزامنة مع الفاتورة. تم إلغاء معاملة الحفظ للحفاظ على اتساق البيانات؛ أعد المحاولة بعد استقرار المزامنة.';
  }
  if (/PURCHASE_SYNC_ENQUEUE_FAILED|PURCHASE_SYNC_STORES_UNAVAILABLE|PURCHASE_SYNC_TRANSACTION_REQUIRED|SYNC_TRANSACTION_SCOPE_MISSING|TRANSACTION_SCOPE_[A-Z0-9_]+/i.test(raw)) {
    return 'تعذر إنشاء عملية مزامنة آمنة داخل معاملة الفاتورة. لم تُعتمد العملية محلياً؛ احتفظ ببيانات الفاتورة وأعد المحاولة بعد معالجة سياق المعاملة.';
  }
  if (/DUPLICATE_INVOICE_NUMBER/i.test(raw)) {
    return 'رقم فاتورة المشتريات مستخدم مسبقاً في هذه المؤسسة. تحقق من رقم الفاتورة قبل إعادة الحفظ.';
  }
  if (/DUPLICATE_INVOICE_ID/i.test(raw)) {
    return 'معرّف فاتورة المشتريات موجود مسبقاً. لم يتم استبدال المستند الموجود.';
  }
  if (/ConstraintError|duplicate key/i.test(raw)) {
    return 'حدث تعارض في مفتاح سجل محلي أثناء الحفظ. لم يتم استبدال أي فاتورة موجودة؛ راجع تفاصيل الخطأ قبل إعادة المحاولة.';
  }
  if (arabicMessage) return arabicMessage;
  if (/[\u0600-\u06FF]/.test(errorMessage)) return errorMessage;
  return null;
}

export interface FailedPurchaseDraftCleanupTasks {
  clearInvoiceDraft: () => Promise<void>;
  clearDraft: () => Promise<void>;
  clearOptionalConfig: () => Promise<void>;
}

export interface FailedPurchaseDraftCleanupResult {
  activeDraftCleanupComplete: boolean;
  requiredCleanupResults: PromiseSettledResult<void>[];
  optionalConfigCleanup: PromiseSettledResult<void>;
}

/**
 * Active invoice/general drafts are required cleanup; the legacy config key is
 * optional because purchase recovery is sourced from DraftService quarantine.
 */
export async function cleanupFailedPurchaseDrafts(
  tasks: FailedPurchaseDraftCleanupTasks
): Promise<FailedPurchaseDraftCleanupResult> {
  const [requiredCleanupResults, optionalCleanupResults] = await Promise.all([
    Promise.allSettled([
      Promise.resolve().then(tasks.clearInvoiceDraft),
      Promise.resolve().then(tasks.clearDraft)
    ]),
    Promise.allSettled([
      Promise.resolve().then(tasks.clearOptionalConfig)
    ])
  ]);

  return {
    activeDraftCleanupComplete: requiredCleanupResults.every(result => result.status === 'fulfilled'),
    requiredCleanupResults,
    optionalConfigCleanup: optionalCleanupResults[0]
  };
}
