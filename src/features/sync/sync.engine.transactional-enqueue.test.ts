import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentSession } = vi.hoisted(() => ({
  getCurrentSession: vi.fn(() => ({
    isAuthenticated: true,
    token: 'test-token',
    tenantId: 'tenant-test',
    branchId: 'branch-test',
    user: { id: 'user-test', tenantId: 'tenant-test' },
  })),
}));

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession },
}));

vi.mock('./device.manager', () => ({
  DeviceManager: {
    getDeviceIdentity: () => ({ deviceId: 'device-test' }),
  },
}));

vi.mock('@/core/db', () => ({
  db: {},
  getCurrentUserSession: () => ({
    userId: 'user-test',
    tenantId: 'tenant-test',
    branchId: 'branch-test',
  }),
}));

import { DistributedSyncEngine, sortSyncMutationsByDependency } from './sync.engine';
import { persistPartnerWithOutbox } from '@/features/partners/services/partnerSyncPersistence';
import { mergePulledProduct, projectBranchStockToProducts, runProjectionBeforeCursor } from './productStockProjection';
import { hasScrolledInnerContainer } from '@/components/shared/PullToRefresh';

describe('DistributedSyncEngine transactional sale enqueue', () => {
  let localDb: Dexie;
  let engine: DistributedSyncEngine;

  beforeEach(async () => {
    localDb = new Dexie(`sale-sync-atomicity-${Math.random()}`);
    localDb.version(1).stores({
      invoices: '&id',
      customers: '&id, tenantId',
      suppliers: '&id, tenantId',
      inventoryTransactions: '&id',
      journalEntries: '&id',
      syncQueue: '++id, &idempotencyKey, mutationId, tenantId, userId',
      outbox: '++id, &mutationId, &idempotencyKey, status, type, operation, tenantId, userId',
    });
    await localDb.open();
    engine = new DistributedSyncEngine(localDb);
  });

  it.each(['syncQueue', 'outbox'])('rolls back invoice and all sync writes when %s.add fails', async (failingStore) => {
    const table = (localDb as any)[failingStore];
    const addSpy = vi.spyOn(table, 'add').mockRejectedValueOnce(new Error(`${failingStore.toUpperCase()}_WRITE_FAILED`));

    await expect(localDb.transaction('rw', [
      localDb.table('invoices'),
      localDb.table('inventoryTransactions'),
      localDb.table('journalEntries'),
      localDb.table('syncQueue'),
      localDb.table('outbox'),
    ], async () => {
      await localDb.table('invoices').add({ id: 'invoice-atomic-1' });
      await localDb.table('inventoryTransactions').add({ id: 'inventory-atomic-1', invoiceId: 'invoice-atomic-1' });
      await localDb.table('journalEntries').add({ id: 'journal-atomic-1', sourceId: 'invoice-atomic-1' });
      await engine.enqueueWithinTransaction(
        'POST',
        {
          invoiceNumber: 'INV-ATOMIC-1',
          type: 'SALE',
          totalAmount: 100,
          items: [{ productId: '11111111-1111-4111-8111-111111111111', qty: 1, price: 100 }],
        },
        'SALE',
        'sale-idempotency-atomic-1',
        { tenantId: 'tenant-test', branchId: 'branch-test' },
      );
    })).rejects.toThrow(`${failingStore.toUpperCase()}_WRITE_FAILED`);

    expect(await localDb.table('invoices').count()).toBe(0);
    expect(await localDb.table('inventoryTransactions').count()).toBe(0);
    expect(await localDb.table('journalEntries').count()).toBe(0);
    expect(await localDb.table('syncQueue').count()).toBe(0);
    expect(await localDb.table('outbox').count()).toBe(0);
    addSpy.mockRestore();
  });

  it('commits invoice, queue, and outbox together and preserves POST operation parity', async () => {
    await localDb.transaction('rw', [
      localDb.table('invoices'),
      localDb.table('syncQueue'),
      localDb.table('outbox'),
    ], async () => {
      await localDb.table('invoices').add({ id: 'invoice-atomic-2' });
      await engine.enqueueWithinTransaction(
        'POST',
        {
          invoiceNumber: 'INV-ATOMIC-2',
          type: 'SALE',
          totalAmount: 100,
          items: [{ productId: '11111111-1111-4111-8111-111111111111', qty: 1, price: 100 }],
          allocations: [{ invoiceId: 'invoice-atomic-2', amount: 35 }],
        },
        'SALE',
        'sale-idempotency-atomic-2',
        { tenantId: 'tenant-test', branchId: 'branch-test' },
      );
    });

    expect(await localDb.table('invoices').count()).toBe(1);
    expect(await localDb.table('syncQueue').count()).toBe(1);
    const outboxRows = await localDb.table('outbox').toArray();
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0].operation).toBe('POST');
    expect(outboxRows[0].type).toBe('POST');
    const queueRows = await localDb.table('syncQueue').toArray();
    expect(Array.isArray(queueRows[0].payload.allocations)).toBe(true);
    expect(queueRows[0].payload.allocations).toEqual([{ invoiceId: 'invoice-atomic-2', amount: 35 }]);
    expect(Array.isArray(outboxRows[0].payload.allocations)).toBe(true);
    expect(outboxRows[0].payload.allocations).toEqual([{ invoiceId: 'invoice-atomic-2', amount: 35 }]);
  });

  it('fails closed when called without an active transaction containing both sync stores', async () => {
    await expect(engine.enqueueWithinTransaction(
      'POST',
      { invoiceNumber: 'INV-ATOMIC-3', type: 'SALE', totalAmount: 100, items: [] },
      'SALE',
      'sale-idempotency-atomic-3',
      { tenantId: 'tenant-test', branchId: 'branch-test' },
    )).rejects.toThrow('SYNC_TRANSACTION_SCOPE_MISSING');
  });
  it('persists a customer and its queue/outbox pair atomically with one canonical UUID', async () => {
    const partnerId = '11111111-1111-4111-8111-111111111111';
    await persistPartnerWithOutbox({
      db: localDb,
      engine,
      entityType: 'CUSTOMER',
      partner: {
        id: partnerId,
        Customer_ID: 'legacy-customer-id',
        Customer_Name: 'Offline Customer',
        Phone: '777000111',
        Balance: 85,
        version: 1
      },
      tenantId: 'tenant-test',
      branchId: 'branch-test'
    });

    const customer = await localDb.table('customers').get(partnerId);
    expect(customer).toMatchObject({
      id: partnerId,
      Customer_ID: partnerId,
      Customer_Name: 'Offline Customer',
      tenantId: 'tenant-test',
      balance: 85,
      syncStatus: 'PENDING'
    });
    const queue = await localDb.table('syncQueue').toArray();
    const outbox = await localDb.table('outbox').toArray();
    expect(queue).toHaveLength(1);
    expect(outbox).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      entityType: 'CUSTOMER',
      operationType: 'CREATE',
      tenantId: 'tenant-test',
      branchId: 'branch-test'
    });
    expect(queue[0].payload).toMatchObject({ id: partnerId, name: 'Offline Customer' });
    expect(queue[0].payload).not.toHaveProperty('balance');
    expect(outbox[0]).toMatchObject({ entityType: 'CUSTOMER', status: 'PENDING' });
  });

  it('rolls back a supplier write when the paired outbox write fails', async () => {
    const addSpy = vi.spyOn((localDb as any).outbox, 'add').mockRejectedValueOnce(new Error('OUTBOX_WRITE_FAILED'));

    await expect(persistPartnerWithOutbox({
      db: localDb,
      engine,
      entityType: 'SUPPLIER',
      partner: { id: '22222222-2222-4222-8222-222222222222', Supplier_Name: 'Atomic Supplier' },
      tenantId: 'tenant-test',
      branchId: 'branch-test'
    })).rejects.toThrow('OUTBOX_WRITE_FAILED');

    expect(await localDb.table('suppliers').count()).toBe(0);
    expect(await localDb.table('syncQueue').count()).toBe(0);
    expect(await localDb.table('outbox').count()).toBe(0);
    addSpy.mockRestore();
  });

  it('prioritizes customer and supplier mutations before invoice mutations', () => {
    const sorted = sortSyncMutationsByDependency([
      { entityType: 'INVOICE', createdAt: '2026-12-15T00:00:00.000Z' },
      { entityType: 'SUPPLIER', createdAt: '2026-12-15T00:02:00.000Z' },
      { entityType: 'CUSTOMER', createdAt: '2026-12-15T00:03:00.000Z' }
    ]);
    expect(sorted.map(item => item.entityType)).toEqual(['SUPPLIER', 'CUSTOMER', 'INVOICE']);
  });

});


