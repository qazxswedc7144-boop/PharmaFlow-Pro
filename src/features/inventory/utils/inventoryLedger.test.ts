import { describe, expect, it } from 'vitest';
import { buildLedgerRows, computeProductFlowTotals, filterLedgerRows } from './inventoryLedger';
import { formatInventoryMovementTypeLabel } from './formatInventoryMovementTypeLabel';
import { computeWarehouseStockByProduct } from './warehouseStockByProduct';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const scope = { tenantId: 'tenant-a', branchId: 'branch-a' };
const invoice = (id: string, type: string, qty: number, extra: Record<string, unknown> = {}) => ({
  id, type, ...scope, status: 'POSTED', items: [{ productId: 'p1', qty }], ...extra
});

describe('computeProductFlowTotals', () => {
  it('aggregates purchases, sales and returns using digital inventory in/out columns', () => {
    const result = computeProductFlowTotals([
      invoice('p', 'PURCHASE', 10), invoice('s', 'SALE', 4),
      invoice('sr', 'SALE_RETURN', 2), invoice('pr', 'PURCHASE_RETURN', 1)
    ], [], scope.tenantId, scope.branchId);
    expect(result.get('p1')).toEqual({ totalIn: 10, totalOut: 3 });
  });
  it('keeps the full purchase-sale-return-purchase-return cycle in the approved columns', () => {
    const invoices: ReturnType<typeof invoice>[] = [];
    const totals = () => computeProductFlowTotals(invoices, [], scope.tenantId, scope.branchId).get('p1');
    invoices.push(invoice('cycle-purchase', 'PURCHASE', 4));
    expect(totals()).toEqual({ totalIn: 4, totalOut: 0 });
    invoices.push(invoice('cycle-sale', 'SALE', 4));
    expect(totals()).toEqual({ totalIn: 4, totalOut: 4 });
    invoices.push(invoice('cycle-sale-return', 'SALE_RETURN', 4));
    expect(totals()).toEqual({ totalIn: 4, totalOut: 0 });
    invoices.push(invoice('cycle-purchase-return', 'RETURN_PURCHASE', 4));
    expect(totals()).toEqual({ totalIn: 4, totalOut: 4 });
  });
  it('counts signed manual adjustments and excludes invoice mirrors', () => {
    const result = computeProductFlowTotals([], [
      { ...scope, type: 'ADJUSTMENT', productId: 'p1', QuantityChange: 5 },
      { ...scope, type: 'ADJUSTMENT', productId: 'p1', QuantityChange: -3 },
      { ...scope, type: 'SALE', productId: 'p1', QuantityChange: -7, sourceDocId: 'sale-1', sourceDocType: 'SALE' }
    ], scope.tenantId, scope.branchId);
    expect(result.get('p1')).toEqual({ totalIn: 5, totalOut: 3 });
  });
  it('excludes invalid status, deleted and cross-scope documents', () => {
    const result = computeProductFlowTotals([
      invoice('a', 'PURCHASE', 10), invoice('b', 'PURCHASE', 10, { status: 'CANCELLED' }),
      invoice('c', 'PURCHASE', 10, { status: 'DRAFT' }), invoice('d', 'PURCHASE', 10, { status: 'VOID' }), invoice('deleted', 'PURCHASE', 10, { status: 'DELETED' }), invoice('soft', 'PURCHASE', 10, { isDeleted: true }),
      { ...invoice('e', 'PURCHASE', 10), tenantId: 'tenant-b' },
      { ...invoice('f', 'PURCHASE', 10), branchId: 'branch-b' },
      { id: 'legacy-unscoped', type: 'PURCHASE', items: [{ productId: 'p1', qty: 99 }] }
    ], [], scope.tenantId, scope.branchId);
    expect(result.get('p1')).toEqual({ totalIn: 10, totalOut: 0 });
  });
  it('deduplicates canonical and legacy copies', () => {
    const result = computeProductFlowTotals([
      invoice('same', 'PURCHASE', 6),
      { ...invoice('same', 'PURCHASE', 6), purchase_id: 'same' }
    ], [], scope.tenantId, scope.branchId);
    expect(result.get('p1')?.totalIn).toBe(6);
  });
  it('counts explicit transfers into or out of the active branch only', () => {
    const result = computeProductFlowTotals([], [
      { ...scope, type: 'TRANSFER', productId: 'p1', QuantityChange: 3, fromBranchId: 'branch-b', toBranchId: 'branch-a' },
      { ...scope, type: 'TRANSFER', productId: 'p1', QuantityChange: -2 }
    ], scope.tenantId, scope.branchId);
    expect(result.get('p1')).toEqual({ totalIn: 3, totalOut: 0 });
  });
  it('fails closed without tenant and branch', () => {
    expect(() => computeProductFlowTotals([], [], '', scope.branchId)).toThrow();
    expect(() => computeProductFlowTotals([], [], scope.tenantId, '')).toThrow();
  });
  it('handles thousands of invoice items in a single in-memory pass', () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({ productId: `p${i % 100}`, qty: 1 }));
    const result = computeProductFlowTotals([{ ...scope, id: 'large', type: 'PURCHASE', status: 'POSTED', items }], [], scope.tenantId, scope.branchId);
    expect(result.size).toBe(100);
    expect(result.get('p1')?.totalIn).toBe(50);
  });
});

