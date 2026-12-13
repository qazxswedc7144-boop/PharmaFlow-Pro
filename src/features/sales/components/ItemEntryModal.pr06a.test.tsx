import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const itemModal = readFileSync(resolve(process.cwd(), 'src/features/sales/components/ItemEntryModal.tsx'), 'utf8');
const unifiedModal = readFileSync(resolve(process.cwd(), 'src/components/shared/UnifiedModal.tsx'), 'utf8');

describe('PR-06A ItemEntryModal and UnifiedModal contracts', () => {
  it('defaults sale price override to fail-closed and exposes an explicit permission prop', () => {
    expect(itemModal).toContain('canOverrideSalePrice?: boolean');
    expect(itemModal).toMatch(/canOverrideSalePrice\s*=\s*false/);
  });

  it('locks sale price without permission and provides a locked indicator', () => {
    expect(itemModal).toContain("disabled={mode === 'sale' && !canOverrideSalePrice}");
    expect(itemModal).toContain("readOnly={mode === 'sale' && !canOverrideSalePrice}");
    expect(itemModal).toContain('<Lock size={10} />');
    expect(itemModal).toContain('السعر نظامي');
  });

  it('allows an explicit reset to catalog price when editing a legacy override', () => {
    expect(itemModal).toContain('إعادة السعر إلى سعر الكتالوج');
    expect(itemModal).toContain('initialData?.id');
  });

  it('separates edit-session labels and success messages while preserving purchase close behavior', () => {
    expect(itemModal).toContain('const isEditSession = Boolean(initialData?.id)');
    expect(itemModal).toContain('تم تعديل الصنف بنجاح');
    expect(itemModal).toContain('تم إضافة الصنف بنجاح');
    expect(itemModal.split("success(isEditSession ? 'تم تعديل الصنف بنجاح' : 'تم إضافة الصنف بنجاح')").length - 1).toBe(2);
    expect(itemModal).toContain('if (initialData) {');
    expect(itemModal).toContain("mode === 'purchase'");
  });

  it('does not allow a stale product-intelligence request to overwrite the selected catalog price', () => {
    const loadStart = itemModal.indexOf('const loadProductIntelligence = useCallback');
    const staleGuard = itemModal.indexOf('if (currentRequestId !== requestIdRef.current) return;', loadStart);
    const catalogWrite = itemModal.indexOf('setCatalogSalePrice(resolvedCatalogPrice)', loadStart);
    expect(staleGuard).toBeGreaterThan(loadStart);
    expect(catalogWrite).toBeGreaterThan(staleGuard);
  });

  it('guards the asynchronous expiry write for an unchanged edit-session product', () => {
    expect(itemModal).toContain('preserveInitialExpiry');
    expect(itemModal).toContain('allowExpiryRefreshRef');
  });

  it('supports boolean save results and suppresses duplicate invoice-confirm success toasts', () => {
    expect(unifiedModal).toContain('Promise<void | boolean>');
    expect(unifiedModal).toContain('saveResult === false');
    expect(unifiedModal).toContain('!isInvoiceSaveConfirm');
  });
});
