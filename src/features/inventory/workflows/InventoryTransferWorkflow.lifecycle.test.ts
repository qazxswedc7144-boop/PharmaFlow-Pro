import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  id: 0, transfers: new Map<string, any>(), items: [] as any[],
  transferMutations: [] as any[], stockMutations: [] as any[], updates: [] as any[],
  branches: new Map<string, any>(),
  session: { tenantId: 'tenant-1', branchId: 'branch-source', token: 'test-session-token', isAuthenticated: true,
    user: { id: 'user-1', tenantId: 'tenant-1', branchId: 'branch-source', role: 'USER' },
    roles: [] as string[], permissions: [] as string[] }
}));

vi.mock('@/core/db', () => ({
  isTransferMultiBranchAdminRole: vi.fn((value: unknown) =>
    typeof value === 'string' && ['admin', 'owner', 'super_admin', 'platform_owner']
      .includes(value.trim().toLowerCase().replace(/[\\s-]+/g, '_'))
  ),
  bindTransferLedgerCapability: vi.fn(async () => undefined),
  db: {
    branches: {
      get: vi.fn(async (id: string) => state.branches.get(id)),
      where: vi.fn(() => ({ equals: vi.fn((code: string) => ({ first: vi.fn(async () => Array.from(state.branches.values()).find((b: any) => b.code === code)) })) }))
    },
    generateId: vi.fn((prefix: string) => `${prefix}-${++state.id}`),
    branchTransfers: {
      put: vi.fn(async (record: any) => { state.transfers.set(record.id, record); return record.id; }),
      get: vi.fn(async (id: string) => state.transfers.get(id))
    },
    branchTransferItems: {
      bulkAdd: vi.fn(async (items: any[]) => { state.items.push(...items); }),
      where: vi.fn(() => ({
        equals: vi.fn((transferId: string) => ({
          toArray: vi.fn(async () => state.items.filter((item) => item.transferId === transferId))
        }))
      })),
      update: vi.fn(async (id: string, changes: any) => {
        state.updates.push({ id, changes });
        const item = state.items.find((entry) => entry.id === id);
        if (item) Object.assign(item, changes);
      })
    }
  }
}));

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: () => state.session }
}));
vi.mock('@/services/transactions/TransactionService', () => ({
  TransactionService: { runSafe: vi.fn(async (_id: string, callback: () => Promise<any>) => callback()), ensureIdempotency: vi.fn(), registerCompletedUuid: vi.fn() }
}));
vi.mock('@/services/system/ProjectionEventBus', () => ({
  ProjectionEventBus: { publish: vi.fn(async () => undefined) }
}));
vi.mock('@/services/system/AuditService', () => ({
  AuditService: { log: vi.fn(async () => undefined) }
}));
vi.mock('@features/locking/lock.service', () => ({
  LockService: { withLock: vi.fn(async (_key: string, _options: any, callback: () => Promise<any>) => callback()) }
}));
vi.mock('@/services/transactions/PeriodLockEngine', () => ({
  PeriodLockEngine: { verifyOpenPeriodForTransaction: vi.fn(async () => ({ verified: true })) }
}));
vi.mock('@features/inventory/services/UnifiedInventoryMutationEngine', () => ({
  unifiedInventoryMutationEngine: {
    executeTransfer: vi.fn(async (payload: any) => { state.transferMutations.push(payload); }),
    executeMutation: vi.fn(async (payload: any) => { state.stockMutations.push(payload); })
  }
}));