describe('ledger rows and labels', () => {
  it('formats dates, running balances and hides UUIDs', () => {
    const rows = buildLedgerRows([
      { id: '2', type: 'SALE', date: '2026-02-02', quantityChange: -3, partyName: 'عميل', documentId: '12345678-1234-4234-9234-123456789012' },
      { id: '1', type: 'PURCHASE', date: '2026-02-01', quantityChange: 5, partyName: 'مورد', documentId: 'INV-12' }
    ], 12);
    expect(rows[0]?.balanceAfter).toBe(12);
    expect(rows[1]?.balanceAfter).toBe(15);
    expect(rows[0]?.dateFormatted).toBe('2026/02/02');
    expect(rows[0]?.partyDisplay).not.toMatch(/[0-9a-f]{8}-[0-9a-f-]{27}/i);
  });
  it('uses deterministic tie breaking', () => {
    const rows = buildLedgerRows([
      { id: 'z', type: 'SALE', date: '2026-01-01', quantityChange: -1 },
      { id: 'a', type: 'SALE', date: '2026-01-01', quantityChange: -1 }
    ], 8);
    expect(rows.map(row => row.id)).toEqual(['a', 'z']);

    const duplicateIds = buildLedgerRows([
      { id: 'same', type: 'SALE', date: '2026-01-01', quantityChange: -1, partyName: 'first' },
      { id: 'same', type: 'SALE', date: '2026-01-01', quantityChange: -1, partyName: 'second' }
    ], 8);
    expect(duplicateIds.map(row => row.partyDisplay)).toEqual(['first', 'second']);
  });

  it('sorts same-day movements by exact creation time and rebuilds balances from current stock', () => {
    const rows = buildLedgerRows([
      { id: 'purchase', type: 'PURCHASE', date: '2026-12-23', createdAt: '2026-12-23T09:00:00.000Z', quantityChange: 4 },
      { id: 'sale', type: 'SALE', date: '2026-12-23', createdAt: '2026-12-23T10:00:00.000Z', quantityChange: -4 },
      { id: 'sale-return-1', type: 'SALE_RETURN', date: '2026-12-23', createdAt: '2026-12-23T11:00:00.000Z', quantityChange: 2 },
      { id: 'sale-return-2', type: 'SALE_RETURN', date: '2026-12-23', createdAt: '2026-12-23T12:00:00.000Z', quantityChange: 2 },
      { id: 'purchase-return', type: 'PURCHASE_RETURN', date: '2026-12-23', createdAt: '2026-12-23T13:00:00.000Z', quantityChange: -4 }
    ], 0);

    expect(rows.map(row => row.typeLabel)).toEqual([
      'مرتجع مشتريات', 'مرتجع مبيعات', 'مرتجع مبيعات', 'مبيعات', 'مشتريات'
    ]);
    expect(rows.map(row => row.balanceAfter)).toEqual([0, 4, 2, 0, 4]);
  });

  it('sorts by document day before creation time across different days', () => {
    const rows = buildLedgerRows([
      { id: 'new-day', type: 'SALE', date: '2026-12-24', createdAt: '2026-12-24T08:00:00.000Z', quantityChange: -2 },
      { id: 'old-day', type: 'PURCHASE', date: '2026-12-23', createdAt: '2026-12-23T23:00:00.000Z', quantityChange: 5 }
    ], 3);

    expect(rows.map(row => row.id)).toEqual(['new-day', 'old-day']);
    expect(rows.map(row => row.balanceAfter)).toEqual([3, 5]);
  });

  it('handles missing and invalid creation times without producing unstable comparisons', () => {
    const rows = buildLedgerRows([
      { id: 'missing-time', type: 'SALE', date: '2026-12-23', quantityChange: -1 },
      { id: 'valid-time', type: 'SALE', date: '2026-12-23', createdAt: '2026-12-23T15:00:00.000Z', quantityChange: -1 },
      { id: 'invalid-time', type: 'SALE', date: '2026-12-23', createdAt: 'not-a-date', quantityChange: -1 }
    ], 0);

    expect(rows.map(row => row.id)).toEqual(['valid-time', 'invalid-time', 'missing-time']);
    expect(rows.every(row => Number.isFinite(row.balanceAfter))).toBe(true);
  });

  it('filters Arabic, English, date, party and notes', () => {
    const rows = buildLedgerRows([{ id: '1', type: 'SALE_RETURN', date: '2026-03-04', quantityChange: 1, partyName: 'عميل أحمد', notes: 'مرتجع تالف' }], 4);
    expect(filterLedgerRows(rows, 'مرتجع')).toHaveLength(1);
    expect(filterLedgerRows(rows, '2026/03')).toHaveLength(1);
    expect(filterLedgerRows(rows, 'أحمد')).toHaveLength(1);
    expect(filterLedgerRows(rows, 'تالف')).toHaveLength(1);
    expect(filterLedgerRows(rows, 'sale')).toHaveLength(0);
  });
  it('labels both return types in Arabic', () => {
    expect(formatInventoryMovementTypeLabel('PURCHASE_RETURN')).toBe('مرتجع مشتريات');
    expect(formatInventoryMovementTypeLabel('SALE_RETURN')).toBe('مرتجع مبيعات');
  });
});

 
describe('computeWarehouseStockByProduct', () => {
  it('uses warehouseStock even when legacy branchInventory carries a different quantity', () => {
    const warehouseStock = [{ tenantId: 'tenant-a', branchId: 'branch-a', productId: 'p1', quantity: 7 }];
    const legacyBranchInventory = [{ tenantId: 'tenant-a', branchId: 'branch-a', productId: 'p1', stockQuantity: 99 }];
    const result = computeWarehouseStockByProduct(warehouseStock, scope.tenantId, scope.branchId);
    expect(result.get('p1')).toBe(7);
    const moduleSource = readFileSync(resolve(process.cwd(), 'src/features/inventory/pages/InventoryModule.tsx'), 'utf8');
    expect(moduleSource).toContain('computeWarehouseStockByProduct(');
    expect(moduleSource).not.toContain('db.branchInventory.toArray()');
    expect(legacyBranchInventory[0]?.stockQuantity).not.toBe(result.get('p1'));
  });

  it('sums multiple warehouseStock records for the same product and exact branch', () => {
    const result = computeWarehouseStockByProduct([
      { tenantId: 'tenant-a', branchId: 'branch-a', productId: 'p1', quantity: 4 },
      { tenantId: 'tenant-a', branchId: 'branch-a', productId: 'p1', quantity: 6 },
      { tenantId: 'tenant-a', branchId: 'branch-a', productId: 'p2', quantity: 3 }
    ], scope.tenantId, scope.branchId);
    expect(result.get('p1')).toBe(10);
    expect(result.get('p2')).toBe(3);
  });

  it('excludes other tenants, other branches, missing scope and conflicting aliases', () => {
    const result = computeWarehouseStockByProduct([
      { tenantId: 'tenant-a', branchId: 'branch-a', productId: 'p1', quantity: 5 },
      { tenantId: 'tenant-b', branchId: 'branch-a', productId: 'p1', quantity: 100 },
      { tenantId: 'tenant-a', branchId: 'branch-b', productId: 'p1', quantity: 200 },
      { tenantId: 'tenant-a', productId: 'p1', quantity: 300 },
      { tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a', productId: 'p1', quantity: 400 },
      { tenantId: 'tenant-a', branchId: 'branch-a', branch_id: 'branch-b', productId: 'p1', quantity: 500 }
    ], scope.tenantId, scope.branchId);
    expect(result.get('p1')).toBe(5);
  });

  it('fails closed when the active tenant or branch is missing', () => {
    expect(() => computeWarehouseStockByProduct([], '', scope.branchId)).toThrow('WAREHOUSE_STOCK_SCOPE_REQUIRED');
    expect(() => computeWarehouseStockByProduct([], scope.tenantId, '')).toThrow('WAREHOUSE_STOCK_SCOPE_REQUIRED');
  });
});
