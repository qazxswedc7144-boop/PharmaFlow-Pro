import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { selectValuationLayersForBranch } from '../utils/belowCostSalePolicy';
import { evaluateSaleStockAvailability } from './ItemEntryModal';
import {
  getItemEntryModalSessionKey,
  shouldInitializeItemEntryModal
} from './itemEntryModalLifecycle';

const itemEntryModalSource = readFileSync(
  resolve(process.cwd(), 'src/features/sales/components/ItemEntryModal.tsx'),
  'utf8'
);
const inventoryMutationEngineSource = readFileSync(
  resolve(process.cwd(), 'src/features/inventory/services/UnifiedInventoryMutationEngine.ts'),
  'utf8'
);

describe('ItemEntryModal edit-session lifecycle', () => {
  const editData = {
    id: 'purchase-line-1',
    productId: 'product-1',
    name: 'Amoxicillin',
    qty: 4,
    price: 125,
    expiryDate: '2027-12-31',
    note: 'Keep refrigerated',
    category: 'أدوية'
  };

  it('creates the same session key for equivalent initialData objects', () => {
    expect(getItemEntryModalSessionKey(editData)).toBe(
      getItemEntryModalSessionKey({ ...editData })
    );
  });

  it('does not reinitialize or reschedule initial focus on parent re-renders during editing', () => {
    let wasOpen = false;
    let previousSessionKey: string | null = null;
    let focusSchedules = 0;

    const render = (isOpen: boolean, data: typeof editData) => {
      const nextSessionKey = getItemEntryModalSessionKey(data);
      const initialize = shouldInitializeItemEntryModal(
        isOpen,
        wasOpen,
        previousSessionKey,
        nextSessionKey
      );

      if (!isOpen) {
        wasOpen = false;
        return;
      }

      wasOpen = true;
      if (initialize) {
        previousSessionKey = nextSessionKey;
        focusSchedules += 1;
      }
    };

    render(true, editData);
    expect(focusSchedules).toBe(1);

    // Simulate PurchasesInvoice creating a new object on each parent render.
    render(true, { ...editData });
    render(true, { ...editData });
    expect(focusSchedules).toBe(1);

    // A different item/session must initialize and receive its initial focus.
    render(true, { ...editData, id: 'purchase-line-2' });
    expect(focusSchedules).toBe(2);

    // Closing and reopening the same item is a new modal session.
    render(false, editData);
    render(true, editData);
    expect(focusSchedules).toBe(3);
  });

  it('does not initialize while closed', () => {
    expect(shouldInitializeItemEntryModal(false, false, null, null)).toBe(false);
  });
});