vi.mock('@/services/integrity/FaultService', () => ({ FaultService: {} }));
vi.mock('@/database/repositories/invoice.repository', () => ({ InvoiceRepository: {} }));
vi.mock('@features/accounting/services/AccountingEngine', () => ({ AccountingEngine: {} }));
vi.mock('@/database/repositories/FinancialTransactionRepository', () => ({ FinancialTransactionRepository: {} }));
vi.mock('@/database/repositories/SupplierRepository', () => ({ SupplierRepository: {} }));
vi.mock('@features/auth/services/authService', () => ({ authService: {} }));
vi.mock('@/store/authStore', () => ({ useAuthStore: { getState: () => ({}) } }));
vi.mock('@/services/security/GlobalGuard', () => ({ GlobalGuard: {} }));
vi.mock('@/services/backupService', () => ({ BackupService: {} }));
vi.mock('@/services/saas/subscriptionEntitlementService', () => ({ SubscriptionEntitlementService: {} }));
vi.mock('@/services/saas/usageMeterService', () => ({ UsageMeterService: {} }));
vi.mock('@/utils/uuid', () => ({ generateTransactionUuid: vi.fn(() => 'uuid') }));
vi.mock('@/features/sales/utils/salesInvoiceNumber', () => ({ normalizeSalesTechnicalId: vi.fn() }));
vi.mock('@/core/integrity/idempotencyRegistry', () => ({ IdempotencyRegistry: {} }));
vi.mock('@/core/workflow', () => ({ WorkflowOrchestrator: { execute: vi.fn() } }));
vi.mock('@features/purchases/workflows/PurchaseWorkflow', () => ({ purchaseWorkflow: {} }));
vi.mock('@features/sales/workflows/SalesWorkflow', () => ({ salesWorkflow: {} }));
vi.mock('@features/inventory/workflows/InventoryAdjustmentWorkflow', () => ({ inventoryAdjustmentWorkflow: {} }));
vi.mock('@features/accounting/workflows/VoucherWorkflow', () => ({ voucherWorkflow: {} }));
vi.mock('@features/sync/sync.engine', () => ({ DistributedSyncEngine: {} }));