describe('P0 product pull metadata and branch stock projection', () => {
  it('preserves local catalog metadata and stock when the server product omits them', () => {
    const merged = mergePulledProduct(
      { id: 'p1', tenantId: 'tenant-test', categoryName: 'Antibiotics', categoryId: 'cat-1', DefaultUnit: 'box', MinLevel: 4, ExpiryDate: '2027-01-01', stock: 7, StockQuantity: 7, price: 12, cost: 8 },
      { id: 'p1', name: 'Amoxicillin', tenantId: 'tenant-test' },
      'tenant-test'
    );
    expect(merged).toMatchObject({
      Name: 'Amoxicillin', name: 'Amoxicillin',
      categoryName: 'Antibiotics', categoryId: 'cat-1', DefaultUnit: 'box', MinLevel: 4,
      ExpiryDate: '2027-01-01', stock: 7, StockQuantity: 7, UnitPrice: 12, price: 12, CostPrice: 8, cost: 8
    });
  });

  it('normalizes dual-case product values and respects an authoritative explicit zero', () => {
    const merged = mergePulledProduct(
      { id: 'p1', tenantId: 'tenant-test', stock: 9, StockQuantity: 9, price: 10, cost: 6 },
      { id: 'p1', Name: 'Zero Stock', UnitPrice: 0, CostPrice: 0, stockQuantity: 0 },
      'tenant-test'
    );
    expect(merged).toMatchObject({ Name: 'Zero Stock', name: 'Zero Stock', UnitPrice: 0, price: 0, CostPrice: 0, cost: 0, stock: 0, StockQuantity: 0 });
  });

  it('projects from the complete persisted branch layer set, not just newly received delta rows', async () => {
    const productRows = [{ id: 'p1', tenantId: 'tenant-test', stock: 99, StockQuantity: 99 }];
    const layerRows = [
      { id: 'old-layer', productId: 'p1', tenantId: 'tenant-test', branchId: 'branch-test', quantityRemaining: 3 },
      { id: 'new-delta-layer', productId: 'p1', tenantId: 'tenant-test', branchId: 'branch-test', quantityRemaining: 2 },
      { id: 'foreign-tenant', productId: 'p1', tenantId: 'tenant-other', branchId: 'branch-test', quantityRemaining: 100 },
      { id: 'foreign-branch', productId: 'p1', tenantId: 'tenant-test', branchId: 'branch-other', quantityRemaining: 80 }
    ];
    const productsTable = {
      where: (index: string) => ({ equals: (value: string) => ({ toArray: async () => productRows.filter(row => (row as any)[index] === value) }) }),
      bulkPut: async (rows: any[]) => { rows.forEach(row => Object.assign(productRows.find(item => item.id === row.id)!, row)); }
    };
    const inventoryLayersTable = { toArray: async () => layerRows };
    await projectBranchStockToProducts({
      productsTable, inventoryLayersTable, branchInventoryRows: [],
      tenantId: 'tenant-test', branchId: 'branch-test'
    });
    expect(productRows[0]).toMatchObject({ stock: 5, StockQuantity: 5 });
  });

  it('treats branch inventory zero as authoritative and excludes foreign-owned product rows', async () => {
    const productRows = [
      { id: 'p1', tenantId: 'tenant-test', stock: 9, StockQuantity: 9 },
      { id: 'p2', tenantId: 'tenant-other', stock: 88, StockQuantity: 88 }
    ];
    const productsTable = {
      where: (index: string) => ({ equals: (value: string) => ({ toArray: async () => productRows.filter(row => (row as any)[index] === value) }) }),
      bulkPut: async (rows: any[]) => { rows.forEach(row => Object.assign(productRows.find(item => item.id === row.id)!, row)); }
    };
    await projectBranchStockToProducts({
      productsTable,
      inventoryLayersTable: { toArray: async () => [{ id: 'layer', productId: 'p1', tenantId: 'tenant-test', branchId: 'branch-test', quantityRemaining: 9 }] },
      branchInventoryRows: [{ productId: 'p1', tenantId: 'tenant-test', branchId: 'branch-test', stockQuantity: 0 }],
      tenantId: 'tenant-test', branchId: 'branch-test'
    });
    expect(productRows[0]).toMatchObject({ stock: 0, StockQuantity: 0 });
    expect(productRows[1]).toMatchObject({ stock: 88, StockQuantity: 88 });
  });

  it('does not advance the pull cursor when product stock projection fails', async () => {
    let cursor = 12;
    await expect(runProjectionBeforeCursor(
      async () => { throw new Error('PRODUCT_PROJECTION_FAILED'); },
      () => { cursor = 99; }
    )).rejects.toThrow('PRODUCT_PROJECTION_FAILED');
    expect(cursor).toBe(12);
  });
});

