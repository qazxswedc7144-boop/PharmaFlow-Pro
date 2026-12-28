import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, dbInstance } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { AccountingRepository } from './AccountingRepository';

const TENANT = 'tenant-accounting-a', BRANCH = 'branch-accounting-a', USER = 'user-accounting-a';
const activate = (tenantId = TENANT, branchId = BRANCH, userId = USER) => {
  TokenProvider.setSession({ id: userId, tenantId, branchId, role: 'TENANT_ADMIN' } as any, 'test-token', { tenantId, branchId, roles: ['TENANT_ADMIN'] });
  useAuthStore.getState().setActiveBranches(branchId ? [branchId] : [], true);
};
const seedAccounts = async () => db.accounts.bulkPut([
  { id: 'ACC-A', code: '101', name: 'Cash', type: 'Asset', balance: 100, tenantId: TENANT, branchId: BRANCH },
  { id: 'ACC-B', code: '201', name: 'Revenue', type: 'Revenue', balance: 100, tenantId: TENANT, branchId: BRANCH }
] as any);
const seedEntry = async (id: string, tenantId = TENANT, branchId = BRANCH, sourceId = 'source-default') => {
  const lines = [
    { id: id + '-L1', entryId: id, accountId: 'ACC-A', debit: 10, credit: 0 },
    { id: id + '-L2', entryId: id, accountId: 'ACC-B', debit: 0, credit: 10 }
  ];
  const entry = { id, tenantId, branchId, sourceId, sourceType: 'TEST', date: '2026-12-01', lines } as any;
  const persistedLines = lines.map((line, i) => ({ ...line, entry_id: id, account_id: i ? 'ACC-B' : 'ACC-A', tenantId, branchId }));
  if (tenantId !== TENANT) {
    await rawPut('journalEntries', entry);
    for (const line of persistedLines) await rawPut('journalLines', line);
    return;
  }
  await db.journalEntries.put(entry);
  await db.journalLines.bulkPut(persistedLines as any);
};
const rawPut = async (store: string, record: any) => {
  const native = dbInstance.backendDB();
  await new Promise<void>((resolve, reject) => {
    const tx = native.transaction(store, 'readwrite');
    tx.objectStore(store).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Raw fixture write failed'));
    tx.onabort = () => reject(tx.error || new Error('Raw fixture write aborted'));
  });
};
const rawGet = async (store: string, key: IDBValidKey): Promise<any> => {
  const native = dbInstance.backendDB();
  return new Promise((resolve, reject) => {
    const tx = native.transaction(store, 'readonly');
    const request = tx.objectStore(store).get(key);
    let value: any;
    request.onsuccess = () => { value = request.result; };
    request.onerror = () => reject(request.error || new Error('Raw fixture read failed'));
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error || new Error('Raw fixture read transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('Raw fixture read transaction aborted'));
  });
};
const createMockDeleteTransaction = (entry: any, savedLines: any[], accountsById: Record<string, any>) => {
  const je = { get: vi.fn().mockResolvedValue(entry), delete: vi.fn().mockResolvedValue(undefined) };
  const accounts = { get: vi.fn(async (id: string) => accountsById[id]), update: vi.fn().mockResolvedValue(1) };
  const lineCollection = { toArray: vi.fn().mockResolvedValue(savedLines), delete: vi.fn().mockResolvedValue(2) };
  const lines = { where: vi.fn(() => ({ equals: vi.fn(() => lineCollection) })) };
  const tables: Record<string, any> = { journalEntries: je, accounts, journalLines: lines };
  const tx = { table: vi.fn((name: string) => tables[name]) };
  return { tx, je, accounts, lines };
};

describe('AccountingRepository tenant/branch mutation scope', () => {
  beforeEach(async () => {
    TokenProvider.clearSession(); await db.delete(); await db.open(); activate(); await seedAccounts();
  });
  afterEach(() => { vi.restoreAllMocks(); TokenProvider.clearSession(); db.close(); });

  it('reverses balances and deletes a valid same-scope entry', async () => {
    await seedEntry('JE-OK'); await AccountingRepository.deleteEntry('JE-OK');
    expect(await db.journalEntries.get('JE-OK')).toBeUndefined();
    expect(await db.journalLines.where('entryId').equals('JE-OK').count()).toBe(0);
    expect((await db.accounts.get('ACC-A'))?.balance).toBe(90);
    expect((await db.accounts.get('ACC-B'))?.balance).toBe(110);
  });
  it('rejects entries from another tenant', async () => {
    await seedEntry('JE-TENANT', 'tenant-other', BRANCH);
    await expect(AccountingRepository.deleteEntry('JE-TENANT')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_ENTRY_FORBIDDEN|FAIL_CLOSED/);
    expect(await rawGet('journalEntries', 'JE-TENANT')).toBeDefined();
    expect((await rawGet('accounts', 'ACC-A'))?.balance).toBe(100);
    expect(await rawGet('journalLines', 'JE-TENANT-L1')).toBeDefined();
  });
  it('rejects entries from another branch', async () => {
    await seedEntry('JE-BRANCH', TENANT, 'branch-other');
    await expect(AccountingRepository.deleteEntry('JE-BRANCH')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_ENTRY_FORBIDDEN/);
    expect(await db.journalEntries.get('JE-BRANCH')).toBeDefined();
  });
  it('rejects persisted lines with a tenant mismatch', async () => {
    await seedEntry('JE-LINE-TENANT'); const line = await db.journalLines.get('JE-LINE-TENANT-L1');
    await rawPut('journalLines', { ...line, tenantId: 'tenant-other' });
    await expect(AccountingRepository.deleteEntry('JE-LINE-TENANT')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_LINE_FORBIDDEN|FAIL_CLOSED|JOURNAL_LINE_COUNT_MISMATCH/);
    expect(await rawGet('journalEntries', 'JE-LINE-TENANT')).toBeDefined();
    expect((await rawGet('journalLines', 'JE-LINE-TENANT-L1'))?.tenantId).toBe('tenant-other');
    expect((await rawGet('accounts', 'ACC-A'))?.balance).toBe(100);
  });
  it('rejects persisted lines with a branch mismatch', async () => {
    await seedEntry('JE-LINE-BRANCH'); const line = await db.journalLines.get('JE-LINE-BRANCH-L1');
    await rawPut('journalLines', { ...line, branchId: 'branch-other' });
    await expect(AccountingRepository.deleteEntry('JE-LINE-BRANCH')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_LINE_FORBIDDEN/);
  });
  it('rejects orphan accounts without tenantId', async () => {
    await seedEntry('JE-ORPHAN'); await rawPut('accounts', { id: 'ACC-A', code: '101', name: 'Orphan', type: 'Asset', balance: 100 });
    await expect(AccountingRepository.deleteEntry('JE-ORPHAN')).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN|FAIL_CLOSED/);
    expect(await rawGet('journalEntries', 'JE-ORPHAN')).toBeDefined();
    expect((await rawGet('accounts', 'ACC-A'))?.tenantId).toBeUndefined();
    expect((await rawGet('accounts', 'ACC-A'))?.balance).toBe(100);
    expect(await rawGet('journalLines', 'JE-ORPHAN-L1')).toBeDefined();
  });
  it('rejects accounts owned by another tenant', async () => {
    await seedEntry('JE-ACCOUNT-TENANT'); const account = await db.accounts.get('ACC-A');
    await rawPut('accounts', { ...account, tenantId: 'tenant-other' });
    await expect(AccountingRepository.deleteEntry('JE-ACCOUNT-TENANT')).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN|FAIL_CLOSED/);
    expect(await rawGet('journalEntries', 'JE-ACCOUNT-TENANT')).toBeDefined();
    expect((await rawGet('accounts', 'ACC-A'))?.tenantId).toBe('tenant-other');
    expect((await rawGet('accounts', 'ACC-A'))?.balance).toBe(100);
    expect(await rawGet('journalLines', 'JE-ACCOUNT-TENANT-L1')).toBeDefined();
  });
  it('rejects accounts explicitly assigned to another branch', async () => {
    await seedEntry('JE-ACCOUNT-BRANCH'); const account = await db.accounts.get('ACC-A');
    await rawPut('accounts', { ...account, branchId: 'branch-other' });
    await expect(AccountingRepository.deleteEntry('JE-ACCOUNT-BRANCH')).rejects.toThrow(/CROSS_BRANCH_ACCOUNT_FORBIDDEN/);
  });
  it('aborts when trusted scope changes after the reads', async () => {
    await seedEntry('JE-TOCTOU');
    const first = { user: { id: USER, tenantId: TENANT, branchId: BRANCH }, isAuthenticated: true, tenantId: TENANT, branchId: BRANCH } as any;
    const changed = { user: { id: 'other-user', tenantId: 'other-tenant', branchId: 'other-branch' }, isAuthenticated: true, tenantId: 'other-tenant', branchId: 'other-branch' } as any;
    vi.spyOn(TokenProvider, 'getCurrentSession').mockReturnValueOnce(first).mockReturnValue(changed);
    await expect(AccountingRepository.deleteEntry('JE-TOCTOU')).rejects.toThrow(/ACCOUNTING_SCOPE_CHANGED|FAIL_CLOSED|TRUSTED_TENANT_CONTEXT_REQUIRED|BRANCH_CONTEXT_MISMATCH/);
    expect(await rawGet('journalEntries', 'JE-TOCTOU')).toBeDefined();
    expect((await rawGet('accounts', 'ACC-A'))?.balance).toBe(100);
    expect(await rawGet('journalLines', 'JE-TOCTOU-L1')).toBeDefined();
  });
  it('deletes only matching source entries in the active tenant and branch', async () => {
    await seedEntry('JE-S1', TENANT, BRANCH, 'source-x'); await seedEntry('JE-S2', TENANT, BRANCH, 'source-x');
    await seedEntry('JE-SB', TENANT, 'branch-other', 'source-x'); await seedEntry('JE-ST', 'tenant-other', BRANCH, 'source-x');
    await seedEntry('JE-SOTHER', TENANT, BRANCH, 'source-y');
    await AccountingRepository.deleteEntriesBySource('source-x');
    for (const id of ['JE-S1','JE-S2']) expect(await db.journalEntries.get(id)).toBeUndefined();
    for (const id of ['JE-SB','JE-SOTHER']) expect(await db.journalEntries.get(id)).toBeDefined();
    expect(await rawGet('journalEntries', 'JE-ST')).toBeDefined();
    expect(await rawGet('journalLines', 'JE-ST-L1')).toBeDefined();
  });
  it('reuses the caller transaction rather than nesting another transaction', async () => {
    await seedEntry('JE-TX');
    await db.safeTransaction('rw', ['journalEntries','accounts','journalLines'], async (tx: any) => AccountingRepository.deleteEntry('JE-TX', tx));
    expect(await db.journalEntries.get('JE-TX')).toBeUndefined();
    expect((await db.accounts.get('ACC-A'))?.balance).toBe(90);
  });
  it('uses accountId and rejects balances outside the tenant', async () => {
    await expect(AccountingRepository.getAccountBalance('ACC-A')).resolves.toBe(100);
    const account = await db.accounts.get('ACC-A'); await rawPut('accounts', { ...account, tenantId: 'tenant-other' });
    await expect(AccountingRepository.getAccountBalance('ACC-A')).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN|FAIL_CLOSED/);
    expect((await rawGet('accounts', 'ACC-A'))?.tenantId).toBe('tenant-other');
    expect((await rawGet('accounts', 'ACC-A'))?.balance).toBe(100);
  });
  it('checks date locks by tenant and rejects missing authentication', async () => {
    await db.accountingPeriods.put({ id: 'PERIOD-A', tenantId: TENANT, Start_Date: '2026-01-01', End_Date: '2026-12-31', Is_Locked: true } as any);
    await rawPut('accountingPeriods', { id: 'PERIOD-B', tenantId: 'tenant-other', Start_Date: '2026-01-01', End_Date: '2026-12-31', Is_Locked: true });
    await expect(AccountingRepository.isDateLocked('2026-06-01')).resolves.toBe(true);
    await db.accountingPeriods.update('PERIOD-A', { Is_Locked: false });
    await expect(AccountingRepository.isDateLocked('2026-06-01')).resolves.toBe(false);
    TokenProvider.clearSession(); useAuthStore.setState({ user: null, tenantId: null, branchId: null, token: null, isAuthenticated: false } as any);
    await expect(AccountingRepository.isDateLocked('2026-06-01')).rejects.toThrow();
  });
  describe('internal AccountingRepository guards with a mocked Dexie transaction', () => {
    const inlineLines = [
      { id: 'UNIT-L1', entryId: 'UNIT-JE', accountId: 'ACC-A', debit: 10, credit: 0 },
      { id: 'UNIT-L2', entryId: 'UNIT-JE', accountId: 'ACC-B', debit: 0, credit: 10 }
    ];
    const validEntry = { id: 'UNIT-JE', tenantId: TENANT, branchId: BRANCH, sourceId: 'unit-source', sourceType: 'TEST', lines: inlineLines };
    const validSavedLines = inlineLines.map((line) => ({ ...line, tenantId: TENANT, branchId: BRANCH, entryId: 'UNIT-JE', account_id: line.accountId }));
    const validAccounts = {
      'ACC-A': { id: 'ACC-A', tenantId: TENANT, branchId: BRANCH, balance: 100 },
      'ACC-B': { id: 'ACC-B', tenantId: TENANT, branchId: BRANCH, balance: 100 }
    };

    it('throws CROSS_SCOPE_JOURNAL_LINE_FORBIDDEN from the repository line guard', async () => {
      const foreignLines = validSavedLines.map((line, index) => index === 0 ? { ...line, tenantId: 'tenant-other' } : line);
      const mock = createMockDeleteTransaction(validEntry, foreignLines, validAccounts);
      await expect(AccountingRepository.deleteEntry('UNIT-JE', mock.tx)).rejects.toThrow(/CROSS_SCOPE_JOURNAL_LINE_FORBIDDEN/);
      expect(mock.je.delete).not.toHaveBeenCalled();
      expect(mock.accounts.update).not.toHaveBeenCalled();
    });

    it('throws CROSS_TENANT_ACCOUNT_FORBIDDEN from the repository account guard', async () => {
      const mock = createMockDeleteTransaction(validEntry, validSavedLines, { ...validAccounts, 'ACC-A': { ...validAccounts['ACC-A'], tenantId: 'tenant-other' } });
      await expect(AccountingRepository.deleteEntry('UNIT-JE', mock.tx)).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN/);
      expect(mock.accounts.get).toHaveBeenCalledWith('ACC-A');
      expect(mock.je.delete).not.toHaveBeenCalled();
      expect(mock.accounts.update).not.toHaveBeenCalled();
    });

    it('throws ACCOUNTING_SCOPE_CHANGED from the repository TOCTOU guard', async () => {
      const currentSession = TokenProvider.getCurrentSession();
      const changedSession = { ...currentSession, user: { ...(currentSession.user as any), id: 'user-accounting-other' } };
      vi.spyOn(TokenProvider, 'getCurrentSession').mockReturnValueOnce(currentSession).mockReturnValue(changedSession as any);
      const mock = createMockDeleteTransaction(validEntry, validSavedLines, validAccounts);
      await expect(AccountingRepository.deleteEntry('UNIT-JE', mock.tx)).rejects.toThrow(/ACCOUNTING_SCOPE_CHANGED/);
      expect(mock.je.delete).not.toHaveBeenCalled();
      expect(mock.accounts.update).not.toHaveBeenCalled();
    });
  });
});
