import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT_ID = 'tenant-return-sync-atomicity';
const BRANCH_ID = 'branch-return-sync-atomicity';
const USER_ID = 'user-return-sync-atomicity';
const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  periodsLocked: false,
  getCurrentSession: vi.fn(() => ({
    isAuthenticated: true,
    token: 'return-sync-atomicity-token',
    tenantId: 'tenant-return-sync-atomicity',
    branchId: 'branch-return-sync-atomicity',
    user: {
      id: 'user-return-sync-atomicity',
      tenantId: 'tenant-return-sync-atomicity',
      branchId: 'branch-return-sync-atomicity',
      role: 'admin',
    },
  })),
}));

const branchRegistryState = vi.hoisted(() => ({
  ensureActiveBranchRegistered: vi.fn(async ({ tenantId, branchId }: { tenantId: string; branchId: string }) => ({
    id: branchId,
    tenantId,
    isActive: true,
  })),
}));

vi.mock('@features/branches/services/activeBranchRegistry', () => ({
  ensureActiveBranchRegistered: branchRegistryState.ensureActiveBranchRegistered,
}));

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: state.getCurrentSession },
}));

vi.mock('@/services/integrity/ValidationService', () => ({
  ValidationService: {
    validateInvoice: vi.fn().mockResolvedValue({ valid: true, errors: [] }),
    validateInvoiceIdUniqueness: vi.fn().mockResolvedValue(true),
    validatePurchaseInvoiceNumberUniqueness: vi.fn().mockResolvedValue(true),
  },
}));

vi.mock('@/features/sales/services/tenantSalesPolicy.service', () => ({
  TenantSalesPolicyService: {
    getForTenant: vi.fn().mockResolvedValue({
      maxDiscountPercent: '0',
      taxRatePercent: '15',
      taxMode: 'EXCLUSIVE',
    }),
  },
}));

vi.mock('@/features/accounting/services/AccountingPeriodSyncService', () => ({
  AccountingPeriodSyncService: {
    getPeriods: vi.fn(async () => [{
      id: 'RETURN-SYNC-PERIOD',
      Start_Date: '1900-01-01T00:00:00.000Z',
      End_Date: '2200-12-31T23:59:59.999Z',
      Is_Locked: state.periodsLocked,
    }]),
  },
}));

