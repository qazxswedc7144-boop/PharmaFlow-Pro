import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { ensureActiveBranchRegistered, validateActiveBranchRecord } from './activeBranchRegistry';
import { BranchService } from './BranchService';
import { AuditService } from '@/services/system/AuditService';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('active branch registration', () => {
  const expected = { tenantId: 'tenant-a', branchId: 'branch-a' };

  beforeEach(async () => {
    TokenProvider.setSession({
      id: 'user-a',
      tenantId: expected.tenantId,
      branchId: expected.branchId
    } as any, 'access-token', 'refresh-token');
    await db.branches.clear();
    vi.restoreAllMocks();
  });

  it('accepts only the requested active branch bound to the current tenant', () => {
    expect(validateActiveBranchRecord({
      id: 'branch-a',
      code: 'BR-A',
      name: 'Branch A',
      tenantId: 'tenant-a',
      isActive: true
    }, expected)).toMatchObject({ id: 'branch-a', tenantId: 'tenant-a' });
  });

  it('rejects a branch belonging to another tenant', () => {
    expect(() => validateActiveBranchRecord({
      id: 'branch-a',
      tenantId: 'tenant-b',
      isActive: true
    }, expected)).toThrow(/CROSS_TENANT_VIOLATION/);
  });

  it('rejects a different branch even when tenant matches', () => {
    expect(() => validateActiveBranchRecord({
      id: 'branch-b',
      tenantId: 'tenant-a',
      isActive: true
    }, expected)).toThrow(/BRANCH_CONTEXT_MISMATCH/);
  });

  it('rejects inactive or unbound branch records', () => {
    expect(() => validateActiveBranchRecord({
      id: 'branch-a',
      tenantId: 'tenant-a',
      isActive: false
    }, expected)).toThrow(/BRANCH_INACTIVE/);

    expect(() => validateActiveBranchRecord({
      id: 'branch-a',
      isActive: true
    }, expected)).toThrow(/CROSS_TENANT_VIOLATION/);
  });

  it('hydrates a missing branch only from the authenticated server response and persists its tenant binding', async () => {
    vi.spyOn(unifiedTransport, 'get').mockResolvedValue({
      success: true,
      data: {
        id: 'branch-a',
        code: 'BR-A',
        name: 'Branch A',
        tenantId: 'tenant-a',
        isActive: true
      }
    } as any);

    const branch = await ensureActiveBranchRegistered(expected);

    expect(branch).toMatchObject({ id: 'branch-a', tenantId: 'tenant-a', isActive: true });
    expect(await db.branches.get('branch-a')).toMatchObject({ tenantId: 'tenant-a' });
    expect(unifiedTransport.get).toHaveBeenCalledWith('/api/auth/branch-context');
  });

  it('updates auth context and refreshes the token when the server safely corrects a stale branch', async () => {
    const refreshSpy = vi.spyOn(TokenProvider, 'refreshAccessToken').mockResolvedValue('refreshed-access-token');
    vi.spyOn(unifiedTransport, 'get').mockResolvedValue({
      success: true,
      data: {
        id: 'branch-a',
        code: 'BR-A',
        name: 'Branch A',
        tenantId: 'tenant-a',
        isActive: true
      },
      contextCorrected: true
    } as any);

    const branch = await ensureActiveBranchRegistered({
      tenantId: 'tenant-a',
      branchId: 'deleted-stale-branch'
    });

    expect(branch).toMatchObject({ id: 'branch-a', tenantId: 'tenant-a' });
    expect(useAuthStore.getState().branchId).toBe('branch-a');
    expect(refreshSpy).toHaveBeenCalledOnce();
  });

  it('does not persist a server branch belonging to another tenant', async () => {
    vi.spyOn(unifiedTransport, 'get').mockResolvedValue({
      success: true,
      data: {
        id: 'branch-a',
        tenantId: 'tenant-b',
        isActive: true
      }
    } as any);

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/CROSS_TENANT_VIOLATION/);
    expect(await db.branches.get('branch-a')).toBeUndefined();
  });

  it('revalidates a cached branch membership with the server while online', async () => {
    await db.branches.put({
      id: 'branch-a',
      tenantId: 'tenant-a',
      isActive: true
    } as any);
    vi.spyOn(unifiedTransport, 'get').mockResolvedValue({
      success: true,
      data: {
        id: 'branch-b',
        tenantId: 'tenant-a',
        isActive: true
      }
    } as any);

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);
    expect(unifiedTransport.get).toHaveBeenCalledWith('/api/auth/branch-context');
  });

  it('rejects an active cached branch offline when no verified membership metadata exists and performs no writes', async () => {
    const cached = {
      id: 'branch-a',
      tenantId: 'tenant-a',
      isActive: true
    };
    await db.branches.put(cached as any);
    const getSpy = vi.spyOn(unifiedTransport, 'get');
    vi.stubGlobal('navigator', { onLine: false });

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/OFFLINE_MEMBERSHIP_UNVERIFIABLE/);

    expect(getSpy).not.toHaveBeenCalled();
    expect(await db.branches.get('branch-a')).toEqual(cached);
  });

  it('rejects offline execution when the authenticated session has no user ID', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    TokenProvider.setSession({
      tenantId: 'tenant-a',
      branchId: 'branch-a'
    } as any, 'access-token', 'refresh-token');
    await db.branches.put({
      id: 'branch-a',
      tenantId: 'tenant-a',
      isActive: true,
      verifiedUserIds: ['user-a']
    } as any);

    const getSpy = vi.spyOn(unifiedTransport, 'get');
    const cachedBefore = await db.branches.get('branch-a');

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/SESSION_USER_REQUIRED/);

    expect(getSpy).not.toHaveBeenCalled();
    expect(await db.branches.get('branch-a')).toEqual(cachedBefore);
  });

  it('rejects a missing session user ID online before requesting branch context and without local writes', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    vi.spyOn(TokenProvider, 'getCurrentSession').mockReturnValue({
      user: null,
      token: 'access-token',
      refreshToken: 'refresh-token',
      tenantId: 'tenant-a',
      branchId: 'branch-a',
      isAuthenticated: true,
      isOfflineSession: false
    } as any);
    const getSpy = vi.spyOn(unifiedTransport, 'get');

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/SESSION_USER_REQUIRED/);

    expect(getSpy).not.toHaveBeenCalled();
    expect(await db.branches.get('branch-a')).toBeUndefined();
  });

  it('rejects a missing auth-store user ID online before any network request', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    vi.spyOn(TokenProvider, 'getCurrentSession').mockReturnValue({
      user: { id: 'user-a' },
      token: 'access-token',
      refreshToken: 'refresh-token',
      tenantId: 'tenant-a',
      branchId: 'branch-a',
      isAuthenticated: true,
      isOfflineSession: false
    } as any);
    useAuthStore.setState({ user: null } as any);
    const getSpy = vi.spyOn(unifiedTransport, 'get');

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/SESSION_USER_MISMATCH/);

    expect(getSpy).not.toHaveBeenCalled();
    expect(await db.branches.get('branch-a')).toBeUndefined();
  });

  it('rejects a session/auth-store user mismatch online before any network request', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    vi.spyOn(TokenProvider, 'getCurrentSession').mockReturnValue({
      user: { id: 'user-a' },
      token: 'access-token',
      refreshToken: 'refresh-token',
      tenantId: 'tenant-a',
      branchId: 'branch-a',
      isAuthenticated: true,
      isOfflineSession: false
    } as any);
    useAuthStore.setState({ user: { id: 'user-b' } as any } as any);
    const getSpy = vi.spyOn(unifiedTransport, 'get');

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/SESSION_USER_MISMATCH/);

    expect(getSpy).not.toHaveBeenCalled();
    expect(await db.branches.get('branch-a')).toBeUndefined();
  });

  it('accepts offline execution only when cached membership verifies the authenticated user', async () => {
    TokenProvider.setSession({ id: 'user-a', tenantId: 'tenant-a', branchId: 'branch-a' } as any, 'access-token', 'refresh-token');
    const cached = {
      id: 'branch-a',
      tenantId: 'tenant-a',
      isActive: true,
      verifiedUserIds: ['user-a']
    };
    await db.branches.put(cached as any);
    vi.stubGlobal('navigator', { onLine: false });

    const branch = await ensureActiveBranchRegistered(expected);

    expect(branch).toMatchObject({ id: 'branch-a', tenantId: 'tenant-a' });
  });

  it('rejects a verifiedForUserId that belongs to another user without modifying the cached branch', async () => {
    TokenProvider.setSession({ id: 'user-a', tenantId: 'tenant-a', branchId: 'branch-a' } as any, 'access-token', 'refresh-token');
    const cached = {
      id: 'branch-a',
      tenantId: 'tenant-a',
      isActive: true,
      verifiedForUserId: 'other-user'
    };
    await db.branches.put(cached as any);
    vi.stubGlobal('navigator', { onLine: false });

    await expect(ensureActiveBranchRegistered(expected)).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);
    expect(await db.branches.get('branch-a')).toEqual(cached);
  });
});


