import 'fake-indexeddb/auto';
const { getCurrentSession } = vi.hoisted(() => ({
  getCurrentSession: vi.fn(() => ({
    isAuthenticated: true,
    token: 'purchase-update-test-token',
    tenantId: 'TENANT-PUR-UPD',
    branchId: 'BRANCH-PUR-UPD',
    user: { id: 'USER-PUR-UPD', tenantId: 'TENANT-PUR-UPD' }
  }))
}));

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession }
}));

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { FIFOEngine } from '@features/inventory/services/fifoEngine';
import { TransactionBoundary } from '@/core/integrity/transactionBoundary';
import { purchaseWorkflow } from './PurchaseWorkflow';

describe('Wave 2C client safety: FIFO removePurchaseLayer, pending syncStatus, and workflow lock guard', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses to delete consumed FIFO purchase layers in removePurchaseLayer', async () => {
    await (db as any).inventory_layers.put({
      id: 'LAYER-CONSUMED-1',
      reference_id: 'PUR-CONSUMED-1',
      purchase_id: 'PUR-CONSUMED-1',
      item_id: 'PROD-1',
      quantity_initial: 10,
      quantity_remaining: 7,
      unit_cost: 50,
      tenantId: 'TENANT-PUR-UPD',
      branchId: 'BRANCH-PUR-UPD'
    });

    await expect(FIFOEngine.removePurchaseLayer('PUR-CONSUMED-1')).rejects.toThrow('FIFO_LAYER_CONSUMED');
    const stillThere = await (db as any).inventory_layers.get('LAYER-CONSUMED-1');
    expect(stillThere).toBeTruthy();
    expect(stillThere.quantity_remaining).toBe(7);
  });

  it('refuses to delete purchase layers when fifo_consumption_log references them', async () => {
    await (db as any).inventory_layers.put({
      id: 'LAYER-LOGGED-1',
      reference_id: 'PUR-LOGGED-1',
      purchase_id: 'PUR-LOGGED-1',
      item_id: 'PROD-1',
      quantity_initial: 10,
      quantity_remaining: 10,
      unit_cost: 50,
      tenantId: 'TENANT-PUR-UPD',
      branchId: 'BRANCH-PUR-UPD'
    });
    await (db as any).fifo_consumption_log.put({
      id: 'LOG-1',
      layer_id: 'LAYER-LOGGED-1',
      sale_id: 'SALE-1',
      quantity_consumed: 2,
      tenantId: 'TENANT-PUR-UPD',
      branchId: 'BRANCH-PUR-UPD'
    });

    await expect(FIFOEngine.removePurchaseLayer('PUR-LOGGED-1')).rejects.toThrow('FIFO_LAYER_CONSUMED');
    expect(await (db as any).inventory_layers.get('LAYER-LOGGED-1')).toBeTruthy();
  });

  it('refuses to delete purchase layers when a linked posted purchase return exists', async () => {
    await (db as any).inventory_layers.put({
      id: 'LAYER-RET-1',
      reference_id: 'PUR-WITH-RET-1',
      purchase_id: 'PUR-WITH-RET-1',
      item_id: 'PROD-1',
      quantity_initial: 10,
      quantity_remaining: 10,
      unit_cost: 50,
      tenantId: 'TENANT-PUR-UPD',
      branchId: 'BRANCH-PUR-UPD'
    });
    await db.invoices.put({
      id: 'RET-LINKED-1',
      type: 'PURCHASE',
      isReturn: true,
      originalPurchaseId: 'PUR-WITH-RET-1',
      status: 'POSTED',
      tenantId: 'TENANT-PUR-UPD',
      branchId: 'BRANCH-PUR-UPD'
    } as any);

    await expect(FIFOEngine.removePurchaseLayer('PUR-WITH-RET-1')).rejects.toThrow('FIFO_LAYER_DEPENDENCY_CONFLICT');
    expect(await (db as any).inventory_layers.get('LAYER-RET-1')).toBeTruthy();
  });

  it('always persists local purchases as PENDING / isSynced: false even when navigator.onLine is true', async () => {
    const origNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true
    });

    try {
      const saved = await db.processPurchase(
        'مورد نقدي',
        [{ id: 'ITEM-1', product_id: 'PROD-1', name: 'دواء', qty: 2, price: 100, sum: 200 } as any],
        200,
        'PUR-PENDING-1',
        true,
        undefined,
        'POSTED',
        undefined,
        undefined,
        'PUR-1',
        undefined,
        false,
        '2026-12-28T00:00:00.000Z',
        undefined,
        'TENANT-PUR-UPD',
        'BRANCH-PUR-UPD'
      );

      expect(saved.isSynced).toBe(false);
      expect(saved.syncStatus).toBe('PENDING');
      const stored = await db.invoices.get('PUR-PENDING-1');
      expect((stored as any)?.isSynced).toBe(false);
      expect((stored as any)?.syncStatus).toBe('PENDING');
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        value: origNavigator,
        configurable: true
      });
    }
  });

  it('blocks editing a LOCKED or CANCELLED purchase invoice at the workflow level', async () => {
    await db.invoices.put({
      id: 'PUR-LOCKED-1',
      invoiceNumber: 'PUR-LOCKED-1',
      type: 'PURCHASE',
      document_status: 'LOCKED',
      status: 'POSTED',
      totalAmount: 100,
      partnerId: 'مورد نقدي',
      tenantId: 'TENANT-PUR-UPD',
      branchId: 'BRANCH-PUR-UPD'
    } as any);

    await expect(
      TransactionBoundary.executeAtomic(purchaseWorkflow.tables!, (tx) =>
        purchaseWorkflow.executeDomainSteps(
          {
            id: 'PUR-LOCKED-1',
            isEdit: true,
            supplierId: 'مورد نقدي',
            isCash: true,
            invoiceStatus: 'POSTED',
            date: '2026-12-28T00:00:00.000Z',
            items: [{ productId: 'PROD-1', quantity: 1, unitPrice: 100, isService: true } as any],
            total: 100
          },
          {
            workflowId: 'WF-LOCK',
            correlationId: 'CORR-LOCK',
            idempotencyKey: 'IDEM-LOCK',
            tenantId: 'TENANT-PUR-UPD',
            branchId: 'BRANCH-PUR-UPD',
            userId: 'USER-PUR-UPD',
            deviceId: 'DEV-LOCK',
            operationType: 'PURCHASE',
            startedAt: '2026-12-28T00:00:00.000Z'
          } as any,
          tx
        )
      )
    ).rejects.toThrow('PURCHASE_INVOICE_LOCKED');
  });

  it('refuses to delete purchase layers when a real BranchTransfer + BranchTransferItem references the batch', async () => {
    await (db as any).inventory_layers.put({
      id: 'LAYER-TR-1',
      reference_id: 'PUR-WITH-TR-1',
      purchase_id: 'PUR-WITH-TR-1',
      item_id: 'PROD-TR-1',
      batch_number: 'B-TR-LOCAL',
      quantity_initial: 10,
      quantity_remaining: 10,
      unit_cost: 50,
      tenantId: 'TENANT-PUR-UPD',
      branchId: 'BRANCH-PUR-UPD',
      created_at: '2026-12-28T00:00:00.000Z'
    });
    await (db as any).branchTransfers.put({
      id: 'TR-LOCAL-1',
      transferNumber: 'TR-LOCAL-1',
      sourceBranchId: 'BRANCH-PUR-UPD',
      targetBranchId: 'BRANCH-TARGET-2',
      status: 'IN_TRANSIT',
      createdAt: '2026-12-28T01:00:00.000Z'
    });
    await (db as any).branchTransferItems.put({
      id: 'BTI-LOCAL-1',
      transferId: 'TR-LOCAL-1',
      productId: 'PROD-TR-1',
      qty: 2,
      batchNumber: 'B-TR-LOCAL'
    });

    await expect(FIFOEngine.removePurchaseLayer('PUR-WITH-TR-1')).rejects.toThrow('FIFO_LAYER_DEPENDENCY_CONFLICT');
    expect(await (db as any).inventory_layers.get('LAYER-TR-1')).toBeTruthy();
  });
});


