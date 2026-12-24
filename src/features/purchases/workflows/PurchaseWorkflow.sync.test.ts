import 'fake-indexeddb/auto';
const { getCurrentSession } = vi.hoisted(() => ({
  getCurrentSession: vi.fn(() => ({
    isAuthenticated: true,
    token: 'purchase-sync-test-token',
    tenantId: 'TENANT-PURCHASE-SYNC',
    branchId: 'BRANCH-PURCHASE-SYNC',
    user: { id: 'USER-PURCHASE-SYNC', tenantId: 'TENANT-PURCHASE-SYNC' }
  }))
}));

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession }
}));

import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { TransactionBoundary } from '@/core/integrity/transactionBoundary';
import { DistributedSyncEngine } from '@features/sync/sync.engine';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { FinancialTransactionRepository } from '@/database/repositories/FinancialTransactionRepository';
import { AccountingEngine } from '@features/accounting/services/AccountingEngine';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { purchaseWorkflow } from './PurchaseWorkflow';
import { UnifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';

const context = (idempotencyKey: string) => ({
  workflowId: 'WF-PURCHASE-SYNC',
  correlationId: 'CORR-PURCHASE-SYNC',
  idempotencyKey,
  tenantId: 'TENANT-PURCHASE-SYNC',
  branchId: 'BRANCH-PURCHASE-SYNC',
  userId: 'USER-PURCHASE-SYNC',
  deviceId: 'DEVICE-PURCHASE-SYNC',
  operationType: 'PURCHASE',
  startedAt: '2026-11-13T00:00:00.000Z'
});

const postedPurchaseInput = (overrides: Record<string, unknown> = {}) => ({
  supplierId: 'مورد نقدي',
  isCash: true,
  invoiceNumber: 'PUR-SYNC-001',
  date: '2026-11-13T00:00:00.000Z',
  items: [{
    productId: 'SERVICE-PURCHASE-1',
    quantity: 1,
    unitPrice: 100,
    isService: true
  }] as any,
  total: 100,
  invoiceStatus: 'POSTED' as const,
  ...overrides
});

describe('PurchaseWorkflow V-30B transactional sync', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await (db as any).syncQueue.clear();
    await (db as any).outbox.clear();

    vi.spyOn(InvoiceRepository, 'savePurchase').mockResolvedValue({
      id: 'PUR-LOCAL-001',
      invoiceNumber: 'PUR-SYNC-001',
      totalAmount: 100,
      document_status: 'POSTED'
    } as any);
    vi.spyOn(FinancialTransactionRepository, 'record').mockResolvedValue(undefined as any);
    vi.spyOn(AccountingEngine, 'postInvoice').mockResolvedValue(undefined as any);
    vi.spyOn(ProjectionEventBus, 'publish').mockResolvedValue(undefined as any);
  });

  afterEach(async () => {
    delete (globalThis as any).__FAIL_AT_STAGE__;
    vi.restoreAllMocks();
    await (db as any).syncQueue.clear();
    await (db as any).outbox.clear();
  });

  it('records a cash purchase outflow using the persisted verified total inside the purchase transaction', async () => {
    vi.spyOn(InvoiceRepository, 'savePurchase').mockResolvedValueOnce({
      id: 'PUR-CASHFLOW-VERIFIED-001', invoiceNumber: 'PUR-CASHFLOW-VERIFIED-001',
      subtotal: 120, discount: 10, discountPercent: 8.3333, tax: 20, otherFees: 7,
      totalAmount: 137, finalTotal: 137, document_status: 'POSTED'
    } as any);
    const ctx = context('PURCHASE-CASHFLOW-CASH-001');
    const result = await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput({ total: 100 }) as any, ctx as any, tx)
    );
    expect(result.refId).toBe('PUR-CASHFLOW-VERIFIED-001');
    expect(await db.cashFlow.get('CF-PURCHASE-PUR-CASHFLOW-VERIFIED-001')).toMatchObject({
      referenceId: 'PUR-CASHFLOW-VERIFIED-001', invoiceId: 'PUR-CASHFLOW-VERIFIED-001',
      type: 'خرج', amount: 137, tenantId: 'TENANT-PURCHASE-SYNC',
      branchId: 'BRANCH-PURCHASE-SYNC', userId: 'USER-PURCHASE-SYNC', idempotencyKey: ctx.idempotencyKey
    });
    const postInvoiceMock = AccountingEngine.postInvoice as any;
    const accountingPayload = postInvoiceMock.mock.calls.find((call: any[]) => call[0]?.isReversal !== true)?.[0];
    expect(accountingPayload).toMatchObject({
      total: 137, totalAmount: 137, finalTotal: 137,
      subtotal: 120, discount: 10, tax: 20, otherFees: 7, status: 'PAID'
    });

    // Persist a real journal entry from the exact payload produced by PurchaseWorkflow.
    await db.accounts.put({ id: 'TENANT-PURCHASE-SYNC::ACC-101', code: '101', type: 'ASSET', balanceType: 'DEBIT', tenantId: 'TENANT-PURCHASE-SYNC', branchId: 'BRANCH-PURCHASE-SYNC', isActive: true } as any);
    await db.accounts.put({ id: 'TENANT-PURCHASE-SYNC::ACC-201', code: '201', type: 'LIABILITY', balanceType: 'CREDIT', tenantId: 'TENANT-PURCHASE-SYNC', branchId: 'BRANCH-PURCHASE-SYNC', isActive: true } as any);
    await db.accounts.put({ id: 'TENANT-PURCHASE-SYNC::ACC-102', code: '102', type: 'ASSET', balanceType: 'DEBIT', tenantId: 'TENANT-PURCHASE-SYNC', branchId: 'BRANCH-PURCHASE-SYNC', isActive: true } as any);
    vi.restoreAllMocks();
    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({ baseAmount: amount, rate: 1 } as any));
    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => AccountingEngine.postInvoice(accountingPayload as any, undefined, tx)
    );
    const journal = await db.journalEntries.get(`JE-PUR-CASHFLOW-VERIFIED-001-${ctx.idempotencyKey}`);
    expect(journal).toBeTruthy();
    expect(journal?.TotalAmount).toBe(137);
    expect((journal?.lines || []).reduce((sum: number, line: any) => sum + Number(line.debit || 0), 0)).toBe(137);
    expect((journal?.lines || []).reduce((sum: number, line: any) => sum + Number(line.credit || 0), 0)).toBe(137);
  });

  it('records a cash purchase return as an inflow and never records credit purchases or returns', async () => {
    vi.spyOn(InvoiceRepository, 'savePurchase').mockResolvedValueOnce({
      id: 'PUR-CASH-RETURN-001', invoiceNumber: 'RET-001', totalAmount: 45, finalTotal: 45, document_status: 'POSTED'
    } as any);
    const returnContext = context('PURCHASE-CASHFLOW-RETURN-001');
    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput({ isReturn: true, total: 45 }) as any, returnContext as any, tx)
    );
    expect(await db.cashFlow.get('CF-PURCHASE-PUR-CASH-RETURN-001')).toMatchObject({
      referenceId: 'PUR-CASH-RETURN-001', type: 'دخل', amount: 45,
      tenantId: 'TENANT-PURCHASE-SYNC', branchId: 'BRANCH-PURCHASE-SYNC'
    });
    vi.spyOn(InvoiceRepository, 'savePurchase').mockResolvedValueOnce({
      id: 'PUR-CREDIT-001', invoiceNumber: 'PUR-CREDIT-001', totalAmount: 30, finalTotal: 30, document_status: 'POSTED'
    } as any);
    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput({ isCash: false, total: 30 }) as any, context('PURCHASE-CASHFLOW-CREDIT-001') as any, tx)
    );
    vi.spyOn(InvoiceRepository, 'savePurchase').mockResolvedValueOnce({
      id: 'PUR-CREDIT-RETURN-001', invoiceNumber: 'RET-CREDIT-001', totalAmount: 12, finalTotal: 12, document_status: 'POSTED'
    } as any);
    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput({ isCash: false, isReturn: true, total: 12 }) as any, context('PURCHASE-CASHFLOW-CREDIT-RETURN-001') as any, tx)
    );
    expect((await db.cashFlow.toArray()).some(row =>
      row.referenceId === 'PUR-CREDIT-001' || row.referenceId === 'PUR-CREDIT-RETURN-001'
    )).toBe(false);
  });

  it('reverses the previous cash movement and records the edited cash total atomically', async () => {
    const invoiceId = 'PUR-EDIT-CASH-001';
    await db.invoices.put({
      id: invoiceId, tenantId: 'TENANT-PURCHASE-SYNC', branchId: 'BRANCH-PURCHASE-SYNC',
      invoiceNumber: invoiceId, type: 'PURCHASE', document_status: 'POSTED',
      paymentStatus: 'Cash', payment_status: 'Cash', isCash: true,
      totalAmount: 100, finalTotal: 100, partnerId: 'مورد نقدي', isReturn: false
    } as any);
    await db.cashFlow.put({
      id: `CF-PURCHASE-${invoiceId}`, transaction_id: `CF-PURCHASE-${invoiceId}`,
      referenceId: invoiceId, invoiceId, date: '2026-11-13T00:00:00.000Z',
      type: 'خرج', amount: 100, tenantId: 'TENANT-PURCHASE-SYNC',
      branchId: 'BRANCH-PURCHASE-SYNC', userId: 'USER-PURCHASE-SYNC'
    } as any);
    vi.spyOn(InvoiceRepository, 'savePurchase').mockResolvedValueOnce({
      id: invoiceId, invoiceNumber: invoiceId, totalAmount: 125, finalTotal: 125, document_status: 'POSTED'
    } as any);
    vi.spyOn(FinancialTransactionRepository, 'reverseTransactions').mockResolvedValue(undefined as any);
    vi.spyOn(UnifiedInventoryMutationEngine.getInstance(), 'executeReversal').mockResolvedValue([] as any);
    const ctx = context('PURCHASE-CASHFLOW-EDIT-001');
    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput({ id: invoiceId, isEdit: true, total: 125 }) as any, ctx as any, tx)
    );
    expect(await db.cashFlow.get(`CF-PURCHASE-REV-${invoiceId}-${ctx.idempotencyKey}-__NO_CASHBOX__`)).toMatchObject({
      referenceId: invoiceId, type: 'دخل', amount: 100, tenantId: 'TENANT-PURCHASE-SYNC',
      branchId: 'BRANCH-PURCHASE-SYNC', idempotencyKey: ctx.idempotencyKey
    });
    expect(await db.cashFlow.get(`CF-PURCHASE-EDIT-${invoiceId}-${ctx.idempotencyKey}`)).toMatchObject({
      referenceId: invoiceId, type: 'خرج', amount: 125, tenantId: 'TENANT-PURCHASE-SYNC',
      branchId: 'BRANCH-PURCHASE-SYNC', idempotencyKey: ctx.idempotencyKey
    });
  });

  it('rolls back the cash movement if a later stage fails', async () => {
    (globalThis as any).__FAIL_AT_STAGE__ = 'AFTER_CASHFLOW';
    const ctx = context('PURCHASE-CASHFLOW-ROLLBACK-001');
    await expect(
      TransactionBoundary.executeAtomic(
        purchaseWorkflow.tables!,
        tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput() as any, ctx as any, tx)
      )
    ).rejects.toThrow('SIMULATED_CASHFLOW_FAILURE');
    expect(await db.cashFlow.get('CF-PURCHASE-PUR-LOCAL-001')).toBeUndefined();
  });

  it('declares domain-transaction ownership and both durable sync stores', () => {
    expect((purchaseWorkflow as any).syncHandledInDomainTransaction).toBe(true);
    expect(purchaseWorkflow.tables).toEqual(
      expect.arrayContaining(['syncQueue', 'outbox'])
    );
  });

  it('enqueues a POSTED purchase inside the same Dexie transaction and persists both records', async () => {
    const engine = DistributedSyncEngine.getInstance();
    const originalEnqueue = engine.enqueueWithinTransaction.bind(engine);
    let activeTransaction: any;

    const enqueue = vi.spyOn(engine, 'enqueueWithinTransaction').mockImplementation(
      async (...args: any[]) => {
        activeTransaction = (Dexie as any).currentTransaction;
        return originalEnqueue(...args as Parameters<typeof engine.enqueueWithinTransaction>);
      }
    );

    const ctx = context('PURCHASE-IDEM-POSTED-001');
    const result = await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput() as any, ctx as any, tx)
    );

    expect(result.refId).toBe('PUR-LOCAL-001');
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(activeTransaction).toBeTruthy();
    const hasTransactionTable = (name: string) => Boolean(
      activeTransaction.tables?.[name] ||
      (activeTransaction.tables instanceof Map && activeTransaction.tables.has(name)) ||
      (Array.isArray(activeTransaction.tables) && activeTransaction.tables.some((table: any) => table === name || table?.name === name)) ||
      (Array.isArray(activeTransaction.storeNames) && activeTransaction.storeNames.includes(name))
    );
    expect(hasTransactionTable('syncQueue')).toBe(true);
    expect(hasTransactionTable('outbox')).toBe(true);

    const queueRow = await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    const outboxRow = await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    expect(queueRow).toBeTruthy();
    expect(outboxRow).toBeTruthy();
    expect(queueRow.entityType).toBe('PURCHASE');
    expect(queueRow.payload.id).toBe('PUR-LOCAL-001');
    expect(outboxRow.entityType).toBe('PURCHASE');
    expect(outboxRow.operation).toBe('CREATE');
  });

  it('fails closed and rolls back when enqueue returns without both durable records', async () => {
    const engine = DistributedSyncEngine.getInstance();
    const ctx = context('PURCHASE-IDEM-FAIL-CLOSED-001');
    vi.spyOn(engine, 'enqueueWithinTransaction').mockResolvedValue({
      mutationId: 'MUTATION-WITHOUT-ROWS',
      idempotencyKey: ctx.idempotencyKey
    });

    await expect(
      TransactionBoundary.executeAtomic(
        purchaseWorkflow.tables!,
        tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput() as any, ctx as any, tx)
      )
    ).rejects.toThrow('PURCHASE_SYNC_DURABILITY_FAILED');

    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
  });

  it('does not enqueue DRAFT purchases', async () => {
    const engine = DistributedSyncEngine.getInstance();
    const enqueue = vi.spyOn(engine, 'enqueueWithinTransaction');
    const ctx = context('PURCHASE-IDEM-DRAFT-001');

    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(
        postedPurchaseInput({ invoiceStatus: 'DRAFT' }) as any,
        ctx as any,
        tx
      )
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
  });

  it('does not enqueue posted purchase edits through the CREATE contract', async () => {
    await db.invoices.put({
      id: 'PUR-EDIT-OLD-001',
      tenantId: 'TENANT-PURCHASE-SYNC',
      branchId: 'BRANCH-PURCHASE-SYNC',
      invoiceNumber: 'PUR-EDIT-OLD-001',
      type: 'PURCHASE',
      document_status: 'DRAFT',
      totalAmount: 100,
      partnerId: 'مورد نقدي',
      isReturn: false
    } as any);

    const engine = DistributedSyncEngine.getInstance();
    const enqueue = vi.spyOn(engine, 'enqueueWithinTransaction');
    const ctx = context('PURCHASE-IDEM-EDIT-001');

    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(
        postedPurchaseInput({ isEdit: true, id: 'PUR-EDIT-OLD-001' }) as any,
        ctx as any,
        tx
      )
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
  });

  it('does not enqueue purchase returns through the PURCHASE create contract', async () => {
    const engine = DistributedSyncEngine.getInstance();
    const enqueue = vi.spyOn(engine, 'enqueueWithinTransaction');
    const ctx = context('PURCHASE-IDEM-RETURN-001');

    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(
        postedPurchaseInput({ isReturn: true }) as any,
        ctx as any,
        tx
      )
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
  });
  it('T-01 rolls back purchase and leaves no sync/outbox records when local invoice persistence fails', async () => {
    (InvoiceRepository.savePurchase as any).mockRejectedValueOnce(
      new Error('SIMULATED_INVOICE_PERSISTENCE_FAILURE')
    );
    const ctx = context('PURCHASE-IDEM-LOCAL-ROLLBACK-001');

    await expect(
      TransactionBoundary.executeAtomic(
        purchaseWorkflow.tables!,
        tx => purchaseWorkflow.executeDomainSteps(postedPurchaseInput() as any, ctx as any, tx)
      )
    ).rejects.toThrow('SIMULATED_INVOICE_PERSISTENCE_FAILURE');

    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
  });

});
