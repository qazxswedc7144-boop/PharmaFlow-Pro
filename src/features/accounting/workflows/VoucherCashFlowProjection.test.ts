import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: { updateCustomerBalance: vi.fn(), updateSupplierBalance: vi.fn() },
  updatePurchasePaidAmount: vi.fn(),
  updateSalesPaidAmount: vi.fn(),
  recordFinancialTransaction: vi.fn(),
  reverseFinancialTransactions: vi.fn(),
  generateVoucherEntry: vi.fn(),
  publish: vi.fn(),
  addEntry: vi.fn(),
  deleteEntry: vi.fn(),
  createLink: vi.fn(),
  auditLog: vi.fn(),
  enqueueWithinTransaction: vi.fn()
}));

vi.mock('@/core/db', () => ({ db: mocks.db }));
vi.mock('@/database/repositories/PurchaseRepository', () => ({
  PurchaseRepository: { updatePaidAmount: mocks.updatePurchasePaidAmount }
}));
vi.mock('@/database/repositories/SalesRepository', () => ({
  SalesRepository: { updatePaidAmount: mocks.updateSalesPaidAmount }
}));
vi.mock('@/database/repositories/FinancialTransactionRepository', () => ({
  FinancialTransactionRepository: {
    record: mocks.recordFinancialTransaction,
    reverseTransactions: mocks.reverseFinancialTransactions
  }
}));
vi.mock('@features/accounting/services/AccountingEngine', () => ({
  AccountingEngine: { generateVoucherEntry: mocks.generateVoucherEntry }
}));
vi.mock('@/services/system/ProjectionEventBus', () => ({
  ProjectionEventBus: { publish: mocks.publish }
}));
vi.mock('@/utils/uuid', () => ({
  generateTransactionUuid: (prefix: string) => `${prefix}-cashflow-test`
}));
vi.mock('@/database/repositories/AccountingRepository', () => ({
  AccountingRepository: { addEntry: mocks.addEntry, deleteEntry: mocks.deleteEntry }
}));
vi.mock('@/database/repositories/VoucherInvoiceLinkRepository', () => ({
  VoucherInvoiceLinkRepository: { createLink: mocks.createLink }
}));
vi.mock('@/services/system/AuditService', () => ({
  AuditService: { log: mocks.auditLog }
}));
vi.mock('@features/sync/sync.engine', () => ({
  DistributedSyncEngine: {
    getInstance: () => ({ enqueueWithinTransaction: mocks.enqueueWithinTransaction })
  }
}));

import { voucherWorkflow } from './VoucherWorkflow';
import { voucherCancellationWorkflow } from './VoucherCancellationWorkflow';

const tenantId = 'tenant-cashflow-test';
const branchId = 'branch-cashflow-test';
const actorId = 'actor-cashflow-test';
const cashboxId = 'cashbox-cashflow-test';

function syncLookupTable(row: Record<string, unknown>) {
  return {
    where: vi.fn(() => ({
      equals: vi.fn(() => ({ first: vi.fn(async () => row) }))
    }))
  };
}

function cashFlowTable(initial: Record<string, any>[] = []) {
  const rows = new Map(initial.map((row) => [row.id, row]));
  return {
    rows,
    get: vi.fn(async (id: string) => rows.get(id)),
    put: vi.fn(async (row: any) => { rows.set(row.id, row); }),
    delete: vi.fn(async (id: string) => { rows.delete(id); })
  };
}

function workflowContext(idempotencyKey: string) {
  return {
    workflowId: 'workflow-cashflow-test',
    correlationId: 'correlation-cashflow-test',
    idempotencyKey,
    tenantId,
    branchId,
    userId: actorId,
    deviceId: 'device-cashflow-test',
    operationType: 'VOUCHER',
    startedAt: '2026-12-21T10:00:00.000Z'
  } as any;
}

function voucherTransaction(voucherId: string, movements = cashFlowTable()) {
  const user = { id: actorId, tenantId, branchId, cashboxId };
  const cashbox = { id: cashboxId, tenantId, branchId };
  const syncQueue = syncLookupTable({
    entityType: 'VOUCHER', operationType: 'CREATE', payload: { id: voucherId }, tenantId, branchId
  });
  const outbox = syncLookupTable({
    entityType: 'VOUCHER', operation: 'CREATE', payload: { id: voucherId }, tenantId, branchId
  });
  const tables: Record<string, any> = {
    users: { get: vi.fn(async (id: string) => id === actorId ? user : undefined) },
    cashboxes: { get: vi.fn(async (id: string) => id === cashboxId ? cashbox : undefined) },
    cashFlow: movements,
    syncQueue,
    outbox
  };
  return {
    movements,
    tx: {
      vouchers: { put: vi.fn(async () => undefined) },
      table: vi.fn((name: string) => tables[name])
    }
  };
}

