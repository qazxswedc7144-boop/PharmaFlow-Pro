import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, dbInstance } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { AccountingRepository } from './AccountingRepository';
import { resolveTrustedSessionScope } from '@/core/security/trustedScope';

type Scope = { tenantId: string; branchId: string; userId: string };

const activate = ({ tenantId, branchId, userId }: Scope) => {
  const user = { id: userId, tenantId, branchId, role: 'TENANT_ADMIN' } as any;
  TokenProvider.setSession(user, `token-${userId || 'missing'}`, { tenantId, branchId, roles: ['TENANT_ADMIN'] });
  useAuthStore.getState().setActiveBranches(branchId ? [branchId] : [], true);
};

const entry = (id: string, tenantId: string, branchId: string, date: string) => ({
  id, tenantId, branchId, date, sourceId: id, sourceType: 'TEST', status: 'Posted', lines: []
}) as any;

const addEntryInScope = async (record: any, scope: Scope) => {
  activate(scope);
  await db.journalEntries.put(record);
};

const putLegacyRowsWithoutScope = async () => {
  const nativeDb = dbInstance.backendDB();
  await new Promise<void>((resolve, reject) => {
    const transaction = nativeDb.transaction('journalEntries', 'readwrite');
    const store = transaction.objectStore('journalEntries');
    store.put({ id: 'legacy-no-branch', tenantId: 'tenant-a', date: '2026-10-01' });
    store.put({ id: 'legacy-no-tenant', branchId: 'branch-a', date: '2026-10-02' });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Legacy fixture write failed'));
    transaction.onabort = () => reject(transaction.error || new Error('Legacy fixture write aborted'));
  });
};

describe('AccountingRepository branch-scoped journal reads', () => {
  beforeEach(async () => {
    TokenProvider.clearSession();
    await db.delete();
    await db.open();
    activate({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
    db.close();
  });

  it('returns only entries belonging to the active tenant and branch', async () => {
    await addEntryInScope(entry('a-1', 'tenant-a', 'branch-a', '2026-12-01'), {
      tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a'
    });
    await addEntryInScope(entry('b-1', 'tenant-a', 'branch-b', '2026-12-02'), {
      tenantId: 'tenant-a', branchId: 'branch-b', userId: 'user-b'
    });
    await addEntryInScope(entry('other-tenant', 'tenant-b', 'branch-a', '2026-12-03'), {
      tenantId: 'tenant-b', branchId: 'branch-a', userId: 'user-c'
    });
    await putLegacyRowsWithoutScope();
    activate({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    await expect(AccountingRepository.getEntries()).resolves.toMatchObject([{ id: 'a-1' }]);
    await expect(AccountingRepository.getAllJournalEntries()).resolves.toMatchObject([{ id: 'a-1' }]);
    await expect(AccountingRepository.getRecentJournalEntries()).resolves.toMatchObject([{ id: 'a-1' }]);
  });

  it.each(['*', 'default', 'main', 'default-branch', 'BRH-DEFAULT', 'BR-MAIN', ''])(
    'fails closed for forbidden active branch "%s"', async (branchId) => {
      activate({ tenantId: 'tenant-a', branchId, userId: 'user-a' });
      await expect(AccountingRepository.getEntries()).resolves.toEqual([]);
      await expect(AccountingRepository.getAllJournalEntries()).resolves.toEqual([]);
      await expect(AccountingRepository.getRecentJournalEntries()).resolves.toEqual([]);
      if (branchId) expect(() => resolveTrustedSessionScope({ requireAuth: true, requireBranch: true })).toThrow();
    }
  );

  it('fails closed when the session, tenant, or branch is missing or invalid', async () => {
    TokenProvider.clearSession();
    await expect(AccountingRepository.getEntries()).resolves.toEqual([]);
    await expect(AccountingRepository.getAllJournalEntries()).resolves.toEqual([]);
    await expect(AccountingRepository.getRecentJournalEntries()).resolves.toEqual([]);

    activate({ tenantId: '', branchId: 'branch-a', userId: 'user-a' });
    await expect(AccountingRepository.getEntries()).resolves.toEqual([]);
    activate({ tenantId: 'default', branchId: 'branch-a', userId: 'user-a' });
    await expect(AccountingRepository.getEntries()).resolves.toEqual([]);
    activate({ tenantId: 'tenant-a', branchId: '', userId: 'user-a' });
    await expect(AccountingRepository.getEntries()).resolves.toEqual([]);
  });

  it('rejects a missing trusted user identity', async () => {
    activate({ tenantId: 'tenant-a', branchId: 'branch-a', userId: '' });
    await expect(AccountingRepository.getEntries()).resolves.toEqual([]);
  });

  it('returns no stale rows when tenant, branch, or user changes while the query is in flight', async () => {
    await addEntryInScope(entry('a-2', 'tenant-a', 'branch-a', '2026-12-01'), {
      tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a'
    });
    activate({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    const table = db.journalEntries;
    const originalWhere = table.where.bind(table);
    vi.spyOn(table, 'where').mockImplementation(((index: any) => {
      const collection = originalWhere(index);
      const originalEquals = collection.equals.bind(collection);
      return {
        ...collection,
        equals: (key: any) => {
          const scopedCollection = originalEquals(key);
          return {
            ...scopedCollection,
            toArray: async () => {
              const rows = await scopedCollection.toArray();
              activate({ tenantId: 'tenant-b', branchId: 'branch-b', userId: 'user-b' });
              return rows;
            }
          } as any;
        }
      } as any;
    }) as any);

    await expect(AccountingRepository.getEntries()).resolves.toEqual([]);
  });

  it('applies branch filtering before the recent-entry limit', async () => {
    const branchB = Array.from({ length: 205 }, (_, index) =>
      entry(`b-${index}`, 'tenant-a', 'branch-b', `2026-12-${String((index % 28) + 1).padStart(2, '0')}T23:59:00.000Z`)
    );
    for (const record of branchB) {
      await addEntryInScope(record, { tenantId: 'tenant-a', branchId: 'branch-b', userId: 'user-b' });
    }
    await addEntryInScope(entry('a-old', 'tenant-a', 'branch-a', '2026-11-01T00:00:00.000Z'), {
      tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a'
    });
    await addEntryInScope(entry('a-new', 'tenant-a', 'branch-a', '2026-11-02T00:00:00.000Z'), {
      tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a'
    });
    activate({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    const recent = await AccountingRepository.getRecentJournalEntries();
    expect(recent.map((row) => row.id)).toEqual(['a-new', 'a-old']);
  });

  it('propagates genuine IndexedDB read failures instead of returning an empty list', async () => {
    const failure = new Error('IndexedDB read failed');
    vi.spyOn(db.journalEntries, 'where').mockImplementation(() => { throw failure; });
    await expect(AccountingRepository.getEntries()).rejects.toBe(failure);
  });
});
