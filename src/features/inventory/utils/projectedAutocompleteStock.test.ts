import { describe, expect, it } from 'vitest';
import { getProjectedAutocompleteStock } from './projectedAutocompleteStock';
import { resolveLiveStockForProducts } from './resolveLiveStockForProducts';

const projectWithOptions = getProjectedAutocompleteStock as unknown as (
  product: any,
  mode: 'purchase' | 'sale',
  invoiceItems?: any[],
  liveStock?: number | null,
  options?: { isReturnMode?: boolean; draftQty?: number | string; excludeItemId?: string | null }
) => number;

describe('purchase and sales autocomplete stock projection', () => {
  const product = { id: 'product-a', stock: 10, StockQuantity: 10 };
  const invoiceItems = [
    { id: 'line-a', productId: 'product-a', qty: 2 },
    { id: 'line-b', product_id: 'product-a', quantity: 3 },
    { productId: 'product-b', qty: 50 }
  ];

  it('adds unsaved purchase quantities to the current stock without mutating the product', () => {
    expect(getProjectedAutocompleteStock(product, 'purchase', invoiceItems)).toBe(15);
    expect(product.StockQuantity).toBe(10);
    expect(product.stock).toBe(10);
  });

  it('subtracts unsaved sales quantities from the current stock', () => {
    expect(getProjectedAutocompleteStock(product, 'sale', invoiceItems, 10)).toBe(5);
  });

  it('does not use product master stock as a sales fallback when live FIFO stock is absent', () => {
    expect(getProjectedAutocompleteStock(product, 'sale', invoiceItems)).toBe(-5);
  });

  it('returns the live stock when the product is not in the current invoice', () => {
    expect(getProjectedAutocompleteStock({ id: 'product-c', stock: 7 }, 'purchase', invoiceItems)).toBe(7);
  });

  it('supports legacy product and invoice quantity field names', () => {
    expect(getProjectedAutocompleteStock(
      { id: 'product-a', StockQuantity: 4 },
      'purchase',
      [{ product_id: 'product-a', qty: 3 }]
    )).toBe(7);
  });

  it.each(['sale', 'purchase'] as const)(
    'uses liveStock as the authoritative base for %s even when product stock is zero',
    mode => {
      expect(projectWithOptions(
        { id: 'product-a', StockQuantity: 0, stock: 0 },
        mode,
        [],
        4
      )).toBe(4);
    }
  );

  it.each([
    ['sale', false, 8],
    ['sale', true, 12],
    ['purchase', false, 12],
    ['purchase', true, 8]
  ] as const)(
    'projects draft quantity with the correct sign for %s return=%s',
    (mode, isReturnMode, expected) => {
      expect(projectWithOptions(
        { id: 'product-a', StockQuantity: 10 },
        mode,
        [],
        10,
        { isReturnMode, draftQty: 2 }
      )).toBe(expected);
    }
  );

  it('excludes the edited invoice line from pending quantity before applying draft quantity', () => {
    expect(projectWithOptions(
      { id: 'product-a', StockQuantity: 10 },
      'sale',
      invoiceItems,
      10,
      { draftQty: 4, excludeItemId: 'line-a' }
    )).toBe(3);
  });
});


