import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { AccountingRepository } from '@/database/repositories/AccountingRepository';
import { SupplierRepository } from '@/database/repositories/SupplierRepository';
import { accountingService } from './accountingService';
import { ReportEngine } from '@/services/reports/reportEngine';
import { YearEndClosingService } from './YearEndClosingService';
import { AccountingEngine } from './AccountingEngine';
import { DashboardAggregationService } from '@/services/dashboard/DashboardAggregationService';
import { reportCache } from '@features/reports/services/reportCacheService';
import { eventBus, EVENTS } from '@/services/eventBus';
import { WorkerClient } from '@features/workers/worker.client';

type Scope = { tenantId: string; branchId: string; userId: string };

const activate = ({ tenantId, branchId, userId }: Scope) => {
  const user = { id: userId, tenantId, branchId, role: 'TENANT_ADMIN', roles: ['TENANT_ADMIN'] } as any;
  TokenProvider.setSession(user, `token-${userId}`, { tenantId, branchId, roles: ['TENANT_ADMIN'] });
  useAuthStore.setState({
    user, tenantId, branchId, roles: ['TENANT_ADMIN'], permissions: [],
    permissionsLoaded: true, activeBranchIds: [branchId], branchContextLoaded: true,
    isAuthenticated: true
  } as any);
};

const journal = (id: string, tenantId: string, branchId: string, date: string, debit = 0, credit = 0, partnerId?: string, accountId = 'EXP-1') => ({
  id, tenantId, branchId, date, partnerId, sourceId: id, sourceType: 'TEST', status: 'Posted',
  lines: [{ accountId, debit, credit, description: id }]
}) as any;

const addEntryInScope = async (record: any, scope: Scope) => {
  activate(scope);
  await db.journalEntries.put(record);
};

