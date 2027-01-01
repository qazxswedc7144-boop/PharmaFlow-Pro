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
import { db, dbInstance } from '@/core/db';
import { TransactionBoundary } from '@/core/integrity/transactionBoundary';
import { DistributedSyncEngine } from '@features/sync/sync.engine';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { FinancialTransactionRepository } from '@/database/repositories/FinancialTransactionRepository';
import { AccountingEngine } from '@features/accounting/services/AccountingEngine';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { purchaseWorkflow } from './PurchaseWorkflow';
import { purchaseReturnWorkflow } from '@features/returns/workflows/PurchaseReturnWorkflow';
import { UnifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { useAuthStore } from '@/store/authStore';
import { PeriodLockEngine } from '@/services/transactions/PeriodLockEngine';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { WorkflowValidation } from '@/core/workflow/workflowValidation';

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

  it('posts cash purchase, edits it, then posts a cash purchase return with real accounting and inventory engines', async () => {
    // Keep the authenticated UI branch unset: the workflow's trusted ctx branch
    // must be carried into every journal entry and line without a store fallback.
    const previousAuthState = useAuthStore.getState();
    const tenantId = 'TENANT-PURCHASE-SYNC';
    const branchId = 'BRANCH-PURCHASE-SYNC';
    const userId = 'USER-PURCHASE-SYNC';
    const date = '2026-12-24T00:00:00.000Z';
    const periodSnapshot = {
      tenantId,
      periodId: 'PERIOD-PURCHASE-SYNC',
      periodStartMs: Date.parse('2026-01-01T00:00:00.000Z'),
      periodEndMs: Date.parse('2026-12-31T23:59:59.999Z'),
      checkedDateStr: date,
      isLocked: false,
      verifiedAt: Date.now()
    };

    try {
      useAuthStore.setState({
        user: { id: userId, tenantId, branchId: null },
        tenantId,
        branchId: null
      } as any);

      await db.branches.put({
        id: branchId,
        code: branchId,
        name: 'فرع اختبار المرتجع',
        tenantId,
        isActive: true,
        status: 'ACTIVE'
      } as any);

      // This test exercises the real AccountingEngine.postInvoice and the real
      // UnifiedInventoryMutationEngine. Only external period lookup and
      // unrelated persistence/notification adapters are isolated.
      (AccountingEngine.postInvoice as any).mockRestore?.();
      vi.spyOn(PeriodLockEngine, 'assertVerifiedPeriodSnapshot').mockReturnValue(periodSnapshot as any);
      vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
        baseAmount: Number(amount), rate: 1
      } as any));
      vi.spyOn(FinancialTransactionRepository, 'record').mockResolvedValue(undefined as any);
      vi.spyOn(FinancialTransactionRepository, 'reverseTransactions').mockResolvedValue(undefined as any);
      vi.spyOn(ProjectionEventBus, 'publish').mockResolvedValue(undefined as any);
      vi.spyOn(dbInstance, 'generateInternalInvoiceNumber').mockImplementation(async (isReturn: boolean, _tenantId: string) =>
        isReturn ? 'RET-1' : 'PUR-1'
      );

      await db.accounts.bulkPut([
        { id: `${tenantId}::ACC-101`, code: '101', type: 'ASSET', balanceType: 'DEBIT', tenantId, branchId, isActive: true, balance: 0 },
        { id: `${tenantId}::ACC-201`, code: '201', type: 'LIABILITY', balanceType: 'CREDIT', tenantId, branchId, isActive: true, balance: 0 },
        { id: `${tenantId}::ACC-102`, code: '102', type: 'ASSET', balanceType: 'DEBIT', tenantId, branchId, isActive: true, balance: 0 }
      ] as any);
      await db.products.put({
        id: 'PRODUCT-PURCHASE-RETURN-001',
        name: 'صنف اختبار المرتجع',
        tenantId,
        branchId,
        is_active: true,
        stock: 0,
        StockQuantity: 0
      } as any);

      vi.spyOn(InvoiceRepository, 'savePurchase').mockImplementation(async (...args: any[]) => {
        const supplierId = args[0];
        const purchaseItems = args[1];
        const total = Number(args[2]);
        const id = String(args[3]);
        const isCash = Boolean(args[4]);
        const finalStatus = args[6];
        const invoiceNumber = String(args[9]);
        const isReturn = Boolean(args[11]);
        const effectiveDate = String(args[12]);
        const docTenantId = String(args[14]);
        const docBranchId = String(args[15]);
        const savedDoc = {
          id,
          invoiceId: invoiceNumber,
          invoiceNumber,
          type: 'PURCHASE',
          invoiceType: isReturn ? 'PURCHASE_RETURN' : 'PURCHASE',
          document_status: finalStatus,
          invoiceStatus: finalStatus,
          status: finalStatus,
          paymentStatus: isCash ? 'Cash' : 'Credit',
          payment_status: isCash ? 'Cash' : 'Credit',
          isCash,
          isReturn,
          totalAmount: total,
          finalTotal: total,
          subtotal: total,
          partnerId: supplierId,
          items: purchaseItems,
          date: effectiveDate,
          tenantId: docTenantId,
          branchId: docBranchId
        };
        await db.invoices.put(savedDoc as any);
        return savedDoc;
      });

      const makeContext = (idempotencyKey: string) => ({
        ...context(idempotencyKey),
        tenantId,
        branchId,
        userId,
        metadata: { verifiedAccountingPeriods: { [date]: periodSnapshot } }
      });
      const run = (input: Record<string, unknown>, key: string) =>
        TransactionBoundary.executeAtomic(
          purchaseWorkflow.tables!,
          tx => purchaseWorkflow.executeDomainSteps({
            supplierId: 'مورد نقدي',
            isCash: true,
            invoiceStatus: 'POSTED',
            date,
            warehouseId: 'WH-MAIN',
            items: [{
              productId: 'PRODUCT-PURCHASE-RETURN-001',
              quantity: 4,
              unitPrice: 1000,
              price: 1000,
              batchNumber: 'BATCH-PURCHASE-RETURN-001',
              expiryDate: '2027-12-31'
            }] as any,
            total: 4000,
            ...input
          } as any, makeContext(key) as any, tx)
        );

      const original = await run({
        supplierInvoiceNumber: 'SUP-PUR-1'
      }, 'PURCHASE-RETURN-LIFECYCLE-001');
      const originalId = original.refId;

      await run({
        id: originalId,
        isEdit: true,
        invoiceNumber: 'PUR-1',
        supplierInvoiceNumber: 'SUP-PUR-1',
        items: [{
          productId: 'PRODUCT-PURCHASE-RETURN-001',
          quantity: 5,
          unitPrice: 1000,
          price: 1000,
          batchNumber: 'BATCH-PURCHASE-RETURN-001',
          expiryDate: '2027-12-31'
        }],
        total: 5000
      }, 'PURCHASE-RETURN-LIFECYCLE-002');

      const returned = await run({
        isReturn: true,
        originalPurchaseId: originalId,
        supplierInvoiceNumber: 'SUP-RET-1',
        items: [{
          productId: 'PRODUCT-PURCHASE-RETURN-001',
          quantity: 5,
          unitPrice: 1000,
          price: 1000,
          batchNumber: 'BATCH-PURCHASE-RETURN-001',
          expiryDate: '2027-12-31'
        }],
        total: 5000
      }, 'PURCHASE-RETURN-LIFECYCLE-003');

      const returnJournal = (await db.journalEntries.toArray()).find(entry =>
        entry.sourceType === 'PURCHASE_RETURN' && entry.sourceId === returned.refId
      );
      expect(returnJournal).toBeTruthy();
      expect(returnJournal).toMatchObject({
        tenantId,
        branchId,
        referenceId: 'RET-1',
        sourceType: 'PURCHASE_RETURN'
      });
      expect(returnJournal?.referenceId).toBeTruthy();
      expect(returnJournal?.lines.every(line =>
        (line as any).tenantId === tenantId && (line as any).branchId === branchId
      )).toBe(true);

      const cashFlowNet = (await db.cashFlow.toArray()).reduce((net, movement: any) =>
        net + (movement.type === 'دخل' ? Number(movement.amount) : -Number(movement.amount)), 0
      );
      expect(await db.cashFlow.count()).toBe(4);
      expect(cashFlowNet).toBe(0);

      const warehouseRows = await db.warehouseStock
        .filter((row: any) => row.productId === 'PRODUCT-PURCHASE-RETURN-001' && row.tenantId === tenantId)
        .toArray();
      expect(warehouseRows.reduce((sum: number, row: any) => sum + Number(row.quantity || 0), 0)).toBe(0);
    } finally {
      useAuthStore.setState(previousAuthState, true);
    }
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

  it('declares durable sync ownership and stores on the PurchaseReturnWorkflow wrapper', () => {
    expect(purchaseReturnWorkflow.syncHandledInDomainTransaction).toBe(true);
    expect(purchaseReturnWorkflow.tables).toEqual(expect.arrayContaining(['syncQueue', 'outbox']));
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

  it('enqueues posted purchase edits through the PURCHASE UPDATE contract (never CREATE)', async () => {
    vi.spyOn(UnifiedInventoryMutationEngine.getInstance(), 'executeReversal').mockResolvedValue(undefined as any);
    vi.spyOn(FinancialTransactionRepository, 'reverseTransactions').mockResolvedValue(undefined as any);
    await db.invoices.put({
      id: 'PUR-EDIT-OLD-001',
      tenantId: 'TENANT-PURCHASE-SYNC',
      branchId: 'BRANCH-PURCHASE-SYNC',
      invoiceNumber: 'PUR-EDIT-OLD-001',
      type: 'PURCHASE',
      document_status: 'POSTED',
      totalAmount: 100,
      partnerId: 'مورد نقدي',
      isReturn: false,
      isSynced: true,
      updatedAt: '2026-11-12T10:00:00.000Z'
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

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      'UPDATE',
      expect.objectContaining({
        id: 'PUR-LOCAL-001',
        tenantId: 'TENANT-PURCHASE-SYNC',
        branchId: 'BRANCH-PURCHASE-SYNC',
        expectedUpdatedAt: '2026-11-12T10:00:00.000Z'
      }),
      'PURCHASE',
      ctx.idempotencyKey,
      { tenantId: 'TENANT-PURCHASE-SYNC', branchId: 'BRANCH-PURCHASE-SYNC' }
    );
    const queueRow = await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    const outboxRow = await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    expect(queueRow?.operationType).toBe('UPDATE');
    expect(queueRow?.entityType).toBe('PURCHASE');
    expect(outboxRow?.operation).toBe('UPDATE');
    expect(outboxRow?.entityType).toBe('PURCHASE');
  });

  it('enqueues purchase returns as a separate PURCHASE_RETURN/CREATE mutation in the same Dexie transaction', async () => {
    const engine = DistributedSyncEngine.getInstance();
    const enqueue = vi.spyOn(engine, 'enqueueWithinTransaction');
    const ctx = context('PURCHASE-IDEM-RETURN-001');

    await TransactionBoundary.executeAtomic(
      purchaseWorkflow.tables!,
      tx => purchaseWorkflow.executeDomainSteps(
        postedPurchaseInput({ isReturn: true, originalPurchaseId: 'PURCHASE-ORIGINAL-001' }) as any,
        ctx as any,
        tx
      )
    );

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      'CREATE',
      expect.objectContaining({
        id: 'PUR-LOCAL-001',
        returnId: 'PUR-LOCAL-001',
        originalPurchaseId: 'PURCHASE-ORIGINAL-001',
        totalAmount: 100
      }),
      'PURCHASE_RETURN',
      ctx.idempotencyKey,
      { tenantId: ctx.tenantId, branchId: ctx.branchId }
    );
    const queueRow = await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    const outboxRow = await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    expect(queueRow).toMatchObject({ entityType: 'PURCHASE_RETURN', operationType: 'CREATE', payload: expect.objectContaining({ originalPurchaseId: 'PURCHASE-ORIGINAL-001' }) });
    expect(outboxRow).toMatchObject({ entityType: 'PURCHASE_RETURN', operation: 'CREATE' });
    expect(queueRow.payload.items[0]).not.toHaveProperty('unitCost');
    expect(queueRow.payload).not.toHaveProperty('taxRatePercent');
  });

  it('rolls back a posted purchase return when the durable sync pair is missing', async () => {
    const engine = DistributedSyncEngine.getInstance();
    const ctx = context('PURCHASE-IDEM-RETURN-ROLLBACK-001');
    vi.spyOn(engine, 'enqueueWithinTransaction').mockResolvedValue({
      mutationId: 'MUTATION-WITHOUT-RETURN-ROWS',
      idempotencyKey: ctx.idempotencyKey
    });

    await expect(
      TransactionBoundary.executeAtomic(
        purchaseWorkflow.tables!,
        tx => purchaseWorkflow.executeDomainSteps(
          postedPurchaseInput({ isReturn: true }) as any,
          ctx as any,
          tx
        )
      )
    ).rejects.toThrow('PURCHASE_SYNC_DURABILITY_FAILED');

    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await db.invoices.get('PUR-LOCAL-001')).toBeUndefined();
    expect(await db.purchases.get('PUR-LOCAL-001')).toBeUndefined();
  });

  it('reuses one durable PURCHASE_RETURN mutation for an exact idempotency replay', async () => {
    const engine = DistributedSyncEngine.getInstance();
    const ctx = context('PURCHASE-IDEM-RETURN-REPLAY-001');
    let firstMutationId = '';
    let replayMutationId = '';
    await TransactionBoundary.executeAtomic(purchaseWorkflow.tables!, async () => {
      const payload = { id: 'PUR-RETURN-IDEMPOTENT-001', returnId: 'PUR-RETURN-IDEMPOTENT-001' };
      const first = await engine.enqueueWithinTransaction('CREATE', payload, 'PURCHASE_RETURN', ctx.idempotencyKey, {
        tenantId: ctx.tenantId, branchId: ctx.branchId
      });
      const replay = await engine.enqueueWithinTransaction('CREATE', payload, 'PURCHASE_RETURN', ctx.idempotencyKey, {
        tenantId: ctx.tenantId, branchId: ctx.branchId
      });
      firstMutationId = first.mutationId;
      replayMutationId = replay.mutationId;
    });
    expect(replayMutationId).toBe(firstMutationId);
    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(1);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(1);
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


  const returnValidationInput = (overrides: Record<string, unknown> = {}) => ({
    supplierId: 'SUPPLIER-RETURN-VALIDATION',
    isCash: true,
    date: '2026-11-13T00:00:00.000Z',
    items: [{
      productId: 'PRODUCT-RETURN-VALIDATION',
      quantity: 1,
      unitPrice: 100,
      price: 100,
      isService: true
    }] as any,
    total: 100,
    ...overrides
  });

  const prepareReturnValidationScope = async (ctx: ReturnType<typeof context>) => {
    useAuthStore.setState({
      user: {
        id: 'USER-PURCHASE-SYNC',
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      },
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      isAuthenticated: true
    } as any);
    vi.spyOn(unifiedTransport, 'get').mockResolvedValue({
      data: {
        branch: {
          id: ctx.branchId,
          tenantId: ctx.tenantId,
          isActive: true
        }
      }
    } as any);
    await db.suppliers.put({
      id: 'SUPPLIER-RETURN-VALIDATION',
      name: 'مورد اختبار',
      tenantId: ctx.tenantId,
      balance: 0
    } as any);
    await db.products.put({
      id: 'PRODUCT-RETURN-VALIDATION',
      name: 'خدمة اختبار',
      tenantId: ctx.tenantId,
      is_active: true,
      type: 'SERVICE'
    } as any);
  };

  const seedForeignTenantRecord = async (
    tableName: 'suppliers' | 'products',
    record: Record<string, unknown>
  ) => {
    const rawDatabase = (db as any).backendDB() as IDBDatabase;
    const transaction = rawDatabase.transaction(tableName, 'readwrite');
    transaction.objectStore(tableName).put(record);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('FOREIGN_FIXTURE_SEED_ABORTED'));
    });
  };

  const runReturnThroughWorkflow = async (input: any, ctx: ReturnType<typeof context>) => {
    await WorkflowValidation.validate(purchaseReturnWorkflow, input, ctx as any);
    const dates = purchaseReturnWorkflow.getPeriodCheckDates(input, ctx as any);
    const verifiedAccountingPeriods: Record<string, any> = {};
    for (const date of dates) {
      verifiedAccountingPeriods[date] = await PeriodLockEngine.verifyOpenPeriodForTransaction(
        date,
        ctx.tenantId,
        purchaseReturnWorkflow.name
      );
    }
    (ctx as any).metadata = { ...((ctx as any).metadata || {}), verifiedAccountingPeriods };
    return TransactionBoundary.executeAtomic(
      purchaseReturnWorkflow.tables!,
      tx => purchaseReturnWorkflow.executeDomainSteps(input, ctx as any, tx)
    );
  };

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5]
  ])('rejects a %s return quantity before opening the transaction', async (_label, quantity) => {
    const ctx = context(`PURCHASE-RETURN-INVALID-QTY-${String(quantity)}`);
    await prepareReturnValidationScope(ctx);
    const transaction = vi.spyOn(TransactionBoundary, 'executeAtomic');

    await expect(runReturnThroughWorkflow(returnValidationInput({
      items: [{ productId: 'PRODUCT-RETURN-VALIDATION', quantity, unitPrice: 100, price: 100, isService: true }]
    }), ctx)).rejects.toThrow('INVOICE_VALIDATION_FAILED');

    expect(transaction).not.toHaveBeenCalled();
    expect(await db.invoices.count()).toBe(0);
    expect(await db.journalEntries.count()).toBe(0);
    expect(await (db as any).syncQueue.count()).toBe(0);
    expect(await (db as any).outbox.count()).toBe(0);
  });


  it('rejects a missing supplier before opening the transaction', async () => {
    const ctx = context('PURCHASE-RETURN-MISSING-SUPPLIER');
    await prepareReturnValidationScope(ctx);
    await db.suppliers.delete('SUPPLIER-RETURN-VALIDATION');
    const transaction = vi.spyOn(TransactionBoundary, 'executeAtomic');

    await expect(runReturnThroughWorkflow(returnValidationInput(), ctx))
      .rejects.toThrow('SUPPLIER_NOT_FOUND');

    expect(transaction).not.toHaveBeenCalled();
    expect(await db.invoices.count()).toBe(0);
    expect(await (db as any).syncQueue.count()).toBe(0);
    expect(await (db as any).outbox.count()).toBe(0);
  });

  it.each([
    ['negative price', -1, 100],
    ['mismatched total', 100, 99]
  ])('rejects a %s before opening the transaction', async (_label, unitPrice, total) => {
    const ctx = context(`PURCHASE-RETURN-INVALID-FINANCIAL-${String(unitPrice)}-${String(total)}`);
    await prepareReturnValidationScope(ctx);
    const transaction = vi.spyOn(TransactionBoundary, 'executeAtomic');

    await expect(runReturnThroughWorkflow(returnValidationInput({
      items: [{ productId: 'PRODUCT-RETURN-VALIDATION', quantity: 1, unitPrice, price: unitPrice, isService: true }],
      total
    }), ctx)).rejects.toThrow('INVOICE_VALIDATION_FAILED');

    expect(transaction).not.toHaveBeenCalled();
    expect(await db.invoices.count()).toBe(0);
    expect(await (db as any).syncQueue.count()).toBe(0);
    expect(await (db as any).outbox.count()).toBe(0);
  });

  it('rejects a supplier owned by another tenant through PurchaseReturnWorkflow validation', async () => {
    const ctx = context('PURCHASE-RETURN-CROSS-TENANT-SUPPLIER');
    await prepareReturnValidationScope(ctx);
    await seedForeignTenantRecord('suppliers', {
      id: 'SUPPLIER-OTHER-TENANT-RETURN-VALIDATION',
      name: 'مورد مؤسسة أخرى',
      tenantId: 'TENANT-OTHER',
      balance: 0
    });
    const transaction = vi.spyOn(TransactionBoundary, 'executeAtomic');

    await expect(runReturnThroughWorkflow(
      returnValidationInput({ supplierId: 'SUPPLIER-OTHER-TENANT-RETURN-VALIDATION' }),
      ctx
    ))
      .rejects.toThrow("FAIL_CLOSED: Unauthorized direct read on 'suppliers'.");

    expect(transaction).not.toHaveBeenCalled();
    expect(await db.invoices.count()).toBe(0);
    expect(await (db as any).syncQueue.count()).toBe(0);
    expect(await (db as any).outbox.count()).toBe(0);
  });

  it('rejects a product outside the tenant scope through PurchaseReturnWorkflow validation', async () => {
    const ctx = context('PURCHASE-RETURN-CROSS-TENANT-PRODUCT');
    await prepareReturnValidationScope(ctx);
    await seedForeignTenantRecord('products', {
      id: 'PRODUCT-OTHER-TENANT-RETURN-VALIDATION',
      name: 'صنف مؤسسة أخرى',
      tenantId: 'TENANT-OTHER',
      is_active: true,
      type: 'SERVICE'
    });
    const transaction = vi.spyOn(TransactionBoundary, 'executeAtomic');

    await expect(runReturnThroughWorkflow(returnValidationInput({
      items: [{
        productId: 'PRODUCT-OTHER-TENANT-RETURN-VALIDATION',
        quantity: 1,
        unitPrice: 100,
        price: 100,
        isService: true
      }]
    }), ctx))
      .rejects.toThrow("FAIL_CLOSED: Unauthorized direct read on 'products'.");

    expect(transaction).not.toHaveBeenCalled();
    expect(await db.invoices.count()).toBe(0);
    expect(await (db as any).syncQueue.count()).toBe(0);
    expect(await (db as any).outbox.count()).toBe(0);
  });

  it('fails closed for an untrusted or unregistered branch before any write', async () => {
    const ctx = context('PURCHASE-RETURN-UNREGISTERED-BRANCH');
    await prepareReturnValidationScope(ctx);
    vi.spyOn(unifiedTransport, 'get')
      .mockRejectedValueOnce(new Error('BRANCH_CONTEXT_UNAVAILABLE_OFFLINE'));
    const transaction = vi.spyOn(TransactionBoundary, 'executeAtomic');

    await expect(runReturnThroughWorkflow(returnValidationInput(), ctx))
      .rejects.toThrow('BRANCH_CONTEXT_UNAVAILABLE_OFFLINE');

    expect(transaction).not.toHaveBeenCalled();
    expect(await db.invoices.count()).toBe(0);
    expect(await db.journalEntries.count()).toBe(0);
    expect(await (db as any).syncQueue.count()).toBe(0);
    expect(await (db as any).outbox.count()).toBe(0);
  });

  it('rejects a closed accounting period before creating a return or sync event', async () => {
    const ctx = context('PURCHASE-RETURN-CLOSED-PERIOD');
    await prepareReturnValidationScope(ctx);
    vi.spyOn(PeriodLockEngine, 'verifyOpenPeriodForTransaction')
      .mockRejectedValueOnce(new Error('ACCOUNTING_PERIOD_CLOSED'));
    const transaction = vi.spyOn(TransactionBoundary, 'executeAtomic');

    await expect(runReturnThroughWorkflow(returnValidationInput(), ctx))
      .rejects.toThrow('ACCOUNTING_PERIOD_CLOSED');

    expect(transaction).not.toHaveBeenCalled();
    expect(await db.invoices.count()).toBe(0);
    expect(await db.journalEntries.count()).toBe(0);
    expect(await (db as any).syncQueue.count()).toBe(0);
    expect(await (db as any).outbox.count()).toBe(0);
  });

  it('creates a valid purchase return without originalPurchaseId and persists PURCHASE_RETURN/CREATE atomically', async () => {
    const ctx = context('PURCHASE-RETURN-WRAPPER-NO-ORIGINAL');
    await prepareReturnValidationScope(ctx);
    const periodSnapshot = {
      tenantId: ctx.tenantId, periodId: 'PERIOD-PURCHASE-RETURN-WRAPPER',
      periodStartMs: Date.parse('2026-01-01T00:00:00.000Z'),
      periodEndMs: Date.parse('2026-12-31T23:59:59.999Z'),
      checkedDateStr: '2026-11-13T00:00:00.000Z', isLocked: false, verifiedAt: Date.now()
    };
    vi.spyOn(PeriodLockEngine, 'verifyOpenPeriodForTransaction').mockResolvedValue(periodSnapshot as any);
    vi.spyOn(InvoiceRepository, 'savePurchase').mockImplementation(async (...args: any[]) => {
      const savedDoc = {
        id: String(args[3]), invoiceNumber: String(args[9]),
        totalAmount: Number(args[2]), finalTotal: Number(args[2]),
        document_status: args[6], invoiceStatus: args[6],
        type: 'PURCHASE', invoiceType: 'PURCHASE_RETURN', isReturn: true,
        partnerId: args[0], tenantId: args[14], branchId: args[15]
      };
      await db.invoices.put(savedDoc as any);
      return savedDoc as any;
    });

    const engine = DistributedSyncEngine.getInstance();
    const enqueue = vi.spyOn(engine, 'enqueueWithinTransaction');
    const input = returnValidationInput();
    expect(input).not.toHaveProperty('originalPurchaseId');

    const result = await runReturnThroughWorkflow(input, ctx);
    expect(result.refId).toBeTruthy();
    expect(await db.invoices.get(result.refId)).toMatchObject({
      tenantId: ctx.tenantId, branchId: ctx.branchId,
      invoiceType: 'PURCHASE_RETURN', isReturn: true
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      'CREATE',
      expect.objectContaining({ id: result.refId, returnId: result.refId, tenantId: ctx.tenantId, branchId: ctx.branchId }),
      'PURCHASE_RETURN', ctx.idempotencyKey,
      { tenantId: ctx.tenantId, branchId: ctx.branchId }
    );
    const queueRow = await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    const outboxRow = await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).first();
    expect(queueRow).toMatchObject({ entityType: 'PURCHASE_RETURN', operationType: 'CREATE', payload: expect.objectContaining({ id: result.refId }) });
    expect(outboxRow).toMatchObject({ entityType: 'PURCHASE_RETURN', operation: 'CREATE', payload: expect.objectContaining({ id: result.refId }) });
    expect(queueRow.mutationId).toBe(outboxRow.mutationId);
    expect(queueRow.branchId).toBe(ctx.branchId);
    expect(outboxRow.branchId).toBe(ctx.branchId);
  });

  it('rolls back the PurchaseReturnWorkflow document and queue when Outbox persistence fails', async () => {
    const ctx = context('PURCHASE-RETURN-WRAPPER-OUTBOX-ROLLBACK');
    await prepareReturnValidationScope(ctx);
    const periodSnapshot = {
      tenantId: ctx.tenantId, periodId: 'PERIOD-PURCHASE-RETURN-OUTBOX',
      periodStartMs: Date.parse('2026-01-01T00:00:00.000Z'),
      periodEndMs: Date.parse('2026-12-31T23:59:59.999Z'),
      checkedDateStr: '2026-11-13T00:00:00.000Z', isLocked: false, verifiedAt: Date.now()
    };
    vi.spyOn(PeriodLockEngine, 'verifyOpenPeriodForTransaction').mockResolvedValue(periodSnapshot as any);
    vi.spyOn(InvoiceRepository, 'savePurchase').mockImplementation(async (...args: any[]) => {
      const savedDoc = {
        id: String(args[3]), invoiceNumber: String(args[9]),
        totalAmount: Number(args[2]), finalTotal: Number(args[2]),
        document_status: args[6], invoiceStatus: args[6],
        type: 'PURCHASE', invoiceType: 'PURCHASE_RETURN', isReturn: true,
        partnerId: args[0], tenantId: args[14], branchId: args[15]
      };
      await db.invoices.put(savedDoc as any);
      return savedDoc as any;
    });
    const outboxAdd = vi.spyOn(db.outbox, 'add').mockRejectedValueOnce(
      new Error('SIMULATED_OUTBOX_WRITE_FAILURE')
    );

    await expect(runReturnThroughWorkflow(returnValidationInput(), ctx))
      .rejects.toThrow('SIMULATED_OUTBOX_WRITE_FAILURE');

    expect(outboxAdd).toHaveBeenCalledTimes(1);
    expect(await db.invoices.count()).toBe(0);
    expect(await db.journalEntries.count()).toBe(0);
    expect(await (db as any).syncQueue.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
    expect(await (db as any).outbox.where('idempotencyKey').equals(ctx.idempotencyKey).count()).toBe(0);
  });

});
