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
  await db.journalEntries.put({ id, tenantId, branchId, sourceId, sourceType: 'TEST', date: '2026-12-01', lines } as any);
  await db.journalLines.bulkPut(lines.map((line, i) => ({ ...line, entry_id: id, account_id: i ? 'ACC-B' : 'ACC-A', tenantId, branchId })) as any);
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

describe('AccountingRepository tenant/branch mutation scope', () => {
  beforeEach(async () => {
    TokenProvider.clearSession(); db.close(); await db.delete(); await db.open(); activate(); await seedAccounts();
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
    await expect(AccountingRepository.deleteEntry('JE-TENANT')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_ENTRY_FORBIDDEN/);
    expect(await db.journalEntries.get('JE-TENANT')).toBeDefined();
    expect((await db.accounts.get('ACC-A'))?.balance).toBe(100);
  });
  it('rejects entries from another branch', async () => {
    await seedEntry('JE-BRANCH', TENANT, 'branch-other');
    await expect(AccountingRepository.deleteEntry('JE-BRANCH')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_ENTRY_FORBIDDEN/);
    expect(await db.journalEntries.get('JE-BRANCH')).toBeDefined();
  });
  it('rejects persisted lines with a tenant mismatch', async () => {
    await seedEntry('JE-LINE-TENANT'); const line = await db.journalLines.get('JE-LINE-TENANT-L1');
    await rawPut('journalLines', { ...line, tenantId: 'tenant-other' });
    await expect(AccountingRepository.deleteEntry('JE-LINE-TENANT')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_LINE_FORBIDDEN/);
  });
  it('rejects persisted lines with a branch mismatch', async () => {
    await seedEntry('JE-LINE-BRANCH'); const line = await db.journalLines.get('JE-LINE-BRANCH-L1');
    await rawPut('journalLines', { ...line, branchId: 'branch-other' });
    await expect(AccountingRepository.deleteEntry('JE-LINE-BRANCH')).rejects.toThrow(/CROSS_SCOPE_JOURNAL_LINE_FORBIDDEN/);
  });
  it('rejects orphan accounts without tenantId', async () => {
    await seedEntry('JE-ORPHAN'); await rawPut('accounts', { id: 'ACC-A', code: '101', name: 'Orphan', type: 'Asset', balance: 100 });
    await expect(AccountingRepository.deleteEntry('JE-ORPHAN')).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN/);
    expect((await db.accounts.get('ACC-A'))?.balance).toBe(100);
  });
  it('rejects accounts owned by another tenant', async () => {
    await seedEntry('JE-ACCOUNT-TENANT'); const account = await db.accounts.get('ACC-A');
    await rawPut('accounts', { ...account, tenantId: 'tenant-other' });
    await expect(AccountingRepository.deleteEntry('JE-ACCOUNT-TENANT')).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN/);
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
    await expect(AccountingRepository.deleteEntry('JE-TOCTOU')).rejects.toThrow(/ACCOUNTING_SCOPE_CHANGED|TRUSTED_TENANT_CONTEXT_REQUIRED/);
    expect(await db.journalEntries.get('JE-TOCTOU')).toBeDefined();
    expect((await db.accounts.get('ACC-A'))?.balance).toBe(100);
  });
  it('deletes only matching source entries in the active tenant and branch', async () => {
    await seedEntry('JE-S1', TENANT, BRANCH, 'source-x'); await seedEntry('JE-S2', TENANT, BRANCH, 'source-x');
    await seedEntry('JE-SB', TENANT, 'branch-other', 'source-x'); await seedEntry('JE-ST', 'tenant-other', BRANCH, 'source-x');
    await seedEntry('JE-SOTHER', TENANT, BRANCH, 'source-y');
    await AccountingRepository.deleteEntriesBySource('source-x');
    for (const id of ['JE-S1','JE-S2']) expect(await db.journalEntries.get(id)).toBeUndefined();
    for (const id of ['JE-SB','JE-ST','JE-SOTHER']) expect(await db.journalEntries.get(id)).toBeDefined();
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
    await expect(AccountingRepository.getAccountBalance('ACC-A')).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN/);
  });
  it('checks date locks by tenant and rejects missing authentication', async () => {
    await db.accountingPeriods.put({ id: 'PERIOD-A', tenantId: TENANT, Start_Date: '2026-01-01', End_Date: '2026-12-31', Is_Locked: true } as any);
    await db.accountingPeriods.put({ id: 'PERIOD-B', tenantId: 'tenant-other', Start_Date: '2026-01-01', End_Date: '2026-12-31', Is_Locked: true } as any);
    await expect(AccountingRepository.isDateLocked('2026-06-01')).resolves.toBe(true);
    await db.accountingPeriods.update('PERIOD-A', { Is_Locked: false });
    await expect(AccountingRepository.isDateLocked('2026-06-01')).resolves.toBe(false);
    TokenProvider.clearSession(); useAuthStore.setState({ user: null, tenantId: null, branchId: null, token: null, isAuthenticated: false } as any);
    await expect(AccountingRepository.isDateLocked('2026-06-01')).rejects.toThrow();
  });
});
