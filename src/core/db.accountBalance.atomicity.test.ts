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

import { db } from './db';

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
});
