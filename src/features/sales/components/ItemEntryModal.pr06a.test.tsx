import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assessBelowCostSale, getFifoUnitCostForQuantity } from '../utils/belowCostSalePolicy';
import { FIFOEngine } from '@features/inventory/services/fifoEngine';
import { deduplicateTenantAutocompleteProducts } from '@features/inventory/utils/productNameDedup';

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
    expect(fifoEngine).toContain('purchase?.branchId === branchId || purchase?.branch_id === branchId');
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

  it('keeps expired positive-quantity layers eligible in sale and return item intelligence', () => {
    expect(itemModal).not.toContain('getExpiryStatus');
    expect(itemModal).not.toContain('isExpired');
    expect(itemModal).toContain('return Number.isFinite(quantity) && quantity > 0;');
  });

  it('supports boolean save results and suppresses duplicate invoice-confirm success toasts', () => {
    expect(unifiedModal).toContain('Promise<void | boolean>');
    expect(unifiedModal).toContain('saveResult === false');
    expect(unifiedModal).toContain('!isInvoiceSaveConfirm');
  });
});


function makeBranchFifoTable(initial: any[] = []) {
  const rows = initial.map(row => ({ ...row }));
  return {
    rows,
    toArray: async () => rows,
    add: async (row: any) => { rows.push({ ...row }); },
    filter: (predicate: (row: any) => boolean) => ({ toArray: async () => rows.filter(predicate) }),
    update: async (id: string, patch: any) => {
      const row = rows.find(item => item.id === id);
      if (!row) return 0;
      Object.assign(row, patch);
      return 1;
    },
    bulkAdd: async (items: any[]) => { rows.push(...items); }
  };
}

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