describe('PullToRefresh nested scrolling guard', () => {
  const container = { scrollTop: 0 } as unknown as HTMLElement;
  it('detects a scrolled inner container but permits the top position', () => {
    const parent = { scrollTop: 0, parentElement: container } as unknown as HTMLElement;
    const inner = { scrollTop: 18, parentElement: parent } as unknown as HTMLElement;
    expect(hasScrolledInnerContainer(inner, container, 0)).toBe(true);
    (inner as any).scrollTop = 5;
    expect(hasScrolledInnerContainer(inner, container, 0)).toBe(false);
  });
  it('detects window scrolling independently of the nested element', () => {
    const target = { scrollTop: 0, parentElement: container } as unknown as HTMLElement;
    expect(hasScrolledInnerContainer(target, container, 6)).toBe(true);
    expect(hasScrolledInnerContainer(target, container, 5)).toBe(false);
  });
});


describe('P0 branch-scoped product stock cache reset', () => {
  it('clears previous-branch product stock when the active branch has no inventory rows', async () => {
    const productRows = [
      { id: 'stocked-elsewhere', tenantId: 'tenant-test', stock: 11, StockQuantity: 11 },
      { id: 'current-branch', tenantId: 'tenant-test', stock: 3, StockQuantity: 3 },
      { id: 'other-tenant', tenantId: 'tenant-other', stock: 50, StockQuantity: 50 }
    ];
    const productsTable = {
      where: (index: string) => ({ equals: (value: string) => ({ toArray: async () => productRows.filter(row => (row as any)[index] === value) }) }),
      bulkPut: async (rows: any[]) => { rows.forEach(row => Object.assign(productRows.find(item => item.id === row.id)!, row)); }
    };
    await projectBranchStockToProducts({
      productsTable,
      inventoryLayersTable: { toArray: async () => [{ id: 'current-layer', productId: 'current-branch', tenantId: 'tenant-test', branchId: 'branch-test', quantityRemaining: 3 }] },
      branchInventoryRows: [],
      tenantId: 'tenant-test',
      branchId: 'branch-test'
    });
    expect(productRows[0]).toMatchObject({ stock: 0, StockQuantity: 0 });
    expect(productRows[1]).toMatchObject({ stock: 3, StockQuantity: 3 });
    expect(productRows[2]).toMatchObject({ stock: 50, StockQuantity: 50 });
  });
});