describe('resolveLiveStockForProducts', () => {
  const makeTable = (records: any[]) => ({
    where: (index: string) => ({
      anyOf: (ids: string[]) => ({
        toArray: async () => records.filter(record => ids.includes(String(record[index] || '')))
      })
    })
  });

  const scopedDependencies = (layers: any[], batches: any[]) => ({
    db: {
      inventory_layers: makeTable(layers),
      medicineBatches: makeTable(batches)
    },
    getCurrentUserSession: () => ({ tenantId: 'tenant-a', branchId: 'branch-a' })
  });

  it('uses the same branch-scoped FIFO layer and batch balance for dropdown and modal', async () => {
    const layers = [
      { id: 'layer-a', item_id: 'product-a', productId: 'product-a', tenantId: 'tenant-a', branchId: 'branch-a', quantity_remaining: 4 },
      { id: 'layer-other-tenant', item_id: 'product-a', tenantId: 'tenant-b', branchId: 'branch-a', quantity_remaining: 90 },
      { id: 'layer-other-branch', item_id: 'product-a', tenantId: 'tenant-a', branchId: 'branch-b', quantity_remaining: 70 }
    ];
    const batches = [
      { id: 'batch-a', productId: 'product-a', tenantId: 'tenant-a', branchId: 'branch-a', quantity: 4, expiryDate: '2099-12-31' },
      { id: 'batch-other-tenant', productId: 'product-a', tenantId: 'tenant-b', branchId: 'branch-a', quantity: 90, expiryDate: '2099-12-31' },
      { id: 'batch-other-branch', productId: 'product-a', tenantId: 'tenant-a', branchId: 'branch-b', quantity: 70, expiryDate: '2099-12-31' }
    ];
    const dependencies = scopedDependencies(layers, batches);

    const dropdownStock = await resolveLiveStockForProducts(
      [{ id: 'product-a', StockQuantity: 0 }],
      'sale',
      dependencies
    );
    const modalStock = await resolveLiveStockForProducts(
      [{ id: 'product-a', StockQuantity: 0 }],
      'purchase',
      dependencies
    );

    expect(dropdownStock['product-a']).toBe(4);
    expect(modalStock['product-a']).toBe(4);
  });

  it('counts legacy FIFO layers without branch metadata and excludes explicitly foreign-branch layers', async () => {
    const layers = [
      { id: 'legacy-layer', item_id: 'product-a', tenantId: 'tenant-a', quantity_remaining: 4 },
      { id: 'foreign-branch-layer', item_id: 'product-a', tenantId: 'tenant-a', branchId: 'branch-b', quantity_remaining: 80 }
    ];
    const dependencies = scopedDependencies(layers, []);

    await expect(resolveLiveStockForProducts([{ id: 'product-a' }], 'sale', dependencies))
      .resolves.toEqual({ 'product-a': 4 });
    await expect(resolveLiveStockForProducts([{ id: 'product-a' }], 'purchase', dependencies))
      .resolves.toEqual({ 'product-a': 4 });
  });

  it('fails closed when tenant batches exist only in a different branch', async () => {
    const layers = [
      { id: 'layer-a', item_id: 'product-a', tenantId: 'tenant-a', quantity_remaining: 4 }
    ];
    const batches = [
      { id: 'batch-foreign', productId: 'product-a', tenantId: 'tenant-a', branchId: 'branch-b', quantity: 4, expiryDate: '2099-12-31' }
    ];

    await expect(resolveLiveStockForProducts(
      [{ id: 'product-a' }],
      'sale',
      scopedDependencies(layers, batches)
    )).resolves.toEqual({ 'product-a': 0 });
  });

  it('fails closed when the active tenant context is unavailable', async () => {
    const dependencies = {
      db: {
        inventory_layers: makeTable([{ id: 'layer-a', item_id: 'product-a', tenantId: 'tenant-a', quantity_remaining: 4 }]),
        medicineBatches: makeTable([])
      },
      getCurrentUserSession: () => ({ tenantId: null, branchId: 'branch-a' })
    };

    await expect(resolveLiveStockForProducts([{ id: 'product-a' }], 'purchase', dependencies))
      .resolves.toEqual({ 'product-a': 0 });
  });
  it('uses only batch rows referenced by the active branch FIFO layers when batch rows have no branch field', async () => {
    const layers = [
      { id: 'layer-branch-a', item_id: 'product-a', productId: 'product-a', batchId: 'batch-branch-a', tenantId: 'tenant-a', branchId: 'branch-a', quantity_remaining: 4 }
    ];
    const batches = [
      { id: 'batch-branch-a', productId: 'product-a', tenantId: 'tenant-a', quantity: 0, expiryDate: '2099-12-31' },
      { id: 'batch-branch-b', productId: 'product-a', tenantId: 'tenant-a', quantity: 100, expiryDate: '2099-12-31' }
    ];

    await expect(resolveLiveStockForProducts(
      [{ id: 'product-a' }],
      'sale',
      scopedDependencies(layers, batches)
    )).resolves.toEqual({ 'product-a': 0 });
  });

});