describe('FIFOEngine branch-scoped consumption behavior', () => {
  it('keeps the 1,200 sale below the 1,500 FIFO cost blocked without override and warns when overridden', () => {
    expect(assessBelowCostSale(1200, 1500, false)).toMatchObject({
      isBelowCost: true, requiresOverride: true, canProceed: false
    });
    expect(assessBelowCostSale(1200, 1500, true)).toMatchObject({
      isBelowCost: true, requiresOverride: false, canProceed: true
    });
  });

  it('persists both branch field aliases on a newly received FIFO layer', async () => {
    const layers = makeBranchFifoTable();
    const tx = { table: (name: string) => {
      if (name !== 'inventory_layers') throw new Error('unexpected table');
      return layers;
    } };
    await FIFOEngine.addPurchaseLayer('product-a', 2, 1500, 'purchase-a', 'tenant-a', tx, '2099-12-31', 'batch-a', 'branch-a');
    expect(layers.rows[0]).toMatchObject({
      tenantId: 'tenant-a', tenant_id: 'tenant-a',
      branchId: 'branch-a', branch_id: 'branch-a',
      reference_id: 'purchase-a', purchase_id: 'purchase-a'
    });
  });

  it('consumes only current-branch tagged layers and legacy layers proven by the same-branch purchase', async () => {
    const layers = makeBranchFifoTable([
      { id: 'tagged-a', item_id: 'product-a', quantity_remaining: 1, quantity_initial: 1, unit_cost: 10, expiry_date: '2099-12-31', created_at: '2026-01-01', tenantId: 'tenant-a', branchId: 'branch-a' },
      { id: 'legacy-a', item_id: 'product-a', quantity_remaining: 1, quantity_initial: 1, unit_cost: 20, expiry_date: '2099-12-31', created_at: '2026-01-02', tenantId: 'tenant-a', reference_id: 'purchase-a' },
      { id: 'other-branch', item_id: 'product-a', quantity_remaining: 5, quantity_initial: 5, unit_cost: 30, expiry_date: '2099-12-31', created_at: '2026-01-03', tenantId: 'tenant-a', branchId: 'branch-b' },
      { id: 'unverified', item_id: 'product-a', quantity_remaining: 5, quantity_initial: 5, unit_cost: 40, expiry_date: '2099-12-31', created_at: '2026-01-04', tenantId: 'tenant-a', reference_id: 'missing-purchase' },
      { id: 'other-tenant', item_id: 'product-a', quantity_remaining: 5, quantity_initial: 5, unit_cost: 50, expiry_date: '2099-12-31', created_at: '2026-01-05', tenantId: 'tenant-b', branchId: 'branch-a' },
      { id: 'conflicting-tenant-aliases', item_id: 'product-a', quantity_remaining: 5, quantity_initial: 5, unit_cost: 60, expiry_date: '2099-12-31', created_at: '2026-01-06', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a' }
    ]);
    const logs = makeBranchFifoTable();
    const purchases = makeBranchFifoTable([
      { id: 'purchase-a', tenantId: 'tenant-a', branchId: 'branch-a' }
    ]);
    const tx = {
      storeNames: ['inventory_layers', 'fifo_consumption_log', 'purchases'],
      table: (name: string) => name === 'inventory_layers' ? layers : name === 'fifo_consumption_log' ? logs : purchases
    };

    await expect(FIFOEngine.consumeFIFO('sale-a', 'product-a', 2, 'tenant-a', tx, 'branch-a'))
      .resolves.toMatchObject({ totalCost: 30, unitCost: 15 });
    expect(layers.rows.find(row => row.id === 'tagged-a')?.quantity_remaining).toBe(0);
    expect(layers.rows.find(row => row.id === 'legacy-a')?.quantity_remaining).toBe(0);
    expect(layers.rows.find(row => row.id === 'other-branch')?.quantity_remaining).toBe(5);
    expect(layers.rows.find(row => row.id === 'unverified')?.quantity_remaining).toBe(5);
    expect(layers.rows.find(row => row.id === 'other-tenant')?.quantity_remaining).toBe(5);
    expect(layers.rows.find(row => row.id === 'conflicting-tenant-aliases')?.quantity_remaining).toBe(5);
    expect(logs.rows).toHaveLength(2);
    expect(logs.rows.every(row => row.branchId === 'branch-a' && row.branch_id === 'branch-a')).toBe(true);
  });

  it('fails closed when a legacy layer needs purchase proof but purchases is outside the transaction', async () => {
    const layers = makeBranchFifoTable([
      { id: 'legacy', item_id: 'product-a', quantity_remaining: 1, quantity_initial: 1, unit_cost: 10, expiry_date: '2099-12-31', created_at: '2026-01-01', tenantId: 'tenant-a', reference_id: 'purchase-a' }
    ]);
    const logs = makeBranchFifoTable();
    const tx = {
      storeNames: ['inventory_layers', 'fifo_consumption_log'],
      table: (name: string) => name === 'inventory_layers' ? layers : logs
    };
    await expect(FIFOEngine.consumeFIFO('sale-a', 'product-a', 1, 'tenant-a', tx, 'branch-a'))
      .rejects.toThrow(/purchases.*transaction/i);
    expect(layers.rows[0].quantity_remaining).toBe(1);
    expect(logs.rows).toHaveLength(0);
  });
});


describe('P0 pharmaceutical autocomplete identity deduplication', () => {
  it('chooses the highest live-stock record among true same-product duplicates', () => {
    const products = [
      { id: 'zero', Name: 'Abidone', tenantId: 'tenant-a', barcode: '123', sku: 'AB-1' },
      { id: 'stocked', Name: 'abidone', tenantId: 'tenant-a', barcode: '123', sku: 'AB-1' }
    ];
    expect(deduplicateTenantAutocompleteProducts(products, { zero: 0, stocked: 2 }, 'tenant-a').map(p => p.id))
      .toEqual(['stocked']);
  });

  it('keeps same-name pharmaceutical products distinct when barcode, SKU, strength or form conflicts', () => {
    const products = [
      { id: 'a', Name: 'Abidone', tenantId: 'tenant-a', barcode: '123', strength: '10mg', dosageForm: 'tablet' },
      { id: 'b', Name: 'Abidone', tenantId: 'tenant-a', barcode: '456', strength: '10mg', dosageForm: 'tablet' },
      { id: 'c', Name: 'Abidone', tenantId: 'tenant-a', barcode: '123', strength: '20mg', dosageForm: 'tablet' },
      { id: 'd', Name: 'Abidone', tenantId: 'tenant-a', barcode: '123', strength: '10mg', dosageForm: 'syrup' }
    ];
    expect(deduplicateTenantAutocompleteProducts(products, { a: 1, b: 1, c: 1, d: 1 }, 'tenant-a').map(p => p.id))
      .toEqual(['a', 'b', 'c', 'd']);
  });

  it('fails closed for cross-tenant, missing-tenant and deleted records', () => {
    const products = [
      { id: 'owned', Name: 'Medicine', tenantId: 'tenant-a' },
      { id: 'foreign', Name: 'Medicine', tenantId: 'tenant-b' },
      { id: 'missing', Name: 'Medicine' },
      { id: 'deleted', Name: 'Medicine', tenantId: 'tenant-a', deletedAt: '2026-01-01' }
    ];
    expect(deduplicateTenantAutocompleteProducts(products, { owned: 1, foreign: 100, missing: 100, deleted: 100 }, 'tenant-a').map(p => p.id))
      .toEqual(['owned']);
  });

  it('breaks equal-stock ties by sync state then catalog completeness', () => {
    const products = [
      { id: 'local', Name: 'Medicine', tenantId: 'tenant-a', categoryName: 'Pain', categoryId: 'c1' },
      { id: 'synced', Name: 'Medicine', tenantId: 'tenant-a', isSynced: true },
      { id: 'complete', Name: 'Medicine', tenantId: 'tenant-a', isSynced: true, categoryName: 'Pain', categoryId: 'c1', DefaultUnit: 'box', MinLevel: 2 }
    ];
    expect(deduplicateTenantAutocompleteProducts(products, { local: 3, synced: 3, complete: 3 }, 'tenant-a').map(p => p.id))
      .toEqual(['complete']);
  });
});


describe('P0 autocomplete duplicate grouping resists identity transitivity', () => {
  it('does not merge two conflicting barcodes through an intermediate record with no barcode', () => {
    const products = [
      { id: 'barcode-a', Name: 'Medicine', tenantId: 'tenant-a', barcode: '111' },
      { id: 'unknown', Name: 'Medicine', tenantId: 'tenant-a' },
      { id: 'barcode-b', Name: 'Medicine', tenantId: 'tenant-a', barcode: '222' }
    ];
    expect(deduplicateTenantAutocompleteProducts(products, { 'barcode-a': 1, unknown: 5, 'barcode-b': 2 }, 'tenant-a').map(p => p.id))
      .toEqual(['unknown', 'barcode-b']);
  });
});