describe('branch report data integrity', () => {
  beforeEach(async () => {
    TokenProvider.setSession({
      id: 'user-a',
      tenantId: 'tenant-a',
      branchId: 'branch-a'
    } as any, 'access-token', 'refresh-token');

    await Promise.all([
      db.products.clear(),
      db.invoices.clear(),
      db.branchInventory.clear()
    ]);
  });

  afterEach(async () => {
    try {
      await Promise.all([
        db.products.clear(),
        db.invoices.clear(),
        db.branchInventory.clear()
      ]);
    } catch (cleanupError) {
      // Cleanup must not replace the original assertion or test failure.
      console.warn('[activeBranchRegistry.test] Scoped database cleanup failed:', cleanupError);
    } finally {
      TokenProvider.clearSession();
    }
  });

  it('getBranches ignores remote verified membership metadata and preserves locally verified membership', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    await db.branches.put({
      id: 'branch-a', tenantId: 'tenant-a', isActive: true,
      verifiedUserIds: ['user-a'], verifiedForUserId: 'user-a'
    } as any);
    vi.spyOn(unifiedTransport, 'get').mockResolvedValue({
      success: true,
      data: [{
        id: 'branch-a', tenantId: 'tenant-a', isActive: true, name: 'Branch A',
        verifiedUserIds: ['attacker'], verifiedForUserId: 'attacker'
      }]
    } as any);

    const branches = await BranchService.getBranches();
    expect(branches[0]).toMatchObject({
      name: 'Branch A', verifiedUserIds: ['user-a'], verifiedForUserId: 'user-a'
    });
    expect(await db.branches.get('branch-a')).toMatchObject({
      verifiedUserIds: ['user-a'], verifiedForUserId: 'user-a'
    });
  });

  it('saveBranch ignores injected membership metadata and preserves registry-verified local membership', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    await db.branches.put({
      id: 'branch-a', tenantId: 'tenant-a', isActive: true,
      verifiedUserIds: ['user-a'], verifiedForUserId: 'user-a'
    } as any);
    vi.spyOn(unifiedTransport, 'put').mockResolvedValue({ success: true, data: { id: 'branch-a', tenantId: 'tenant-a' } } as any);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(ProjectionEventBus, 'publish').mockResolvedValue(undefined as any);

    await BranchService.saveBranch({
      id: 'branch-a', code: 'BR-A', name: 'Branch A', isActive: true,
      verifiedUserIds: ['attacker'], verifiedForUserId: 'attacker'
    } as any);

    expect(await db.branches.get('branch-a')).toMatchObject({
      name: 'Branch A', verifiedUserIds: ['user-a'], verifiedForUserId: 'user-a'
    });
  });

  it('drops injected membership metadata when saving a new branch without locally verified membership', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    vi.spyOn(unifiedTransport, 'post').mockResolvedValue({
      success: true,
      data: { id: 'branch-new', tenantId: 'tenant-a' }
    } as any);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(ProjectionEventBus, 'publish').mockResolvedValue(undefined as any);

    await BranchService.saveBranch({
      code: 'BR-NEW',
      name: 'New Branch',
      isActive: true,
      verifiedUserIds: ['attacker'],
      verifiedForUserId: 'attacker'
    } as any);

    const saved = await db.branches.get('branch-new');
    expect(saved?.verifiedUserIds).toBeUndefined();
    expect(saved?.verifiedForUserId).toBeUndefined();
  });

  it('does not report a hardcoded 22% profit margin without FIFO COGS', async () => {
    await db.invoices.put({
      id: 'sale-report-test',
      tenantId: 'tenant-a',
      type: 'SALE',
      status: 'POSTED',
      branchId: 'branch-a',
      totalAmount: 1000
    } as any);

    const report = await BranchService.getBranchScopedReports('branch-a');

    expect(report.totalSales).toBe(1000);
    expect(report.totalProfit).toBe(0);
  });

  it('returns no demand forecast when verified sales history is unavailable', async () => {
    vi.spyOn(BranchService, 'getBranchInventory').mockResolvedValue([
      { productId: 'product-a', productName: 'Product A', stockQuantity: 4, reorderPoint: 5, reorderQuantity: 10, cost: 2 }
    ] as any);
    const randomSpy = vi.spyOn(Math, 'random');

    const predictions = await BranchService.generateAIInventoryPredictions('branch-a');

    expect(predictions.demandForecasts).toEqual([]);
    expect(randomSpy).not.toHaveBeenCalled();
  });

  it('scopes getBranchScopedReports by tenantId, reads quantities from warehouseStock, includes only POSTED sales, and deducts SALE_RETURN', async () => {
    await db.products.clear();
    await db.invoices.clear();
    await db.warehouseStock.clear();
    await db.branchInventory.clear();

    // Seed tenant-a rows under tenant-a session (DB enforces fail-closed tenant write isolation).
    await db.products.bulkPut([
      { id: 'prod-1', tenantId: 'tenant-a', name: 'Amoxicillin', cost: 10, reorderPoint: 5 }
    ] as any);

    await db.warehouseStock.bulkPut([
      { id: 'ws-1', tenantId: 'tenant-a', branchId: 'branch-a', warehouseId: 'wh-1', productId: 'prod-1', quantity: 4 }
    ] as any);

    // Stale branchInventory quantity should NOT be used for stock valuation; only reorderPoint metadata applies.
    await db.branchInventory.put({
      id: 'bi-1',
      tenantId: 'tenant-a',
      branchId: 'branch-a',
      productId: 'prod-1',
      stockQuantity: 999,
      reorderPoint: 5
    } as any);

    await db.invoices.bulkPut([
      { id: 'inv-sale', tenantId: 'tenant-a', branchId: 'branch-a', type: 'SALE', status: 'POSTED', totalAmount: 500 },
      { id: 'inv-return', tenantId: 'tenant-a', branchId: 'branch-a', type: 'SALE_RETURN', status: 'POSTED', totalAmount: 120 },
      { id: 'inv-draft', tenantId: 'tenant-a', branchId: 'branch-a', type: 'SALE', status: 'DRAFT', totalAmount: 900 },
      { id: 'inv-cancelled', tenantId: 'tenant-a', branchId: 'branch-a', type: 'SALE', status: 'CANCELLED', totalAmount: 700 }
    ] as any);

    // Seed tenant-b rows under tenant-b session, then switch back to tenant-a to verify read isolation.
    TokenProvider.setSession({
      id: 'user-b',
      tenantId: 'tenant-b',
      branchId: 'branch-a'
    } as any, 'access-token-b', 'refresh-token-b');

    await db.products.bulkPut([
      { id: 'prod-other', tenantId: 'tenant-b', name: 'Other Tenant Drug', cost: 100, reorderPoint: 5 }
    ] as any);

    await db.warehouseStock.bulkPut([
      { id: 'ws-other', tenantId: 'tenant-b', branchId: 'branch-a', warehouseId: 'wh-2', productId: 'prod-other', quantity: 50 }
    ] as any);

    await db.invoices.bulkPut([
      { id: 'inv-other-tenant', tenantId: 'tenant-b', branchId: 'branch-a', type: 'SALE', status: 'POSTED', totalAmount: 2000 }
    ] as any);

    TokenProvider.setSession({
      id: 'user-a',
      tenantId: 'tenant-a',
      branchId: 'branch-a'
    } as any, 'access-token', 'refresh-token');

    const report = await BranchService.getBranchScopedReports('branch-a');

    expect(report.inventoryValue).toBe(40);
    expect(report.lowStockCount).toBe(1);
    expect(report.itemsProcessed).toBe(1);
    expect(report.totalSales).toBe(380);
    expect(report.totalProfit).toBe(0);

    const allReport = await BranchService.getBranchScopedReports('ALL');
    expect(allReport.inventoryValue).toBe(40);
    expect(allReport.totalSales).toBe(380);
  });

  it('fails closed with zeroed report metrics when tenantId is missing from the session', async () => {
    TokenProvider.clearSession();
    const report = await BranchService.getBranchScopedReports('ALL');

    expect(report).toEqual({
      inventoryValue: 0,
      totalSales: 0,
      totalProfit: 0,
      lowStockCount: 0,
      itemsProcessed: 0
    });
  });
});

