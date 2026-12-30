import { BusinessWorkflow, SyncContract, WorkflowContext } from '@/core/workflow';
import { db, bindTransferLedgerCapability } from '@/core/db';
import { TransferStatus } from '@/types';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { unifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import type { VerifiedPeriodSnapshot } from '@/services/transactions/PeriodLockEngine';

export interface InventoryTransferInput {
  sourceBranchId: string;
  targetBranchId: string;
  sourceWarehouseId?: string;
  targetWarehouseId?: string;
  notes?: string;
  autoExecute?: boolean;
  items: Array<{
    productId: string;
    qty: number;
    batchId?: string;
    batchNumber?: string;
    expiryDate?: string;
  }>;
}

export interface InventoryTransferResult {
  transferId: string;
  success: boolean;
  status: TransferStatus;
}

export class InventoryTransferWorkflow implements BusinessWorkflow<InventoryTransferInput, InventoryTransferResult> {
  public id = 'inventory.transfer.create';
  public name = 'إنشاء طلب تحويل مخزني';
  public operationType = 'INVENTORY_TRANSFER';
  /** Documentation-only sync metadata; not consumed by the execution pipeline in V-30A. */
  public syncContract: SyncContract = {
    entityType: 'BRANCH_TRANSFER',
    operation: 'CREATE',
    buildPayload: (result) => result as Record<string, unknown>
  };
  public requiredPermissions = ['inventory.transfer.create'];
  public tables = [
    'branchTransfers', 'branchTransferItems', 'branchInventory', 'branches',
    'products', 'warehouseStock', 'inventoryTransactions', 'inventory_layers',
    'fifo_consumption_log', 'medicineBatches', 'stock_movements',
    'accountingPeriods', 'settings', 'systemSettings',
    'auditLogs', 'idempotencyKeys', 'projectionEvents'
  ];

  public async validateInput(input: InventoryTransferInput): Promise<void> {
    if (!input.sourceBranchId || !input.targetBranchId) {
      throw new Error('يجب تحديد فرع المصدر وفرع الوجهة');
    }
    if (input.sourceBranchId === input.targetBranchId) {
      throw new Error('لا يمكن تحويل المخزون لنفس الفرع');
    }
    if (!input.items || input.items.length === 0) {
      throw new Error('يجب اختيار صنف واحد على الأقل للتحويل');
    }
  }

  public async validateBusinessRules(input: InventoryTransferInput): Promise<void> {
    for (const item of input.items) {
      if (item.qty <= 0) {
        throw new Error(`الكمية المحولة للصنف [${item.productId}] يجب أن تكون أكبر من الصفر`);
      }
    }
  }

  public getPeriodCheckDates(
    input: InventoryTransferInput,
    ctx: WorkflowContext
  ): string[] {
    return input.autoExecute === true ? [ctx.startedAt] : [];
  }

  public async executeDomainSteps(
    input: InventoryTransferInput,
    ctx: WorkflowContext
  ): Promise<InventoryTransferResult> {
    const transferId = db.generateId('TRF');
    const now = ctx.startedAt || new Date().toISOString();
    const shouldAutoExecute = input.autoExecute === true;
    const initialStatus: TransferStatus = shouldAutoExecute ? 'RECEIVED' : 'DRAFT';
    const verifiedPeriods = (ctx.metadata?.verifiedAccountingPeriods || {}) as Record<
      string,
      VerifiedPeriodSnapshot | undefined
    >;

    const srcWarehouse = input.sourceWarehouseId ||
      (input.sourceBranchId.startsWith('WH-') ? input.sourceBranchId : `WH-${input.sourceBranchId}`);
    const tgtWarehouse = input.targetWarehouseId ||
      (input.targetBranchId.startsWith('WH-') ? input.targetBranchId : `WH-${input.targetBranchId}`);

    const transferRecord = {
      id: transferId,
      sourceBranchId: input.sourceBranchId,
      targetBranchId: input.targetBranchId,
      sourceWarehouseId: srcWarehouse,
      targetWarehouseId: tgtWarehouse,
      status: initialStatus,
      createdBy: ctx.userId,
      notes: input.notes || 'تحويل مخزني بين الفروع',
      createdAt: now,
      updatedAt: now
    };

    await db.branchTransfers.put(transferRecord);

    const transferItemPairs = input.items.map((item) => ({
      inputItem: item,
      transferItem: {
        id: db.generateId('TRFI'),
        transferId,
        productId: item.productId,
        qty: item.qty,
        receivedQty: shouldAutoExecute ? item.qty : 0,
        batchId: item.batchId ?? '',
        batchNumber: item.batchNumber ?? '',
        expiryDate: item.expiryDate ?? '',
        createdAt: now
      }
    }));
    const transferItems = transferItemPairs.map(({ transferItem }) => transferItem);

    await db.branchTransferItems.bulkAdd(transferItems);

    // Bind narrowly-scoped ledger creation rights to this exact active Dexie
    // transaction only after the transfer and its branch ownership are persisted.
    if (shouldAutoExecute) {
      await bindTransferLedgerCapability({
        transferId,
        tenantId: ctx.tenantId,
        sourceBranchId: input.sourceBranchId,
        targetBranchId: input.targetBranchId
      });
    }

    // If autoExecute is requested, execute atomic physical transfer immediately via Unified Engine
    if (shouldAutoExecute) {
      for (const { inputItem: item, transferItem } of transferItemPairs) {
        const tenantId = ctx.tenantId;
        const forbiddenTenants = ['TEN-DEV-001', 'tenant_default', 'default', 'default-tenant'];
        if (!tenantId || forbiddenTenants.includes(tenantId)) {
          throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: يتطلب تنفيذ التحويل المخزني وجود سياق مؤسسة موثوق.');
        }

        await unifiedInventoryMutationEngine.executeTransfer({
          transferId,
          fromWarehouseId: srcWarehouse,
          toWarehouseId: tgtWarehouse,
          productId: item.productId,
          quantity: item.qty,
          batchId: item.batchId,
          batchNumber: item.batchNumber,
          expiryDate: item.expiryDate,
          userId: ctx.userId || 'system',
          tenantId,
          branchId: input.sourceBranchId,
          targetBranchId: input.targetBranchId,
          transactionUuid: `${transferId}-${transferItem.id}`,
          notes: input.notes || `تحويل مخزني فوري من ${input.sourceBranchId} إلى ${input.targetBranchId}`,
          timestamp: now,
          periodVerification: verifiedPeriods[now]
        });
      }
    }

    await ProjectionEventBus.publish('STOCK_TRANSFER_CREATED', transferId, {
      source: input.sourceBranchId,
      target: input.targetBranchId,
      status: initialStatus,
      correlationId: ctx.correlationId
    });

    return {
      success: true,
      transferId,
      status: initialStatus
    };
  }
}

export const inventoryTransferWorkflow = new InventoryTransferWorkflow();