vi.mock('@/services/system/ProjectionEventBus', () => ({
  ProjectionEventBus: { publish: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('@/core/workflow/workflowAuthorization', () => ({
  WorkflowAuthorization: { authorize: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('@/core/workflow/workflowValidation', () => ({
  WorkflowValidation: {
    validate: vi.fn(async (workflow: any, input: any, ctx: any) => {
      await workflow.validateInput(input);
      await workflow.validateBusinessRules(input, ctx);
    }),
  },
}));

vi.mock('@/core/workflow/workflowHooks', () => ({
  WorkflowHooksRunner: { runHook: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('@/core/workflow/workflowEvents', () => ({
  WorkflowEventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('@/core/workflow/workflowRecovery', () => ({
  WorkflowRecovery: { registerFailure: vi.fn().mockResolvedValue('INCIDENT-RETURN-SYNC') },
}));

vi.mock('@/core/integrity/executionGuard', () => ({
  ExecutionGuard: {
    executeWithGuard: vi.fn(async (_options: any, operation: () => Promise<unknown>) => operation()),
  },
}));

vi.mock('@/services/system/AuditService', () => ({
  AuditService: { log: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('@/services/saas/usageMeterService', () => ({
  UsageMeterService: { invalidate: vi.fn() },
}));

vi.mock('@/core/observability', () => ({
  observabilityService: { recordMetric: vi.fn(), recordPerformance: vi.fn() },
}));

vi.mock('@features/auth/services/authService', () => ({
  authService: { getCurrentUser: () => ({ User_Email: 'return-sync@test.local' }) },
}));

vi.mock('@/store/authStore', () => ({
  useAuthStore: {
    getState: () => ({
      user: null,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      hasPermission: () => false,
    }),
  },
}));

vi.mock('@/features/sync/device.manager', () => ({
  DeviceManager: {
    getDeviceIdentity: () => ({ deviceId: 'device-return-sync' }),
    registerWithServer: vi.fn().mockResolvedValue(undefined),
  },
}));

import { db } from '@/core/db';
import { UnifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { WorkflowExecutionPipeline } from '@/core/workflow/workflowExecution';
import { salesWorkflow } from './SalesWorkflow';
import { DistributedSyncEngine } from '@/features/sync/sync.engine';
import { IdempotencyRegistry } from '@/core/integrity/idempotencyRegistry';

const createContext = (suffix: string) => ({
  workflowId: `workflow-ret-sync-${suffix}`,
  idempotencyKey: `return-sync-${suffix}`,
  tenantId: TENANT_ID,
  branchId: BRANCH_ID,
  userId: USER_ID,
  startedAt: '2026-11-09T12:00:00.000Z',
  correlationId: `correlation-ret-sync-${suffix}`,
  operationType: 'POST',
  metadata: { warehouseId: 'WH-RET-SYNC' },
  permissions: ['sales.create', 'sales.edit'],
} as any);

const createInput = (suffix: string, isCash = false, isReturn = false, originalSaleId?: string, quantity = 1) => ({
  id: `SALE-RETSYNC-${suffix}`,
  invoiceNumber: `INV-RETSYNC-${suffix}`,
  customerId: CUSTOMER_ID,
  isCash,
  isReturn,
  originalSaleId,
  invoiceStatus: 'POSTED',
  currency: 'USD',
  date: '2026-11-09T12:00:00.000Z',
  total: 115 * quantity,
  items: [{
    productId: PRODUCT_ID,
    quantity,
    qty: quantity,
    price: 100,
    unitPrice: 100,
  }],
});

async function runSale(suffix: string, isCash = false, isReturn = false, originalSaleId?: string, quantity = 1) {
  return WorkflowExecutionPipeline.run(
    salesWorkflow,
    createInput(suffix, isCash, isReturn, originalSaleId, quantity) as any,
    createContext(suffix),
  );
}

describe('SalesWorkflow atomic sales return sync', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as any).__FAIL_AT_STAGE__;
    IdempotencyRegistry.clearInMemory();
  });

  beforeEach(async () => {
    state.periodsLocked = false;
    state.getCurrentSession.mockClear();
    branchRegistryState.ensureActiveBranchRegistered.mockClear();
    vi.restoreAllMocks();
    delete (globalThis as any).__FAIL_AT_STAGE__;

    await db.delete();
    await db.open();
    IdempotencyRegistry.clearInMemory();

    await db.branches.put({
      id: BRANCH_ID,
      code: BRANCH_ID,
      tenantId: TENANT_ID,
      name: 'Return sync branch',
      isActive: true,
    } as any);
    await db.products.put({
      id: PRODUCT_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      name: 'Return sync product',
      price: 100,
      CostPrice: 25,
      stock: 10,
      is_active: true,
    } as any);
    await db.warehouseStock.put({
      id: 'warehouse-stock-return-sync',
      warehouseId: 'WH-RET-SYNC',
      productId: PRODUCT_ID,
      quantity: 10,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
    } as any);
    await db.branchInventory.put({
      id: 'branch-stock-return-sync',
      branchId: BRANCH_ID,
      productId: PRODUCT_ID,
      stockQuantity: 10,
      tenantId: TENANT_ID,
    } as any);
    await db.inventory_layers.put({
      id: 'fifo-layer-return-sync',
      item_id: PRODUCT_ID,
      product_id: PRODUCT_ID,
      tenant_id: TENANT_ID,
      tenantId: TENANT_ID,
      branch_id: BRANCH_ID,
      branchId: BRANCH_ID,
      quantity_initial: 10,
      quantity_remaining: 10,
      unit_cost: 25,
      unit_cost_currency: 'BASE',
      created_at: '2026-11-08T00:00:00.000Z',
      expiry_date: '2027-12-31T00:00:00.000Z',
    } as any);
    await db.customers.put({
      id: CUSTOMER_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      Supplier_Name: 'Return sync customer',
      balance: 0,
    } as any);

    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
      baseAmount: amount,
      rate: 1,
    }));

    const inventoryEngine = UnifiedInventoryMutationEngine.getInstance();
    vi.spyOn(inventoryEngine as any, 'validateCommandBasics').mockResolvedValue(undefined);

    const engine = DistributedSyncEngine.getInstance(db);
    vi.spyOn(engine, 'requestSync').mockResolvedValue(undefined);
  });

  it('commits cash and credit sales returns with atomic syncQueue/outbox inside the same transaction without post-commit enqueue', async () => {
    const engine = DistributedSyncEngine.getInstance(db);
    const postCommitEnqueueSpy = vi.spyOn(engine, 'enqueue');
    const inTxEnqueueSpy = vi.spyOn(engine, 'enqueueWithinTransaction');

    // 1. Credit sale -> Credit return
    const creditSaleId = 'SALE-RETSYNC-CREDIT-SALE';
    const creditReturnId = 'SALE-RETSYNC-CREDIT-RET';
    const saleRes = await runSale('CREDIT-SALE', false, false);
    expect(saleRes.success, saleRes.error?.message || String(saleRes.error)).toBe(true);
    inTxEnqueueSpy.mockClear();
    postCommitEnqueueSpy.mockClear();

    const creditReturnRes = await runSale('CREDIT-RET', false, true, creditSaleId);
    expect(creditReturnRes.success, creditReturnRes.error?.message || String(creditReturnRes.error)).toBe(true);
    expect(creditReturnRes.syncStatus).toBe('ENQUEUED');
    expect(inTxEnqueueSpy).toHaveBeenCalledTimes(1);
    expect(postCommitEnqueueSpy).not.toHaveBeenCalled();

    const creditQueueRows = await db.syncQueue.where('idempotencyKey').equals('return-sync-CREDIT-RET').toArray();
    const creditOutboxRows = await db.outbox.where('idempotencyKey').equals('return-sync-CREDIT-RET').toArray();
    expect(creditQueueRows).toHaveLength(1);
    expect(creditOutboxRows).toHaveLength(1);
    expect(creditQueueRows[0]!.mutationId).toBe(creditOutboxRows[0]!.mutationId);
    expect(creditQueueRows[0]!.entityType).toBe('SALES_RETURN');
    expect(creditOutboxRows[0]!.entityType).toBe('SALES_RETURN');
    expect(creditOutboxRows[0]!.operation).toBe('CREATE');
    expect(creditOutboxRows[0]!.payload).toMatchObject({
      returnId: creditReturnId,
      originalSaleId: creditSaleId,
      paymentStatus: 'UNPAID',
      isReturn: true,
    });
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);

    // 2. Cash sale -> Cash return
    const cashSaleId = 'SALE-RETSYNC-CASH-SALE';
    const cashReturnId = 'SALE-RETSYNC-CASH-RET';
    const cashSaleRes = await runSale('CASH-SALE', true, false);
    expect(cashSaleRes.success, cashSaleRes.error?.message || String(cashSaleRes.error)).toBe(true);
    inTxEnqueueSpy.mockClear();
    postCommitEnqueueSpy.mockClear();

    const cashReturnRes = await runSale('CASH-RET', true, true, cashSaleId);
    expect(cashReturnRes.success, cashReturnRes.error?.message || String(cashReturnRes.error)).toBe(true);
    expect(cashReturnRes.syncStatus).toBe('ENQUEUED');
    expect(inTxEnqueueSpy).toHaveBeenCalledTimes(1);
    expect(postCommitEnqueueSpy).not.toHaveBeenCalled();

    const cashQueueRows = await db.syncQueue.where('idempotencyKey').equals('return-sync-CASH-RET').toArray();
    const cashOutboxRows = await db.outbox.where('idempotencyKey').equals('return-sync-CASH-RET').toArray();
    expect(cashQueueRows).toHaveLength(1);
    expect(cashOutboxRows).toHaveLength(1);
    expect(cashQueueRows[0]!.mutationId).toBe(cashOutboxRows[0]!.mutationId);
    expect(cashQueueRows[0]!.entityType).toBe('SALES_RETURN');
    expect(cashOutboxRows[0]!.operation).toBe('CREATE');
    expect(cashOutboxRows[0]!.payload).toMatchObject({
      returnId: cashReturnId,
      originalSaleId: cashSaleId,
      paymentStatus: 'PAID',
      isReturn: true,
    });
    expect(await db.cashFlow.get(`CF-SALE-${cashReturnId}`)).toMatchObject({
      referenceId: cashReturnId,
      type: 'خرج',
      amount: 115,
    });
  });

  it('reuses the exact syncQueue/outbox pair on idempotent sales return replay without duplicating records or mutating balances/stock', async () => {
    const saleId = 'SALE-RETSYNC-REPLAY-SALE';
    const saleRes = await runSale('REPLAY-SALE', false, false);
    expect(saleRes.success, saleRes.error?.message || String(saleRes.error)).toBe(true);

    const firstReturn = await runSale('REPLAY-RET', false, true, saleId);
    expect(firstReturn.success, firstReturn.error?.message || String(firstReturn.error)).toBe(true);
    expect(firstReturn.syncStatus).toBe('ENQUEUED');

    const initialQueue = await db.syncQueue.where('idempotencyKey').equals('return-sync-REPLAY-RET').toArray();
    const initialOutbox = await db.outbox.where('idempotencyKey').equals('return-sync-REPLAY-RET').toArray();
    expect(initialQueue).toHaveLength(1);
    expect(initialOutbox).toHaveLength(1);
    const originalMutationId = initialQueue[0]!.mutationId;
    expect(initialOutbox[0]!.mutationId).toBe(originalMutationId);

    // Replay the exact same return with the same idempotencyKey
    const replayReturn = await runSale('REPLAY-RET', false, true, saleId);
    expect(replayReturn.success, replayReturn.error?.message || String(replayReturn.error)).toBe(true);
    expect(replayReturn.syncStatus).toBe('ENQUEUED');

    const afterReplayQueue = await db.syncQueue.where('idempotencyKey').equals('return-sync-REPLAY-RET').toArray();
    const afterReplayOutbox = await db.outbox.where('idempotencyKey').equals('return-sync-REPLAY-RET').toArray();
    expect(afterReplayQueue).toHaveLength(1);
    expect(afterReplayOutbox).toHaveLength(1);
    expect(afterReplayQueue[0]!.mutationId).toBe(originalMutationId);
    expect(afterReplayOutbox[0]!.mutationId).toBe(originalMutationId);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);
    expect((await db.warehouseStock.get('warehouse-stock-return-sync'))?.quantity).toBe(10);
    expect((await db.branchInventory.get('branch-stock-return-sync'))?.stockQuantity).toBe(10);
  });

  it('rolls back sales return invoice, stock, receivables, financial transaction and journal completely when outbox or syncQueue fails', async () => {
    const saleId = 'SALE-RETSYNC-FAIL-SALE';
    const saleRes = await runSale('FAIL-SALE', false, false);
    expect(saleRes.success, saleRes.error?.message || String(saleRes.error)).toBe(true);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(115);
    expect((await db.warehouseStock.get('warehouse-stock-return-sync'))?.quantity).toBe(9);
    expect((await db.branchInventory.get('branch-stock-return-sync'))?.stockQuantity).toBe(9);

    // Case A: Inject outbox write failure during credit sales return
    const outboxFailId = 'SALE-RETSYNC-OUTBOX-FAIL';
    const outboxSpy = vi.spyOn(db.outbox, 'add').mockRejectedValueOnce(new Error('INJECTED_RETURN_OUTBOX_FAILURE'));
    const outboxFailRes = await runSale('OUTBOX-FAIL', false, true, saleId);
    outboxSpy.mockRestore();

    expect(outboxFailRes.success).toBe(false);
    expect(await db.invoices.get(outboxFailId)).toBeUndefined();
    expect(await db.sales.get(outboxFailId)).toBeUndefined();
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(115);
    expect((await db.warehouseStock.get('warehouse-stock-return-sync'))?.quantity).toBe(9);
    expect((await db.branchInventory.get('branch-stock-return-sync'))?.stockQuantity).toBe(9);
    expect(await db.financialTransactions.where('Reference_ID').equals(outboxFailId).count()).toBe(0);
    expect((await db.journalEntries.toArray()).filter((entry) => entry.sourceId === outboxFailId)).toHaveLength(0);
    expect(await db.syncQueue.where('idempotencyKey').equals('return-sync-OUTBOX-FAIL').count()).toBe(0);
    expect(await db.outbox.where('idempotencyKey').equals('return-sync-OUTBOX-FAIL').count()).toBe(0);

    // Case B: Inject syncQueue write failure during credit sales return
    const queueFailId = 'SALE-RETSYNC-QUEUE-FAIL';
    const queueSpy = vi.spyOn(db.syncQueue, 'add').mockRejectedValueOnce(new Error('INJECTED_RETURN_QUEUE_FAILURE'));
    const queueFailRes = await runSale('QUEUE-FAIL', false, true, saleId);
    queueSpy.mockRestore();

    expect(queueFailRes.success).toBe(false);
    expect(await db.invoices.get(queueFailId)).toBeUndefined();
    expect(await db.sales.get(queueFailId)).toBeUndefined();
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(115);
    expect((await db.warehouseStock.get('warehouse-stock-return-sync'))?.quantity).toBe(9);
    expect((await db.branchInventory.get('branch-stock-return-sync'))?.stockQuantity).toBe(9);
    expect(await db.financialTransactions.where('Reference_ID').equals(queueFailId).count()).toBe(0);
    expect((await db.journalEntries.toArray()).filter((entry) => entry.sourceId === queueFailId)).toHaveLength(0);
    expect(await db.syncQueue.where('idempotencyKey').equals('return-sync-QUEUE-FAIL').count()).toBe(0);
    expect(await db.outbox.where('idempotencyKey').equals('return-sync-QUEUE-FAIL').count()).toBe(0);
  });
});

describe('SalesWorkflow cross-branch and cross-tenant edit isolation (F-27)', () => {
  const BRANCH_B_ID = 'branch-return-sync-other';
  const TENANT_B_ID = 'tenant-return-sync-other';
  const BRANCH_TENANT_B_ID = 'branch-tenant-b-f27';
  const CUSTOMER_B_ID = '33333333-3333-4333-8333-333333333333';

  const setActiveSession = (tId: string, bId: string) => {
    state.getCurrentSession.mockImplementation(() => ({
      isAuthenticated: true,
      token: 'f27-edit-isolation-token',
      tenantId: tId,
      branchId: bId,
      user: {
        id: USER_ID,
        tenantId: tId,
        branchId: bId,
        role: 'admin',
      },
    }));
  };

  afterEach(() => {
    vi.restoreAllMocks();
    setActiveSession(TENANT_ID, BRANCH_ID);
    IdempotencyRegistry.clearInMemory();
  });

  beforeEach(async () => {
    state.periodsLocked = false;
    branchRegistryState.ensureActiveBranchRegistered.mockClear();
    vi.restoreAllMocks();
    setActiveSession(TENANT_ID, BRANCH_ID);
    delete (globalThis as any).__FAIL_AT_STAGE__;

    await db.delete();
    await db.open();
    IdempotencyRegistry.clearInMemory();

    await db.branches.bulkPut([
      { id: BRANCH_ID, code: BRANCH_ID, tenantId: TENANT_ID, name: 'Branch A', isActive: true },
      { id: BRANCH_B_ID, code: BRANCH_B_ID, tenantId: TENANT_ID, name: 'Branch B', isActive: true },
    ] as any);
    await db.products.put({
      id: PRODUCT_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      name: 'Shared F27 Product',
      price: 100,
      CostPrice: 25,
      stock: 10,
      is_active: true,
    } as any);
    await db.warehouseStock.put({
      id: 'warehouse-stock-f27-a',
      warehouseId: 'WH-RET-SYNC',
      productId: PRODUCT_ID,
      quantity: 10,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
    } as any);
    await db.branchInventory.put({
      id: 'branch-stock-f27-a',
      branchId: BRANCH_ID,
      productId: PRODUCT_ID,
      stockQuantity: 10,
      tenantId: TENANT_ID,
    } as any);
    await db.inventory_layers.put({
      id: 'fifo-layer-f27-a',
      item_id: PRODUCT_ID,
      product_id: PRODUCT_ID,
      tenant_id: TENANT_ID,
      tenantId: TENANT_ID,
      branch_id: BRANCH_ID,
      branchId: BRANCH_ID,
      quantity_initial: 10,
      quantity_remaining: 10,
      unit_cost: 25,
      unit_cost_currency: 'BASE',
      created_at: '2026-11-08T00:00:00.000Z',
      expiry_date: '2027-12-31T00:00:00.000Z',
    } as any);
    await db.customers.put({
      id: CUSTOMER_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      Supplier_Name: 'Branch A Customer',
      balance: 0,
    } as any);

    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
      baseAmount: amount,
      rate: 1,
    }));

    const inventoryEngine = UnifiedInventoryMutationEngine.getInstance();
    vi.spyOn(inventoryEngine as any, 'validateCommandBasics').mockResolvedValue(undefined);

    const engine = DistributedSyncEngine.getInstance(db);
    vi.spyOn(engine, 'requestSync').mockResolvedValue(undefined);
  });

  it('allows same-branch edit by Branch A user and replays idempotently without duplicating mutations', async () => {
    const saleId = 'SALE-RETSYNC-F27-SAME-INIT';
    const initialDraft = await WorkflowExecutionPipeline.run(
      salesWorkflow,
      {
        ...createInput('F27-SAME-INIT', false, false, undefined, 1),
        id: saleId,
        invoiceStatus: 'DRAFT',
      } as any,
      createContext('F27-SAME-DRAFT'),
    );
    expect(initialDraft.success, initialDraft.error?.message || String(initialDraft.error)).toBe(true);

    const editCtx = createContext('F27-SAME-EDIT');
    const makeEditInput = () => ({
      ...createInput('F27-SAME-INIT', false, false, undefined, 1),
      id: saleId,
      isEdit: true,
      invoiceStatus: 'POSTED',
      notes: 'Same-branch authorized edit',
    });

    const editRes = await WorkflowExecutionPipeline.run(salesWorkflow, makeEditInput() as any, editCtx);
    expect(editRes.success, editRes.error?.message || String(editRes.error)).toBe(true);

    const outboxAfterFirstEdit = await db.outbox.where('idempotencyKey').equals(editCtx.idempotencyKey).toArray();
    const queueAfterFirstEdit = await db.syncQueue.where('idempotencyKey').equals(editCtx.idempotencyKey).toArray();
    expect(outboxAfterFirstEdit).toHaveLength(1);
    expect(queueAfterFirstEdit).toHaveLength(1);

    const replayEditRes = await WorkflowExecutionPipeline.run(salesWorkflow, makeEditInput() as any, createContext('F27-SAME-EDIT'));
    expect(replayEditRes.success, replayEditRes.error?.message || String(replayEditRes.error)).toBe(true);
    expect(await db.outbox.where('idempotencyKey').equals(editCtx.idempotencyKey).count()).toBe(1);
    expect(await db.syncQueue.where('idempotencyKey').equals(editCtx.idempotencyKey).count()).toBe(1);
  });

  it('rejects Branch B user editing Branch A invoice even with forged UI branchId, with zero side effects', async () => {
    const initial = await runSale('F27-CROSS-BR', false, false);
    expect(initial.success, initial.error?.message || String(initial.error)).toBe(true);
    const saleId = 'SALE-RETSYNC-F27-CROSS-BR';

    const stockBefore = (await db.warehouseStock.get('warehouse-stock-f27-a'))?.quantity;
    const branchStockBefore = (await db.branchInventory.get('branch-stock-f27-a'))?.stockQuantity;
    const customerBalBefore = (await db.customers.get(CUSTOMER_ID))?.balance;
    const journalsBefore = (await db.journalEntries.toArray()).length;
    const ftBefore = (await db.financialTransactions.toArray()).length;
    const outboxBefore = (await db.outbox.toArray()).length;
    const queueBefore = (await db.syncQueue.toArray()).length;

    setActiveSession(TENANT_ID, BRANCH_B_ID);
    const branchBCtx = {
      ...createContext('F27-CROSS-BR-ATTACK'),
      tenantId: TENANT_ID,
      branchId: BRANCH_B_ID,
    };
    const forgedEditInput = {
      ...createInput('F27-CROSS-BR', false, false, undefined, 1),
      id: saleId,
      isEdit: true,
      branchId: BRANCH_ID,
    };

    const attackRes = await WorkflowExecutionPipeline.run(salesWorkflow, forgedEditInput as any, branchBCtx);
    expect(attackRes.success).toBe(false);
    expect(attackRes.error?.message || String(attackRes.error)).toContain('CROSS_BRANCH_INVOICE_FORBIDDEN');

    setActiveSession(TENANT_ID, BRANCH_ID);
    expect((await db.warehouseStock.get('warehouse-stock-f27-a'))?.quantity).toBe(stockBefore);
    expect((await db.branchInventory.get('branch-stock-f27-a'))?.stockQuantity).toBe(branchStockBefore);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(customerBalBefore);
    expect((await db.journalEntries.toArray()).length).toBe(journalsBefore);
    expect((await db.financialTransactions.toArray()).length).toBe(ftBefore);
    expect((await db.outbox.toArray()).length).toBe(outboxBefore);
    expect((await db.syncQueue.toArray()).length).toBe(queueBefore);
  });

  it('rejects editing an invoice belonging to another tenant with zero side effects', async () => {
    const initial = await runSale('F27-CROSS-TEN', false, false);
    expect(initial.success).toBe(true);
    const saleId = 'SALE-RETSYNC-F27-CROSS-TEN';

    const stockBefore = (await db.warehouseStock.get('warehouse-stock-f27-a'))?.quantity;
    const journalsBefore = (await db.journalEntries.toArray()).length;
    const outboxBefore = (await db.outbox.toArray()).length;

    setActiveSession(TENANT_B_ID, BRANCH_TENANT_B_ID);
    await db.branches.put({ id: BRANCH_TENANT_B_ID, code: BRANCH_TENANT_B_ID, tenantId: TENANT_B_ID, name: 'Tenant B Branch', isActive: true } as any);
    await db.customers.put({ id: CUSTOMER_B_ID, Supplier_Name: 'Tenant B Customer', balance: 0, tenantId: TENANT_B_ID, branchId: BRANCH_TENANT_B_ID } as any);
    await db.products.put({ id: '44444444-4444-4444-8444-444444444444', tenantId: TENANT_B_ID, branchId: BRANCH_TENANT_B_ID, name: 'Tenant B Product', price: 100, CostPrice: 25, stock: 10, is_active: true } as any);

    const otherTenantCtx = {
      ...createContext('F27-CROSS-TEN-ATTACK'),
      tenantId: TENANT_B_ID,
      branchId: BRANCH_TENANT_B_ID,
    };
    const otherTenantInput = {
      ...createInput('F27-CROSS-TEN', false, false, undefined, 1),
      id: saleId,
      customerId: CUSTOMER_B_ID,
      isEdit: true,
      items: [{ productId: '44444444-4444-4444-8444-444444444444', quantity: 1, qty: 1, price: 100, unitPrice: 100 }],
    };

    const res = await WorkflowExecutionPipeline.run(salesWorkflow, otherTenantInput as any, otherTenantCtx);
    expect(res.success).toBe(false);
    expect(res.error?.message || String(res.error)).toMatch(/CROSS_TENANT_INVOICE_FORBIDDEN|INVOICE_NOT_FOUND|FAIL_CLOSED/);

    setActiveSession(TENANT_ID, BRANCH_ID);
    expect((await db.warehouseStock.get('warehouse-stock-f27-a'))?.quantity).toBe(stockBefore);
    expect((await db.journalEntries.toArray()).length).toBe(journalsBefore);
    expect((await db.outbox.toArray()).length).toBe(outboxBefore);
  });

  it('rejects editing an invoice that lacks a trusted branchId (fail-closed) with zero side effects', async () => {
    const legacySaleId = 'SALE-RETSYNC-F27-NO-BRANCH';
    const getSpy = vi.spyOn(db.invoices, 'get').mockResolvedValueOnce({
      id: legacySaleId,
      type: 'SALE',
      tenantId: TENANT_ID,
      branchId: undefined,
    } as any);

    const journalsBefore = (await db.journalEntries.toArray()).length;
    const outboxBefore = (await db.outbox.toArray()).length;

    const editRes = await WorkflowExecutionPipeline.run(
      salesWorkflow,
      {
        ...createInput('F27-NO-BRANCH', false, false, undefined, 1),
        id: legacySaleId,
        isEdit: true,
      } as any,
      createContext('F27-NO-BRANCH-EDIT'),
    );
    getSpy.mockRestore();

    expect(editRes.success).toBe(false);
    expect(editRes.error?.message || String(editRes.error)).toContain('INVOICE_SCOPE_UNVERIFIABLE');
    expect((await db.journalEntries.toArray()).length).toBe(journalsBefore);
    expect((await db.outbox.toArray()).length).toBe(outboxBefore);
  });
});
