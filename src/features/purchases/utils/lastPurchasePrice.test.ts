import { describe, expect, it } from 'vitest';
import { getProjectedAutocompleteStock } from '@features/inventory/utils/projectedAutocompleteStock';
import { selectLastPurchasePriceForBranch } from './lastPurchasePrice';

const scope = { tenantId: 'tenant-a', branchId: 'branch-a', productId: 'product-a' };
const purchase = (id: string, price: number, createdAt: number, paymentStatus = 'Cash') => ({
  id, type: 'PURCHASE', tenantId: scope.tenantId, branchId: scope.branchId,
  documentStatus: 'POSTED', paymentStatus, createdAt,
  items: [{ productId: scope.productId, quantity: price === 1000 ? 4 : 2, unitPrice: price }]
});

describe('last purchase price branch isolation', () => {
  it('selects the newer purchase price when two purchases are one minute apart', () => {
    const result = selectLastPurchasePriceForBranch({
      ...scope, invoices: [purchase('purchase-4', 1000, 1000, 'Cash'), purchase('purchase-2', 1200, 61000, 'Credit')]
    });
    expect(result).toMatchObject({ price: 1200, source: 'invoice', referenceId: 'purchase-2' });
  });
  it.each(['Cash', 'Credit'])('accepts a posted %s purchase', paymentStatus => {
    const result = selectLastPurchasePriceForBranch({ ...scope, invoices: [purchase('purchase-' + paymentStatus, 1200, 1200, paymentStatus)] });
    expect(result?.price).toBe(1200);
  });
  it.each(['Paid', 'نقداً'])('accepts a posted purchase with payment status %s', paymentStatus => {
    const result = selectLastPurchasePriceForBranch({
      ...scope,
      invoices: [purchase('purchase-paid-' + paymentStatus, 1250, 1300, paymentStatus)]
    });
    expect(result?.price).toBe(1250);
  });
  it('accepts a valid legacy purchase invoice without documentStatus', () => {
    const legacyPurchase = purchase('legacy-purchase', 1350, 1400, 'Unpaid') as Record<string, unknown>;
    delete legacyPurchase.documentStatus;
    const result = selectLastPurchasePriceForBranch({ ...scope, invoices: [legacyPurchase] });
    expect(result?.price).toBe(1350);
  });
  it.each([
    ['VOID', { documentStatus: 'VOID' }], ['CANCELLED', { documentStatus: 'CANCELLED' }],
    ['DRAFT', { documentStatus: 'DRAFT' }], ['DELETED', { documentStatus: 'DELETED' }], ['isReturn', { isReturn: true }],
    ['RETURN_PURCHASE', { type: 'RETURN_PURCHASE' }]
  ])('excludes %s purchase records', (_label, override) => {
    const result = selectLastPurchasePriceForBranch({
      ...scope, invoices: [purchase('valid', 1000, 1000), { ...purchase('invalid', 1500, 1500), ...override }]
    });
    expect(result?.price).toBe(1000);
  });
  it.each([
    ['other tenant', { tenantId: 'tenant-b' }], ['other branch', { branchId: 'branch-b' }],
    ['missing tenant', { tenantId: undefined }], ['missing branch', { branchId: undefined }]
  ])('rejects %s invoices', (_label, override) => {
    const result = selectLastPurchasePriceForBranch({ ...scope, invoices: [{ ...purchase('foreign', 1800, 1800), ...override }] });
    expect(result).toBeNull();
  });
  it('deduplicates invoice and purchase copies by id', () => {
    const original = purchase('same-id', 1100, 1100);
    const duplicate = { ...original, items: [{ productId: scope.productId, unitPrice: 1900 }] };
    const result = selectLastPurchasePriceForBranch({ ...scope, invoices: [original], purchases: [duplicate] });
    expect(result?.price).toBe(1100);
  });
  it('uses only branch-owned inventory layers as a fallback and reports BASE currency', () => {
    const result = selectLastPurchasePriceForBranch({
      ...scope, inventoryLayers: [
        { id: 'layer-a', product_id: scope.productId, tenantId: 'tenant-a', branchId: 'branch-a', unit_cost: 900, unit_cost_currency: 'BASE', created_at: 1000 },
        { id: 'layer-other-branch', product_id: scope.productId, tenantId: 'tenant-a', branchId: 'branch-b', unit_cost: 1700, created_at: 2000 },
        { id: 'layer-legacy', product_id: scope.productId, tenantId: 'tenant-a', unit_cost: 1800, created_at: 3000 }
      ]
    });
    expect(result).toMatchObject({ price: 900, source: 'inventory_layer', currency: 'BASE', referenceId: 'layer-a' });
  });
  it('uses the newest created_at inventory layer for the fallback', () => {
    const result = selectLastPurchasePriceForBranch({
      ...scope, inventoryLayers: [
        { id: 'layer-old', product_id: scope.productId, tenantId: 'tenant-a', branchId: 'branch-a', unit_cost: 800, created_at: 1000 },
        { id: 'layer-new', product_id: scope.productId, tenantId: 'tenant-a', branchId: 'branch-a', unit_cost: 950, created_at: 1200 }
      ]
    });
    expect(result?.price).toBe(950);
  });
});
describe('purchase stock cycle reference', () => {
  it('projects purchase 4, purchase 2, then sale 4 to a remaining balance of 2', () => {
    const product = { id: scope.productId, StockQuantity: 0 };
    const first = getProjectedAutocompleteStock(product, 'purchase', [{ productId: scope.productId, quantity: 4 }], 0);
    const second = getProjectedAutocompleteStock(product, 'purchase', [{ productId: scope.productId, quantity: 2 }], first);
    const final = getProjectedAutocompleteStock(product, 'sale', [{ productId: scope.productId, quantity: 4 }], second);
    expect([first, second, final]).toEqual([4, 6, 2]);
  });
});