import { PurchaseRepository } from '@/database/repositories/PurchaseRepository';
import { useAuthStore } from '@/store/authStore';

describe('PurchaseRepository branch & tenant isolation', () => {
  const TENANT_A = 'TENANT-PUR-UPD';
  const BRANCH_A = 'BRANCH-PUR-UPD';
  const BRANCH_B = 'BRANCH-PUR-UPD-B';
  const TENANT_B = 'TENANT-PUR-UPD-B';
  const invoice = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, type: 'PURCHASE', partnerId: 'SUP-PUR-ISOLATION',
    date: '2026-12-01T00:00:00.000Z', totalAmount: 100, finalTotal: 100,
    paidAmount: 0, items: [], tenantId: TENANT_A, branchId: BRANCH_A, ...overrides
  });
  const setSession = (tenantId = TENANT_A, branchId: string | undefined = BRANCH_A) => {
    getCurrentSession.mockReturnValue({
      isAuthenticated: true, token: 'purchase-update-test-token', tenantId,
      ...(branchId ? { branchId } : {}),
      user: { id: 'USER-PUR-UPD', tenantId }
    } as any);
  };

  beforeEach(async () => {
    setSession();
    await db.delete();
    await db.open();
    await db.invoices.clear();
    await db.invoiceItems.clear();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.invoices.clear();
    await db.invoiceItems.clear();
  });

  it('keeps getAll and getById inside the active branch', async () => {
    await db.invoices.bulkPut([invoice('PUR-BRANCH-A'), invoice('PUR-BRANCH-B', { branchId: BRANCH_B })] as any);
    expect((await PurchaseRepository.getAll()).map(row => row.id)).toEqual(['PUR-BRANCH-A']);
    await expect(PurchaseRepository.getById('PUR-BRANCH-B')).rejects.toThrow(/CROSS_BRANCH_PURCHASE_FORBIDDEN/);
  });

  it('fails closed for invoices owned by another tenant', async () => {
    await db.invoices.put(invoice('PUR-TENANT-A') as any);
    setSession(TENANT_B, BRANCH_A);
    await db.invoices.put(invoice('PUR-TENANT-B', { tenantId: TENANT_B }) as any);
    setSession(TENANT_A, BRANCH_A);
    expect((await PurchaseRepository.getAll()).map(row => row.id)).toEqual(['PUR-TENANT-A']);
    expect(await PurchaseRepository.getById('PUR-TENANT-B')).toBeUndefined();
  });

  it('rejects spoofed or conflicting tenant and branch fields on save', async () => {
    await expect(PurchaseRepository.save(invoice('PUR-SPOOF-BRANCH', { branchId: BRANCH_B }) as any)).rejects.toThrow(/CROSS_BRANCH_PURCHASE_FORBIDDEN/);
    await expect(PurchaseRepository.save(invoice('PUR-SPOOF-TENANT', { tenantId: TENANT_B }) as any)).rejects.toThrow(/CROSS_TENANT_PURCHASE_FORBIDDEN/);
    await expect(PurchaseRepository.save(invoice('PUR-CONFLICT-BRANCH', { branch_id: BRANCH_B }) as any)).rejects.toThrow(/PURCHASE_SCOPE_BRANCH_ALIAS_CONFLICT/);
    await expect(PurchaseRepository.save(invoice('PUR-CONFLICT-TENANT', { tenant_id: TENANT_B }) as any)).rejects.toThrow(/PURCHASE_SCOPE_TENANT_ALIAS_CONFLICT/);
  });

  it('refuses cross-branch delete and leaves the foreign invoice unchanged', async () => {
    await db.invoices.put(invoice('PUR-DELETE-B', { branchId: BRANCH_B }) as any);
    await expect(PurchaseRepository.delete('PUR-DELETE-B')).rejects.toThrow(/CROSS_BRANCH_PURCHASE_FORBIDDEN/);
    const stored = await db.invoices.get('PUR-DELETE-B');
    expect(stored).toBeTruthy();
    expect(stored?.branchId).toBe(BRANCH_B);
  });

  it('isolates last purchase price and item history, including legacy scope aliases', async () => {
    await db.invoices.bulkPut([
      invoice('PUR-HISTORY-A-OLD', { date: '2026-11-01T00:00:00.000Z', items: [{ productId: 'PRODUCT-ISOLATION', price: 12 }] }),
      invoice('PUR-HISTORY-A-LEGACY', {
        date: '2026-12-10T00:00:00.000Z', tenantId: undefined, branchId: undefined,
        tenant_id: TENANT_A, branch_id: BRANCH_A,
        items: [{ product_id: 'PRODUCT-ISOLATION', price: 15 }]
      }),
      invoice('PUR-HISTORY-B', { date: '2026-12-20T00:00:00.000Z', branchId: BRANCH_B, items: [{ product_id: 'PRODUCT-ISOLATION', price: 999 }] })
    ] as any);
    await db.invoiceItems.put({ id: 'ITEM-HISTORY-A', parent_id: 'PUR-HISTORY-A-OLD', product_id: 'PRODUCT-ISOLATION', price: 10 } as any);
    await db.invoiceItems.put({ id: 'ITEM-HISTORY-B', parent_id: 'PUR-HISTORY-B', product_id: 'PRODUCT-ISOLATION', price: 999 } as any);
    expect(await PurchaseRepository.getLastPurchasePriceForItem('PRODUCT-ISOLATION')).toBe(15);
    const history = await PurchaseRepository.getItemPurchaseHistory('PRODUCT-ISOLATION', 10, TENANT_A);
    expect(history.map(row => row.id)).toEqual(['PUR-HISTORY-A-LEGACY', 'PUR-HISTORY-A-OLD']);
  });

  it('isolates unpaid invoices, direct payment updates, and FIFO settlement by branch', async () => {
    await db.invoices.bulkPut([
      invoice('PUR-UNPAID-A-OLD', { date: '2026-11-01T00:00:00.000Z' }),
      invoice('PUR-UNPAID-A-NEW', { date: '2026-12-01T00:00:00.000Z' }),
      invoice('PUR-UNPAID-B', { branchId: BRANCH_B })
    ] as any);
    expect((await PurchaseRepository.getUnpaidBySupplier('SUP-PUR-ISOLATION')).map(row => row.id))
      .toEqual(['PUR-UNPAID-A-OLD', 'PUR-UNPAID-A-NEW']);
    await expect(PurchaseRepository.updatePaidAmount('PUR-UNPAID-B', 10, TENANT_A)).rejects.toThrow(/CROSS_BRANCH_PURCHASE_FORBIDDEN/);
    await PurchaseRepository.settleSupplierFIFO('SUP-PUR-ISOLATION', 120);
    expect((await db.invoices.get('PUR-UNPAID-A-OLD'))?.paidAmount).toBe(100);
    expect((await db.invoices.get('PUR-UNPAID-A-NEW'))?.paidAmount).toBe(20);
    expect((await db.invoices.get('PUR-UNPAID-B'))?.paidAmount).toBe(0);
  });

  it('rolls back every FIFO payment when a later allocation fails', async () => {
    await db.invoices.bulkPut([
      invoice('PUR-ROLLBACK-A-OLD', { date: '2026-11-01T00:00:00.000Z' }),
      invoice('PUR-ROLLBACK-A-NEW', { date: '2026-12-01T00:00:00.000Z' })
    ] as any);
    const original = PurchaseRepository.updatePaidAmount;
    let calls = 0;
    vi.spyOn(PurchaseRepository, 'updatePaidAmount').mockImplementation(async (...args: any[]) => {
      calls += 1;
      await (original as any)(...args);
      if (calls === 2) throw new Error('SIMULATED_MID_FIFO_FAILURE');
    });
    await expect(PurchaseRepository.settleSupplierFIFO('SUP-PUR-ISOLATION', 150)).rejects.toThrow('SIMULATED_MID_FIFO_FAILURE');
    expect((await db.invoices.get('PUR-ROLLBACK-A-OLD'))?.paidAmount).toBe(0);
    expect((await db.invoices.get('PUR-ROLLBACK-A-NEW'))?.paidAmount).toBe(0);
  });

  it('rejects repository operations when tenant or branch session context is missing', async () => {
    useAuthStore.setState({ ...useAuthStore.getState(), user: null, tenantId: null, branchId: null, isAuthenticated: false, activeBranchIds: [], branchContextLoaded: false } as any);
    setSession('', undefined);
    await expect(PurchaseRepository.getAll()).rejects.toThrow(/TRUSTED_TENANT_CONTEXT_REQUIRED/);
    setSession(TENANT_A, '');
    useAuthStore.setState({ ...useAuthStore.getState(), user: null, tenantId: TENANT_A, branchId: null, isAuthenticated: false, activeBranchIds: [], branchContextLoaded: false } as any);
    await expect(PurchaseRepository.getNextInvoiceNumber()).rejects.toThrow(/TRUSTED_BRANCH_CONTEXT_REQUIRED/);
  });

  it('keeps internal invoice-number collision checks and local sequence tenant-wide', async () => {
    await db.invoices.bulkPut([
      invoice('PUR-NUMBER-A', { invoiceNumber: 'PUR-00001' }),
      invoice('PUR-NUMBER-BRANCH-B', { branchId: BRANCH_B, invoice_number: 'PUR-00002' })
    ] as any);
    expect(await PurchaseRepository.isInvoiceNumberDuplicate('PUR-00002')).toBe(true);
    expect(await PurchaseRepository.getNextInvoiceNumber()).toBe('PUR-00003');
  });
});