describe('active branch offline session and membership enforcement (Phase 2)', () => {
  beforeEach(async () => {
    TokenProvider.setSession({
      id: 'user-a',
      tenantId: 'tenant-a',
      branchId: 'branch-a'
    } as any, 'access-token', 'refresh-token');
    useAuthStore.getState().setActiveBranches(['branch-a'], true);
    await db.branches.clear();
    vi.restoreAllMocks();
    vi.stubGlobal('navigator', { onLine: false });
  });

  afterEach(() => {
    TokenProvider.clearSession();
  });

  it('rejects offline spoofed branchId even when that branch exists and is active in local Dexie for the same tenant', async () => {
    await db.branches.bulkPut([
      { id: 'branch-a', tenantId: 'tenant-a', isActive: true, verifiedUserIds: ['user-a'] },
      { id: 'branch-b', tenantId: 'tenant-a', isActive: true, verifiedUserIds: ['user-b'] }
    ] as any);

    await expect(
      ensureActiveBranchRegistered({ tenantId: 'tenant-a', branchId: 'branch-b' })
    ).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);
  });

  it('rejects offline branch when authStore activeBranchIds does not include it', async () => {
    await db.branches.put({ id: 'branch-a', tenantId: 'tenant-a', isActive: true } as any);
    useAuthStore.getState().setActiveBranches(['branch-other'], true);

    await expect(
      ensureActiveBranchRegistered({ tenantId: 'tenant-a', branchId: 'branch-a' })
    ).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);
  });

  it('rejects offline cached branch whose verifiedUserIds belongs to a different user', async () => {
    await db.branches.put({
      id: 'branch-a',
      tenantId: 'tenant-a',
      isActive: true,
      verifiedUserIds: ['other-user']
    } as any);

    await expect(
      ensureActiveBranchRegistered({ tenantId: 'tenant-a', branchId: 'branch-a' })
    ).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);
  });

  it('rejects wildcard, blank, and forbidden default branch/tenant IDs', async () => {
    await expect(
      ensureActiveBranchRegistered({ tenantId: 'tenant-a', branchId: 'BR-MAIN' })
    ).rejects.toThrow(/TRUSTED_BRANCH_CONTEXT_REQUIRED/);
    await expect(
      ensureActiveBranchRegistered({ tenantId: 'tenant-a', branchId: '*' })
    ).rejects.toThrow(/TRUSTED_BRANCH_CONTEXT_REQUIRED/);
    await expect(
      ensureActiveBranchRegistered({ tenantId: 'tenant-a', branchId: '   ' })
    ).rejects.toThrow(/TRUSTED_BRANCH_CONTEXT_REQUIRED/);
    await expect(
      ensureActiveBranchRegistered({ tenantId: 'TEN-DEV-001', branchId: 'branch-a' })
    ).rejects.toThrow(/TRUSTED_TENANT_CONTEXT_REQUIRED/);
  });
});

