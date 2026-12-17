import { describe, expect, it } from 'vitest';
import {
  buildExpiryReportRows,
  formatExpiryDisplayDate,
  buildFifoCostIndex,
  calculateRunningBalances,
  createInvoiceItemCostResolver,
  matchesExpiryDateRange,
  readReportCollection,
  resolveInvoiceItemProductId
} from './reportCalculations';

const scope = { tenantId: 'tenant-A', branchId: 'branch-A', canViewCrossBranch: false };

describe('report calculations', () => {
  it('keeps running balances keyed by product id when item names change and avoids key collisions', () => {
    const result = calculateRunningBalances([
      { productId: 'P-1', itemName: 'اسم قديم', qty: 5 },
      { productId: 'P-1', itemName: 'اسم جديد', qty: -2 },
      { productId: null, itemName: 'P-1', qty: 7 }
    ]);
    expect(result.map(row => row.balance)).toEqual([5, 3, 7]);
  });

  it('resolves product ids only from product_id or productId', () => {
    expect(resolveInvoiceItemProductId({ id: 'LINE-1' })).toBeNull();
    expect(resolveInvoiceItemProductId({ product_id: 'P-1', id: 'LINE-1' })).toBe('P-1');
    expect(resolveInvoiceItemProductId({ productId: 'P-2', id: 'LINE-2' })).toBe('P-2');
  });

  it('rejects FIFO rows from another tenant and rows without tenant identity', () => {
    const index = buildFifoCostIndex([
      { sale_id: 'S-1', product_id: 'P-1', tenant_id: 'tenant-A', quantity_consumed: 2, unit_cost: 10 },
      { sale_id: 'S-1', product_id: 'P-1', tenant_id: 'tenant-B', quantity_consumed: 5, unit_cost: 99 },
      { sale_id: 'S-1', product_id: 'P-1', quantity_consumed: 8, unit_cost: 77 }
    ], 'tenant-A');
    expect(index.get(JSON.stringify(['S-1', 'P-1']))?.totalFifoCost).toBe(20);
    expect(index.get(JSON.stringify(['S-1', 'P-1']))?.totalFifoQty).toBe(2);
  });

  it('supports snake/camel aliases for sale and product ids', () => {
    const index = buildFifoCostIndex([
      { saleId: 'S-1', item_id: 'P-1', tenantId: 'tenant-A', quantity_consumed: 1, unit_cost: 4 },
      { invoice_id: 'S-2', product_id: 'P-2', tenant_id: 'tenant-A', quantity_consumed: 2, unit_cost: 5 }
    ], 'tenant-A');
    expect(index.has(JSON.stringify(['S-1', 'P-1']))).toBe(true);
    expect(index.has(JSON.stringify(['S-2', 'P-2']))).toBe(true);
  });

  it('calculates weighted FIFO unit cost and allocates duplicate lines by quantity', () => {
    const index = buildFifoCostIndex([
      { sale_id: 'S-1', product_id: 'P-1', tenant_id: 'tenant-A', quantity_consumed: 2, unit_cost: 10 },
      { sale_id: 'S-1', product_id: 'P-1', tenant_id: 'tenant-A', quantity_consumed: 3, unit_cost: 20 }
    ], 'tenant-A');
    const resolve = createInvoiceItemCostResolver(index);
    const first = resolve('S-1', { productId: 'P-1', qty: 2 }, { CostPrice: 100 });
    const second = resolve('S-1', { product_id: 'P-1', qty: 3 }, { CostPrice: 100 });
    expect(index.get(JSON.stringify(['S-1', 'P-1']))?.weightedUnitCost).toBe(16);
    expect(first.cost).toBe(32);
    expect(second.cost).toBe(48);
    expect(first.source).toBe('FIFO');
  });

  it('preserves negative return sign and uses fallback only for partial uncovered quantity', () => {
    const index = buildFifoCostIndex([
      { sale_id: 'S-1', product_id: 'P-1', tenant_id: 'tenant-A', quantity_consumed: 2, unit_cost: 10 }
    ], 'tenant-A');
    const resolve = createInvoiceItemCostResolver(index);
    const partial = resolve('S-1', { productId: 'P-1', qty: 4 }, { CostPrice: 30 });
    expect(partial.cost).toBe(80);
    expect(partial.fifoCoveredQty).toBe(2);
    expect(partial.fallbackQty).toBe(2);
    expect(partial.source).toBe('FIFO');
    expect(partial.fallbackSource).toBe('PRODUCT_CURRENT_COST');
    const returned = createInvoiceItemCostResolver(index)('S-1', { productId: 'P-1', qty: -2 });
    expect(returned.cost).toBe(-20);
  });

  it('distinguishes failed collection reads from successful empty reads', async () => {
    const empty = await readReportCollection(async () => []);
    const failed = await readReportCollection(async () => { throw new Error('storage unavailable'); });
    expect(empty).toEqual({ status: 'ready', data: [] });
    expect(failed.status).toBe('error');
  });

  it('creates one row per active tenant/branch batch and never uses organization stock for a branch user', () => {
    const rows = buildExpiryReportRows(
      [{ id: 'P-1', tenantId: 'tenant-A', Name: 'دواء' }],
      [
        { id: 'B-1', productId: 'P-1', tenantId: 'tenant-A', branchId: 'branch-A', quantity: 3, expiryDate: '2027-01-01', batchNumber: 'LOT-A' },
        { id: 'B-2', productId: 'P-1', tenantId: 'tenant-A', branchId: 'branch-A', quantity: 4, expiryDate: '2027-02-01', batchNumber: 'LOT-B' },
        { id: 'B-3', productId: 'P-1', tenantId: 'tenant-A', branchId: 'branch-B', quantity: 99, expiryDate: '2027-03-01' },
        { id: 'B-4', productId: 'P-1', tenantId: 'tenant-B', branchId: 'branch-A', quantity: 88, expiryDate: '2027-04-01' },
        { id: 'B-5', productId: 'P-1', branchId: 'branch-A', quantity: 77, expiryDate: '2027-05-01' }
      ],
      [{ id: 'BI-1', productId: 'P-1', tenantId: 'tenant-A', branchId: 'branch-A', stockQuantity: 12 }],
      scope,
      new Date('2026-12-11T00:00:00Z').getTime()
    );
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.qty)).toEqual([3, 4]);
    expect(rows.map(row => row.batchNumber)).toEqual(['LOT-A', 'LOT-B']);

    const fallback = buildExpiryReportRows(
      [{ id: 'P-1', tenantId: 'tenant-A', Name: 'دواء', StockQuantity: 999, ExpiryDate: '2027-01-01' }],
      [],
      [{ id: 'BI-1', productId: 'P-1', tenantId: 'tenant-A', branchId: 'branch-A', stockQuantity: 12 },
       { id: 'BI-2', productId: 'P-1', tenantId: 'tenant-A', branchId: 'branch-B', stockQuantity: 50 }],
      scope,
      new Date('2026-12-11T00:00:00Z').getTime()
    );
    const fallbackRow = fallback[0];
    expect(fallbackRow?.qty).toBe(12);
    expect(fallbackRow?.qty).not.toBe(999);
    expect(fallbackRow?.expiryDate).toBe('2027-01-01');
  });

  it('formats expiry dates for display while preserving missing values and raw calculations', () => {
    const sourceRow = {
      id: 'B-1',
      productId: 'P-1',
      name: 'دواء',
      qty: 2,
      expiryDate: '2027-10-01',
      batchNumber: 'LOT-1',
      daysUntil: 100,
      status: 'valid' as const,
      unit: 'علبة'
    };
    expect(formatExpiryDisplayDate(sourceRow.expiryDate)).toBe('2027/10/01');
    expect(formatExpiryDisplayDate('')).toBe('غير محدد');
    expect(formatExpiryDisplayDate(null)).toBe('غير محدد');
    expect(formatExpiryDisplayDate(undefined)).toBe('غير محدد');
    expect(formatExpiryDisplayDate('غير محدد')).toBe('غير محدد');
    expect(sourceRow.expiryDate).toBe('2027-10-01');
    expect(sourceRow.status).toBe('valid');
    expect(sourceRow.daysUntil).toBe(100);
    expect(matchesExpiryDateRange(sourceRow.expiryDate, '2027-01-01', '2027-12-31')).toBe(true);
  });

  it('excludes unspecified expiry dates whenever a date filter is active', () => {
    expect(matchesExpiryDateRange('غير محدد', '2026-01-01', '')).toBe(false);
    expect(matchesExpiryDateRange('2027-01-01', '2026-01-01', '2027-12-31')).toBe(true);
  });
});