function cancellationTransaction(voucher: any, originalMovement: any) {
  const movements = cashFlowTable([originalMovement]);
  const updatedOriginalFt = {
    id: 'ft-original-cashflow-test',
    Transaction_Type: 'Receipt',
    Reference_ID: voucher.id,
    Reference_Table: 'Vouchers',
    Entity_Type: 'Customer',
    Entity_Name: voucher.partnerId,
    Amount: voucher.amount,
    Paid_Amount: voucher.amount,
    Direction: 'Credit',
    tenantId,
    branchId,
    isDeleted: true,
    reversedBy: 'ft-reversal-cashflow-test'
  };
  const reversalFt = {
    id: 'ft-reversal-cashflow-test',
    Transaction_Type: 'Receipt',
    Reference_ID: voucher.id,
    Reference_Table: 'Vouchers',
    Entity_Type: 'Customer',
    Entity_Name: voucher.partnerId,
    Amount: voucher.amount,
    Paid_Amount: voucher.amount,
    Direction: 'Debit',
    tenantId,
    branchId,
    isReversal: true,
    reversalOf: 'ft-original-cashflow-test'
  };
  const originalFt = {
    id: 'ft-original-cashflow-test',
    Transaction_Type: 'Receipt',
    Reference_ID: voucher.id,
    Reference_Table: 'Vouchers',
    Entity_Type: 'Customer',
    Entity_Name: voucher.partnerId,
    Amount: voucher.amount,
    Paid_Amount: voucher.amount,
    Direction: 'Credit',
    tenantId,
    branchId
  };
  const ftTable = {
    where: vi.fn(() => ({
      equals: vi.fn(() => ({
        toArray: vi.fn(async () => [originalFt])
      }))
    })),
    get: vi.fn(async (id: string) => id === updatedOriginalFt.id ? updatedOriginalFt : id === reversalFt.id ? reversalFt : undefined)
  };
  const syncQueue = syncLookupTable({
    entityType: 'VOUCHER', operationType: 'CANCEL', payload: { id: voucher.id }, tenantId, branchId
  });
  const outbox = syncLookupTable({
    entityType: 'VOUCHER', operation: 'CANCEL', payload: { id: voucher.id }, tenantId, branchId
  });
  const tables: Record<string, any> = {
    receipts: { get: vi.fn(async () => undefined), delete: vi.fn() },
    payments: { get: vi.fn(async () => undefined), delete: vi.fn() },
    vouchers: { get: vi.fn(async () => voucher), delete: vi.fn() },
    voucherInvoiceLinks: {
      where: vi.fn(() => ({ equals: vi.fn(() => ({ toArray: vi.fn(async () => []) })) })),
      delete: vi.fn()
    },
    invoices: { get: vi.fn() },
    journalEntries: {
      where: vi.fn(() => ({ equals: vi.fn(() => ({ toArray: vi.fn(async () => [{ id: 'journal-cashflow-test' }]) })) }))
    },
    financialTransactions: ftTable,
    cashFlow: movements,
    customers: { get: vi.fn() },
    suppliers: { get: vi.fn() },
    syncQueue,
    outbox
  };
  const idbtrans = {
    objectStore: vi.fn((storeName: string) => {
      if (storeName !== 'financialTransactions') throw new Error(`Unexpected object store: ${storeName}`);
      return {
        index: vi.fn((indexName: string) => {
          if (indexName !== 'Reference_ID') throw new Error(`Unexpected financial transaction index: ${indexName}`);
          return {
            getAll: vi.fn((referenceId: string) => {
              const request: any = { result: referenceId === voucher.id ? [originalFt] : [] };
              queueMicrotask(() => request.onsuccess?.());
              return request;
            })
          };
        })
      };
    })
  };
  return { movements, tx: { idbtrans, table: vi.fn((name: string) => tables[name]) } };
}

