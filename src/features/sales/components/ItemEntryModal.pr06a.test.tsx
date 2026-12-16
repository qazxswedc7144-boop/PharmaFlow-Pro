import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assessBelowCostSale, getFifoUnitCostForQuantity } from '../utils/belowCostSalePolicy';

const itemModal = readFileSync(resolve(process.cwd(), 'src/features/sales/components/ItemEntryModal.tsx'), 'utf8');
const fifoEngine = readFileSync(resolve(process.cwd(), 'src/features/inventory/services/fifoEngine.ts'), 'utf8');
const unifiedInventoryEngine = readFileSync(resolve(process.cwd(), 'src/features/inventory/services/UnifiedInventoryMutationEngine.ts'), 'utf8');
const salesWorkflow = readFileSync(resolve(process.cwd(), 'src/features/sales/workflows/SalesWorkflow.ts'), 'utf8');
const unifiedModal = readFileSync(resolve(process.cwd(), 'src/components/shared/UnifiedModal.tsx'), 'utf8');

describe('FIFO branch ownership and below-cost warning contracts', () => {
  it('persists trusted branch ownership on new FIFO purchase layers', () => {
    expect(fifoEngine).toContain('branch_id: branchId');
    expect(fifoEngine).toContain('branchId: branchId');
    expect(unifiedInventoryEngine).toContain('batchNumber ?? null, branchId ?? null');
  });

  it('passes the trusted branch into FIFO consumption and requires purchase proof for legacy layers', () => {
    expect(unifiedInventoryEngine).toContain('tenantId, tx, branchId');
    expect(fifoEngine).toContain("tx.storeNames");
    expect(fifoEngine).toContain("tx.table('purchases')");
    expect(fifoEngine).toContain('purchase?.branchId ?? purchase?.branch_id');
    expect(salesWorkflow).toContain("'sales', 'purchases', 'settings'");
  });

  it('uses branch-proven valuation layers while retaining the warning and fail-closed save gate', () => {
    expect(itemModal).toContain('selectValuationLayersForBranch(activeLayers, purchases, tenantId, branchId)');
    expect(itemModal).toContain('data-testid="below-cost-warning"');
    expect(itemModal).toContain('belowCostAssessment.requiresOverride');
  });
});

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


const salesModule = readFileSync(resolve(process.cwd(), 'src/features/sales/pages/SalesModule.tsx'), 'utf8');

describe('PR-10 unregistered sales product guard and mobile modal positioning', () => {
  it('blocks unregistered products in sale mode before onAdd and never creates a manual product id', () => {
    const finalizeStart = itemModal.indexOf('const handleFinalize = async () => {');
    const finalizeEnd = itemModal.indexOf('const handleConfirmRegister = async () => {', finalizeStart);
    const finalize = itemModal.slice(finalizeStart, finalizeEnd);

    expect(finalize).toContain("if (!existing && mode === 'sale')");
    expect(finalize).toContain('setIsUnregisteredSaleProductOpen(true)');
    expect(finalize).toMatch(/setIsUnregisteredSaleProductOpen\(true\)[\s\S]*?return/);
    expect(finalize).not.toMatch(/manual-['"]?\s*\+/);
    expect(finalize.indexOf('setIsUnregisteredSaleProductOpen(true)')).toBeLessThan(finalize.indexOf('onAdd('));
    expect(itemModal).toContain('صنف غير مسجّل في المخزون');
    expect(itemModal).toContain('يجب توريده عبر فاتورة المشتريات أولاً قبل بيعه');
    expect(itemModal).toContain('{manualItemName}');
  });

  it('keeps purchase navigation fail-closed and allows closing only the warning for users without permission', () => {
    expect(itemModal).toMatch(/canCreatePurchase\?: boolean/);
    expect(itemModal).toMatch(/canCreatePurchase\s*=\s*false/);
    expect(itemModal).toContain('onNavigateToPurchases?: () => void');
    expect(itemModal).toMatch(/canCreatePurchase\s*&&\s*onNavigateToPurchases/);
    expect(itemModal).toContain('تعديل الاسم / إغلاق');
    expect(itemModal).toContain('setIsUnregisteredSaleProductOpen(false)');
    expect(itemModal).toContain('onClick={() => setIsUnregisteredSaleProductOpen(false)}');
  });

  it('navigates to purchases only from the permission-gated warning action and closes both dialogs', () => {
    expect(itemModal).toMatch(/onClose\(\)[\s\S]*?onNavigateToPurchases\(\)/);
    expect(itemModal).toContain('توريد صنف جديد (المشتريات)');
  });

  it('uses the same top-of-viewport positioning for the purchase and unregistered-sale confirmation modals', () => {
    const confirmationModals = itemModal.slice(itemModal.indexOf('{/* نافذة التأكيد للمشتريات */}'));
    expect(confirmationModals.split('positionClass="items-start pt-[15vh]"').length - 1).toBe(2);
    expect(confirmationModals).not.toContain('positionClass="items-center"');
    expect(confirmationModals).toContain('isUnregisteredSaleProductOpen');
  });

  it('positions the new-customer dialog above the mobile keyboard', () => {
    expect(salesModule).toContain('flex items-start justify-center pt-[15vh]');
    expect(salesModule).toContain('initial={{ opacity: 0, scale: 0.95, y: -20 }}');
    expect(salesModule).toContain('exit={{ opacity: 0, scale: 0.95, y: -20 }}');
    expect(salesModule).toContain("hasPermission('purchases.invoice.create')");
    expect(salesModule).toContain("onNavigateToPurchases={() => onNavigate?.('purchases')}");
  });
});

describe('below-cost sale guard and FIFO warning', () => {
  it('blocks a below-cost sale without sales.price.override', () => {
    expect(assessBelowCostSale(8, 10, false)).toMatchObject({
      isBelowCost: true, requiresOverride: true, canProceed: false
    });
  });

  it('keeps the warning visible but permits an authorized sales.price.override', () => {
    expect(assessBelowCostSale(8, 10, true)).toMatchObject({
      isBelowCost: true, requiresOverride: false, canProceed: true
    });
  });

  it('does not flag a sale at or above cost or when a reliable cost is absent', () => {
    expect(assessBelowCostSale(10, 10, false).isBelowCost).toBe(false);
    expect(assessBelowCostSale(8, null, false).isBelowCost).toBe(false);
  });

  it('calculates requested unit cost in FIFO receipt order, independently of FEFO expiry', () => {
    const layers = [
      { quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01', expiryDate: '2027-12-31' },
      { quantityRemaining: 4, unitCost: 20, createdAt: '2026-02-01', expiryDate: '2026-12-31' }
    ];
    expect(getFifoUnitCostForQuantity(layers, 3)).toBeCloseTo(13.333333, 5);
    expect(getFifoUnitCostForQuantity(layers.slice(0, 1), 3)).toBeNull();
  });
  it('requires a selected product and completed branch-scoped FIFO lookup before a sale can be finalized', () => {
    const finalizeStart = itemModal.indexOf('const handleFinalize = async () => {');
    const finalizeEnd = itemModal.indexOf('const handleConfirmRegister = async () => {', finalizeStart);
    const finalize = itemModal.slice(finalizeStart, finalizeEnd);
    expect(finalize).toMatch(/existing && mode === 'sale' && !selectedProductId/);
    expect(finalize).toContain('loadProductIntelligence');
    expect(finalize).toContain('isLoadingFifoCost');
    expect(itemModal).toContain('setIsLoadingFifoCost(true)');
    expect(itemModal).toContain('setFifoCostLayers([])');
  });

});
