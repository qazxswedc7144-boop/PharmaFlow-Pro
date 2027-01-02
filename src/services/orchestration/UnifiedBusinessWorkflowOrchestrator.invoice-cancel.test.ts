import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const user = { id: 'pr02b-user', Role: 'Admin', role: 'ADMIN', tenantId: 'pr02b-tenant', branchId: 'pr02b-branch' };
  const state: any = {
    user,
    token: null,
    refreshToken: null,
    tenantId: user.tenantId,
    branchId: user.branchId,
    roles: ['ADMIN'],
    permissions: [
      'sales.invoice.delete',
      'purchases.invoice.delete',
      'sales.invoice.update',
      'purchases.invoice.update'
    ],
    permissionsLoaded: true,
    isAuthenticated: false
  };
  const hasPermission = vi.fn((permission: string) =>
    state.permissionsLoaded === true && state.permissions.includes(permission)
  );
  state.hasPermission = hasPermission;
  state.login = vi.fn((nextUser: any, token: string, context?: any, refreshToken?: string) => {
    state.user = nextUser;
    state.token = token;
    state.refreshToken = refreshToken || null;
    state.tenantId = context?.tenantId || nextUser?.tenantId || nextUser?.tenant_id || null;
    state.branchId = context?.branchId || nextUser?.branchId || nextUser?.branch_id || null;
    state.roles = nextUser?.roles || [nextUser?.role || nextUser?.Role].filter(Boolean);
    state.permissions = nextUser?.permissions || [];
    state.isAuthenticated = true;
  });
  state.logout = vi.fn(() => {
    state.user = null;
    state.token = null;
    state.refreshToken = null;
    state.tenantId = null;
    state.branchId = null;
    state.isAuthenticated = false;
  });
  return {
  user,
  state,
  hasPermission,
  checkSystemState: vi.fn(async () => undefined),
  createBackup: vi.fn(async () => undefined),
  verifyOpenPeriod: vi.fn(async () => ({ verified: true })),
  postInvoice: vi.fn(async (invoice: any, _cost: any, tx: any) => {
    await tx.table('journalEntries').add({
      id: `PR02B-REV-JE-${invoice.id}`, sourceId: invoice.id,
      sourceType: 'INVOICE_REVERSAL', status: 'POSTED',
      tenantId: invoice.tenantId, branchId: invoice.branchId
    });
  }),
  executeReversal: vi.fn(async (command: any, tx: any) => {
    const movements = await tx.table('inventoryTransactions')
      .where('source_doc_id').equals(command.originalDocumentId).toArray();
    const original = movements.find((movement: any) => movement.TransactionType !== 'REVERSAL');
    await tx.table('inventoryTransactions').add({
      id: `PR02B-REV-MOV-${command.originalDocumentId}`,
      source_doc_id: command.originalDocumentId,
      SourceDocumentID: command.originalDocumentId,
      SourceDocumentType: 'REVERSAL',
      TransactionType: 'REVERSAL',
      QuantityChange: -Number(original?.QuantityChange || 0),
      reversedMovementId: original?.id,
      tenantId: command.tenantId,
      branchId: command.branchId
    });
    return [];
  }),
  record: vi.fn(async () => undefined),
  postLedger: vi.fn(async () => undefined),
  audit: vi.fn(async () => undefined),
  publish: vi.fn(async () => undefined),
  fault: vi.fn()
  };
});

vi.mock('@/services/backupService', () => ({ BackupService: { createBackup: mocks.createBackup } }));
vi.mock('@/services/security/GlobalGuard', () => ({ GlobalGuard: { checkSystemState: mocks.checkSystemState } }));
vi.mock('@/services/transactions/PeriodLockEngine', () => ({ PeriodLockEngine: { verifyOpenPeriodForTransaction: mocks.verifyOpenPeriod } }));
vi.mock('@features/accounting/services/AccountingEngine', () => ({ AccountingEngine: { postInvoice: mocks.postInvoice } }));
vi.mock('@/database/repositories/FinancialTransactionRepository', () => ({ FinancialTransactionRepository: { record: mocks.record } }));
vi.mock('@/database/repositories/SupplierRepository', () => ({ SupplierRepository: { postToLedger: mocks.postLedger } }));
vi.mock('@/services/system/AuditService', () => ({ AuditService: { log: mocks.audit } }));
vi.mock('@/services/system/ProjectionEventBus', () => ({ ProjectionEventBus: { publish: mocks.publish } }));
vi.mock('@/services/integrity/FaultService', () => ({ FaultService: { log: mocks.fault } }));
vi.mock('@features/inventory/services/UnifiedInventoryMutationEngine', () => ({ unifiedInventoryMutationEngine: { executeReversal: mocks.executeReversal } }));
vi.mock('@features/auth/services/authService', () => ({ authService: { getCurrentUser: () => mocks.user } }));
vi.mock('@/store/authStore', () => ({
  useAuthStore: { getState: () => mocks.state }
}));
vi.mock('@features/sync/device.manager', () => ({ DeviceManager: { getDeviceIdentity: () => ({ deviceId: 'pr02b-device' }) } }));