describe('Phase 2 active-branch journal reads and dashboard cache', () => {
  beforeEach(async () => {
    TokenProvider.clearSession();
    useAuthStore.setState({
      user: null, tenantId: null, branchId: null, roles: [], permissions: [],
      permissionsLoaded: false, activeBranchIds: [], branchContextLoaded: false, isAuthenticated: false
    } as any);
    await db.delete();
    await db.open();
    activate({ tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    reportCache.purge();
    DashboardAggregationService.clearCache();
    await db.accounts.put({ id: 'EXP-1', code: '501', name: 'Expenses', type: 'EXPENSE', tenantId: 'tenant-A', balance: 0 } as any);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
    DashboardAggregationService.dispose();
    DashboardAggregationService.clearCache();
    reportCache.purge();
    db.close();
  });

  it('isolates accounting integrity, local reports, and supplier ledgers by tenant and active branch', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await addEntryInScope(journal('A-1', 'tenant-A', 'branch-A', today, 10, 0, 'SUP-1'), { tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    await addEntryInScope(journal('B-1', 'tenant-A', 'branch-B', today, 30, 0, 'SUP-1'), { tenantId: 'tenant-A', branchId: 'branch-B', userId: 'user-B' });
    await addEntryInScope(journal('T-1', 'tenant-B', 'branch-A', today, 50, 0, 'SUP-1'), { tenantId: 'tenant-B', branchId: 'branch-A', userId: 'user-T' });
    await addEntryInScope(journal('A-CASH', 'tenant-A', 'branch-A', today, 55, 0, undefined, 'ACC-101'), { tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    await addEntryInScope(journal('B-CASH', 'tenant-A', 'branch-B', today, 77, 0, undefined, 'ACC-101'), { tenantId: 'tenant-A', branchId: 'branch-B', userId: 'user-B' });
    activate({ tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    const worker = vi.spyOn(WorkerClient, 'runTrialBalance').mockImplementation(async (_accounts: any[], entries: any[]) =>
      entries.map((entry: any) => ({ id: entry.id })) as any
    );

    expect((await AccountingRepository.getEntries()).map((entry: any) => entry.id).sort()).toEqual(['A-1', 'A-CASH']);
    const integrity = await accountingService.runIntegrityCheck();
    expect(integrity.points[0].subledgerBalance).toBe(2);

    const trialBalance = await ReportEngine.getTrialBalance();
    expect(worker).toHaveBeenCalledWith(expect.any(Array), expect.arrayContaining([expect.objectContaining({ id: 'A-1' })]), undefined, undefined);
    expect(trialBalance.map((row: any) => row.id).sort()).toEqual(['A-1', 'A-CASH']);
    const cashA = await ReportEngine.getCashFlow();
    expect(cashA.otherInflows).toBe(55);
    const movementsA = await ReportEngine.getAccountMovement();
    expect(movementsA.map((movement: any) => movement.id).sort()).toEqual(['A-1-EXP-1', 'A-CASH-ACC-101']);
    const chartA = await accountingService.getChartAnalyticsAsync(1);
    expect(chartA.expense).toEqual([10]);

    const ledger = await SupplierRepository.getLedger('SUP-1');
    expect(ledger.map((entry: any) => entry.id)).toEqual(['A-1']);

    activate({ tenantId: 'tenant-A', branchId: 'branch-B', userId: 'user-B' });
    expect((await AccountingRepository.getEntries()).map((entry: any) => entry.id).sort()).toEqual(['B-1', 'B-CASH']);
    const branchBIntegrity = await accountingService.runIntegrityCheck();
    expect(branchBIntegrity.points[0].subledgerBalance).toBe(2);
    expect((await SupplierRepository.getLedger('SUP-1')).map((entry: any) => entry.id)).toEqual(['B-1']);
    const branchBTrial = await ReportEngine.getTrialBalance();
    expect(worker).toHaveBeenLastCalledWith(expect.any(Array), expect.arrayContaining([expect.objectContaining({ id: 'B-1' })]), undefined, undefined);
    expect(branchBTrial.map((row: any) => row.id).sort()).toEqual(['B-1', 'B-CASH']);
    const cashB = await ReportEngine.getCashFlow();
    expect(cashB.otherInflows).toBe(77);
    const movementsB = await ReportEngine.getAccountMovement();
    expect(movementsB.map((movement: any) => movement.id).sort()).toEqual(['B-1-EXP-1', 'B-CASH-ACC-101']);
    const chartB = await accountingService.getChartAnalyticsAsync(1);
    expect(chartB.expense).toEqual([30]);
  });

  it('passes the active Dexie transaction to the repository and includes both calendar-year boundaries', async () => {
    await addEntryInScope(journal('A-START', 'tenant-A', 'branch-A', '2026-01-01', 0, 100, undefined, 'REV-1'), { tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    await addEntryInScope(journal('A-END', 'tenant-A', 'branch-A', '2026-12-31T23:59:59.999Z', 20, 0, undefined, 'EXP-1'), { tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    await addEntryInScope(journal('A-OLD', 'tenant-A', 'branch-A', '2025-12-31', 0, 999, undefined, 'REV-1'), { tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    await addEntryInScope(journal('A-NEXT', 'tenant-A', 'branch-A', '2027-01-01', 999, 0, undefined, 'EXP-1'), { tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    await addEntryInScope(journal('B-END', 'tenant-A', 'branch-B', '2026-12-31', 0, 700, undefined, 'REV-1'), { tenantId: 'tenant-A', branchId: 'branch-B', userId: 'user-B' });
    activate({ tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    vi.spyOn(AccountingEngine, 'getCoreAccount')
      .mockImplementation(async (key: string) => (key === 'SALES_REVENUE' ? 'REV-1' : 'EXP-1') as any);
    const readSpy = vi.spyOn(AccountingRepository, 'getEntries');

    await YearEndClosingService.closeYear(2026, 'user-A');

    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({ table: expect.any(Function) }));
    const closing = await db.journalEntries.where('sourceType').equals('YEAR_CLOSE').first();
    expect(closing).toMatchObject({ tenantId: 'tenant-A', branchId: 'branch-A', date: '2026-12-31' });
    expect(closing?.TotalAmount).toBe(80);
    expect((closing?.lines || []).some((line: any) => line.accountId === 'ACC-RETAINED-EARNINGS' && line.credit === 80)).toBe(true);
  });

  it('uses different dashboard cache entries after branch switching and fails closed without scope', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await addEntryInScope(journal('A-EXP', 'tenant-A', 'branch-A', today, 11, 0), { tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    await addEntryInScope(journal('B-EXP', 'tenant-A', 'branch-B', today, 27, 0), { tenantId: 'tenant-A', branchId: 'branch-B', userId: 'user-B' });
    activate({ tenantId: 'tenant-A', branchId: 'branch-A', userId: 'user-A' });
    const branchA = await DashboardAggregationService.getLiveFinancials();
    expect(branchA.expenses).toBe(11);
    const fullA = await DashboardAggregationService.getFullDashboardMetrics();
    expect(fullA.expenses).toBe(11);

    activate({ tenantId: 'tenant-A', branchId: 'branch-B', userId: 'user-B' });
    const branchB = await DashboardAggregationService.getLiveFinancials();
    expect(branchB.expenses).toBe(27);
    const fullB = await DashboardAggregationService.getFullDashboardMetrics();
    expect(fullB.expenses).toBe(27);

    TokenProvider.clearSession();
    useAuthStore.setState({ user: null, tenantId: null, branchId: null, isAuthenticated: false } as any);
    await expect(DashboardAggregationService.getLiveFinancials()).rejects.toThrow();
    await expect(DashboardAggregationService.getFullDashboardMetrics()).rejects.toThrow();
  });

  it('invalidates dashboard caches on tenant, branch, and authentication changes without duplicate init listeners', () => {
    const clearSpy = vi.spyOn(DashboardAggregationService, 'clearCache');
    DashboardAggregationService.init();
    DashboardAggregationService.init();
    activate({ tenantId: 'tenant-A', branchId: 'branch-B', userId: 'user-B' });
    expect(clearSpy).toHaveBeenCalledTimes(1);
    clearSpy.mockClear();

    eventBus.emit(EVENTS.DATA_REFRESHED);
    expect(clearSpy).toHaveBeenCalledTimes(1);

    clearSpy.mockClear();
    useAuthStore.setState({ tenantId: 'tenant-C' } as any);
    expect(clearSpy).toHaveBeenCalledTimes(1);

    clearSpy.mockClear();
    useAuthStore.getState().logout();
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });
});