describe('BranchService authorized report scope and warehouse stock consistency', () => {
  beforeEach(async () => {
    TokenProvider.setSession({
      id: 'user-a',
      tenantId: 'tenant-a',
      branchId: 'branch-a'
    } as any, 'access-token', 'refresh-token');
    useAuthStore.getState().setActiveBranches(['branch-a'], true);
    await db.products.clear();
    await db.invoices.clear();
    await db.warehouseStock.clear();
    await db.branchInventory.clear();
  });

  it('uses warehouseStock quantities for AI predictions and ignores stale branchInventory stockQuantity', async () => {
    await db.products.put({
      id: 'product-a',
      tenantId: 'tenant-a',
      name: 'Product A',
      cost: 2
    } as any);
    await db.warehouseStock.put({
      id: 'warehouse-a',
      tenantId: 'tenant-a',
      branchId: 'branch-a',
      warehouseId: 'warehouse-a',
      productId: 'product-a',
      quantity: 4
    } as any);
    await db.branchInventory.put({
      id: 'inventory-a',
      tenantId: 'tenant-a',
      branchId: 'branch-a',
      productId: 'product-a',
      stockQuantity: 999,
      reorderPoint: 5,
      reorderQuantity: 12
    } as any);

    const predictions = await BranchService.generateAIInventoryPredictions('branch-a');

    expect(predictions.lowStockPredictions).toMatchObject([
      { productId: 'product-a', stockQuantity: 4, reorderPoint: 5 }
    ]);
    expect(predictions.autoReorders).toMatchObject([
      { productId: 'product-a', currentStock: 4, suggestedReorderQuantity: 12 }
    ]);
  });

  it('returns empty AI predictions for a branch outside the authorized branch context', async () => {
    const predictions = await BranchService.generateAIInventoryPredictions('branch-b');
    expect(predictions).toEqual({ lowStockPredictions: [], demandForecasts: [], autoReorders: [] });
  });

  it('fails closed for an unauthorized branch and restricts ALL to activeBranchIds', async () => {
    await db.products.put({
      id: 'product-a',
      tenantId: 'tenant-a',
      name: 'Product A',
      cost: 1
    } as any);
    await db.warehouseStock.bulkPut([
      { id: 'warehouse-a', tenantId: 'tenant-a', branchId: 'branch-a', productId: 'product-a', quantity: 2 },
      { id: 'warehouse-b', tenantId: 'tenant-a', branchId: 'branch-b', productId: 'product-a', quantity: 200 }
    ] as any);
    await db.invoices.bulkPut([
      { id: 'invoice-a', tenantId: 'tenant-a', branchId: 'branch-a', type: 'SALE', status: 'POSTED', totalAmount: 10 },
      { id: 'invoice-b', tenantId: 'tenant-a', branchId: 'branch-b', type: 'SALE', status: 'POSTED', totalAmount: 900 }
    ] as any);

    const unauthorized = await BranchService.getBranchScopedReports('branch-b');
    expect(unauthorized).toEqual({
      inventoryValue: 0,
      totalSales: 0,
      totalProfit: 0,
      lowStockCount: 0,
      itemsProcessed: 0
    });

    const allAuthorized = await BranchService.getBranchScopedReports('ALL');
    expect(allAuthorized.inventoryValue).toBe(2);
    expect(allAuthorized.totalSales).toBe(10);
    expect(allAuthorized.itemsProcessed).toBe(1);
  });

  it('excludes conflicting tenantId/tenant_id and branchId/branch_id rows from branch reports', async () => {
    await db.products.bulkPut([
      { id: 'product-valid', tenantId: 'tenant-a', tenant_id: ' tenant-a ', name: 'Valid Product', cost: 2 },
      { id: 'product-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', name: 'Conflicting Product', cost: 100 }
    ] as any);
    await db.warehouseStock.bulkPut([
      { id: 'stock-valid', tenantId: 'tenant-a', tenant_id: ' tenant-a ', branchId: 'branch-a', branch_id: ' branch-a ', productId: 'product-valid', quantity: 4 },
      { id: 'stock-tenant-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a', productId: 'product-valid', quantity: 100 },
      { id: 'stock-branch-conflict', tenantId: 'tenant-a', branchId: 'branch-a', branch_id: 'branch-b', productId: 'product-valid', quantity: 200 },
      { id: 'stock-for-conflicting-product', tenantId: 'tenant-a', branchId: 'branch-a', productId: 'product-conflict', quantity: 50 }
    ] as any);
    await db.branchInventory.bulkPut([
      { id: 'inventory-valid', tenantId: 'tenant-a', branchId: 'branch-a', productId: 'product-valid', reorderPoint: 5, reorderQuantity: 12 },
      { id: 'inventory-tenant-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a', productId: 'product-valid', reorderPoint: 999, reorderQuantity: 999 },
      { id: 'inventory-branch-conflict', tenantId: 'tenant-a', branchId: 'branch-a', branch_id: 'branch-b', productId: 'product-valid', reorderPoint: 999, reorderQuantity: 999 }
    ] as any);
    await db.invoices.bulkPut([
      { id: 'invoice-valid', tenantId: 'tenant-a', tenant_id: ' tenant-a ', branchId: 'branch-a', branch_id: ' branch-a ', type: 'SALE', status: 'POSTED', totalAmount: 10 },
      { id: 'invoice-tenant-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a', type: 'SALE', status: 'POSTED', totalAmount: 500 },
      { id: 'invoice-branch-conflict', tenantId: 'tenant-a', branchId: 'branch-a', branch_id: 'branch-b', type: 'SALE', status: 'POSTED', totalAmount: 900 }
    ] as any);
    const report = await BranchService.getBranchScopedReports('branch-a');
    expect(report).toEqual({ inventoryValue: 8, totalSales: 10, totalProfit: 0, lowStockCount: 1, itemsProcessed: 2 });
  });

  it('excludes conflicting tenantId/tenant_id and branchId/branch_id rows from AI inventory predictions', async () => {
    await db.products.bulkPut([
      { id: 'product-valid', tenantId: 'tenant-a', tenant_id: ' tenant-a ', name: 'Valid Product', cost: 2 },
      { id: 'product-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', name: 'Conflicting Product', cost: 100 }
    ] as any);
    await db.warehouseStock.bulkPut([
      { id: 'stock-valid', tenantId: 'tenant-a', tenant_id: ' tenant-a ', branchId: 'branch-a', branch_id: ' branch-a ', productId: 'product-valid', quantity: 4 },
      { id: 'stock-tenant-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a', productId: 'product-valid', quantity: 100 },
      { id: 'stock-branch-conflict', tenantId: 'tenant-a', branchId: 'branch-a', branch_id: 'branch-b', productId: 'product-valid', quantity: 200 },
      { id: 'stock-for-conflicting-product', tenantId: 'tenant-a', branchId: 'branch-a', productId: 'product-conflict', quantity: 1 }
    ] as any);
    await db.branchInventory.bulkPut([
      { id: 'inventory-valid', tenantId: 'tenant-a', branchId: 'branch-a', productId: 'product-valid', reorderPoint: 5, reorderQuantity: 12 },
      { id: 'inventory-tenant-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a', productId: 'product-valid', reorderPoint: 999, reorderQuantity: 999 },
      { id: 'inventory-branch-conflict', tenantId: 'tenant-a', branchId: 'branch-a', branch_id: 'branch-b', productId: 'product-valid', reorderPoint: 999, reorderQuantity: 999 }
    ] as any);
    const predictions = await BranchService.generateAIInventoryPredictions('branch-a');
    expect(predictions.lowStockPredictions).toMatchObject([{ productId: 'product-valid', stockQuantity: 4, reorderPoint: 5 }]);
    expect(predictions.autoReorders).toMatchObject([{ productId: 'product-valid', currentStock: 4, suggestedReorderQuantity: 12 }]);
    expect(predictions.lowStockPredictions).toHaveLength(1);
    expect(predictions.autoReorders).toHaveLength(1);
  });
});
