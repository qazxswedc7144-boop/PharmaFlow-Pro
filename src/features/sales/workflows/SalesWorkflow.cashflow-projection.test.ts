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
const CASHBOX_ID = 'cashbox-cashflow-projection';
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

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: state.getCurrentSession },
}));

vi.mock('@/services/integrity/ValidationService', () => ({
  ValidationService: {
    validateInvoice: vi.fn().mockResolvedValue({ valid: true, errors: [] }),
    validateInvoiceIdUniqueness: vi.fn().mockResolvedValue(true),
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
import { DistributedSyncEngine } from '@/features/sync/sync.engine';
import { IdempotencyRegistry } from '@/core/integrity/idempotencyRegistry';
import { toSaleSyncDTO } from '@/features/sync/saleSyncDto';
import Dexie from 'dexie';
import { UnifiedBusinessWorkflowOrchestrator } from '@/services/orchestration/UnifiedBusinessWorkflowOrchestrator';
import { AuditService } from '@/services/system/AuditService';
import { unifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { FinancialTransactionRepository } from '@/database/repositories/FinancialTransactionRepository';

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

const createInput = (suffix: string, isCash = false, overrides: Record<string, any> = {}) => ({
  id: `SALE-CREDIT-${suffix}`,
  invoiceNumber: `INV-CREDIT-${suffix}`,
  customerId: CUSTOMER_ID,
  isCash,
  isReturn: overrides.isReturn === true,
  originalSaleId: overrides.originalSaleId,
  invoiceStatus: 'POSTED',
  currency: 'USD',
  date: '2026-11-09T12:00:00.000Z',
  total: 115,
  items: [{
    productId: PRODUCT_ID,
    quantity: 1,
    qty: 1,
    price: 100,
    unitPrice: 100,
  }],
});

async function runSale(suffix: string, isCash = false, overrides: Record<string, any> = {}) {
  return WorkflowExecutionPipeline.run(
    salesWorkflow,
    createInput(suffix, isCash, overrides) as any,
    createContext(suffix),
  );
}

describe('SalesWorkflow cash-flow projection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as any).__FAIL_AT_STAGE__;
    IdempotencyRegistry.clearInMemory();
  });

  beforeEach(async () => {
    state.periodsLocked = false;
    state.getCurrentSession.mockClear();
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

    await db.users.put({ id: USER_ID, tenantId: TENANT_ID, branchId: BRANCH_ID, cashboxId: CASHBOX_ID } as any);
    await db.cashboxes.put({ id: CASHBOX_ID, tenantId: TENANT_ID, branchId: BRANCH_ID, name: 'Sales cashbox', isActive: true } as any);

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

  it('projects a cash sale once with trusted scope and the assigned cashbox', async () => {
    const result = await runSale('CASHFLOW-BOX', true);
    expect(result.success, result.error?.message || String(result.error)).toBe(true);
    expect(await db.cashFlow.get('CF-SALE-SALE-CREDIT-CASHFLOW-BOX')).toMatchObject({
      id: 'CF-SALE-SALE-CREDIT-CASHFLOW-BOX', transaction_id: 'CF-SALE-SALE-CREDIT-CASHFLOW-BOX',
      referenceId: 'SALE-CREDIT-CASHFLOW-BOX', invoiceId: 'SALE-CREDIT-CASHFLOW-BOX',
      type: 'دخل', amount: 115, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID, cashboxId: CASHBOX_ID
    });
  });

  it('allows a cash sale without an assigned cashbox and exposes it through the tenant-user report index', async () => {
    await db.users.put({ id: USER_ID, tenantId: TENANT_ID, branchId: BRANCH_ID } as any);
    const result = await runSale('CASHFLOW-NO-BOX', true);
    expect(result.success, result.error?.message || String(result.error)).toBe(true);
    const movements = await db.cashFlow.where('[tenantId+userId]').equals([TENANT_ID, USER_ID]).toArray();
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({ type: 'دخل', amount: 115, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID });
    expect(movements[0].cashboxId).toBeUndefined();
  });

  it.each([
    ['foreign branch', { id: CASHBOX_ID, tenantId: TENANT_ID, branchId: 'other-branch' }],
    ['foreign tenant', { id: CASHBOX_ID, tenantId: 'other-tenant', branchId: BRANCH_ID }]
  ])('rejects a cash sale assigned to a cashbox in a %s and rolls back', async (_label, foreignCashbox) => {
    await db.cashboxes.put(foreignCashbox as any);
    const result = await runSale('CASHFLOW-INVALID-BOX', true);
    expect(result.success).toBe(false);
    expect(await db.invoices.get('SALE-CREDIT-CASHFLOW-INVALID-BOX')).toBeUndefined();
    expect(await db.cashFlow.get('CF-SALE-SALE-CREDIT-CASHFLOW-INVALID-BOX')).toBeUndefined();
  });

  it('projects a cash sales return as an outgoing movement and reverses it to net zero', async () => {
    const engine = UnifiedInventoryMutationEngine.getInstance();
    const returnSpy = vi.spyOn(engine, 'executeSalesReturn').mockResolvedValue([] as any);
    try {
      const result = await runSale('CASHFLOW-RETURN', true, { isReturn: true, originalSaleId: 'ORIGINAL-SALE-CASHFLOW' });
      expect(result.success, result.error?.message || String(result.error)).toBe(true);
      const invoiceId = 'SALE-CREDIT-CASHFLOW-RETURN';
      const original = await db.cashFlow.get(`CF-SALE-${invoiceId}`);
      expect(original).toMatchObject({ referenceId: invoiceId, type: 'خرج', amount: 115, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID });
      await unpostCashInvoice(invoiceId);
      const reversal = await db.cashFlow.get(`CF-SALE-UNPOST-${invoiceId}`);
      expect(reversal).toMatchObject({ referenceId: invoiceId, type: 'دخل', amount: 115, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID });
      expect((original!.type === 'دخل' ? original!.amount : -original!.amount) +
        (reversal!.type === 'دخل' ? reversal!.amount : -reversal!.amount)).toBe(0);
    } finally { returnSpy.mockRestore(); }
  });

  it('does not project a credit sale into cashFlow', async () => {
    const result = await runSale('CASHFLOW-CREDIT', false);
    expect(result.success).toBe(true);
    expect((await db.cashFlow.toArray()).filter(row => row.referenceId === 'SALE-CREDIT-CASHFLOW-CREDIT')).toHaveLength(0);
  });

  it('rolls back cashFlow together with invoice, inventory, journal, financial transaction, queue and outbox after AFTER_CASHFLOW', async () => {
    (globalThis as any).__FAIL_AT_STAGE__ = 'AFTER_CASHFLOW';
    const result = await runSale('CASHFLOW-ROLLBACK', true);
    expect(result.success).toBe(false);
    expect(await db.invoices.get('SALE-CREDIT-CASHFLOW-ROLLBACK')).toBeUndefined();
    expect(await db.sales.get('SALE-CREDIT-CASHFLOW-ROLLBACK')).toBeUndefined();
    expect(await db.cashFlow.get('CF-SALE-SALE-CREDIT-CASHFLOW-ROLLBACK')).toBeUndefined();
    expect(await db.financialTransactions.where('Reference_ID').equals('SALE-CREDIT-CASHFLOW-ROLLBACK').count()).toBe(0);
    expect((await db.journalEntries.toArray()).some(row => row.sourceId === 'SALE-CREDIT-CASHFLOW-ROLLBACK')).toBe(false);
    expect(await db.syncQueue.where('idempotencyKey').equals('credit-sale-CASHFLOW-ROLLBACK').count()).toBe(0);
    expect(await db.outbox.where('idempotencyKey').equals('credit-sale-CASHFLOW-ROLLBACK').count()).toBe(0);
    expect((await db.products.get(PRODUCT_ID))?.stock).toBe(10);
  });

  it('keeps one cash movement when a committed cash sale is replayed with the same idempotency key', async () => {
    const first = await runSale('CASHFLOW-REPLAY', true);
    expect(first.success).toBe(true);
    IdempotencyRegistry.clearInMemory();
    const replay = await runSale('CASHFLOW-REPLAY', true);
    expect(replay.success).toBe(true);
    expect((await db.cashFlow.toArray()).filter(row => row.referenceId === 'SALE-CREDIT-CASHFLOW-REPLAY')).toHaveLength(1);
  });

  const unpostCashInvoice = async (invoiceId: string) => {
    const accountingSpy = vi.spyOn(AccountingEngine, 'postInvoice').mockResolvedValue(undefined as any);
    const inventorySpy = vi.spyOn(unifiedInventoryMutationEngine, 'executeReversal').mockResolvedValue([] as any);
    const financialSpy = vi.spyOn(FinancialTransactionRepository, 'record').mockResolvedValue(undefined as any);
    const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    try {
      return await db.transaction('rw', db.invoices, db.sales, db.cashFlow, db.journalEntries, db.inventoryTransactions,
        db.financialTransactions, db.auditLogs, async () => {
          const tx = (Dexie as any).currentTransaction;
          return (UnifiedBusinessWorkflowOrchestrator as any).unpostInvoiceWithinTransaction(
            invoiceId, 'SALE', { id: USER_ID, Role: 'Admin' }, { tenantId: TENANT_ID, branchId: BRANCH_ID },
            '2026-12-22T12:00:00.000Z', { verified: true } as any, tx
          );
        });
    } finally {
      accountingSpy.mockRestore(); inventorySpy.mockRestore(); financialSpy.mockRestore(); auditSpy.mockRestore();
    }
  };

  it('reverses a cash sale with a unique movement id and shared invoice reference', async () => {
    const id = 'SALE-CASHFLOW-UNPOST';
    const posted = { id, tenantId: TENANT_ID, branchId: BRANCH_ID, type: 'SALE', total: 75, finalTotal: 75, isCash: true, status: 'POSTED' };
    await db.sales.put(posted as any); await db.invoices.put(posted as any);
    await db.cashFlow.put({ id: `CF-SALE-${id}`, transaction_id: `CF-SALE-${id}`, referenceId: id, invoiceId: id,
      date: '2026-12-22T10:00:00.000Z', type: 'دخل', amount: 75, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID, cashboxId: CASHBOX_ID } as any);
    await unpostCashInvoice(id);
    const original = await db.cashFlow.get(`CF-SALE-${id}`), reversal = await db.cashFlow.get(`CF-SALE-UNPOST-${id}`);
    expect(reversal).toMatchObject({ referenceId: id, type: 'خرج', amount: 75, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID, cashboxId: CASHBOX_ID });
    expect(reversal?.transaction_id).not.toBe(original?.transaction_id);
    expect((original!.type === 'دخل' ? original!.amount : -original!.amount) + (reversal!.type === 'دخل' ? reversal!.amount : -reversal!.amount)).toBe(0);
  });

  it('does not reverse a bank/credit invoice based only on a PAID label', async () => {
    const id = 'SALE-BANK-UNPOST';
    const posted = { id, tenantId: TENANT_ID, branchId: BRANCH_ID, type: 'SALE', total: 75, finalTotal: 75, isCash: false, paymentStatus: 'PAID', status: 'POSTED' };
    await db.sales.put(posted as any); await db.invoices.put(posted as any);
    await unpostCashInvoice(id);
    expect((await db.cashFlow.toArray()).filter(row => row.referenceId === id)).toHaveLength(0);
  });

  it('does not duplicate the deterministic reversal when unpost is retried', async () => {
    const id = 'SALE-CASHFLOW-UNPOST-RETRY';
    const posted = { id, tenantId: TENANT_ID, branchId: BRANCH_ID, type: 'SALE', total: 75, finalTotal: 75, isCash: true, status: 'POSTED' };
    await db.sales.put(posted as any); await db.invoices.put(posted as any);
    await db.cashFlow.put({ id: `CF-SALE-${id}`, transaction_id: `CF-SALE-${id}`, referenceId: id, invoiceId: id,
      date: '2026-12-22T10:00:00.000Z', type: 'دخل', amount: 75, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID } as any);
    await unpostCashInvoice(id);
    await db.sales.update(id, { status: 'POSTED' } as any); await db.invoices.update(id, { status: 'POSTED' } as any);
    await unpostCashInvoice(id);
    expect((await db.cashFlow.toArray()).filter(row => row.referenceId === id)).toHaveLength(2);
  });

  it('fails closed on a conflicting original cash movement', async () => {
    const id = 'SALE-CASHFLOW-CONFLICT';
    const posted = { id, tenantId: TENANT_ID, branchId: BRANCH_ID, type: 'SALE', total: 75, finalTotal: 75, isCash: true, status: 'POSTED' };
    await db.sales.put(posted as any); await db.invoices.put(posted as any);
    await db.cashFlow.put({ id: `CF-SALE-${id}`, transaction_id: `CF-SALE-${id}`, referenceId: id, invoiceId: id,
      date: '2026-12-22T10:00:00.000Z', type: 'دخل', amount: 74, tenantId: TENANT_ID, branchId: BRANCH_ID, userId: USER_ID } as any);
    await expect(unpostCashInvoice(id)).rejects.toThrow('SALES_CASHFLOW_ORIGINAL_MOVEMENT_MISMATCH');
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
  async function executeHandlePost(paymentMethod: 'Cash' | 'Credit') {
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
        isReturn: false,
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
