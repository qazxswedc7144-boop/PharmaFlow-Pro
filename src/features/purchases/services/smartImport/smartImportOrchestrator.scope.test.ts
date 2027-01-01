import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractedImportRow } from './types';
import { MultiStagePipeline } from './providers/multiStagePipeline';
import { ColumnIntelligence } from './columnIntelligence';
import { readFileSync } from 'node:fs';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { SmartImportOrchestrator } from './smartImportOrchestrator';
import { SourceDetector } from './sourceDetector';

const activateSession = (scope: { tenantId: string; branchId: string; userId: string }) => {
  const user = {
    id: scope.userId,
    User_Email: `${scope.userId}@example.com`,
    tenantId: scope.tenantId,
    branchId: scope.branchId,
    role: 'TENANT_ADMIN'
  } as any;

  TokenProvider.setSession(user, `token-${scope.userId}`, {
    tenantId: scope.tenantId,
    branchId: scope.branchId,
    roles: ['TENANT_ADMIN']
  });
  useAuthStore.getState().setActiveBranches(scope.branchId ? [scope.branchId] : [], true);
};


const row = (overrides: Partial<ExtractedImportRow> = {}): ExtractedImportRow => ({
  rowNumber: 1,
  rawCells: {},
  productName: 'دواء تجريبي',
  quantity: 1,
  unitPrice: 10_000,
  status: 'VALID',
  validationIssues: [],
  ...overrides
});

describe('SmartImportOrchestrator fail-closed session scope', () => {
  beforeEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().setActiveBranches([], false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
    useAuthStore.getState().setActiveBranches([], false);
  });

  it('rejects analyzeInvoice and parseToCanonicalDocument when no authenticated session exists', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');

    await expect(SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc')).rejects.toThrow(
      /UNAUTHENTICATED/
    );
    await expect(SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')).rejects.toThrow(
      /UNAUTHENTICATED/
    );
    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('rejects legacy DEFAULT_TENANT and WH-MAIN placeholders in session or caller options', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');

    activateSession({ tenantId: 'DEFAULT_TENANT', branchId: 'branch-a', userId: 'user-a' });
    await expect(SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc')).rejects.toThrow(
      /TRUSTED_TENANT_CONTEXT_REQUIRED/
    );

    activateSession({ tenantId: 'tenant-a', branchId: 'WH-MAIN', userId: 'user-a' });
    await expect(SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')).rejects.toThrow(
      /TRUSTED_BRANCH_CONTEXT_REQUIRED/
    );

    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });
    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', { tenantId: 'DEFAULT_TENANT' })
    ).rejects.toThrow(/TRUSTED_TENANT_CONTEXT_REQUIRED/);
    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc', { branchId: 'WH-MAIN' })
    ).rejects.toThrow(/TRUSTED_BRANCH_CONTEXT_REQUIRED/);

    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('rejects mismatched caller-supplied tenantId or branchId', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');
    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', { tenantId: 'tenant-b' })
    ).rejects.toThrow(/CROSS_TENANT_VIOLATION/);

    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc', { branchId: 'branch-b' })
    ).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);

    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('passes the scope gate when a valid trusted session is active', async () => {
    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    const validateSpy = vi.spyOn(SourceDetector, 'validateFile').mockReturnValue({
      isValid: false,
      sourceType: 'CSV' as any,
      fileName: 'invoice.csv',
      fileSize: 0,
      errorMessage: 'STOP_AFTER_SCOPE_CHECK'
    });

    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', {
        tenantId: 'tenant-a',
        branchId: 'branch-a'
      })
    ).rejects.toThrow('STOP_AFTER_SCOPE_CHECK');

    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')
    ).rejects.toThrow('STOP_AFTER_SCOPE_CHECK');

    expect(validateSpy).toHaveBeenCalledTimes(2);
  });
});

