// @vitest-environment node
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { BranchService } from './BranchService';

const mocks = vi.hoisted(() => ({ create: vi.fn(async (..._args: any[]) => ({ success: true, transferId: 'transfer-batch-test' })) }));
vi.mock('@/services/orchestration/UnifiedBusinessWorkflowOrchestrator', () => ({
  UnifiedBusinessWorkflowOrchestrator: { processStockTransferCreate: (...args: any[]) => mocks.create(...args) }
}));
vi.mock('@/services/system/AuditService', () => ({ AuditService: { log: vi.fn() } }));
vi.mock('@/services/system/ProjectionEventBus', () => ({ ProjectionEventBus: { publish: vi.fn() } }));

const TENANT = 'tenant-batch-test';
const SOURCE = 'branch-batch-source';
const TARGET = 'branch-batch-target';
const PRODUCT = 'product-batch-test';
const SOURCE_WH = 'WH-' + SOURCE;

function setSession(branchIds = [SOURCE, TARGET]) {
  TokenProvider.setSession({ id: 'user-batch-test', tenantId: TENANT, branchId: SOURCE } as any, 'token', 'refresh');
  useAuthStore.getState().setActiveBranches(branchIds, true);
}
async function seed() {
  setSession();
  await db.branches.bulkPut([
    { id: SOURCE, tenantId: TENANT, warehouseId: SOURCE_WH, name: 'Source', isActive: true } as any,
    { id: TARGET, tenantId: TENANT, warehouseId: 'WH-' + TARGET, name: 'Target', isActive: true } as any
  ]);
  await db.products.put({ id: PRODUCT, tenantId: TENANT, name: 'Medicine', cost: 2, price: 4 } as any);
  await db.warehouseStock.put({ id: 'ws-batch', tenantId: TENANT, branchId: SOURCE, warehouseId: SOURCE_WH, productId: PRODUCT, quantity: 10 } as any);
  await db.medicineBatches.bulkPut([
    { id: 'batch-late', tenantId: TENANT, branchId: SOURCE, warehouseId: SOURCE_WH, productId: PRODUCT, batchNumber: 'LOT-LATE', expiryDate: '2028-12-31', quantity: 6 },
    { id: 'batch-early', tenantId: TENANT, branchId: SOURCE, warehouseId: SOURCE_WH, productId: PRODUCT, batchNumber: 'LOT-EARLY', expiryDate: '2027-06-30', quantity: 4 },
    { id: 'batch-foreign', tenantId: 'tenant-foreign', branchId: SOURCE, warehouseId: SOURCE_WH, productId: PRODUCT, batchNumber: 'LOT-FOREIGN', expiryDate: '2027-01-01', quantity: 100 }
  ] as any);
}
beforeEach(async () => {
  mocks.create.mockClear();
  setSession();
  await Promise.all([db.branches.clear(), db.products.clear(), db.warehouseStock.clear(), db.medicineBatches.clear()]);
  await seed();
});
afterEach(async () => {
  setSession();
  await Promise.all([db.branches.clear(), db.products.clear(), db.warehouseStock.clear(), db.medicineBatches.clear()]);
  useAuthStore.getState().logout();
});

describe('BranchService real batch FEFO and transfer scope', () => {
  it('returns tenant-owned source batches in FEFO order reconciled to warehouseStock', async () => {
    const rows = await BranchService.getBranchInventory(SOURCE);
    expect(rows.map(row => row.batchId)).toEqual(['batch-early', 'batch-late']);
    expect(rows.map(row => row.availableQty)).toEqual([4, 6]);
    expect(rows.every(row => row.branchStockQuantity === 10)).toBe(true);
  });

  it('fails closed for a branch outside the authenticated branch scope', async () => {
    await expect(BranchService.getBranchInventory('branch-not-authorized')).rejects.toThrow(/BRANCH_NOT_AUTHORIZED/);
  });

  it('passes the real batch identity into transfer creation and rejects synthetic or missing batch identity', async () => {
    const item = { productId: PRODUCT, qty: 2, batchId: 'batch-early', batchNumber: 'LOT-EARLY', expiryDate: '2027-06-30' };
    await expect(BranchService.createTransfer(SOURCE, TARGET, [item], 'reason', 'operator'))
      .resolves.toBe('transfer-batch-test');
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      sourceBranchId: SOURCE, targetBranchId: TARGET, sourceWarehouseId: SOURCE_WH, targetWarehouseId: 'WH-' + TARGET,
      items: [expect.objectContaining({ batchId: 'batch-early', batchNumber: 'LOT-EARLY', expiryDate: '2027-06-30' })]
    }));
    await expect(BranchService.createTransfer(SOURCE, TARGET, [{ ...item, batchId: undefined }], 'reason', 'operator'))
      .rejects.toThrow(/REAL_SOURCE_BATCH_REQUIRED/);
    await expect(BranchService.createTransfer(SOURCE, TARGET, [{ ...item, batchNumber: 'BATCH-AUTO' }], 'reason', 'operator'))
      .rejects.toThrow(/REAL_SOURCE_BATCH_REQUIRED/);
  });
});
