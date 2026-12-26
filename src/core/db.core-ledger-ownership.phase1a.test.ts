// @vitest-environment node
import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PharmaFlowDB } from './db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { SharedAutomationActions } from '@/services/system/SharedAutomationActions';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: vi.fn() }
}));

const sessionFor = (tenantId: string, branchId: string) => ({
  isAuthenticated: true,
  token: `test-token-${tenantId}-${branchId}`,
  tenantId,
  branchId,
  user: { id: `user-${tenantId}`, tenantId, branchId, User_Email: 'operator@example.test' }
});

const setSession = (tenantId?: string, branchId?: string) => {
  vi.mocked(TokenProvider.getCurrentSession).mockReturnValue(
    tenantId && branchId ? sessionFor(tenantId, branchId) as any : {
      isAuthenticated: false, token: null, tenantId: undefined, branchId: undefined, user: null
    } as any
  );
};

const indexKeys = (table: { schema: { indexes: Array<{ keyPath?: string | string[] }> } }) =>
  new Set(table.schema.indexes.map(index =>
    Array.isArray(index.keyPath) ? `[${index.keyPath.join('+')}]` : String(index.keyPath)
  ));

describe('PR-1A core ledger tenant/branch ownership', () => {
  let testDb: PharmaFlowDB | undefined;

  beforeEach(async () => {
    setSession('tenant-a', 'branch-a');
    testDb = new PharmaFlowDB(`pharmaflow-core-ledger-ownership-${Math.random().toString(36).slice(2)}`);
    await testDb.open();
  });

  afterEach(async () => {
    if (!testDb) return;
    testDb.close();
    await testDb.delete();
    testDb = undefined;
  });

  it('declares tenant and branch lookup indexes on all three core ledger stores', () => {
    const db = testDb!;
    const inventory = indexKeys(db.inventoryTransactions);
    const settlements = indexKeys(db.settlements);
    const financial = indexKeys(db.financialTransactions);
    for (const key of ['tenantId', 'branchId', '[tenantId+branchId]', '[tenantId+productId]', '[tenantId+branchId+productId]']) {
      expect(inventory.has(key)).toBe(true);
    }
    for (const key of ['tenantId', 'branchId', '[tenantId+voucherId]', '[tenantId+branchId]']) {
      expect(settlements.has(key)).toBe(true);
    }
    for (const key of ['tenantId', 'branchId', '[tenantId+Reference_ID]', '[tenantId+branchId]']) {
      expect(financial.has(key)).toBe(true);
    }
  });

  it('isolates all three core ledger stores by active tenant', async () => {
    const db = testDb!;
    setSession('tenant-a', 'branch-a');
    await db.inventoryTransactions.add({ id: 'movement-a', productId: 'product-a' } as any);
    await db.settlements.add({ id: 'settlement-a', voucherId: 'voucher-a' } as any);
    await db.financialTransactions.add({ id: 'financial-a', Reference_ID: 'reference-a' } as any);

    setSession('tenant-b', 'branch-b');
    await db.inventoryTransactions.add({ id: 'movement-b', productId: 'product-b' } as any);
    await db.settlements.add({ id: 'settlement-b', voucherId: 'voucher-b' } as any);
    await db.financialTransactions.add({ id: 'financial-b', Reference_ID: 'reference-b' } as any);

    setSession('tenant-a', 'branch-a');
    await expect(db.inventoryTransactions.toArray()).resolves.toEqual([
      expect.objectContaining({ id: 'movement-a', tenantId: 'tenant-a', branchId: 'branch-a' })
    ]);
    await expect(db.settlements.toArray()).resolves.toEqual([
      expect.objectContaining({ id: 'settlement-a', tenantId: 'tenant-a', branchId: 'branch-a' })
    ]);
    await expect(db.financialTransactions.toArray()).resolves.toEqual([
      expect.objectContaining({ id: 'financial-a', tenantId: 'tenant-a', branchId: 'branch-a' })
    ]);
  });

  it('fails closed for missing tenant/branch and rejects forged ownership on create', async () => {
    const db = testDb!;
    setSession(undefined, undefined);
    await expect(db.inventoryTransactions.add({ id: 'no-session' } as any)).rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.settlements.add({ id: 'no-session-settlement' } as any)).rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.financialTransactions.add({ id: 'no-session-financial' } as any)).rejects.toThrow(/FAIL_CLOSED/);

    setSession('tenant-a', 'branch-a');
    await expect(db.inventoryTransactions.add({
      id: 'forged-tenant', tenantId: 'tenant-b', branchId: 'branch-a'
    } as any)).rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.settlements.add({
      id: 'forged-branch', tenantId: 'tenant-a', branchId: 'branch-b'
    } as any)).rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.financialTransactions.add({
      id: 'forged-financial', tenantId: 'tenant-b', branchId: 'branch-b'
    } as any)).rejects.toThrow(/FAIL_CLOSED/);
  });

  it('rejects cross-branch updates and enforces ownership in saveSettlement', async () => {
    const db = testDb!;
    setSession('tenant-a', 'branch-a');
    await db.inventoryTransactions.add({ id: 'movement-update', productId: 'product-a' } as any);

    setSession('tenant-a', 'branch-b');
    await expect(db.inventoryTransactions.put({
      id: 'movement-update', tenantId: 'tenant-a', branchId: 'branch-a', productId: 'changed'
    } as any)).rejects.toThrow(/FAIL_CLOSED/);

    setSession('tenant-a', 'branch-a');
    await expect(db.saveSettlement({
      id: 'settlement-tenant-conflict', voucherId: 'voucher-a', invoiceId: 'invoice-a',
      tenantId: 'tenant-b', branchId: 'branch-a'
    })).rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.saveSettlement({
      id: 'settlement-branch-conflict', voucherId: 'voucher-a', invoiceId: 'invoice-a',
      tenantId: 'tenant-a', branchId: 'branch-b'
    })).rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.saveSettlement({
      id: 'settlement-valid', voucherId: 'voucher-a', invoiceId: 'invoice-a'
    })).resolves.toBeTruthy();
  });

  it('rethrows FAIL_CLOSED from central financial transaction writes', async () => {
    setSession(undefined, undefined);
    await expect(SharedAutomationActions.recordCentralTransaction({
      Reference_ID: 'reference-no-owner'
    })).rejects.toThrow(/FAIL_CLOSED/);

    setSession('tenant-a', 'branch-a');
    await expect(SharedAutomationActions.recordCentralTransaction({
      Reference_ID: 'reference-forged', tenantId: 'tenant-b', branchId: 'branch-a'
    })).rejects.toThrow(/FAIL_CLOSED/);
  });

  it('leaves legacy ownerless rows untouched by the version 43 schema upgrade', async () => {
    const name = `pharmaflow-core-ledger-legacy-${Math.random().toString(36).slice(2)}`;
    const legacyDb = new Dexie(name);
    legacyDb.version(42).stores({
      inventoryTransactions: '&id, product_id, productId, warehouse_id, source_doc_id, transaction_type, transaction_date'
    });
    await legacyDb.open();
    await legacyDb.table('inventoryTransactions').add({ id: 'legacy-ownerless', productId: 'legacy-product' });
    legacyDb.close();

    if (testDb) {
      testDb.close();
      await testDb.delete();
      testDb = undefined;
    }
    testDb = new PharmaFlowDB(name);
    setSession('tenant-a', 'branch-a');
    await testDb.open();
    await expect(testDb.inventoryTransactions.get('legacy-ownerless')).rejects.toThrow(/FAIL_CLOSED/);
    await expect(testDb.inventoryTransactions.bulkGet(['legacy-ownerless'])).rejects.toThrow(/FAIL_CLOSED/);
    await expect(testDb.inventoryTransactions.delete('legacy-ownerless')).rejects.toThrow(/FAIL_CLOSED/);
    await expect(
      testDb.transaction('r', testDb.inventoryTransactions, tx =>
        tx.table('inventoryTransactions').get('legacy-ownerless')
      )
    ).rejects.toThrow(/FAIL_CLOSED/);
  });
});