import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { TransactionService } from '@/services/transactions/TransactionService';
import { DistributedSyncEngine } from '@features/sync/sync.engine';
import { isInvoiceCancelled } from '@features/reports/utils/invoiceStatus';
import { UnifiedBusinessWorkflowOrchestrator } from './UnifiedBusinessWorkflowOrchestrator';
import { SubscriptionEntitlementService } from '@/services/saas/subscriptionEntitlementService';

const deleteInvoice = UnifiedBusinessWorkflowOrchestrator.deleteInvoice.bind(UnifiedBusinessWorkflowOrchestrator) as (...args: any[]) => Promise<any>;

const tenantId = 'pr02b-tenant';
const branchId = 'pr02b-branch';
const userId = 'pr02b-user';
const cleanupTables = ['sales', 'purchases', 'invoices', 'customers', 'suppliers', 'journalEntries', 'inventoryTransactions', 'voucherInvoiceLinks', 'cashFlow'];

async function seed(type: 'SALE' | 'PURCHASE', id: string, cash = false, isReturn = false) {
  const partnerId = `${id}-PARTNER`;
  const documentType = type === 'PURCHASE' && isReturn ? 'RETURN_PURCHASE' : type;
  const invoice = {
    id, type: documentType, isReturn, tenantId, branchId, partnerId,
    customerId: type === 'SALE' ? partnerId : undefined,
    supplierId: type === 'PURCHASE' ? partnerId : undefined,
    invoiceNumber: `DOC-${id}`, date: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    totalAmount: 100, finalTotal: 100, paidAmount: 0,
    isCash: cash, paymentStatus: cash ? 'Cash' : 'Credit',
    status: 'POSTED', documentStatus: 'POSTED',
    InvoiceStatus: 'POSTED', invoiceStatus: 'POSTED',
    isDeleted: false, items: []
  };
  await db[type === 'SALE' ? 'sales' : 'purchases'].put(invoice as any);
  await db.invoices.put(invoice as any);
  const openingBalance = cash || isReturn ? 0 : 100;
  if (type === 'SALE') await db.customers.put({ id: partnerId, tenantId, balance: openingBalance } as any);
  else await db.suppliers.put({ id: partnerId, tenantId, balance: openingBalance } as any);
  await db.journalEntries.put({ id: `PR02B-ORIGINAL-JE-${id}`, sourceId: id, sourceType: 'INVOICE', status: 'POSTED', tenantId, branchId } as any);
  const originalQuantityChange = type === 'SALE' ? (isReturn ? 1 : -1) : (isReturn ? -1 : 1);
  const sourceDocumentType = type === 'SALE'
    ? (isReturn ? 'SALE_RETURN' : 'SALE')
    : (isReturn ? 'PURCHASE_RETURN' : 'PURCHASE');
  await db.inventoryTransactions.put({
    id: `PR02B-ORIGINAL-MOV-${id}`,
    source_doc_id: id,
    SourceDocumentID: id,
    SourceDocumentType: sourceDocumentType,
    TransactionType: isReturn ? 'RETURN' : (type === 'SALE' ? 'ISSUE' : 'RECEIPT'),
    QuantityChange: originalQuantityChange,
    tenantId,
    branchId
  } as any);
  return partnerId;
}