import { db } from '@/core/db';
import { unifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { InventoryTransferWorkflow } from './InventoryTransferWorkflow';
import { UnifiedBusinessWorkflowOrchestrator } from '@/services/orchestration/UnifiedBusinessWorkflowOrchestrator';

const workflow = new InventoryTransferWorkflow();
const transferItem = (id: string, transferId: string, qty = 10) => ({
  id, transferId, productId: 'product-1', qty, receivedQty: 0,
  batchNumber: 'BATCH-1', expiryDate: '2027-05-01', createdAt: '2026-12-28T00:00:00.000Z'
});
const transferRecord = (status: string, overrides: Record<string, unknown> = {}) => ({
  id: 'TRF-TEST', tenantId: 'tenant-1', sourceBranchId: 'branch-source', targetBranchId: 'branch-target',
  sourceWarehouseId: 'WH-SOURCE', targetWarehouseId: 'WH-TARGET', status,
  createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
  ...overrides
});
const ctx: any = {
  userId: 'user-1', tenantId: 'tenant-1', startedAt: '2026-12-28T00:00:00.000Z',
  correlationId: 'correlation-1', metadata: {}
};
const statusUpdate = (newStatus: any, receivedQuantities?: Record<string, number>) =>
  UnifiedBusinessWorkflowOrchestrator.processStockTransferStatusUpdate({
    transferId: 'TRF-TEST', newStatus, updatedBy: 'user-1', receivedQuantities
  });

async function seedTransfer(status: string, items = [transferItem('item-1', 'TRF-TEST')], overrides: Record<string, unknown> = {}) {
  state.transfers.set('TRF-TEST', transferRecord(status, overrides));
  state.items.push(...items);
}

describe('Inventory transfer lifecycle hardening', () => {
  beforeEach(() => {
    state.id = 0;
    state.transfers.clear();
    state.items.splice(0);
    state.transferMutations.splice(0);
    state.stockMutations.splice(0);
    state.updates.splice(0);
    state.branches.clear();
    state.branches.set('branch-source', { id: 'branch-source', code: 'branch-source', tenantId: 'tenant-1' });
    state.branches.set('branch-target', { id: 'branch-target', code: 'branch-target', tenantId: 'tenant-1' });
    state.session = { tenantId: 'tenant-1', branchId: 'branch-source', token: 'test-session-token', isAuthenticated: true, user: { id: 'user-1', tenantId: 'tenant-1', branchId: 'branch-source', role: 'USER' }, roles: [], permissions: [] };
    vi.clearAllMocks();
  });

  it('persists derived warehouses and distinct batch item IDs for a deferred DRAFT transfer', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    const randomSpy = vi.spyOn(Math, 'random');
    const result = await workflow.executeDomainSteps({
      sourceBranchId: 'branch-source', targetBranchId: 'branch-target',
      items: [
        { productId: 'product-1', qty: 10, batchNumber: 'BATCH-A', expiryDate: '2027-01-01' },
        { productId: 'product-1', qty: 5, batchNumber: 'BATCH-B', expiryDate: '2027-02-01' }
      ]
    }, ctx);
    const saved = state.transfers.get(result.transferId);
    const savedItems = state.items.filter((item) => item.transferId === result.transferId);

    expect(result.status).toBe('DRAFT');
    expect(saved).toMatchObject({ sourceWarehouseId: 'WH-branch-source', targetWarehouseId: 'WH-branch-target' });
    expect(new Set(savedItems.map((item) => item.id)).size).toBe(2);
    expect(savedItems.map((item) => item.batchNumber)).toEqual(['BATCH-A', 'BATCH-B']);
    expect(savedItems.map((item) => item.expiryDate)).toEqual(['2027-01-01', '2027-02-01']);
    expect(db.generateId).toHaveBeenCalledWith('TRF');
    expect(db.generateId).toHaveBeenCalledTimes(3);
    expect(nowSpy).not.toHaveBeenCalled();
    expect(randomSpy).not.toHaveBeenCalled();
    nowSpy.mockRestore();
    randomSpy.mockRestore();
  });

  it('uses each generated transfer item ID for auto-execution idempotency across duplicate products', async () => {
    const result = await workflow.executeDomainSteps({
      sourceBranchId: 'branch-source', targetBranchId: 'branch-target', autoExecute: true,
      items: [
        { productId: 'product-1', qty: 10, batchNumber: 'BATCH-A' },
        { productId: 'product-1', qty: 5, batchNumber: 'BATCH-B' }
      ]
    }, ctx);
    expect(result.status).toBe('RECEIVED');
    expect(state.transferMutations).toHaveLength(2);
    expect(state.transferMutations[0].transactionUuid).not.toBe(state.transferMutations[1].transactionUuid);
    expect(state.transferMutations[0].transactionUuid).toContain(state.items[0].id);
    expect(state.transferMutations[0].targetBranchId).toBe('branch-target');
    expect(state.transferMutations[1].transactionUuid).toContain(state.items[1].id);
  });

  it.each([
    ['DRAFT', 'RECEIVED'],
    ['APPROVED', 'RECEIVED'],
    ['RECEIVED', 'CANCELLED'],
    ['CANCELLED', 'IN_TRANSIT']
  ])('rejects illegal transition %s -> %s without stock mutation', async (current, next) => {
    await seedTransfer(current);
    await expect(statusUpdate(next)).rejects.toThrow(/^INVALID_TRANSFER_STATUS_TRANSITION/);
    expect(unifiedInventoryMutationEngine.executeMutation).not.toHaveBeenCalled();
    expect(state.transfers.get('TRF-TEST').status).toBe(current);
  });

  it('completes DRAFT -> APPROVED -> IN_TRANSIT -> RECEIVED with separate item idempotency keys', async () => {
    await seedTransfer('DRAFT', [
      transferItem('item-A', 'TRF-TEST'),
      { ...transferItem('item-B', 'TRF-TEST'), batchNumber: 'BATCH-2' }
    ]);
    await statusUpdate('APPROVED');
    await statusUpdate('IN_TRANSIT');
    state.session.branchId = 'branch-target';
    state.session.user.branchId = 'branch-target';
    await statusUpdate('RECEIVED');

    expect(state.transfers.get('TRF-TEST').status).toBe('RECEIVED');
    expect(state.stockMutations.map((entry) => entry.transactionUuid)).toEqual([
      'TRF-TEST-item-A-OUT', 'TRF-TEST-item-B-OUT',
      'TRF-TEST-item-A-IN', 'TRF-TEST-item-B-IN'
    ]);
  });

  it('cancels an in-transit transfer and restores each item to the source branch', async () => {
    await seedTransfer('IN_TRANSIT', [
      transferItem('item-A', 'TRF-TEST'),
      { ...transferItem('item-B', 'TRF-TEST'), batchNumber: 'BATCH-2' }
    ]);
    await statusUpdate('CANCELLED');
    expect(state.transfers.get('TRF-TEST').status).toBe('CANCELLED');
    expect(state.stockMutations).toHaveLength(2);
    expect(state.stockMutations.every((entry) => entry.branchId === 'branch-source' && entry.delta === 10)).toBe(true);
    expect(state.stockMutations.map((entry) => entry.transactionUuid)).toEqual([
      'TRF-TEST-item-A-CANCEL', 'TRF-TEST-item-B-CANCEL'
    ]);
  });

  it.each([-2, 15, Number.NaN])('rejects invalid received quantity %s before any inventory or item update', async (quantity) => {
    await seedTransfer('IN_TRANSIT');
    state.session.branchId = 'branch-target';
    state.session.user.branchId = 'branch-target';
    await expect(statusUpdate('RECEIVED', { 'item-1': quantity })).rejects.toThrow(/^INVALID_RECEIVED_QUANTITY/);
    expect(unifiedInventoryMutationEngine.executeMutation).not.toHaveBeenCalled();
    expect(db.branchTransferItems.update).not.toHaveBeenCalled();
    expect(state.transfers.get('TRF-TEST').status).toBe('IN_TRANSIT');
  });

  it('accepts partial receipt using the exact positive delta', async () => {
    await seedTransfer('IN_TRANSIT');
    state.session.branchId = 'branch-target';
    state.session.user.branchId = 'branch-target';
    await statusUpdate('RECEIVED', { 'item-1': 6 });
    expect(state.items[0].receivedQty).toBe(6);
    expect(state.stockMutations).toHaveLength(2);
    expect(state.stockMutations[0]).toMatchObject({ branchId: 'branch-target', delta: 6, transactionUuid: 'TRF-TEST-item-1-IN' });
    expect(state.stockMutations[1]).toMatchObject({ branchId: 'branch-source', delta: 4, transactionUuid: 'TRF-TEST-item-1-SHORTAGE-RETURN' });
  });

  it('records zero receipt without executing a zero-quantity inventory mutation', async () => {
    await seedTransfer('IN_TRANSIT');
    state.session.branchId = 'branch-target';
    state.session.user.branchId = 'branch-target';
    await statusUpdate('RECEIVED', { 'item-1': 0 });
    expect(state.items[0].receivedQty).toBe(0);
    expect(db.branchTransferItems.update).toHaveBeenCalledWith('item-1', { receivedQty: 0 });
    expect(state.stockMutations).toHaveLength(1);
    expect(state.stockMutations[0]).toMatchObject({ branchId: 'branch-source', delta: 10, transactionUuid: 'TRF-TEST-item-1-SHORTAGE-RETURN' });
  });

  it('rejects a user outside both branches before any inventory mutation', async () => {
    await seedTransfer('DRAFT');
    state.session.branchId = 'branch-outsider';
    state.session.user.branchId = 'branch-outsider';
    await expect(statusUpdate('APPROVED')).rejects.toThrow(/^BRANCH_AUTHORIZATION_DENIED/);
    expect(unifiedInventoryMutationEngine.executeMutation).not.toHaveBeenCalled();
    expect(state.transfers.get('TRF-TEST').status).toBe('DRAFT');
  });

  it('rejects a missing or forbidden target branch before entering the lifecycle', async () => {
    await seedTransfer('DRAFT', [transferItem('item-1', 'TRF-TEST')], { targetBranchId: '' });
    await expect(statusUpdate('APPROVED')).rejects.toThrow('TRUSTED_BRANCH_CONTEXT_REQUIRED');
    expect(state.transfers.get('TRF-TEST').status).toBe('DRAFT');
  });
});