describe('purchase smart import batch 2 integrity', () => {
  it('maps percentage and fixed discount columns independently, including generic % headings', () => {
    expect(ColumnIntelligence.matchColumnHeader('نسبة الخصم').targetField).toBe('discount');
    expect(ColumnIntelligence.matchColumnHeader('Discount %').targetField).toBe('discount');
    expect(ColumnIntelligence.matchColumnHeader('الخصم').targetField).toBe('discountAmount');
    expect(ColumnIntelligence.matchColumnHeader('قيمة الخصم').targetField).toBe('discountAmount');
    expect(ColumnIntelligence.matchColumnHeader('Discount Amount').targetField).toBe('discountAmount');
  });

  it('classifies legacy canonical discount values using the source header marker', () => {
    const makeDoc = (header: string) => ({
      tables: [{
        headers: [header],
        isPrimaryInvoiceTable: true,
        rows: [{ cells: { productName: 'دواء', quantity: 1, unitPrice: 1_000, discount: 10 }, rawCells: ['10'] }]
      }]
    }) as any;
    const percentageRows = MultiStagePipeline.extractRowsFromCanonicalDoc(makeDoc('Discount %'));
    expect(percentageRows).toHaveLength(1);
    const percentage = percentageRows[0]!;
    const fixedRows = MultiStagePipeline.extractRowsFromCanonicalDoc(makeDoc('Discount'));
    expect(fixedRows).toHaveLength(1);
    const fixed = fixedRows[0]!;
    expect(percentage.discountPercent).toBe(10);
    expect(percentage.discountAmount).toBeUndefined();
    expect(fixed.discountPercent).toBe(0);
    expect(fixed.discountAmount).toBe(10);
  });

  it('converts 10% of 10,000 into a fixed discount amount of 1,000 and net 9,000', () => {
    const items = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ discountPercent: 10 })],
      'PUR-TEST-1'
    );
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.discount_val).toBe(1_000);
    expect(item.sum).toBe(9_000);
  });

  it('prefers an explicit fixed discount amount and does not subtract it twice from an authoritative net total', () => {
    const fixedItems = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ discountAmount: 500 })],
      'PUR-TEST-2'
    );
    expect(fixedItems).toHaveLength(1);
    const fixed = fixedItems[0]!;
    expect(fixed.discount_val).toBe(500);
    expect(fixed.sum).toBe(9_500);

    const netTotalItems = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ discountPercent: 10, total: 9_000 })],
      'PUR-TEST-3'
    );
    expect(netTotalItems).toHaveLength(1);
    const netTotal = netTotalItems[0]!;
    expect(netTotal.discount_val).toBe(1_000);
    expect(netTotal.sum).toBe(9_000);
  });

  it('passes batchNumber and bonusQty as structured informational item fields without changing stock quantity', () => {
    const items = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ batchNumber: 'BATCH-42', bonusQty: 3 })],
      'PUR-TEST-4'
    );
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.batchNumber).toBe('BATCH-42');
    expect(item.bonusQty).toBe(3);
    expect(item.qty).toBe(1);
    expect(item.quantity).toBe(1);

    const negativeBonusItems = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ bonusQty: -4 })],
      'PUR-TEST-5'
    );
    expect(negativeBonusItems[0]!.bonusQty).toBe(0);
    expect(negativeBonusItems[0]!.qty).toBe(1);
  });

  it('guards otherFees before addInvoice only for existing invoice edits', () => {
    const source = readFileSync(new URL('../../hooks/usePurchases.ts', import.meta.url), 'utf8');
    const guardStart = source.indexOf('if (editingInvoiceId && Number(currentAdjData.otherFees) > 0)');
    const addInvoiceCall = source.indexOf('await addInvoice(', guardStart);
    expect(guardStart).toBeGreaterThan(-1);
    expect(addInvoiceCall).toBeGreaterThan(guardStart);
    expect(source.slice(guardStart, addInvoiceCall)).toContain(
      'لا يمكن تعديل فاتورة مشتريات تتضمن رسوماً إضافية (otherFees) لأن نموذج الفاتورة الحالي لا يحفظها بشكل مستقل.'
    );
  });

  it('subtracts fixed line discounts before the invoice-level discount and sends its amount to sync', () => {
    const source = readFileSync(new URL('../../hooks/usePurchases.ts', import.meta.url), 'utf8');
    expect(source).toContain('const lineDiscountAmount = currentItems.reduce(');
    expect(source).toContain('const netLineSubtotal = Math.max(0, subtotal - lineDiscountAmount)');
    expect(source).toContain('discountAmount: discount');
  });
});