describe('Voucher cash-flow projection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enqueueWithinTransaction.mockImplementation(async (_operation: string, _payload: any, _entity: string, key: string) => ({
      mutationId: 'mutation-cashflow-test',
      idempotencyKey: key
    }));
    mocks.generateVoucherEntry.mockResolvedValue({ id: 'journal-cashflow-test' });
    mocks.recordFinancialTransaction.mockResolvedValue(undefined);
    mocks.addEntry.mockResolvedValue(undefined);
    mocks.publish.mockResolvedValue(undefined);
    mocks.auditLog.mockResolvedValue(undefined);
    mocks.deleteEntry.mockResolvedValue(undefined);
    mocks.reverseFinancialTransactions.mockResolvedValue({ reversedCount: 1 });
  });

  afterEach(() => vi.restoreAllMocks());

  it('records a deterministic cash movement for a CASH receipt inside the voucher transaction', async () => {
    const voucherId = 'RCPT-cashflow-test';
    const { tx, movements } = voucherTransaction(voucherId);
    await voucherWorkflow.executeDomainSteps({
      type: 'RECEIPT',
      partnerId: 'عميل نقدي',
      amount: 125,
      paymentMethod: 'CASH'
    }, workflowContext('idem-cash-receipt'), tx as any);

    expect(movements.rows.get(`CF-VOUCHER-${voucherId}`)).toMatchObject({
      id: `CF-VOUCHER-${voucherId}`,
      transaction_id: voucherId,
      type: 'دخل',
      category: 'سند قبض',
      amount: 125,
      tenantId,
      branchId,
      userId: actorId,
      cashboxId
    });
    expect((tx as any).vouchers.put).toHaveBeenCalledWith(expect.objectContaining({
      paymentMethod: 'CASH', userId: actorId, cashboxId
    }));
    expect(movements.put).toHaveBeenCalledTimes(1);
  });

  it('does not create a cash movement for a bank transfer voucher', async () => {
    const voucherId = 'PYMT-cashflow-test';
    const { tx, movements } = voucherTransaction(voucherId);
    await voucherWorkflow.executeDomainSteps({
      type: 'PAYMENT',
      partnerId: 'مورد نقدي',
      amount: 80,
      paymentMethod: 'TRANSFER'
    }, workflowContext('idem-bank-transfer'), tx as any);

    expect((tx as any).vouchers.put).toHaveBeenCalledWith(expect.objectContaining({
      paymentMethod: 'TRANSFER', userId: actorId, cashboxId
    }));
    expect(movements.put).not.toHaveBeenCalled();
  });

  it('adds a compensating cash movement when cancelling a CASH receipt without deleting the original', async () => {
    const voucher = {
      id: 'voucher-cancel-cashflow-test',
      type: 'RECEIPT',
      partnerId: 'عميل نقدي',
      amount: 125,
      paymentMethod: 'CASH',
      userId: actorId,
      cashboxId,
      cashFlowMovementId: 'CF-VOUCHER-voucher-cancel-cashflow-test',
      tenantId,
      branchId
    };
    const originalMovement = {
      id: `CF-VOUCHER-${voucher.id}`,
      transaction_id: voucher.id,
      type: 'دخل',
      category: 'سند قبض',
      name: voucher.partnerId,
      amount: voucher.amount,
      date: '2026-12-21T10:00:00.000Z',
      tenantId,
      branchId,
      userId: actorId,
      cashboxId
    };
    const { tx, movements } = cancellationTransaction(voucher, originalMovement);
    await voucherCancellationWorkflow.executeDomainSteps({
      id: voucher.id,
      type: 'RECEIPT',
      partnerId: voucher.partnerId,
      amount: voucher.amount,
      reason: 'اختبار الإلغاء'
    }, workflowContext('idem-cancel-cashflow'), tx as any);

    expect(movements.rows.has(originalMovement.id)).toBe(true);
    expect(movements.rows.get(`CF-VOUCHER-REVERSAL-${voucher.id}`)).toMatchObject({
      transaction_id: voucher.id,
      type: 'خرج',
      category: 'عكس سند قبض',
      amount: voucher.amount,
      tenantId,
      branchId,
      userId: actorId,
      cashboxId
    });
    expect(movements.delete).not.toHaveBeenCalled();
    expect(movements.put).toHaveBeenCalledTimes(1);
  });
});
