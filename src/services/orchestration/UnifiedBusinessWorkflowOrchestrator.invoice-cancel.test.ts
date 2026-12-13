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
    permissions: [],
    isAuthenticated: false
  };
  const hasPermission = vi.fn(() => true);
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
    await tx.table('inventoryTransactions').add({
      id: `PR02B-REV-MOV-${command.originalDocumentId}`,
      source_doc_id: command.originalDocumentId,
      SourceDocumentID: command.originalDocumentId,
      SourceDocumentType: 'REVERSAL', TransactionType: 'REVERSAL',
      QuantityChange: 1, tenantId: command.tenantId, branchId: command.branchId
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

const deleteInvoice = UnifiedBusinessWorkflowOrchestrator.deleteInvoice.bind(UnifiedBusinessWorkflowOrchestrator) as (...args: any[]) => Promise<any>;

const tenantId = 'pr02b-tenant';
const branchId = 'pr02b-branch';
const userId = 'pr02b-user';
const cleanupTables = ['sales', 'purchases', 'invoices', 'customers', 'suppliers', 'journalEntries', 'inventoryTransactions', 'voucherInvoiceLinks'];

async function seed(type: 'SALE' | 'PURCHASE', id: string, cash = false) {
  const partnerId = `${id}-PARTNER`;
  const invoice = {
    id, type, tenantId, branchId, partnerId,
    customerId: type === 'SALE' ? partnerId : undefined,
    supplierId: type === 'PURCHASE' ? partnerId : undefined,
    invoiceNumber: `DOC-${id}`, date: '2026-12-01T00:00:00.000Z',
    totalAmount: 100, finalTotal: 100, paidAmount: 0,
    isCash: cash, paymentStatus: cash ? 'Cash' : 'Credit',
    status: 'POSTED', documentStatus: 'POSTED',
    InvoiceStatus: 'POSTED', invoiceStatus: 'POSTED',
    isDeleted: false, items: []
  };
  await db[type === 'SALE' ? 'sales' : 'purchases'].put(invoice as any);
  await db.invoices.put(invoice as any);
  if (type === 'SALE') await db.customers.put({ id: partnerId, tenantId, balance: cash ? 0 : 100 } as any);
  else await db.suppliers.put({ id: partnerId, tenantId, balance: 100 } as any);
  await db.journalEntries.put({ id: `PR02B-ORIGINAL-JE-${id}`, sourceId: id, sourceType: 'INVOICE', status: 'POSTED', tenantId, branchId } as any);
  await db.inventoryTransactions.put({ id: `PR02B-ORIGINAL-MOV-${id}`, source_doc_id: id, SourceDocumentID: id, SourceDocumentType: type, TransactionType: type === 'SALE' ? 'ISSUE' : 'RECEIPT', QuantityChange: type === 'SALE' ? -1 : 1, tenantId, branchId } as any);
  return partnerId;
}

describe('PR-02B local invoice cancellation atomicity', () => {
  beforeEach(async () => {
    await db.open();
    vi.clearAllMocks();
    TokenProvider.setSession(mocks.user as any, 'pr02b-access-token', 'pr02b-refresh-token');
    DistributedSyncEngine.getInstance(db);
  });
  afterEach(async () => {
    TokenProvider.setSession(mocks.user as any, 'pr02b-access-token', 'pr02b-refresh-token');
    for (const name of cleanupTables) {
      try {
        const table = db.table(name);
        const rows = await table.toArray();
        const ids = rows
          .filter((row: any) => String(row?.id || '').startsWith('PR02B-'))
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
          .filter((row: any) => String(row?.idempotencyKey || '').startsWith('INVOICE_CANCEL:pr02b-tenant:PR02B-'))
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
    expect(mocks.postLedger).toHaveBeenCalled();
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
    await seed('SALE', id);
    const runSafe = vi.spyOn(TransactionService, 'runSafe');
    await UnifiedBusinessWorkflowOrchestrator.unpostInvoice(id, 'SALE');
    expect(runSafe).toHaveBeenCalledTimes(1);
    expect((await db.sales.get(id))?.InvoiceStatus).toBe('DRAFT_EDIT');
    expect((await db.invoices.get(id))?.status).toBe('DRAFT_EDIT');
    expect((await db.invoices.get(id))?.documentStatus).toBe('DRAFT_EDIT');
    expect(await db.journalEntries.get(`PR02B-ORIGINAL-JE-${id}`)).toBeTruthy();
    expect(await db.inventoryTransactions.get(`PR02B-ORIGINAL-MOV-${id}`)).toBeTruthy();
    expect(mocks.publish).toHaveBeenCalledWith('INVOICE_UNPOSTED', id, { type: 'SALE' });
    runSafe.mockRestore();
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
