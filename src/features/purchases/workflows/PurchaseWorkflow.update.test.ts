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
