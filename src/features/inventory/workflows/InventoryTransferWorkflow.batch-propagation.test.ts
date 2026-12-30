// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeTransfer: vi.fn(async (..._args: any[]) => ({ sourceResult: { success: true }, targetResult: { success: true } })),
  putTransfer: vi.fn(async (..._args: any[]) => undefined),
  addTransferItems: vi.fn(async (..._args: any[]) => undefined)
}));
vi.mock('@/core/db', () => ({
  db: {
    generateId: () => 'TRF-BATCH-PROPAGATION',
    branchTransfers: { put: (...args: any[]) => mocks.putTransfer(...args) },
    branchTransferItems: { bulkAdd: (...args: any[]) => mocks.addTransferItems(...args) }
  },
  bindTransferLedgerCapability: vi.fn(async () => undefined)
}));
vi.mock('@features/inventory/services/UnifiedInventoryMutationEngine', () => ({
  unifiedInventoryMutationEngine: { executeTransfer: (...args: any[]) => mocks.executeTransfer(...args) }
}));
vi.mock('@/services/system/ProjectionEventBus', () => ({ ProjectionEventBus: { publish: vi.fn(async () => undefined) } }));

import { InventoryTransferWorkflow } from './InventoryTransferWorkflow';

describe('InventoryTransferWorkflow batch identity propagation', () => {
  it('uses the canonical create permission and forwards the real batchId to executeTransfer', async () => {
    const workflow = new InventoryTransferWorkflow();
    expect(workflow.requiredPermissions).toEqual(['inventory.transfer.create']);
    const input: any = {
      sourceBranchId: 'branch-source', targetBranchId: 'branch-target', sourceWarehouseId: 'WAREHOUSE-SOURCE', targetWarehouseId: 'WAREHOUSE-TARGET', autoExecute: true,
      items: [{ productId: 'product-1', qty: 2, batchId: 'batch-real-1', batchNumber: 'LOT-1', expiryDate: '2027-06-30' }]
    };
    const ctx: any = {
      userId: 'user-1', tenantId: 'tenant-1', startedAt: '2026-12-30T10:00:00.000Z',
      correlationId: 'batch-propagation-test',
      metadata: { verifiedAccountingPeriods: { '2026-12-30T10:00:00.000Z': { id: 'period-open' } } }
    };
    await workflow.executeDomainSteps(input, ctx);
    expect(mocks.executeTransfer).toHaveBeenCalledWith(expect.objectContaining({
      batchId: 'batch-real-1', batchNumber: 'LOT-1', expiryDate: '2027-06-30',
      fromWarehouseId: 'WAREHOUSE-SOURCE', toWarehouseId: 'WAREHOUSE-TARGET'
    }));
    expect(mocks.addTransferItems).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ batchId: 'batch-real-1', batchNumber: 'LOT-1', expiryDate: '2027-06-30' })
    ]));
  });
});
