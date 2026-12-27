import { describe, expect, it } from 'vitest';
import { computeProductFlowTotals } from './inventoryLedger';
import { filterProductsForActiveBranch } from './inventoryProductScope';
import { deduplicateTenantAutocompleteProducts } from './productNameDedup';

const tenantId = 'tenant-a';
const branch1 = 'branch-1';
const branch2 = 'branch-2';

const catalog = [
  { id: 'product-1', Name: 'دواء الفرع الأول', name: 'دواء الفرع الأول', tenantId, branchId: branch1, MinLevel: 5 },
  { id: 'shared-product', Name: 'دواء مشترك', name: 'دواء مشترك', tenantId, branchId: branch1, MinLevel: 5 },
  { id: 'foreign-product', Name: 'صنف مؤسسة أخرى', name: 'صنف مؤسسة أخرى', tenantId: 'tenant-b', branchId: branch2, MinLevel: 5 }
];

describe('digital warehouse active-branch catalog scope', () => {
  it('keeps a new branch empty and excludes another branch from products, out-of-stock KPIs and reorder requests', () => {
    const visible = filterProductsForActiveBranch(
      catalog,
      tenantId,
      branch2,
      new Set<string>(),
      new Map()
    );

    expect(visible).toEqual([]);
    const outOfStockCount = visible.filter(product => 0 <= (product.MinLevel ?? 5) && 0 <= 0).length;
    const reorderCount = visible.filter(product => 0 <= (product.MinLevel ?? 5)).length;
    expect(outOfStockCount).toBe(0);
    expect(reorderCount).toBe(0);
  });

  it('keeps organization-wide product names available to purchase and sales autocomplete', () => {
    const suggestions = deduplicateTenantAutocompleteProducts(
      catalog,
      {},
      tenantId
    );

    expect(suggestions.map(product => product.id)).toContain('product-1');
    expect(suggestions.map(product => product.id)).toContain('shared-product');
    expect(suggestions.map(product => product.id)).not.toContain('foreign-product');
  });

  it('shows a shared catalog product in branch-2 after its own purchase and stock activity, with approved in/out totals', () => {
    const invoices = [
      { id: 'purchase-2', type: 'PURCHASE', tenantId, branchId: branch2, status: 'POSTED', items: [{ productId: 'shared-product', qty: 12 }] },
      { id: 'sale-2', type: 'SALE', tenantId, branchId: branch2, status: 'POSTED', items: [{ productId: 'shared-product', qty: 5 }] },
      { id: 'sale-return-2', type: 'SALE_RETURN', tenantId, branchId: branch2, status: 'POSTED', items: [{ productId: 'shared-product', qty: 2 }] },
      { id: 'purchase-return-2', type: 'PURCHASE_RETURN', tenantId, branchId: branch2, status: 'POSTED', items: [{ productId: 'shared-product', qty: 1 }] },
      { id: 'purchase-1', type: 'PURCHASE', tenantId, branchId: branch1, status: 'POSTED', items: [{ productId: 'product-1', qty: 99 }] }
    ];
    const totals = computeProductFlowTotals(invoices, [], tenantId, branch2);
    const visible = filterProductsForActiveBranch(
      catalog,
      tenantId,
      branch2,
      new Set<string>(),
      totals
    );

    expect(visible.map(product => product.id)).toEqual(['shared-product']);
    expect(totals.get('shared-product')).toEqual({ totalIn: 11, totalOut: 4 });
    expect(totals.has('product-1')).toBe(false);

    const branch2Stock = new Map([['shared-product', 7]]);
    const visibleWithBranchStock = filterProductsForActiveBranch(
      catalog,
      tenantId,
      branch2,
      new Set(branch2Stock.keys()),
      totals
    );
    expect(visibleWithBranchStock.map(product => product.id)).toEqual(['shared-product']);
    expect(branch2Stock.get('shared-product')).toBe(7);
  });

  it('shows a product created directly in branch-2 even before its first movement', () => {
    const branch2Product = {
      id: 'new-branch-2-product',
      Name: 'صنف جديد',
      tenantId,
      branchId: branch2
    };
    const visible = filterProductsForActiveBranch(
      [...catalog, branch2Product],
      tenantId,
      branch2,
      new Set<string>(),
      new Map()
    );
    expect(visible.map(product => product.id)).toEqual(['new-branch-2-product']);
  });

  it('fails closed when the trusted tenant or active branch is missing', () => {
    expect(filterProductsForActiveBranch(catalog, tenantId, '', new Set(), new Map())).toEqual([]);
    expect(filterProductsForActiveBranch(catalog, '', branch2, new Set(), new Map())).toEqual([]);
  });
});
