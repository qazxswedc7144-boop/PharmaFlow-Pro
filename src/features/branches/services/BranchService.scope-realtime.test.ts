// @vitest-environment node
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { BranchService } from './BranchService';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { RealtimeReplicationService } from '@/features/replication/services/RealtimeReplicationService';
vi.mock('@/services/system/AuditService', () => ({ AuditService: { log: vi.fn() } }));
vi.mock('@/shared/network/transport/unifiedTransport', () => ({
  unifiedTransport: { get: vi.fn(), post: vi.fn(), put: vi.fn() }
}));
vi.mock('@/services/system/ProjectionEventBus', () => ({ ProjectionEventBus: { publish: vi.fn() } }));
vi.mock('@/services/orchestration/UnifiedBusinessWorkflowOrchestrator', () => ({ UnifiedBusinessWorkflowOrchestrator: {} }));
vi.mock('@/services/firebase', () => ({ rtdb: null }));
vi.mock('firebase/database', () => ({ ref: vi.fn(), onChildAdded: vi.fn(), onValue: vi.fn(), off: vi.fn() }));
vi.mock('@features/sync/SyncEngine', () => ({ SyncEngine: { init: vi.fn(), drainQueue: vi.fn(), enqueue: vi.fn() } }));
vi.mock('@/services/config/configurationService', () => ({ configurationService: { getSync: vi.fn(() => '0'), set: vi.fn() } }));
const makeBranch = (id: string, tenantId: string) => ({ id, tenantId, code: id, name: id, isActive: true });
const makeSettings = (id: string, branchId: string) => ({ id, branchId, minStockLevelAlert: true, autoReorderTargetDays: 20, createdAt: '2026-01-01', updatedAt: '2026-01-01' });
const makeTransfer = (id: string, tenantId: string, sourceBranchId: string, targetBranchId: string) => ({ id, tenantId, sourceBranchId, targetBranchId, status: 'PENDING', createdAt: '2026-01-01' });
async function setSession(tenantId: string, branchId: string, activeBranchIds = [branchId]) {
  TokenProvider.setSession({ id: 'user-1', tenantId, branchId } as any, 'access-token', 'refresh-token');
  useAuthStore.getState().setActiveBranches(activeBranchIds, true);
}
async function clearTables() {
  for (const tenantId of ['tenant-a', 'tenant-b', 'tenant-test-cleanup']) {
    await setSession(tenantId, `${tenantId}-cleanup`);
    await Promise.all([db.branches.clear(), db.branchSettings.clear(), db.branchTransfers.clear(), db.branchTransferItems.clear(),
      db.branchInventory.clear(), db.warehouseStock.clear(), db.products.clear(), db.invoices.clear()]);
  }
}
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); await clearTables(); useAuthStore.getState().logout();
});
describe('BranchService fail-closed tenant and branch isolation', () => {
  beforeEach(async () => { vi.clearAllMocks(); await clearTables(); });
  it('filters offline branches and transfers after tenant switch and ignores branches outside authorized scope', async () => {
    await setSession('tenant-a', 'a-1');
    await db.branches.bulkPut([makeBranch('a-1', 'tenant-a'), { id: 'legacy', name: 'unknown', isActive: true } as any]);
    await db.branchTransfers.put(makeTransfer('ta', 'tenant-a', 'a-1', 'a-1') as any);
    await db.branchSettings.put(makeSettings('settings-a1', 'a-1') as any);
    await setSession('tenant-b', 'b-1');
    await db.branches.put(makeBranch('b-1', 'tenant-b') as any);
    await db.branchTransfers.put(makeTransfer('tb', 'tenant-b', 'b-1', 'b-1') as any);
    await db.branchSettings.put(makeSettings('settings-b1', 'b-1') as any);
    await expect(BranchService.getBranches()).resolves.toMatchObject([{ id: 'b-1', tenantId: 'tenant-b' }]);
    await expect(BranchService.getTransfers()).resolves.toMatchObject([{ id: 'tb', tenantId: 'tenant-b' }]);
    await expect(BranchService.getBranchSettings('b-1')).resolves.toMatchObject({ id: 'settings-b1', branchId: 'b-1' });
    await expect(BranchService.getBranchSettings('a-1')).rejects.toThrow(/BRANCH_NOT_AUTHORIZED/);
  });
  it('rejects settings reads and writes and transfer details for another branch', async () => {
    await setSession('tenant-a', 'a-1');
    await db.branches.bulkPut([makeBranch('a-1', 'tenant-a'), makeBranch('a-2', 'tenant-a')]);
    await db.branchSettings.put(makeSettings('settings-a2', 'a-2') as any);
    await db.branchTransfers.put(makeTransfer('transfer-a2', 'tenant-a', 'a-2', 'a-2') as any);
    await expect(BranchService.getBranchSettings('a-2')).rejects.toThrow(/BRANCH_NOT_AUTHORIZED/);
    await expect(BranchService.saveBranchSettings(makeSettings('settings-a2', 'a-2') as any)).rejects.toThrow(/BRANCH_NOT_AUTHORIZED/);
    await expect(BranchService.getTransferDetails('transfer-a2')).rejects.toThrow(/TRANSFER_NOT_FOUND_OR_NOT_AUTHORIZED/);
  });
  it('uses only tenant and branch scoped warehouseStock and ignores invoices without branchId', async () => {
    await setSession('tenant-a', 'a-1');
    await db.branches.put(makeBranch('a-1', 'tenant-a') as any);
    await db.products.put({ id: 'p1', tenantId: 'tenant-a', cost: 4 } as any);
    await db.warehouseStock.bulkPut([
      { id: 'w1', tenantId: 'tenant-a', branchId: 'a-1', productId: 'p1', quantity: 3 },
      { id: 'w3', tenantId: 'tenant-a', branchId: 'other', productId: 'p1', quantity: 100 }
    ] as any);
    await db.branchInventory.put({ id: 'bi1', tenantId: 'tenant-a', branchId: 'a-1', productId: 'p1', stockQuantity: 999, reorderPoint: 5 } as any);
    await db.invoices.put({ id: 'sale-no-branch', tenantId: 'tenant-a', type: 'SALE', status: 'POSTED', date: new Date().toISOString(), totalAmount: 1000 } as any);
    await setSession('tenant-b', 'b-1');
    await db.products.put({ id: 'p2', tenantId: 'tenant-b', cost: 900 } as any);
    await db.warehouseStock.put({ id: 'w2', tenantId: 'tenant-b', branchId: 'a-1', productId: 'p2', quantity: 50 } as any);
    await db.invoices.put({ id: 'sale-other-tenant', tenantId: 'tenant-b', branchId: 'a-1', type: 'SALE', status: 'POSTED', date: new Date().toISOString(), totalAmount: 900 } as any);
    await setSession('tenant-a', 'a-1');
    const metrics = await BranchService.getAllBranchMetrics();
    expect(metrics['a-1']).toMatchObject({ inventoryValue: 12, lowStockCount: 1, totalProductsCount: 1, salesToday: 0, salesTodayCount: 0 });
  });
  it('rejects negative stock changes without clamping the balance to zero', async () => {
    await setSession('tenant-a', 'a-1');
    await db.branches.put(makeBranch('a-1', 'tenant-a') as any);
    await db.branchInventory.put({ id: 'bi1', tenantId: 'tenant-a', branchId: 'a-1', productId: 'p1', stockQuantity: 2, reorderPoint: 0 } as any);
    await expect(BranchService.updateBranchStock('a-1', 'p1', -3)).rejects.toThrow(/NEGATIVE_STOCK_CONFLICT/);
    await expect(db.branchInventory.get('bi1')).resolves.toMatchObject({ stockQuantity: 2 });
  });
  it('rejects InventoryUpdated events without explicit branchId or outside authorized branch scope', async () => {
    await setSession('tenant-a', 'a-1');
    await db.branches.put(makeBranch('a-1', 'tenant-a') as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await (RealtimeReplicationService as any).handleIncomingReplicationEvent({ id: 'event-missing-branch', mutationId: 'event-missing-branch', type: 'InventoryUpdated', payload: { productId: 'p1', qty: 1 } });
    await (RealtimeReplicationService as any).handleIncomingReplicationEvent({ id: 'event-other-branch', mutationId: 'event-other-branch', type: 'InventoryUpdated', payload: { productId: 'p1', qty: 1, branchId: 'a-2' } });
    expect(warn).toHaveBeenCalledTimes(2); expect(await db.branchInventory.count()).toBe(0);
  });

  it('allows an explicitly authorized branch manager to read all tenant branches without changing activeBranchIds', async () => {
    await setSession('tenant-a', 'a-1', ['a-1']);
    useAuthStore.getState().setServerPermissions(['branches.view', 'branches.create'], true);
    vi.stubGlobal('navigator', { onLine: true });
    vi.mocked(unifiedTransport.get).mockResolvedValue({ success: true, data: [
      { id: 'a-1', tenantId: 'tenant-a', code: 'A1', name: 'A1', isActive: true },
      { id: 'a-2', tenantId: 'tenant-a', code: 'A2', name: 'A2', isActive: true },
      { id: 'b-1', tenantId: 'tenant-b', code: 'B1', name: 'B1', isActive: true }
    ] } as any);
    await expect(BranchService.getBranches()).resolves.toMatchObject([
      { id: 'a-1', tenantId: 'tenant-a' }, { id: 'a-2', tenantId: 'tenant-a' }
    ]);
    expect(useAuthStore.getState().activeBranchIds).toEqual(['a-1']);
    expect(await db.branches.get('a-2')).toMatchObject({ tenantId: 'tenant-a' });
    expect(await db.branches.get('b-1')).toBeUndefined();
  });
  it('keeps view-only employees within their authorized operational branch IDs', async () => {
    await setSession('tenant-a', 'a-1', ['a-1']);
    useAuthStore.getState().setServerPermissions(['branches.view'], true);
    vi.stubGlobal('navigator', { onLine: true });
    vi.mocked(unifiedTransport.get).mockResolvedValue({ success: true, data: [
      { id: 'a-1', tenantId: 'tenant-a', code: 'A1', name: 'A1', isActive: true },
      { id: 'a-2', tenantId: 'tenant-a', code: 'A2', name: 'A2', isActive: true }
    ] } as any);
    await expect(BranchService.getBranches()).resolves.toMatchObject([{ id: 'a-1', tenantId: 'tenant-a' }]);
    expect(await db.branches.get('a-2')).toBeUndefined();
  });
  it('persists a branch only from a matching server tenant identity', async () => {
    await setSession('tenant-a', 'a-1', ['a-1']);
    useAuthStore.getState().setServerPermissions(['branches.create'], true);
    vi.stubGlobal('navigator', { onLine: true });
    vi.mocked(unifiedTransport.post).mockResolvedValue({ success: true, data: {
      id: 'a-2', tenantId: 'tenant-a', code: 'A2', name: 'A2', location: null, phone: null, isActive: true
    } } as any);
    await expect(BranchService.saveBranch({ code: 'A2', name: 'A2' })).resolves.toBe('a-2');
    expect(await db.branches.get('a-2')).toMatchObject({ id: 'a-2', tenantId: 'tenant-a' });
  });
  it('rejects missing or mismatched tenant identity and missing IDs without caching', async () => {
    await setSession('tenant-a', 'a-1', ['a-1']);
    useAuthStore.getState().setServerPermissions(['branches.create'], true);
    vi.stubGlobal('navigator', { onLine: true });
    vi.mocked(unifiedTransport.post)
      .mockResolvedValueOnce({ success: true, data: { id: 'a-2', code: 'A2', name: 'A2', isActive: true } } as any)
      .mockResolvedValueOnce({ success: true, data: { id: 'a-3', tenantId: 'tenant-b', code: 'A3', name: 'A3', isActive: true } } as any)
      .mockResolvedValueOnce({ success: true, data: { tenantId: 'tenant-a', code: 'A4', name: 'A4', isActive: true } } as any);
    await expect(BranchService.saveBranch({ code: 'A2', name: 'A2' })).rejects.toThrow(/هوية المؤسسة/);
    await expect(BranchService.saveBranch({ code: 'A3', name: 'A3' })).rejects.toThrow(/هوية المؤسسة/);
    await expect(BranchService.saveBranch({ code: 'A4', name: 'A4' })).rejects.toThrow(/معرّفاً صالحاً/);
    expect(await db.branches.get('a-2')).toBeUndefined();
    expect(await db.branches.get('a-3')).toBeUndefined();
  });

  it('keeps the empty-array service contract but exposes missing operational scope to the UI guard', async () => {
    await setSession('tenant-a', 'a-1', []);
    useAuthStore.getState().setServerPermissions(['branches.view'], true);
    expect(BranchService.hasTrustedBranchReadScope()).toBe(false);
    await expect(BranchService.getBranches()).resolves.toEqual([]);
  });


  it('allows branches.update manager to read and save settings for a same-tenant active branch outside activeBranchIds', async () => {
    await setSession('tenant-a', 'a-1', ['a-1']);
    useAuthStore.getState().setServerPermissions(['branches.update'], true);
    await db.branches.bulkPut([makeBranch('a-1', 'tenant-a'), makeBranch('a-new', 'tenant-a')]);
    const initial = makeSettings('settings-a-new', 'a-new');
    await db.branchSettings.put(initial as any);
    await expect(BranchService.getBranchSettings('a-new')).resolves.toMatchObject({ id: 'settings-a-new', branchId: 'a-new' });
    await BranchService.saveBranchSettings({ ...initial, minStockLevelAlert: false, autoReorderTargetDays: 45 } as any);
    await expect(db.branchSettings.get('settings-a-new')).resolves.toMatchObject({ branchId: 'a-new', minStockLevelAlert: false, autoReorderTargetDays: 45 });
    expect(useAuthStore.getState().activeBranchIds).toEqual(['a-1']);
  });

  it('fails closed when branches.update manager reads or saves settings for another tenant branch', async () => {
    await setSession('tenant-a', 'a-1', ['a-1']);
    useAuthStore.getState().setServerPermissions(['branches.update'], true);
    await db.branches.bulkPut([makeBranch('a-1', 'tenant-a'), makeBranch('foreign-branch', 'tenant-b')]);
    const foreignSettings = makeSettings('settings-foreign', 'foreign-branch');
    await db.branchSettings.put(foreignSettings as any);
    await expect(BranchService.getBranchSettings('foreign-branch')).rejects.toThrow(/BRANCH_TENANT_OWNERSHIP_UNVERIFIED/);
    await expect(BranchService.saveBranchSettings(foreignSettings as any)).rejects.toThrow(/BRANCH_TENANT_OWNERSHIP_UNVERIFIED/);
    await expect(db.branchSettings.get('settings-foreign')).resolves.toMatchObject({ branchId: 'foreign-branch', minStockLevelAlert: true });
    expect(useAuthStore.getState().activeBranchIds).toEqual(['a-1']);
  });

});
