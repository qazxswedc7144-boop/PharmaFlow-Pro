import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const TENANT_ID = 'tenant-credit-posting';
const BRANCH_ID = 'branch-credit-posting';
const USER_ID = 'user-credit-posting';
const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_IDS = {
  CASH: `${TENANT_ID}::ACC-101`,
  INVENTORY: `${TENANT_ID}::ACC-102`,
  RECEIVABLE: `${TENANT_ID}::ACC-103`,
  REVENUE: `${TENANT_ID}::ACC-401`,
  COGS: `${TENANT_ID}::ACC-501`,
  TAX: `${TENANT_ID}::ACC-202`,
};

const state = vi.hoisted(() => ({
  periodsLocked: false,
  getCurrentSession: vi.fn(() => ({
    isAuthenticated: true,
    token: 'credit-posting-test-token',
    tenantId: 'tenant-credit-posting',
    branchId: 'branch-credit-posting',
    user: {
      id: 'user-credit-posting',
      tenantId: 'tenant-credit-posting',
      branchId: 'branch-credit-posting',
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
      id: 'CREDIT-POSTING-PERIOD',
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
  WorkflowRecovery: { registerFailure: vi.fn().mockResolvedValue('INCIDENT-CREDIT-POSTING') },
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
  authService: { getCurrentUser: () => ({ User_Email: 'credit-posting@test.local' }) },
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
    getDeviceIdentity: () => ({ deviceId: 'device-credit-posting' }),
    registerWithServer: vi.fn().mockResolvedValue(undefined),
  },
}));

import { db } from '@/core/db';
import { UnifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { AccountingEngine } from '@features/accounting/services/AccountingEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { WorkflowExecutionPipeline } from '@/core/workflow/workflowExecution';
import { salesWorkflow } from './SalesWorkflow';
import { purchaseWorkflow } from '@/features/purchases/workflows/PurchaseWorkflow';
import { getPurchaseSaveFailureMessage } from '@/features/purchases/utils/purchaseSaveFailure';
import { DistributedSyncEngine } from '@/features/sync/sync.engine';
import { IdempotencyRegistry } from '@/core/integrity/idempotencyRegistry';
import { toSaleSyncDTO } from '@/features/sync/saleSyncDto';

let inventoryCommandValidationSpy: any;

const createContext = (suffix: string) => ({
  workflowId: `workflow-credit-${suffix}`,
  idempotencyKey: `credit-sale-${suffix}`,
  tenantId: TENANT_ID,
  branchId: BRANCH_ID,
  userId: USER_ID,
  startedAt: '2026-11-09T12:00:00.000Z',
  correlationId: `correlation-credit-${suffix}`,
  operationType: 'POST',
  metadata: { warehouseId: 'WH-CREDIT' },
  permissions: ['sales.create', 'sales.edit'],
} as any);

const createInput = (suffix: string, isCash = false, isReturn = false, originalSaleId?: string, quantity = 1) => ({
  id: `SALE-CREDIT-${suffix}`,
  invoiceNumber: `INV-CREDIT-${suffix}`,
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

const createPurchaseContext = (suffix: string) => ({
  workflowId: `workflow-purchase-credit-${suffix}`,
  idempotencyKey: `purchase-credit-${suffix}`,
  tenantId: TENANT_ID,
  branchId: BRANCH_ID,
  userId: USER_ID,
  startedAt: '2026-12-24T12:00:00.000Z',
  correlationId: `correlation-purchase-credit-${suffix}`,
  operationType: 'PURCHASE',
  metadata: { warehouseId: 'WH-CREDIT' },
  permissions: ['purchases.create', 'purchases.edit'],
} as any);

const createPurchaseInput = (
  suffix: string,
  isReturn = false,
  originalPurchaseId?: string,
  batchNumber = 'BATCH-MOBILE-EXPIRED',
  expiryDate = '2026-12-23',
) => ({
  id: `PURCHASE-CREDIT-${suffix}`,
  invoiceNumber: `INV-PURCHASE-CREDIT-${suffix}`,
  supplierInvoiceNumber: `SUP-PURCHASE-CREDIT-${suffix}`,
  supplierId: 'مورد نقدي',
  isCash: true,
  isReturn,
  originalPurchaseId,
  invoiceStatus: 'POSTED',
  currency: 'USD',
  date: '2026-12-24T12:00:00.000Z',
  total: 100,
  items: [{
    productId: PRODUCT_ID,
    quantity: 4,
    qty: 4,
    price: 25,
    unitPrice: 25,
    unitCost: 25,
    cost: 25,
    batchNumber,
    expiryDate,
  }],
});

async function runPurchase(
  suffix: string,
  isReturn = false,
  originalPurchaseId?: string,
  batchNumber = 'BATCH-MOBILE-EXPIRED',
  expiryDate = '2026-12-23',
) {
  return WorkflowExecutionPipeline.run(
    purchaseWorkflow,
    createPurchaseInput(suffix, isReturn, originalPurchaseId, batchNumber, expiryDate) as any,
    createPurchaseContext(suffix),
  );
}

describe('SalesWorkflow credit posting lifecycle', () => {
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
      name: 'Credit posting branch',
      isActive: true,
    } as any);
    await db.products.put({
      id: PRODUCT_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      name: 'Credit posting product',
      price: 100,
      CostPrice: 25,
      stock: 10,
      is_active: true,
    } as any);
    await db.warehouseStock.put({
      id: 'warehouse-stock-credit-posting',
      warehouseId: 'WH-CREDIT',
      productId: PRODUCT_ID,
      quantity: 10,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
    } as any);
    await db.branchInventory.put({
      id: 'branch-stock-credit-posting',
      branchId: BRANCH_ID,
      productId: PRODUCT_ID,
      stockQuantity: 10,
      tenantId: TENANT_ID,
    } as any);
    await db.inventory_layers.put({
      id: 'fifo-layer-credit-posting',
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
      Supplier_Name: 'Credit posting customer',
      balance: 0,
    } as any);

    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
      baseAmount: amount,
      rate: 1,
    }));

    const inventoryEngine = UnifiedInventoryMutationEngine.getInstance();
    // Branch authorization is covered by the inventory engine's dedicated security suite;
    // this lifecycle suite exercises its real stock/FIFO mutation after trusted context is supplied.
    inventoryCommandValidationSpy = vi.spyOn(inventoryEngine as any, 'validateCommandBasics').mockResolvedValue(undefined);

    const engine = DistributedSyncEngine.getInstance(db);
    vi.spyOn(engine, 'requestSync').mockResolvedValue(undefined);
  });

  it('posts a credit sale once: POSTED document, Credit payment, stock, receivable, financial transaction, balanced journal and atomic outbox', async () => {
    const postInvoiceSpy = vi.spyOn(AccountingEngine, 'postInvoice');
    expect(await db.branches.get(BRANCH_ID)).toMatchObject({ tenantId: TENANT_ID });
    const inventoryIssueSpy = vi.spyOn(UnifiedInventoryMutationEngine.getInstance(), 'executeIssueSale');
    const result = await runSale('POST');

    expect(result.success, result.error?.message || String(result.error)).toBe(true);
    expect(result.syncStatus).toBe('ENQUEUED');

    const invoice = await db.invoices.get('SALE-CREDIT-POST');
    expect((result.data as any).sale.isCash).toBe(false);
    expect(invoice).toMatchObject({
      documentStatus: 'POSTED',
      document_status: 'POSTED',
      invoiceStatus: 'POSTED',
      paymentStatus: 'Credit',
      payment_status: 'Credit',
      isCash: false,
      financialStatus: 'Unpaid',
      paidAmount: 0,
      remainingAmount: 115,
    });

    expect(await db.sales.where('id').equals('SALE-CREDIT-POST').count()).toBe(1);
    expect(inventoryIssueSpy).toHaveBeenCalledTimes(1);
    expect(inventoryCommandValidationSpy).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID, transactionUuid: 'credit-sale-POST' }),
      expect.any(String),
    );
    expect(postInvoiceSpy).toHaveBeenCalledWith(
      expect.objectContaining({ paymentStatus: 'Credit', isCash: false }),
      expect.objectContaining({ totalCost: 25 }),
      expect.anything(),
    );
    expect((await db.inventoryTransactions.toArray()).filter(row => row.SourceDocumentID === 'SALE-CREDIT-POST' && row.TransactionType === 'SALE').length).toBe(1);
    expect((await db.products.get(PRODUCT_ID))?.stock).toBe(9);
    expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(9);
    expect((await db.branchInventory.get('branch-stock-credit-posting'))?.stockQuantity).toBe(9);
    expect((await db.inventory_layers.get('fifo-layer-credit-posting'))?.quantity_remaining).toBe(9);
    expect((await db.fifo_consumption_log.toArray()).filter(row => row.sale_id === 'SALE-CREDIT-POST')).toHaveLength(1);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(115);
    expect(await db.financialTransactions.where('Reference_ID').equals('SALE-CREDIT-POST').count()).toBe(1);

    const journal = (await db.journalEntries.toArray()).find(entry => entry.sourceId === 'SALE-CREDIT-POST');
    const lines = (await db.journalLines.toArray()).filter(line => line.entryId === journal!.id);
    const sum = (accountId: string, side: 'debit' | 'credit') =>
      lines.filter(line => line.accountId === accountId).reduce((total, line) => total + Number(line[side] || 0), 0);
    expect(sum(ACCOUNT_IDS.RECEIVABLE, 'debit')).toBe(115);
    expect(sum(ACCOUNT_IDS.REVENUE, 'credit')).toBe(100);
    expect(sum(ACCOUNT_IDS.TAX, 'credit')).toBe(15);
    expect(sum(ACCOUNT_IDS.COGS, 'debit')).toBe(25);
    expect(sum(ACCOUNT_IDS.INVENTORY, 'credit')).toBe(25);
    expect(lines.reduce((total, line) => total + Number(line.debit || 0), 0))
      .toBe(lines.reduce((total, line) => total + Number(line.credit || 0), 0));

    const queueRows = await db.syncQueue.where('idempotencyKey').equals('credit-sale-POST').toArray();
    const outboxRows = await db.outbox.where('idempotencyKey').equals('credit-sale-POST').toArray();
    expect(queueRows).toHaveLength(1);
    expect(outboxRows).toHaveLength(1);
    expect(queueRows[0].mutationId).toBe(outboxRows[0].mutationId);
    const syncDto = toSaleSyncDTO(result.data);
    expect(syncDto.paymentStatus).toBe('UNPAID');
    expect(queueRows[0].payload).toMatchObject(syncDto);
    expect(outboxRows[0].payload).toMatchObject(syncDto);
  });

  it('posts a credit sale and its linked credit return atomically, restoring stock and receivables without cash flow', async () => {
    const saleId = 'SALE-CREDIT-ROUNDTRIP-SALE';
    const returnId = 'SALE-CREDIT-ROUNDTRIP-RETURN';

    const saleResult = await runSale('ROUNDTRIP-SALE');
    expect(saleResult.success, saleResult.error?.message || String(saleResult.error)).toBe(true);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(115);
    expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(9);
    expect((await db.branchInventory.get('branch-stock-credit-posting'))?.stockQuantity).toBe(9);
    expect((await db.inventory_layers.get('fifo-layer-credit-posting'))?.quantity_remaining).toBe(9);

    const returnResult = await runSale('ROUNDTRIP-RETURN', false, true, saleId);
    expect(returnResult.success, returnResult.error?.message || String(returnResult.error)).toBe(true);
    expect(returnResult.syncStatus).toBe('ENQUEUED');

    const returnedInvoice = await db.invoices.get(returnId);
    expect(returnedInvoice).toMatchObject({
      documentStatus: 'POSTED',
      paymentStatus: 'Credit',
      isCash: false,
      isReturn: true,
    });
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);
    expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(10);
    expect((await db.branchInventory.get('branch-stock-credit-posting'))?.stockQuantity).toBe(10);
    const originalFifoLayer = await db.inventory_layers.get('fifo-layer-credit-posting');
    expect(originalFifoLayer?.quantity_remaining).toBe(9);
    expect(originalFifoLayer?.unit_cost).toBe(25);

    const scopedFifoLayers = (await db.inventory_layers.toArray()).filter(layer =>
      (layer.item_id === PRODUCT_ID || layer.product_id === PRODUCT_ID) &&
      (layer.tenant_id ?? layer.tenantId) === TENANT_ID &&
      (layer.branch_id ?? layer.branchId) === BRANCH_ID
    );
    expect(scopedFifoLayers.reduce((total, layer) => total + Number(layer.quantity_remaining ?? 0), 0)).toBe(10);

    const returnFifoLayers = scopedFifoLayers.filter(layer => layer.reference_id === returnId);
    expect(returnFifoLayers).toHaveLength(1);
    expect(returnFifoLayers[0]).toMatchObject({
      quantity_remaining: 1,
      unit_cost: originalFifoLayer!.unit_cost,
    });

    const returnMovements = (await db.inventoryTransactions.toArray()).filter(row =>
      row.SourceDocumentID === returnId && row.SourceDocumentType === 'SALE_RETURN'
    );
    expect(returnMovements).toHaveLength(1);
    expect(Number(returnMovements[0]!.QuantityChange)).toBe(1);
    expect((await db.fifo_consumption_log.toArray()).filter(row => row.sale_id === saleId)).toHaveLength(1);
    expect(await db.financialTransactions.where('Reference_ID').equals(returnId).count()).toBe(1);
    const returnFinancial = await db.financialTransactions.where('Reference_ID').equals(returnId).first();
    expect(returnFinancial).toMatchObject({ Transaction_Type: 'Refund', Direction: 'Credit', Amount: 115 });

    const returnJournal = (await db.journalEntries.toArray()).find(entry => entry.sourceId === returnId);
    expect(returnJournal).toBeTruthy();
    const returnLines = (await db.journalLines.toArray()).filter(line => line.entryId === returnJournal!.id);
    expect(returnLines.reduce((total, line) => total + Number(line.debit || 0), 0))
      .toBe(returnLines.reduce((total, line) => total + Number(line.credit || 0), 0));
    expect((await db.cashFlow.toArray()).filter(row =>
      row.referenceId === returnId || row.invoiceId === returnId
    )).toHaveLength(0);

    const matchingQueue = (await db.syncQueue.toArray()).filter(row =>
      JSON.stringify(row.payload || {}).includes(returnId)
    );
    const matchingOutbox = (await db.outbox.toArray()).filter(row =>
      JSON.stringify(row.payload || {}).includes(returnId)
    );
    expect(matchingQueue.length).toBeGreaterThan(0);
    expect(matchingOutbox.length).toBeGreaterThan(0);

    const replay = await runSale('ROUNDTRIP-RETURN', false, true, saleId);
    expect(replay.success, replay.error?.message || String(replay.error)).toBe(true);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);
    expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(10);
    expect((await db.branchInventory.get('branch-stock-credit-posting'))?.stockQuantity).toBe(10);
    const layersAfterReplay = (await db.inventory_layers.toArray()).filter(layer =>
      (layer.item_id === PRODUCT_ID || layer.product_id === PRODUCT_ID) &&
      (layer.tenant_id ?? layer.tenantId) === TENANT_ID &&
      (layer.branch_id ?? layer.branchId) === BRANCH_ID
    );
    expect(layersAfterReplay.reduce((total, layer) => total + Number(layer.quantity_remaining ?? 0), 0)).toBe(10);
    expect(layersAfterReplay.filter(layer => layer.reference_id === returnId)).toHaveLength(1);
    expect((await db.inventory_layers.get('fifo-layer-credit-posting'))?.quantity_remaining).toBe(9);
    expect((await db.inventoryTransactions.toArray()).filter(row =>
      row.SourceDocumentID === returnId && row.SourceDocumentType === 'SALE_RETURN'
    )).toHaveLength(1);
    expect(await db.financialTransactions.where('Reference_ID').equals(returnId).count()).toBe(1);
  });


  it('runs a connected 4-unit purchase → credit sale → credit return without batch fields → purchase return lifecycle', async () => {
    const engine = UnifiedInventoryMutationEngine.getInstance();
    const warehouseId = 'WH-CREDIT';
    const batchNumber = 'BATCH-CYCLE-4';
    const expiryDate = '2027-12-31T00:00:00.000Z';
    const purchaseId = 'PURCHASE-CYCLE-4';
    const saleId = 'SALE-CREDIT-BATCH-CYCLE-SALE';
    const returnId = 'SALE-CREDIT-BATCH-CYCLE-RETURN';

    await db.products.update(PRODUCT_ID, { stock: 0, StockQuantity: 0 } as any);
    await db.warehouseStock.update('warehouse-stock-credit-posting', { quantity: 0 } as any);
    await db.branchInventory.update('branch-stock-credit-posting', { stockQuantity: 0 } as any);
    await db.inventory_layers.clear();
    await db.fifo_consumption_log.clear();
    await db.medicineBatches.clear();
    await db.inventoryTransactions.clear();

    const assertInventoryState = async (expected: number) => {
      const batches = (await db.medicineBatches.toArray()).filter(batch =>
        (batch.productId || batch.product_id) === PRODUCT_ID &&
        (batch.tenantId || batch.tenant_id) === TENANT_ID &&
        (batch.branchId || batch.branch_id) === BRANCH_ID &&
        (batch.warehouseId || batch.warehouse_id) === warehouseId
      );
      const layers = (await db.inventory_layers.toArray()).filter(layer =>
        (layer.item_id || layer.product_id) === PRODUCT_ID &&
        (layer.tenant_id || layer.tenantId) === TENANT_ID &&
        (layer.branch_id || layer.branchId) === BRANCH_ID
      );
      expect(batches.reduce((sum, batch) => sum + Number(batch.quantity || 0), 0)).toBe(expected);
      expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(expected);
      expect((await db.branchInventory.get('branch-stock-credit-posting'))?.stockQuantity).toBe(expected);
      expect(layers.reduce((sum, layer) => sum + Number(layer.quantity_remaining || 0), 0)).toBe(expected);
    };

    await engine.executeReceivePurchase({
      invoiceId: purchaseId,
      warehouseId,
      items: [{ productId: PRODUCT_ID, quantity: 4, unitCost: 25, unitPrice: 100, batchNumber, expiryDate }],
      transactionUuid: 'purchase-batch-cycle-4',
      userId: USER_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      timestamp: '2026-11-09T12:00:00.000Z'
    } as any);
    await assertInventoryState(4);
    expect((await db.medicineBatches.toArray()).find(batch => batch.batchNumber === batchNumber)).toMatchObject({
      batchNumber,
      expiryDate,
      quantity: 4,
      unitCost: 25
    });

    const sale = await runSale('BATCH-CYCLE-SALE', false, false, undefined, 4);
    expect(sale.success, sale.error?.message || String(sale.error)).toBe(true);
    expect((await db.invoices.get(saleId))?.documentStatus).toBe('POSTED');
    await assertInventoryState(0);

    const returned = await runSale('BATCH-CYCLE-RETURN', false, true, saleId, 4);
    expect(returned.success, returned.error?.message || String(returned.error)).toBe(true);
    expect(await db.invoices.get(returnId)).toMatchObject({
      documentStatus: 'POSTED',
      paymentStatus: 'Credit',
      isReturn: true
    });
    await assertInventoryState(4);

    const batchesBeforeReplay = (await db.medicineBatches.toArray())
      .filter(batch => (batch.productId || batch.product_id) === PRODUCT_ID)
      .reduce((sum, batch) => sum + Number(batch.quantity || 0), 0);
    const replay = await runSale('BATCH-CYCLE-RETURN', false, true, saleId, 4);
    expect(replay.success, replay.error?.message || String(replay.error)).toBe(true);
    await assertInventoryState(4);
    const batchesAfterReplay = (await db.medicineBatches.toArray())
      .filter(batch => (batch.productId || batch.product_id) === PRODUCT_ID)
      .reduce((sum, batch) => sum + Number(batch.quantity || 0), 0);
    expect(batchesAfterReplay).toBe(batchesBeforeReplay);

    await engine.executePurchaseReturn({
      returnInvoiceId: 'PURCHASE-CYCLE-4-RETURN',
      originalPurchaseId: purchaseId,
      warehouseId,
      items: [{ productId: PRODUCT_ID, quantity: 4, unitCost: 25, batchNumber, expiryDate }],
      transactionUuid: 'purchase-return-batch-cycle-4',
      userId: USER_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      timestamp: '2026-11-09T12:00:00.000Z'
    } as any);
    await assertInventoryState(0);
    expect((await db.medicineBatches.toArray()).find(batch => batch.batchNumber === batchNumber)?.quantity).toBe(0);
  });


  it('completes the mobile purchase → sale → sales return without originalSaleId → purchase return path for an expired batch', async () => {
    const warehouseId = 'WH-CREDIT';
    const batchNumber = 'BATCH-MOBILE-EXPIRED';
    const expiryDate = '2026-12-23';
    const purchaseId = 'PURCHASE-CREDIT-MOBILE-EXPIRED-ORIGINAL';
    const saleId = 'SALE-CREDIT-MOBILE-EXPIRED-SALE';
    const salesReturnId = 'SALE-CREDIT-MOBILE-EXPIRED-RETURN';

    await db.products.update(PRODUCT_ID, { stock: 0, StockQuantity: 0 } as any);
    await db.warehouseStock.update('warehouse-stock-credit-posting', { quantity: 0 } as any);
    await db.branchInventory.update('branch-stock-credit-posting', { stockQuantity: 0 } as any);
    await db.inventory_layers.clear();
    await db.fifo_consumption_log.clear();
    await db.medicineBatches.clear();
    await db.inventoryTransactions.clear();

    const assertInventoryState = async (expected: number) => {
      const batches = (await db.medicineBatches.toArray()).filter(batch =>
        (batch.productId || batch.product_id) === PRODUCT_ID &&
        (batch.tenantId || batch.tenant_id) === TENANT_ID &&
        (batch.branchId || batch.branch_id) === BRANCH_ID &&
        (batch.warehouseId || batch.warehouse_id) === warehouseId
      );
      const layers = (await db.inventory_layers.toArray()).filter(layer =>
        (layer.item_id || layer.product_id) === PRODUCT_ID &&
        (layer.tenant_id || layer.tenantId) === TENANT_ID &&
        (layer.branch_id || layer.branchId) === BRANCH_ID
      );
      expect(batches.reduce((sum, batch) => sum + Number(batch.quantity || 0), 0)).toBe(expected);
      expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(expected);
      expect((await db.branchInventory.get('branch-stock-credit-posting'))?.stockQuantity).toBe(expected);
      expect(layers.reduce((sum, layer) => sum + Number(layer.quantity_remaining || 0), 0)).toBe(expected);
      expect((await db.products.get(PRODUCT_ID))?.stock).toBe(expected);
    };

    const purchase = await runPurchase('MOBILE-EXPIRED-ORIGINAL', false, undefined, batchNumber, expiryDate);
    expect(purchase.success, purchase.error?.message || String(purchase.error)).toBe(true);
    expect(await db.invoices.get(purchaseId)).toMatchObject({ documentStatus: 'POSTED', isReturn: false });
    await assertInventoryState(4);
    expect((await db.medicineBatches.toArray()).find(batch => batch.batchNumber === batchNumber)).toMatchObject({
      batchNumber,
      expiryDate,
      quantity: 4,
      unitCost: 25,
    });

    const sale = await runSale('MOBILE-EXPIRED-SALE', false, false, undefined, 4);
    expect(sale.success, sale.error?.message || String(sale.error)).toBe(true);
    expect(await db.invoices.get(saleId)).toMatchObject({ documentStatus: 'POSTED', paymentStatus: 'Credit' });
    await assertInventoryState(0);

    const salesReturnInput = createInput('MOBILE-EXPIRED-RETURN', false, true, undefined, 4) as any;
    delete salesReturnInput.originalSaleId;
    const salesReturn = await WorkflowExecutionPipeline.run(
      salesWorkflow,
      salesReturnInput,
      createContext('MOBILE-EXPIRED-RETURN'),
    );
    expect(salesReturn.success, salesReturn.error?.message || String(salesReturn.error)).toBe(true);
    expect(await db.invoices.get(salesReturnId)).toMatchObject({
      documentStatus: 'POSTED',
      paymentStatus: 'Credit',
      isReturn: true,
    });
    await assertInventoryState(4);
    const returnedFifoLayers = (await db.inventory_layers.toArray()).filter(layer =>
      layer.reference_id === salesReturnId &&
      (layer.tenant_id || layer.tenantId) === TENANT_ID &&
      (layer.branch_id || layer.branchId) === BRANCH_ID
    );
    expect(returnedFifoLayers).toHaveLength(1);
    expect(returnedFifoLayers[0]).toMatchObject({ quantity_remaining: 4, unit_cost: 25, expiry_date: expiryDate });

    const purchaseReturn = await runPurchase('MOBILE-EXPIRED-PURCHASE-RETURN', true, purchaseId, batchNumber, expiryDate);
    expect(purchaseReturn.success, purchaseReturn.error?.message || String(purchaseReturn.error)).toBe(true);
    expect(await db.invoices.get('PURCHASE-CREDIT-MOBILE-EXPIRED-PURCHASE-RETURN')).toMatchObject({
      documentStatus: 'POSTED',
      isReturn: true,
    });
    await assertInventoryState(0);
    expect((await db.medicineBatches.toArray()).find(batch => batch.batchNumber === batchNumber)?.quantity).toBe(0);
    expect(branchRegistryState.ensureActiveBranchRegistered).toHaveBeenCalledTimes(4);
    expect(branchRegistryState.ensureActiveBranchRegistered).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
    });
  });

  it('preserves detailed Arabic inventory failure messages for purchase stock errors', () => {
    const batchMessage = 'الكمية المتوفرة في تشغيلات الصنف غير كافية لخصم FEFO. المتوفر: 0، المطلوب: 4.';
    expect(getPurchaseSaveFailureMessage({
      name: 'InsufficientStockError',
      code: 'ERR_INSUFFICIENT_STOCK',
      message: 'Insufficient batch stock under FEFO.',
      arabicMessage: batchMessage,
    })).toBe(batchMessage);

    const fifoMessage = 'طبقات FIFO المتاحة غير كافية. المطلوب: 4، المتوفر: 0.';
    expect(getPurchaseSaveFailureMessage({
      name: 'Error',
      code: 'INSUFFICIENT_FIFO_STOCK',
      message: 'INSUFFICIENT_FIFO_STOCK: Requested 4 units, but only 0 are available.',
      arabicMessage: fifoMessage,
    })).toBe(fifoMessage);
  });

  it('isolates medicine batch deductions between BRANCH-001 and BRANCH-002 for the same tenant and product', async () => {
    const engine = UnifiedInventoryMutationEngine.getInstance();
    const sharedBatchNumber = 'BATCH-SHARED-BRANCH';
    await db.medicineBatches.bulkAdd([
      {
        id: 'branch-002-batch-first',
        productId: PRODUCT_ID,
        batchId: sharedBatchNumber,
        batchNumber: sharedBatchNumber,
        warehouseId: 'WH-SHARED',
        warehouse_id: 'WH-SHARED',
        branchId: 'BRANCH-002',
        branch_id: 'BRANCH-002',
        tenantId: TENANT_ID,
        tenant_id: TENANT_ID,
        quantity: 7,
        expiryDate: '2028-12-31T00:00:00.000Z',
        unitCost: 25
      },
      {
        id: 'branch-001-batch-second',
        productId: PRODUCT_ID,
        batchId: sharedBatchNumber,
        batchNumber: sharedBatchNumber,
        warehouseId: 'WH-SHARED',
        warehouse_id: 'WH-SHARED',
        branchId: 'BRANCH-001',
        branch_id: 'BRANCH-001',
        tenantId: TENANT_ID,
        tenant_id: TENANT_ID,
        quantity: 4,
        expiryDate: '2028-12-31T00:00:00.000Z',
        unitCost: 25
      }
    ] as any);

    await (engine as any).mutateMedicineBatch({
      productId: PRODUCT_ID,
      warehouseId: 'WH-SHARED',
      delta: -2,
      movementType: 'RETURN',
      batchNumber: sharedBatchNumber,
      unitCost: 25,
      docId: 'PURCHASE-RETURN-BRANCH-001',
      tenantId: TENANT_ID,
      branchId: 'BRANCH-001',
      timestamp: '2026-11-09T12:00:00.000Z'
    });

    expect(await db.medicineBatches.get('branch-001-batch-second')).toMatchObject({ quantity: 2 });
    expect(await db.medicineBatches.get('branch-002-batch-first')).toMatchObject({ quantity: 7 });
  });

  it('keeps a cash sales return as an outgoing cash movement without changing customer receivables', async () => {
    const originalSaleId = 'SALE-CREDIT-CASH-RETURN-ORIGINAL';
    const returnId = 'SALE-CREDIT-CASH-RETURN-RETURN';
    const original = await runSale('CASH-RETURN-ORIGINAL', true);
    expect(original.success, original.error?.message || String(original.error)).toBe(true);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);

    const returned = await runSale('CASH-RETURN-RETURN', true, true, originalSaleId);
    expect(returned.success, returned.error?.message || String(returned.error)).toBe(true);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);
    expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(10);

    const cashMovements = (await db.cashFlow.toArray()).filter(row =>
      row.referenceId === returnId || row.invoiceId === returnId
    );
    expect(cashMovements).toHaveLength(1);
    expect(cashMovements[0]).toMatchObject({
      type: 'خرج',
      category: 'مرتجع مبيعات نقدي',
      amount: 115,
    });
  });

  it('rejects a sales return when the original posted sale belongs to another branch in the same tenant', async () => {
    const engine = UnifiedInventoryMutationEngine.getInstance();
    const sourceSale = {
      id: 'SOURCE-SALE-OTHER-BRANCH',
      tenantId: TENANT_ID,
      branchId: 'another-branch-in-same-tenant',
      partnerId: CUSTOMER_ID,
      type: 'SALE',
      isReturn: false,
      documentStatus: 'POSTED',
      items: [{ productId: PRODUCT_ID, quantity: 1 }],
    };
    const invoicesTable = {
      get: vi.fn().mockResolvedValue(sourceSale),
      where: vi.fn(() => ({ equals: vi.fn(() => ({ first: vi.fn().mockResolvedValue(sourceSale) })) })),
    };
    const tx = { table: vi.fn((name: string) => {
      if (name === 'invoices') return invoicesTable;
      throw new Error(`Unexpected table access before source-scope validation: ${name}`);
    }) };

    await expect(engine.executeSalesReturn({
      returnInvoiceId: 'RETURN-WRONG-BRANCH',
      originalSaleId: sourceSale.id,
      customerId: CUSTOMER_ID,
      warehouseId: 'WH-CREDIT',
      items: [{ productId: PRODUCT_ID, quantity: 1 }],
      transactionUuid: 'wrong-branch-return',
      userId: USER_ID,
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
    } as any, tx as any)).rejects.toThrow('ORIGINAL_SALE_NOT_ELIGIBLE');
    expect(tx.table).toHaveBeenCalledTimes(1);
    expect(invoicesTable.get).toHaveBeenCalledWith(sourceSale.id);
  });

  it('checks the accounting period before posting and fails closed for a closed period', async () => {
    state.periodsLocked = true;
    const postInvoiceSpy = vi.spyOn(AccountingEngine, 'postInvoice');

    const inventoryIssueSpy = vi.spyOn(UnifiedInventoryMutationEngine.getInstance(), 'executeIssueSale');
    const result = await runSale('LOCKED');

    expect(result.success).toBe(false);
    expect(result.error?.code).not.toBe('SUCCESS');
    expect(await db.invoices.where('id').equals('SALE-CREDIT-LOCKED').count()).toBe(0);
    expect(inventoryIssueSpy).not.toHaveBeenCalled();
    expect(postInvoiceSpy).not.toHaveBeenCalled();
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);
  });

  it('rolls back invoice, stock, customer balance, financial transaction, journal, queue and outbox on a local posting failure', async () => {
    (globalThis as any).__FAIL_AT_STAGE__ = 'AFTER_JOURNAL';

    const inventoryIssueSpy = vi.spyOn(UnifiedInventoryMutationEngine.getInstance(), 'executeIssueSale');
    const result = await runSale('ROLLBACK');

    expect(result.success).toBe(false);
    expect(inventoryIssueSpy).toHaveBeenCalledTimes(1);
    expect(await db.invoices.where('id').equals('SALE-CREDIT-ROLLBACK').count()).toBe(0);
    expect(await db.sales.where('id').equals('SALE-CREDIT-ROLLBACK').count()).toBe(0);
    expect((await db.products.get(PRODUCT_ID))?.stock).toBe(10);
    expect((await db.warehouseStock.get('warehouse-stock-credit-posting'))?.quantity).toBe(10);
    expect((await db.branchInventory.get('branch-stock-credit-posting'))?.stockQuantity).toBe(10);
    expect((await db.inventory_layers.get('fifo-layer-credit-posting'))?.quantity_remaining).toBe(10);
    expect((await db.fifo_consumption_log.toArray()).filter(row => row.sale_id === 'SALE-CREDIT-ROLLBACK')).toHaveLength(0);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);
    expect((await db.inventoryTransactions.toArray()).filter(row => row.SourceDocumentID === 'SALE-CREDIT-ROLLBACK').length).toBe(0);
    expect(await db.financialTransactions.where('Reference_ID').equals('SALE-CREDIT-ROLLBACK').count()).toBe(0);
    expect((await db.journalEntries.toArray()).some(entry => entry.sourceId === 'SALE-CREDIT-ROLLBACK')).toBe(false);
    expect((await db.journalLines.toArray()).some(line => line.entryId.includes('SALE-CREDIT-ROLLBACK'))).toBe(false);
    expect(await db.syncQueue.where('idempotencyKey').equals('credit-sale-ROLLBACK').count()).toBe(0);
    expect(await db.outbox.where('idempotencyKey').equals('credit-sale-ROLLBACK').count()).toBe(0);
  });

  it('does not duplicate credit effects when the committed operation is replayed after reconnect', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const postInvoiceSpy = vi.spyOn(AccountingEngine, 'postInvoice');
    const inventoryIssueSpy = vi.spyOn(UnifiedInventoryMutationEngine.getInstance(), 'executeIssueSale');
    const first = await runSale('OFFLINE');
    expect(first.success, first.error?.message || String(first.error)).toBe(true);
    expect((await db.invoices.get('SALE-CREDIT-OFFLINE'))?.syncStatus).toBe('PENDING');

    const scopedKey = IdempotencyRegistry.scopedKey('credit-sale-OFFLINE', TENANT_ID);
    const savedMarker = await db.idempotency_records.get(scopedKey);
    expect(savedMarker).toMatchObject({ status: 'COMMITTED', tenantId: TENANT_ID });

    vi.stubGlobal('navigator', { onLine: true });
    IdempotencyRegistry.clearInMemory();

    const replay = await runSale('OFFLINE');
    expect(replay.success, replay.error?.message || String(replay.error)).toBe(true);
    expect(inventoryIssueSpy).toHaveBeenCalledTimes(1);
    expect(postInvoiceSpy).toHaveBeenCalledTimes(1);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(115);
    expect(await db.financialTransactions.where('Reference_ID').equals('SALE-CREDIT-OFFLINE').count()).toBe(1);
    expect((await db.journalEntries.toArray()).filter(entry => entry.sourceId === 'SALE-CREDIT-OFFLINE')).toHaveLength(1);
    expect(await db.syncQueue.where('idempotencyKey').equals('credit-sale-OFFLINE').count()).toBe(1);
    expect(await db.outbox.where('idempotencyKey').equals('credit-sale-OFFLINE').count()).toBe(1);
    const replayDto = toSaleSyncDTO(first.data);
    const replayQueue = await db.syncQueue.where('idempotencyKey').equals('credit-sale-OFFLINE').first();
    const replayOutbox = await db.outbox.where('idempotencyKey').equals('credit-sale-OFFLINE').first();
    expect(replayDto.paymentStatus).toBe('UNPAID');
    expect(replayQueue?.payload).toMatchObject(replayDto);
    expect(replayOutbox?.payload).toMatchObject(replayDto);
    vi.unstubAllGlobals();
  });

  it('preserves the existing cash-sale lifecycle and does not change the credit branch into cash', async () => {
    const postInvoiceSpy = vi.spyOn(AccountingEngine, 'postInvoice');
    const inventoryIssueSpy = vi.spyOn(UnifiedInventoryMutationEngine.getInstance(), 'executeIssueSale');
    const result = await runSale('CASH', true);

    expect(result.success).toBe(true);
    expect((await db.invoices.get('SALE-CREDIT-CASH'))?.paymentStatus).toBe('Cash');
    expect((await db.invoices.get('SALE-CREDIT-CASH'))?.documentStatus).toBe('POSTED');
    expect((await db.invoices.get('SALE-CREDIT-CASH'))?.isCash).toBe(true);
    expect((await db.customers.get(CUSTOMER_ID))?.balance).toBe(0);
    const cashJournal = (await db.journalEntries.toArray()).find(entry => entry.sourceId === 'SALE-CREDIT-CASH');
    const cashLines = (await db.journalLines.toArray()).filter(line => line.entryId === cashJournal!.id);
    expect(cashLines.find(line => line.accountId === ACCOUNT_IDS.CASH)?.debit).toBe(115);
    expect(cashLines.some(line => line.accountId === ACCOUNT_IDS.RECEIVABLE)).toBe(false);
    expect(inventoryIssueSpy).toHaveBeenCalledTimes(1);
    expect(postInvoiceSpy).toHaveBeenCalledWith(
      expect.objectContaining({ paymentStatus: 'Cash', isCash: true }),
      expect.any(Object),
      expect.anything(),
    );
    expect(toSaleSyncDTO(result.data).paymentStatus).toBe('PAID');
  });
});

