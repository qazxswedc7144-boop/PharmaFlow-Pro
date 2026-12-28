import { describe, expect, it, vi } from 'vitest';
import {
  canResetAfterFailedPurchase,
  cleanupFailedPurchaseDrafts,
  getPurchaseSaveFailureMessage
} from './purchaseSaveFailure';

describe('purchase save failure recovery regression', () => {
  it('does not block safe reset when optional configuration cleanup fails', async () => {
    const clearInvoiceDraft = vi.fn().mockResolvedValue(undefined);
    const clearDraft = vi.fn().mockResolvedValue(undefined);
    const clearOptionalConfig = vi.fn().mockRejectedValue(new Error('unregistered config key'));

    const result = await cleanupFailedPurchaseDrafts({
      clearInvoiceDraft,
      clearDraft,
      clearOptionalConfig
    });

    expect(clearInvoiceDraft).toHaveBeenCalledTimes(1);
    expect(clearDraft).toHaveBeenCalledTimes(1);
    expect(clearOptionalConfig).toHaveBeenCalledTimes(1);
    expect(result.activeDraftCleanupComplete).toBe(true);
    expect(result.optionalConfigCleanup).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ message: 'unregistered config key' })
    });
    expect(canResetAfterFailedPurchase({
      quarantinePersisted: true,
      operationArtifactsCleaned: true,
      activeDraftCleanupComplete: result.activeDraftCleanupComplete
    })).toBe(true);
  });

  it('still blocks reset when a required active draft cleanup fails', async () => {
    const result = await cleanupFailedPurchaseDrafts({
      clearInvoiceDraft: () => Promise.reject(new Error('invoice draft delete failed')),
      clearDraft: async () => undefined,
      clearOptionalConfig: async () => undefined
    });

    expect(result.activeDraftCleanupComplete).toBe(false);
    expect(result.requiredCleanupResults).toHaveLength(2);
    expect(result.requiredCleanupResults[0]?.status).toBe('rejected');
    expect(canResetAfterFailedPurchase({
      quarantinePersisted: true,
      operationArtifactsCleaned: true,
      activeDraftCleanupComplete: result.activeDraftCleanupComplete
    })).toBe(false);
  });

  it('T-01 keeps the form when the active draft could not be cleared', () => {
    expect(canResetAfterFailedPurchase({
      quarantinePersisted: true,
      operationArtifactsCleaned: true,
      activeDraftCleanupComplete: false
    })).toBe(false);
  });

  it('T-01 resets only after quarantine, operation cleanup and active draft cleanup all succeed', () => {
    expect(canResetAfterFailedPurchase({
      quarantinePersisted: true,
      operationArtifactsCleaned: true,
      activeDraftCleanupComplete: true
    })).toBe(true);
    expect(canResetAfterFailedPurchase({
      quarantinePersisted: false,
      operationArtifactsCleaned: true,
      activeDraftCleanupComplete: true
    })).toBe(false);
    expect(canResetAfterFailedPurchase({
      quarantinePersisted: true,
      operationArtifactsCleaned: false,
      activeDraftCleanupComplete: true
    })).toBe(false);
  });

  it('T-02 reports duplicate invoice number and ID distinctly without converting them to upserts', () => {
    expect(getPurchaseSaveFailureMessage(new Error('DUPLICATE_INVOICE_NUMBER: PUR-55')))
      .toContain('رقم فاتورة المشتريات مستخدم مسبقاً');
    expect(getPurchaseSaveFailureMessage(new Error('DUPLICATE_INVOICE_ID: PUR-55')))
      .toContain('معرّف فاتورة المشتريات موجود مسبقاً');
  });

  it('T-02 turns a raw IndexedDB ConstraintError into a clear non-destructive message', () => {
    expect(getPurchaseSaveFailureMessage(new DOMException('Key exists', 'ConstraintError')))
      .toContain('لم يتم استبدال أي فاتورة موجودة');
  });

  it('preserves explicit Arabic domain messages instead of replacing them with a generic error', () => {
    expect(getPurchaseSaveFailureMessage({
      message: 'FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED',
      arabicMessage: 'يلزم فرع موثوق للمؤسسة قبل ترحيل القيد.'
    })).toBe('يلزم فرع موثوق للمؤسسة قبل ترحيل القيد.');
  });

  it('preserves clear Arabic validation text in the raw error message', () => {
    expect(getPurchaseSaveFailureMessage(new Error('تعذر ترحيل القيد بسبب عدم اتزان المدين والدائن.')))
      .toBe('تعذر ترحيل القيد بسبب عدم اتزان المدين والدائن.');
  });

  it('explains transactional sync failures without hiding the rollback outcome', () => {
    expect(getPurchaseSaveFailureMessage(new Error('SYNC_TRANSACTION_SCOPE_MISSING: outbox is not in transaction')))
      .toContain('معاملة الفاتورة');
    expect(getPurchaseSaveFailureMessage(new Error('PURCHASE_SYNC_ENQUEUE_FAILED: durable mutation missing')))
      .toContain('لم تُعتمد العملية محلياً');
    expect(getPurchaseSaveFailureMessage(new Error('PURCHASE_SYNC_DURABILITY_FAILED')))
      .toContain('تم إلغاء معاملة الحفظ');
    expect(getPurchaseSaveFailureMessage(new Error('TRANSACTION_SCOPE_BRANCH_MISMATCH')))
      .toContain('مزامنة آمنة');
  });

  it('T-03 leaves non-duplicate failures to the existing error handler', () => {
    expect(getPurchaseSaveFailureMessage(new Error('SIMULATED_PURCHASE_DOC_FAILURE'))).toBeNull();
  });
});