describe('ItemEntryModal Phase 2 database lookup regressions', () => {
  it('loads only unique ownership-proof purchase references from active layers', () => {
    const start = itemEntryModalSource.indexOf('const loadProductIntelligence = useCallback');
    const end = itemEntryModalSource.indexOf('// مراقبة الـ Visual Viewport', start);
    const loader = itemEntryModalSource.slice(start, end);
    expect(loader.indexOf('const activeLayers')).toBeLessThan(loader.indexOf('activeLayers.flatMap'));
    expect(loader).toContain('layer.purchase_id');
    expect(loader).toContain('layer.reference_id');
    expect(loader).toContain('db.purchases.bulkGet(uniquePurchaseIds)');
    expect(loader).not.toContain('db.purchases.toArray()');
  });

  it('retains fail-closed ownership proof for tagged, legacy, missing and conflicting layers', () => {
    const layers = [
      { id: 'tagged', tenantId: 'tenant-a', branchId: 'branch-a' },
      { id: 'legacy-both', tenantId: 'tenant-a', purchase_id: 'purchase-a', reference_id: 'purchase-b' },
      { id: 'missing-proof', tenantId: 'tenant-a', reference_id: 'missing' },
      { id: 'foreign-branch', tenantId: 'tenant-a', branchId: 'branch-b' },
      { id: 'conflicting-tenant', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a' }
    ];
    const purchases = [
      { id: 'purchase-a', tenantId: 'tenant-a', branchId: 'branch-a' },
      { id: 'purchase-b', tenant_id: 'tenant-a', branch_id: 'branch-a' }
    ];
    expect(selectValuationLayersForBranch(layers, purchases, 'tenant-a', 'branch-a').map(layer => layer.id))
      .toEqual(['tagged', 'legacy-both']);
  });

  it('uses one invoice bulkGet and an id map instead of per-item invoice reads', () => {
    const start = itemEntryModalSource.indexOf('const loadLastSaleDetails = useCallback');
    const end = itemEntryModalSource.indexOf('const selectProduct =', start);
    const loader = itemEntryModalSource.slice(start, end);
    expect(loader).toContain('db.invoices.bulkGet(invoiceIds)');
    expect(loader).toContain('new Map(invoiceIds.map');
    expect(loader).not.toContain('db.invoices.get(');
    expect(loader).toContain("type !== 'SALE' || invoice.isReturn === true");
    expect(loader).toContain('manualPriceEditedRef.current');
  });
});

describe('ItemEntryModal zero-stock sales autocomplete', () => {
  it('keeps tenant-owned catalog matches with zero live stock visible and labels the live balance', () => {
    const searchStart = itemEntryModalSource.indexOf('const candidates = Array.from(combinedMap.values())');
    const searchEnd = itemEntryModalSource.indexOf('} catch (searchError)', searchStart);
    const search = itemEntryModalSource.slice(searchStart, searchEnd);

    expect(search).toContain('resolveLiveStockForProducts(candidates, mode)');
    expect(search).toContain('deduplicateTenantAutocompleteProducts(');
    expect(search).toContain('setFilteredProducts(uniqueResults.slice(0, 20))');
    expect(search).not.toContain('stockMap[product.id] ?? 0) > 0');
    expect(itemEntryModalSource).toContain('رصيد: {getProjectedAutocompleteStock(');
  });

  it('retains the fail-closed negative-stock guard when a zero-stock result is selected', () => {
    expect(inventoryMutationEngineSource).toContain('// 7. Enforce Negative Stock Policy');
    expect(inventoryMutationEngineSource).toContain('if (delta < 0 && (afterWarehouseQty < 0 || afterProductStock < 0))');
    expect(inventoryMutationEngineSource).toContain('throw new InsufficientStockError({');
    expect(inventoryMutationEngineSource).toContain("configurationService.getSync<boolean>('inventory.allowNegativeStock')");
    expect(inventoryMutationEngineSource).toContain("configurationService.getSync<boolean>('sales.allow_negative_stock')");
    expect(inventoryMutationEngineSource).toContain('// Enforce negative stock policy at the branch projection level as well');
  });
});


describe('ItemEntryModal sale stock availability guard', () => {
  it('rejects a positive requested quantity when live stock is zero', () => {
    expect(evaluateSaleStockAvailability({
      productId: 'product-1',
      loadedStockProductId: 'product-1',
      liveStock: 0,
      requestedQty: 1
    })).toEqual({
      allowed: false,
      reason: 'insufficient-stock',
      maxAvailable: 0,
      projectedAfterAdd: -1
    });
  });

  it('includes other invoice lines for the same product when checking availability', () => {
    expect(evaluateSaleStockAvailability({
      productId: 'product-1',
      loadedStockProductId: 'product-1',
      liveStock: 5,
      requestedQty: 3,
      invoiceItems: [{ id: 'line-other', productId: 'product-1', qty: 3 }]
    })).toEqual({
      allowed: false,
      reason: 'insufficient-stock',
      maxAvailable: 2,
      projectedAfterAdd: -1
    });
  });

  it('excludes the current line while editing and accepts a quantity within the remaining stock', () => {
    expect(evaluateSaleStockAvailability({
      productId: 'product-1',
      loadedStockProductId: 'product-1',
      liveStock: 5,
      requestedQty: 4,
      invoiceItems: [
        { id: 'line-current', productId: 'product-1', qty: 4 },
        { id: 'line-other', productId: 'product-1', qty: 1 }
      ],
      excludeItemId: 'line-current'
    })).toEqual({
      allowed: true,
      maxAvailable: 4,
      projectedAfterAdd: 0
    });
  });

  it('fails closed when stock is not loaded for the selected product or belongs to a previous product', () => {
    expect(evaluateSaleStockAvailability({
      productId: 'product-2',
      loadedStockProductId: null,
      liveStock: null,
      requestedQty: 1
    })).toMatchObject({ allowed: false, reason: 'stock-not-loaded' });

    expect(evaluateSaleStockAvailability({
      productId: 'product-2',
      loadedStockProductId: 'product-1',
      liveStock: 100,
      requestedQty: 1
    })).toMatchObject({ allowed: false, reason: 'stock-not-loaded' });
  });

  it('rejects non-finite, zero and negative requested quantities', () => {
    for (const requestedQty of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateSaleStockAvailability({
        productId: 'product-1',
        loadedStockProductId: 'product-1',
        liveStock: 5,
        requestedQty
      })).toMatchObject({ allowed: false, reason: 'invalid-quantity' });
    }
  });
});