const sourcePath = resolve(process.cwd(), 'src/features/sales/hooks/useSales.ts');
const sourceText = readFileSync(sourcePath, 'utf8');
const sourceFile = ts.createSourceFile(sourcePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function findNode<T extends ts.Node>(node: ts.Node, predicate: (candidate: ts.Node) => candidate is T): T | undefined {
  if (predicate(node)) return node;
  return ts.forEachChild(node, child => findNode(child, predicate));
}

function getHandlePostCallback(): string {
  const declaration = findNode(
    sourceFile,
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'handlePost'
  );
  if (!declaration?.initializer || !ts.isCallExpression(declaration.initializer)) {
    throw new Error('Could not locate the useSales handlePost callback.');
  }
  const callback = declaration.initializer.arguments[0];
  if (!callback || !ts.isArrowFunction(callback)) {
    throw new Error('The useSales handlePost callback is not an arrow function.');
  }
  return sourceText.slice(callback.getStart(sourceFile), callback.end);
}

describe('useSales credit-posting decision', () => {
  async function executeHandlePost(paymentMethod: 'Cash' | 'Credit', isReturn = false) {
    vi.useFakeTimers();
    let savePhase: 'idle' | 'saving' | 'failed' = 'idle';
    const currentOperationRef: { current: string | null } = { current: null };
    const isSavingRef = { current: false };
    const requests: Array<Record<string, any>> = [];
    const success: Array<Record<string, any>> = [];
    const determineNextStatus = vi.fn((_total: number, paid: number) => paid >= 115 ? 'POSTED' : 'PENDING');
    const dependencies: Record<string, any> = {
      isSavingRef,
      savePhase,
      items: [{ id: 'item-1', product_id: PRODUCT_ID, qty: 1, price: 100 }],
      isLocked: false,
      isDuplicate: false,
      salesPolicy: { tenantId: TENANT_ID },
      pricingState: { result: { totalAmount: '115.00' }, error: null },
      addToast: vi.fn(),
      setIsSaving: vi.fn(),
      setSavePhase: (value: 'idle' | 'saving' | 'failed') => { savePhase = value; },
      showNotification: vi.fn(),
      currentOperationRef,
      generateTransactionUuid: () => 'credit-posting-hook-key',
      customers: [],
      header: {
        customer_id: CUSTOMER_ID,
        invoice_number: 'INV-CREDIT-HOOK',
        payment_method: paymentMethod,
        notes: '',
        attachment: '',
        date: '2026-11-09',
        isReturn,
      },
      DraftService: { saveInvoiceDraft: vi.fn().mockResolvedValue(undefined) },
      vTotalSum: 115,
      InvoiceWorkflowEngine: { determineNextStatus },
      editingInvoiceId: null,
      currency: 'YER',
      addInvoice: vi.fn(async (request: Record<string, any>) => {
        requests.push(request);
        return { success: true, refId: 'SALE-HOOK', syncStatus: 'ENQUEUED' };
      }),
      reportCache: { purge: vi.fn().mockResolvedValue(undefined) },
      db: { incrementDataVersion: vi.fn().mockResolvedValue(undefined) },
      ReportEngine: { scheduleRefreshInBackground: vi.fn().mockResolvedValue(undefined) },
      refreshGlobal: vi.fn().mockResolvedValue(undefined),
      auditLogService: { logSale: vi.fn().mockResolvedValue(undefined) },
      configurationService: { delete: vi.fn().mockResolvedValue(undefined) },
      setSaveSuccessData: (value: Record<string, any>) => success.push(value),
      setEditingInvoiceId: vi.fn(),
      resetInvoiceState: vi.fn().mockResolvedValue(undefined),
      onNavigate: vi.fn(),
      ErrorManager: { handleError: (error: unknown) => ({ arabicMessage: String(error) }) },
      DRAFT_KEY: 'pharmaflow_sales_draft',
    };
    const names = Object.keys(dependencies);
    const javascriptCallback = ts.transpileModule(getHandlePostCallback(), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText.trim().replace(/;\s*$/, '');
    const compile = new Function(...names, `return (${javascriptCallback});`);
    const render = () => compile(...names.map(name =>
      name === 'savePhase' ? savePhase : dependencies[name]
    ));
    await render()();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    return { requests, success, determineNextStatus };
  }

  it('posts a non-return credit invoice while retaining Credit payment status and receivables messaging', async () => {
    const { requests, success, determineNextStatus } = await executeHandlePost('Credit');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.options).toMatchObject({
      invoiceStatus: 'POSTED',
      paymentStatus: 'Credit',
      isCash: false,
      isReturn: false,
    });
    expect(determineNextStatus).not.toHaveBeenCalled();
    expect(success[0]!.balanceStatus).toContain('الذمم المدينة');
    expect(success[0]!.balanceStatus).toContain('دون حركة نقدية');
  });

  it('posts a credit sales return while retaining Credit payment status and reversal messaging', async () => {
    const { requests, success, determineNextStatus } = await executeHandlePost('Credit', true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.options).toMatchObject({
      invoiceStatus: 'POSTED',
      paymentStatus: 'Credit',
      isCash: false,
      isReturn: true,
    });
    expect(determineNextStatus).not.toHaveBeenCalled();
    expect(success[0]!.accountingStatus).toContain('عكس الذمم المدينة');
    expect(success[0]!.balanceStatus).toContain('عكس رصيد العميل');
    expect(success[0]!.balanceStatus).toContain('دون حركة نقدية');
    expect(success[0]!.balanceStatus).not.toContain('حركة خرج');
  });

  it('keeps a cash sales return posted and identifies its outgoing cashier movement', async () => {
    const { requests, success, determineNextStatus } = await executeHandlePost('Cash', true);
    expect(requests[0]!.options).toMatchObject({
      invoiceStatus: 'POSTED',
      paymentStatus: 'Cash',
      isCash: true,
      isReturn: true,
    });
    expect(determineNextStatus).toHaveBeenCalledOnce();
    expect(success[0]!.accountingStatus).toContain('المرتجع النقدي');
    expect(success[0]!.balanceStatus).toContain('خرج');
  });

  it('keeps the existing cash invoice status and cashier success message', async () => {
    const { requests, success, determineNextStatus } = await executeHandlePost('Cash');
    expect(requests[0]!.options).toMatchObject({
      invoiceStatus: 'POSTED',
      paymentStatus: 'Cash',
      isCash: true,
    });
    expect(determineNextStatus).toHaveBeenCalledOnce();
    expect(success[0]!.balanceStatus).toBe('محدث بالكامل (صندوق كاشير)');
  });
});
