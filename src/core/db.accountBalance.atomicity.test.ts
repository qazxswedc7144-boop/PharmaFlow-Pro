import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: {
    getCurrentSession: () => ({
      isAuthenticated: true,
      token: 'account-balance-test-token',
      tenantId: 'tenant-account-balance-test',
      branchId: 'branch-account-balance-test',
      user: {
        id: 'user-account-balance-test',
        tenantId: 'tenant-account-balance-test',
        branchId: 'branch-account-balance-test',
        role: 'admin',
      },
    }),
  },
}));

import { db, PharmaFlowDB } from './db';
import { PostingEngine } from '@features/accounting/services/PostingEngine';

const TENANT_ID = 'tenant-account-balance-test';
const BRANCH_ID = 'branch-account-balance-test';

describe('account balance error propagation and transaction atomicity', () => {
  beforeAll(async () => {
    await db.delete();
    await db.open();
  });

  afterAll(async () => {
    db.close();
    await db.delete();
  });

  it('updates an existing account and rejects a missing account explicitly', async () => {
    await db.accounts.put({
      id: 'ACC-BALANCE-EXISTS',
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      name: 'Test cash',
      type: 'ASSET',
      balance: 100,
    } as any);

    await db.updateAccountBalance('ACC-BALANCE-EXISTS', 25);
    expect((await db.accounts.get('ACC-BALANCE-EXISTS'))?.balance).toBe(125);

    await expect(
      db.updateAccountBalance('ACC-BALANCE-MISSING', 10),
    ).rejects.toThrow(/ACCOUNT_BALANCE_ACCOUNT_NOT_FOUND/);
  });

  it('rolls back the journal entry when the account balance update fails in the same transaction', async () => {
    await expect(
      db.runTransaction(async (tx) => {
        await tx!.table('journalEntries').add({
          id: 'JE-BALANCE-ROLLBACK',
          sourceId: 'BALANCE-ROLLBACK-TEST',
          sourceType: 'TEST',
          status: 'Posted',
          tenantId: TENANT_ID,
          branchId: BRANCH_ID,
          lines: [],
        });
        await db.updateAccountBalance('ACC-BALANCE-MISSING', 50, tx);
      }, ['journalEntries', 'accounts']),
    ).rejects.toThrow(/ACCOUNT_BALANCE_ACCOUNT_NOT_FOUND/);

    expect(
      await db.journalEntries.get('JE-BALANCE-ROLLBACK'),
    ).toBeUndefined();
  });

  it('rejects non-finite balance deltas instead of silently persisting invalid values', async () => {
    await expect(
      db.updateAccountBalance('ACC-BALANCE-EXISTS', Number.NaN),
    ).rejects.toThrow(/ACCOUNT_BALANCE_UPDATE_INVALID/);
  });

  it('reuses Dexie.currentTransaction in the PharmaFlowDB class account-balance method', async () => {
    const accountId = 'ACC-BALANCE-CURRENT-TX';
    await db.accounts.put({
      id: accountId,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      name: 'Current transaction cash',
      type: 'ASSET',
      balance: 40,
    } as any);

    await expect(
      db.runTransaction(async () => {
        await PharmaFlowDB.prototype.updateAccountBalance.call(db as any, accountId, 15);
        throw new Error('SIMULATED_CLASS_BALANCE_ROLLBACK');
      }, ['accounts']),
    ).rejects.toThrow('SIMULATED_CLASS_BALANCE_ROLLBACK');

    expect((await db.accounts.get(accountId))?.balance).toBe(40);
  });

  it('rolls back journal and account writes when the customer balance update fails', async () => {
    const accountId = 'ACC-CUSTOMER-ROLLBACK';
    const entryId = 'JE-CUSTOMER-BALANCE-ROLLBACK';
    await db.accounts.put({
      id: accountId,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      name: 'Customer rollback account',
      type: 'ASSET',
      balance: 100,
    } as any);

    await expect(
      (PostingEngine as any).persistEntryAndBalances(
        {
          id: entryId,
          entry_id: entryId,
          status: 'Posted',
          tenantId: TENANT_ID,
          branchId: BRANCH_ID,
          lines: [{ id: 'JL-CUSTOMER-ROLLBACK', accountId, debit: 25, credit: 0 }],
        },
        { type: 'customer', id: 'CUST-MISSING-ROLLBACK', delta: 25 },
      ),
    ).rejects.toThrow(/CUSTOMER_NOT_FOUND/);

    expect(await db.journalEntries.get(entryId)).toBeUndefined();
    expect((await db.accounts.get(accountId))?.balance).toBe(100);
  });

  it('rolls back journal and account writes when the supplier balance update fails', async () => {
    const accountId = 'ACC-SUPPLIER-ROLLBACK';
    const entryId = 'JE-SUPPLIER-BALANCE-ROLLBACK';
    await db.accounts.put({
      id: accountId,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      name: 'Supplier rollback account',
      type: 'ASSET',
      balance: 100,
    } as any);

    await expect(
      (PostingEngine as any).persistEntryAndBalances(
        {
          id: entryId,
          entry_id: entryId,
          status: 'Posted',
          tenantId: TENANT_ID,
          branchId: BRANCH_ID,
          lines: [{ id: 'JL-SUPPLIER-ROLLBACK', accountId, debit: 30, credit: 0 }],
        },
        { type: 'supplier', id: 'SUP-MISSING-ROLLBACK', delta: 30 },
      ),
    ).rejects.toThrow(/SUPPLIER_NOT_FOUND/);

    expect(await db.journalEntries.get(entryId)).toBeUndefined();
    expect((await db.accounts.get(accountId))?.balance).toBe(100);
  });
});