describe('PR-03 invoice cancellation and unposting reversals', () => {
  beforeEach(async () => {
    await db.open();
    vi.clearAllMocks();
    TokenProvider.setSession(mocks.user as any, 'pr02b-access-token', 'pr02b-refresh-token');
    // setSession invokes the mocked auth-store login, which intentionally clears
    // permissions when the user payload does not contain a permission snapshot.
    // Restore the explicit test permission fixture after establishing the session.
    mocks.state.permissionsLoaded = true;
    mocks.state.permissions = [
      'sales.invoice.delete',
      'purchases.invoice.delete',
      'sales.invoice.update',
      'purchases.invoice.update'
    ];
    DistributedSyncEngine.getInstance(db);
  });
  afterEach(async () => {
    TokenProvider.setSession(mocks.user as any, 'pr02b-access-token', 'pr02b-refresh-token');
    for (const name of cleanupTables) {
      try {
        const table = db.table(name);
        const rows = await table.toArray();
        const ids = rows
          .filter((row: any) => {
            const id = String(row?.id || '');
            const referenceId = String(row?.referenceId || row?.invoiceId || '');
            return id.startsWith('PR02B-') ||
              (name === 'cashFlow' && (id.includes('PR02B-') || referenceId.startsWith('PR02B-')));
          })
          .map((row: any) => row.id);
        if (ids.length) await table.bulkDelete(ids);
      } catch {
        // Optional local tables may not exist in every test schema version.
      }
    }
    for (const name of ['syncQueue', 'outbox']) {
      try {
        const table = db.table(name);
        const rows = await table.toArray();
        const ids = rows
          .filter((row: any) => String(row?.idempotencyKey || '').startsWith('INVOICE_CANCEL:pr02b-tenant:PR02B-') || String(row?.idempotencyKey || '').startsWith('PURCHASE:UNPOST:PR02B-'))
          .map((row: any) => row.id);
        if (ids.length) await table.bulkDelete(ids);
      } catch {
        // Optional sync tables are cleaned when present.
      }
    }
    TokenProvider.clearSession();
    vi.restoreAllMocks();
  });

  it('voids both projections, preserves original records, and writes one trusted CANCEL outbox event', async () => {
    const id = 'PR02B-SALE-CREDIT';
    const partnerId = await seed('SALE', id);
    const runSafe = vi.spyOn(TransactionService, 'runSafe');
    await deleteInvoice(id, 'SALE', 'user requested cancellation');
    expect(runSafe).toHaveBeenCalledTimes(1);
    const legacy = await db.sales.get(id);
    const canonical = await db.invoices.get(id);
    expect(isInvoiceCancelled(legacy)).toBe(true);
    expect(isInvoiceCancelled(canonical)).toBe(true);
    expect(legacy).toMatchObject({ InvoiceStatus: 'VOID', status: 'CANCELLED', isDeleted: true });
    expect(canonical).toMatchObject({ status: 'CANCELLED', documentStatus: 'VOID', InvoiceStatus: 'VOID', invoiceStatus: 'VOID', isDeleted: true });
    expect((await db.customers.get(partnerId))?.balance).toBe(0);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: id, Direction: 'Credit', Amount: 100 }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId, debit: 0, credit: 100 }),
      expect.anything()
    );
    expect(await db.journalEntries.get(`PR02B-ORIGINAL-JE-${id}`)).toBeTruthy();
    expect(await db.journalEntries.get(`PR02B-REV-JE-${id}`)).toBeTruthy();
    expect(await db.inventoryTransactions.get(`PR02B-ORIGINAL-MOV-${id}`)).toBeTruthy();
    expect(await db.inventoryTransactions.get(`PR02B-REV-MOV-${id}`)).toBeTruthy();
    const cancelKey = `INVOICE_CANCEL:${tenantId}:${id}`;
    const queue = (await db.syncQueue.toArray()).filter(row => row.idempotencyKey === cancelKey);
    const outbox = (await db.outbox.toArray()).filter(row => row.idempotencyKey === cancelKey);
    expect(queue).toHaveLength(1);
    expect(outbox).toHaveLength(1);
    expect(queue[0]).toMatchObject({ entityType: 'INVOICE', operationType: 'CANCEL', tenantId, branchId, userId, idempotencyKey: cancelKey });
    expect(queue[0].payload).toMatchObject({ id, invoiceId: id, tenantId, branchId, type: 'SALE', reason: 'user requested cancellation' });
    expect(outbox[0]).toMatchObject({ entityType: 'INVOICE', operation: 'CANCEL', tenantId, branchId, userId, idempotencyKey: cancelKey });
    await deleteInvoice(id, 'SALE', 'repeat');
    expect((await db.syncQueue.toArray()).filter(row => row.idempotencyKey === cancelKey)).toHaveLength(1);
    expect((await db.outbox.toArray()).filter(row => row.idempotencyKey === cancelKey)).toHaveLength(1);
    expect(mocks.publish).toHaveBeenCalledWith('INVOICE_DELETED', id, { type: 'SALE' });
  });

  it('does not change a registered customer balance for a cash sale', async () => {
    const id = 'PR02B-SALE-CASH';
    const partnerId = await seed('SALE', id, true);
    await deleteInvoice(id, 'SALE');
    expect((await db.customers.get(partnerId))?.balance).toBe(0);
    expect(mocks.postLedger).not.toHaveBeenCalled();
  });

  it('reverses a supplier balance for a credit purchase', async () => {
    const id = 'PR02B-PURCHASE-CREDIT';
    const partnerId = await seed('PURCHASE', id);
    await deleteInvoice(id, 'PURCHASE');
    expect((await db.suppliers.get(partnerId))?.balance).toBe(0);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: id, Direction: 'Debit', Amount: 100 }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId, debit: 100, credit: 0 }),
      expect.anything()
    );
    const purchaseKey = `INVOICE_CANCEL:${tenantId}:${id}`;
    const purchaseQueue = (await db.syncQueue.toArray()).filter(row => row.idempotencyKey === purchaseKey);
    expect(purchaseQueue).toHaveLength(1);
    expect(purchaseQueue[0]).toMatchObject({ entityType: 'PURCHASE', operationType: 'CANCEL', tenantId, branchId, userId });
  });

  it('rejects an active voucher allocation without partial mutation', async () => {
    const id = 'PR02B-ALLOCATED-SALE';
    await seed('SALE', id);
    await db.voucherInvoiceLinks.put({ id: 'PR02B-ACTIVE-LINK', voucherId: 'PR02B-ACTIVE-VOUCHER', invoiceId: id, Paid_Amount: 25, tenantId, branchId } as any);
    await expect(deleteInvoice(id, 'SALE')).rejects.toThrow('INVOICE_HAS_ACTIVE_PAYMENT_ALLOCATIONS');
    expect((await db.sales.get(id))?.InvoiceStatus).toBe('POSTED');
    expect((await db.invoices.get(id))?.status).toBe('POSTED');
    expect((await db.customers.get(`${id}-PARTNER`))?.balance).toBe(100);
    const cancelKey = `INVOICE_CANCEL:${tenantId}:${id}`;
    expect((await db.syncQueue.toArray()).filter(row => row.idempotencyKey === cancelKey)).toHaveLength(0);
    expect((await db.outbox.toArray()).filter(row => row.idempotencyKey === cancelKey)).toHaveLength(0);
  });

  it('rejects a posted local sales return linked through FIFO provenance', async () => {
    const id = 'PR02B-RETURNED-SALE';
    await seed('SALE', id);
    await db.inventoryTransactions.put({
      id: 'PR02B-RETURN-MOVEMENT', originalReferenceId: id, originalLayerId: 'LAYER-1',
      SourceDocumentID: 'RETURN-INVOICE', SourceDocumentType: 'SALE_RETURN', tenantId, branchId
    } as any);
    await expect(deleteInvoice(id, 'SALE')).rejects.toThrow('INVOICE_HAS_LINKED_RETURNS');
    expect((await db.sales.get(id))?.InvoiceStatus).toBe('POSTED');
    expect((await db.customers.get(`${id}-PARTNER`))?.balance).toBe(100);
    expect((await db.syncQueue.toArray()).filter(row => row.idempotencyKey === `INVOICE_CANCEL:${tenantId}:${id}`)).toHaveLength(0);
  });

  it('rolls back every reversal write if sync enqueue fails inside the transaction', async () => {
    const id = 'PR02B-ROLLBACK-SALE';
    const partnerId = await seed('SALE', id);
    const engine = DistributedSyncEngine.getInstance(db);
    vi.spyOn(engine, 'enqueueWithinTransaction').mockImplementationOnce(async () => {
      expect((Dexie as any).currentTransaction).toBeTruthy();
      throw new Error('SYNC_WRITE_FAILED');
    });
    await expect(deleteInvoice(id, 'SALE')).rejects.toThrow('SYNC_WRITE_FAILED');
    expect((await db.sales.get(id))?.InvoiceStatus).toBe('POSTED');
    expect((await db.invoices.get(id))?.status).toBe('POSTED');
    expect((await db.customers.get(partnerId))?.balance).toBe(100);
    expect(await db.journalEntries.get(`PR02B-REV-JE-${id}`)).toBeUndefined();
    expect(await db.inventoryTransactions.get(`PR02B-REV-MOV-${id}`)).toBeUndefined();
    const cancelKey = `INVOICE_CANCEL:${tenantId}:${id}`;
    expect((await db.syncQueue.toArray()).filter(row => row.idempotencyKey === cancelKey)).toHaveLength(0);
    expect((await db.outbox.toArray()).filter(row => row.idempotencyKey === cancelKey)).toHaveLength(0);
  });

  it('unposts both projections in one transaction and preserves the original journal and stock movement', async () => {
    const id = 'PR02B-UNPOST-SALE';
    const partnerId = await seed('SALE', id);
    const runSafe = vi.spyOn(TransactionService, 'runSafe');
    await UnifiedBusinessWorkflowOrchestrator.unpostInvoice(id, 'SALE');
    expect(runSafe).toHaveBeenCalledTimes(1);
    expect((await db.sales.get(id))?.InvoiceStatus).toBe('DRAFT_EDIT');
    expect((await db.invoices.get(id))?.status).toBe('DRAFT_EDIT');
    expect((await db.invoices.get(id))?.documentStatus).toBe('DRAFT_EDIT');
    expect((await db.customers.get(partnerId))?.balance).toBe(0);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: id, Direction: 'Credit' }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId, debit: 0, credit: 100 }),
      expect.anything()
    );
    expect(await db.journalEntries.get(`PR02B-ORIGINAL-JE-${id}`)).toBeTruthy();
    expect(await db.inventoryTransactions.get(`PR02B-ORIGINAL-MOV-${id}`)).toBeTruthy();
    expect(mocks.publish).toHaveBeenCalledWith('INVOICE_UNPOSTED', id, { type: 'SALE' });
    runSafe.mockRestore();
  });


  it('reverses a credit sales return with the original opposite balance and ledger signs', async () => {
    const id = 'PR02B-SALES-RETURN-CREDIT';
    const partnerId = await seed('SALE', id, false, true);
    await deleteInvoice(id, 'SALE');

    expect((await db.customers.get(partnerId))?.balance).toBe(100);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: id, Direction: 'Debit', Amount: 100 }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId, debit: 100, credit: 0 }),
      expect.anything()
    );
    expect((await db.inventoryTransactions.get(`PR02B-REV-MOV-${id}`))?.QuantityChange).toBe(-1);
    expect(mocks.executeReversal).toHaveBeenCalledWith(
      expect.objectContaining({ originalDocumentId: id, originalDocumentType: 'SALE' }),
      expect.anything()
    );
  });

  it('reverses a credit RETURN_PURCHASE with the original opposite balance and ledger signs', async () => {
    const id = 'PR02B-PURCHASE-RETURN-CREDIT';
    const partnerId = await seed('PURCHASE', id, false, true);
    expect(((await InvoiceRepository.getPurchaseById(id)) as unknown as { type?: string } | undefined)?.type).toBe('RETURN_PURCHASE');

    await deleteInvoice(id, 'PURCHASE');

    expect((await db.suppliers.get(partnerId))?.balance).toBe(100);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: id, Direction: 'Credit', Amount: 100 }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId, debit: 0, credit: 100 }),
      expect.anything()
    );
    expect((await db.inventoryTransactions.get(`PR02B-REV-MOV-${id}`))?.QuantityChange).toBe(1);
    expect(mocks.executeReversal).toHaveBeenCalledWith(
      expect.objectContaining({ originalDocumentId: id, originalDocumentType: 'PURCHASE' }),
      expect.anything()
    );

    await deleteInvoice(id, 'PURCHASE', 'repeat');
    expect(mocks.record).toHaveBeenCalledTimes(1);
    expect(mocks.postLedger).toHaveBeenCalledTimes(1);
  });


  it('unposts a normal credit purchase with the opposite supplier balance and ledger signs', async () => {
    const id = 'PR02B-UNPOST-PURCHASE';
    const partnerId = await seed('PURCHASE', id);
    await UnifiedBusinessWorkflowOrchestrator.unpostInvoice(id, 'PURCHASE');

    expect((await db.suppliers.get(partnerId))?.balance).toBe(0);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: id, Direction: 'Debit' }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId, debit: 100, credit: 0 }),
      expect.anything()
    );
    expect(mocks.hasPermission).toHaveBeenCalledWith('purchases.invoice.update');
    const unpostKey = `PURCHASE:UNPOST:${id}:2026-12-01T00:00:00.000Z`;
    const queued = await db.syncQueue.where('idempotencyKey').equals(unpostKey).first();
    const outbox = await db.outbox.where('idempotencyKey').equals(unpostKey).first();
    expect(queued).toMatchObject({ entityType: 'PURCHASE', operationType: 'UNPOST', tenantId, branchId });
    expect(queued?.payload).toMatchObject({ status: 'DRAFT', documentStatus: 'ACTIVE', clientStatus: 'DRAFT_EDIT' });
    expect(outbox).toMatchObject({ entityType: 'PURCHASE', operation: 'UNPOST', tenantId, branchId });
  });

  it('unposts a credit sales return and a credit purchase return using type-specific update permissions', async () => {
    const saleId = 'PR02B-UNPOST-SALES-RETURN';
    const customerId = await seed('SALE', saleId, false, true);
    await UnifiedBusinessWorkflowOrchestrator.unpostInvoice(saleId, 'SALE');
    expect(mocks.hasPermission).toHaveBeenCalledWith('sales.invoice.update');
    expect((await db.customers.get(customerId))?.balance).toBe(100);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: saleId, Direction: 'Debit' }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId: customerId, debit: 100, credit: 0 }),
      expect.anything()
    );

    const purchaseId = 'PR02B-UNPOST-PURCHASE-RETURN';
    const supplierId = await seed('PURCHASE', purchaseId, false, true);
    await UnifiedBusinessWorkflowOrchestrator.unpostInvoice(purchaseId, 'PURCHASE');
    expect((await db.suppliers.get(supplierId))?.balance).toBe(100);
    expect((await db.purchases.get(purchaseId))?.InvoiceStatus).toBe('DRAFT_EDIT');
    expect((await db.invoices.get(purchaseId))?.documentStatus).toBe('DRAFT_EDIT');
    expect((await db.syncQueue.toArray()).some(row => row.idempotencyKey.startsWith(`PURCHASE:UNPOST:${purchaseId}:`))).toBe(false);
    expect((await db.purchases.get(purchaseId))?.InvoiceStatus).toBe('DRAFT_EDIT');
    expect((await db.invoices.get(purchaseId))?.documentStatus).toBe('DRAFT_EDIT');
    expect((await db.syncQueue.toArray()).some(row => row.idempotencyKey.startsWith(`PURCHASE:UNPOST:${purchaseId}:`))).toBe(false);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: purchaseId, Direction: 'Credit' }),
      expect.anything()
    );
    expect(mocks.postLedger).toHaveBeenCalledWith(
      expect.objectContaining({ partnerId: supplierId, debit: 0, credit: 100 }),
      expect.anything()
    );
  });

  it('reverses cash sales and purchase returns without mutating partner balances', async () => {
    const saleId = 'PR02B-CASH-SALES-RETURN';
    const customerId = await seed('SALE', saleId, true, true);
    await db.cashFlow.put({
      id: `CF-SALE-${saleId}`,
      transaction_id: `CF-SALE-${saleId}`,
      referenceId: saleId,
      invoiceId: saleId,
      date: '2026-12-01T00:00:00.000Z',
      type: 'خرج',
      amount: 100,
      tenantId,
      branchId,
      userId
    } as any);
    await deleteInvoice(saleId, 'SALE');
    expect((await db.customers.get(customerId))?.balance).toBe(0);
    expect(await db.cashFlow.get(`CF-SALE-UNPOST-${saleId}`)).toMatchObject({ type: 'دخل', amount: 100 });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: saleId, Direction: 'Debit' }),
      expect.anything()
    );
    expect(mocks.postLedger).not.toHaveBeenCalled();

    const purchaseId = 'PR02B-CASH-PURCHASE-RETURN';
    const supplierId = await seed('PURCHASE', purchaseId, true, true);
    await deleteInvoice(purchaseId, 'PURCHASE');
    expect((await db.suppliers.get(supplierId))?.balance).toBe(0);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ Reference_ID: purchaseId, Direction: 'Credit' }),
      expect.anything()
    );
    expect(mocks.postLedger).not.toHaveBeenCalled();
  });

  it('rejects unposting when the type-specific update permission is absent or not loaded', async () => {
    const saleId = 'PR02B-UNPOST-RBAC-SALE';
    await seed('SALE', saleId);
    mocks.state.permissionsLoaded = false;
    await expect(UnifiedBusinessWorkflowOrchestrator.unpostInvoice(saleId, 'SALE'))
      .rejects.toThrow('PERMISSION_DENIED: sales.invoice.update');
    expect((await db.sales.get(saleId))?.InvoiceStatus).toBe('POSTED');

    mocks.state.permissionsLoaded = true;
    mocks.state.permissions = ['purchases.invoice.update'];
    await expect(UnifiedBusinessWorkflowOrchestrator.unpostInvoice(saleId, 'SALE'))
      .rejects.toThrow('PERMISSION_DENIED: sales.invoice.update');
    expect((await db.sales.get(saleId))?.InvoiceStatus).toBe('POSTED');
  });

  it('accepts RETURN_PURCHASE in unified lookup and rejects a wrong document family', async () => {
    const returnId = 'PR02B-UNIFIED-RETURN-PURCHASE';
    await db.invoices.put({
      id: returnId, type: 'RETURN_PURCHASE', isReturn: true, tenantId, branchId,
      status: 'POSTED', documentStatus: 'POSTED'
    } as any);
    expect(((await InvoiceRepository.getPurchaseById(returnId)) as unknown as { type?: string } | undefined)?.type).toBe('RETURN_PURCHASE');

    const wrongId = 'PR02B-UNIFIED-WRONG-SALE';
    await db.invoices.put({ id: wrongId, type: 'SALE', tenantId, branchId } as any);
    expect(await InvoiceRepository.getPurchaseById(wrongId)).toBeUndefined();
  });

  it('fails closed when an invoice belongs to another tenant and branch', async () => {
    const id = 'PR02B-FOREIGN-SALE';
    TokenProvider.setSession({ id: userId, Role: 'Admin', tenantId: 'foreign-tenant', branchId: 'foreign-branch' } as any, 'foreign-token', 'foreign-refresh');
    await db.sales.put({ id, tenantId: 'foreign-tenant', branchId: 'foreign-branch' } as any);
    TokenProvider.setSession(mocks.user as any, 'pr02b-access-token', 'pr02b-refresh-token');
    await expect(InvoiceRepository.getSaleById(id)).rejects.toThrow('FAIL_CLOSED');
    await expect(deleteInvoice(id, 'SALE')).rejects.toThrow('FAIL_CLOSED');
  });
});


describe('TRIAL 200-operation guard at local workflow entry points', () => {
  it.each([
    ['sale', () => UnifiedBusinessWorkflowOrchestrator.processSale({} as any)],
    ['purchase', () => UnifiedBusinessWorkflowOrchestrator.processPurchase({} as any)],
    ['supplier payment', () => UnifiedBusinessWorkflowOrchestrator.processSupplierPayment({ amount: 1, partnerId: 'supplier-a' } as any)],
    ['customer receipt', () => UnifiedBusinessWorkflowOrchestrator.processCustomerReceipt({ amount: 1, partnerId: 'customer-a' } as any)],
  ])('blocks %s before entering its Dexie workflow when the entitlement is exhausted', async (_name, invoke) => {
    const guard = vi.spyOn(SubscriptionEntitlementService, 'getAuthoritativeEntitlement')
      .mockResolvedValueOnce({
        tenantId,
        subscriptionStatus: 'TRIAL',
        plan: 'TRIAL',
        planName: 'Trial',
        trialLimit: 200,
        currentUsage: 200,
        remaining: 0,
        startsAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2100-01-01T00:00:00.000Z',
        isTrial: true,
        isWarning: false,
        isBlocked: true,
        blockReason: 'TRIAL_LIMIT_REACHED',
        enforcementReason: 'TRIAL_LIMIT_REACHED',
        allowedBranches: 1,
        allowedUsers: 1,
        sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER',
        serverVerified: true,
        transactionLimit: 200
      } as any);
    await expect(invoke()).rejects.toThrow('TRIAL_LIMIT_REACHED');
    expect(guard).toHaveBeenCalledTimes(1);
  });
});
