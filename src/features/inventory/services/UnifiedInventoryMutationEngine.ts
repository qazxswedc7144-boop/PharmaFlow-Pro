// src/features/inventory/services/UnifiedInventoryMutationEngine.ts
/**
 * PharmaFlow PRO ERP — Sovereign Enterprise Edition
 * Phase 5 — Step 1: Foundational Unified Inventory Mutation Engine
 * 
 * ARCHITECTURAL INVARIANTS:
 * 1. db.inventoryTransactions is the ONLY Canonical Inventory Ledger.
 * 2. UnifiedInventoryMutationEngine is the ONLY authorized Single Writer for inventory mutations.
 * 3. products.stock is the canonical product quantity projection.
 * 4. products.StockQuantity is a temporary legacy compatibility projection and MUST always equal products.stock.
 * 5. products.quantity and products.stock_qty MUST NOT be used.
 * 6. warehouseStock.quantity is a materialized warehouse balance projection.
 * 7. inventory_layers + fifo_consumption_log are the FIFO valuation / COGS subsystem.
 * 8. medicineBatches is the pharmacy batch / expiry / traceability subsystem.
 * 9. stock_movements is ONLY a temporary Legacy Compatibility Layer.
 * 10. Physical deletion of inventory movements is strictly forbidden.
 * 11. Reversal must always be represented by compensating movements.
 * 12. Negative stock policy is controlled exclusively by inventory.allowNegativeStock.
 * 13. Silent clamping of stock to zero is strictly forbidden.
 * 14. All inventory mutations must be atomic via db.safeTransaction.
 */

import Dexie from 'dexie';
import { db } from '@/core/db';
import { configurationService } from '@/services/config/configurationService';
import { PeriodLockEngine, type VerifiedPeriodSnapshot } from '@/services/transactions/PeriodLockEngine';
import { FIFOEngine } from './fifoEngine';
import {
  IssueSaleStockCommand,
  ReceivePurchaseStockCommand,
  ProcessSalesReturnStockCommand,
  ProcessPurchaseReturnStockCommand,
  ExecuteInventoryAdjustmentCommand,
  TransferWarehouseStockCommand,
  ReverseDocumentStockCommand,
  ExecuteApprovedCorrectionCommand,
  GenericMutationCommand,
  InventoryMutationResult
} from '../types/inventoryCommand.types';
import {
  InsufficientStockError,
  ProductNotFoundError,
  ProductInactiveError,
  InvalidWarehouseError,
  PeriodLockedInventoryError
} from '../errors/inventoryDomainErrors';

export interface InternalItemMutationParams {
  productId: string;
  warehouseId: string;
  delta: number; // positive = IN, negative = OUT
  docType: 'SALE' | 'PURCHASE' | 'SALE_RETURN' | 'PURCHASE_RETURN' | 'ADJUSTMENT' | 'TRANSFER' | 'INITIAL' | 'CORRECTION' | 'REVERSAL' | string;
  docId: string;
  movementType: 'SALE' | 'PURCHASE' | 'RETURN' | 'ADJUSTMENT' | 'TRANSFER_IN' | 'TRANSFER_OUT' | 'DAMAGE' | 'CORRECTION' | 'REVERSAL' | string;
  unitCost?: number;
  unitPrice?: number;
  batchId?: string;
  batchNumber?: string;
  expiryDate?: string;
  userId: string;
  tenantId: string;
  branchId?: string;
  idempotencyKey: string;
  notes?: string;
  timestamp: string;
  reversedMovementId?: string;
  /** Original sale and FIFO layer provenance for partial sales returns. */
  originalReferenceId?: string;
  originalLayerId?: string;
  periodVerification?: VerifiedPeriodSnapshot;
}

export class UnifiedInventoryMutationEngine {
  private static instance: UnifiedInventoryMutationEngine;

  private constructor() {}

  public static getInstance(): UnifiedInventoryMutationEngine {
    if (!UnifiedInventoryMutationEngine.instance) {
      UnifiedInventoryMutationEngine.instance = new UnifiedInventoryMutationEngine();
    }
    return UnifiedInventoryMutationEngine.instance;
  }

  // =========================================================================
  // PUBLIC COMMAND APIS
  // =========================================================================

  /**
   * 1. Issue Sale Stock (Deduction for sales)
   */
  public async executeIssueSale(command: IssueSaleStockCommand, tx: any): Promise<InventoryMutationResult[]> {
    if (!tx || typeof tx.table !== 'function') throw new Error('TRANSACTION_REQUIRED');
    await this.validateCommandBasics(command, 'IssueSale');
    if (!Array.isArray(command.items) || command.items.length === 0) {
      throw new Error(`[UnifiedEngine] items[] is required and must be non-empty.`);
    }
    const timestamp = command.timestamp || new Date().toISOString();
    const results: InventoryMutationResult[] = [];

    for (let i = 0; i < command.items.length; i++) {
      const item = command.items[i]!;
      const itemKey = `${command.transactionUuid}-${item.productId}-${i}`;
      const res = await this.mutateSingleItem({
        productId: item.productId, warehouseId: command.warehouseId,
        delta: -Math.abs(item.quantity), docType: 'SALE', docId: command.invoiceId,
        movementType: 'SALE', unitCost: item.unitCost, unitPrice: item.unitPrice,
        batchId: item.batchId, batchNumber: item.batchNumber, expiryDate: item.expiryDate,
        userId: command.userId, tenantId: command.tenantId, branchId: command.branchId,
        idempotencyKey: itemKey, notes: command.notes || `صرف مبيعات فاتورة #${command.invoiceId}`,
        timestamp,
        periodVerification: command.periodVerification
      }, tx);
      results.push(res);
    }
    return results;
  }

  /**
   * 2. Receive Purchase Stock (Increase for purchases)
   */
  public async executeReceivePurchase(command: ReceivePurchaseStockCommand, tx?: any): Promise<InventoryMutationResult[]> {
    if (tx && typeof tx.table !== 'function') throw new Error('INVALID_INVENTORY_TRANSACTION');
    await this.validateCommandBasics(command, 'ReceivePurchase');
    if (!Array.isArray(command.items) || command.items.length === 0) {
      throw new Error(`[UnifiedEngine] items[] is required and must be non-empty.`);
    }
    const timestamp = command.timestamp || new Date().toISOString();

    const execute = async (
      activeTx: any,
      verifiedPeriod?: VerifiedPeriodSnapshot
    ): Promise<InventoryMutationResult[]> => {
      const results: InventoryMutationResult[] = [];
      const periodVerification = verifiedPeriod || command.periodVerification;

      for (let i = 0; i < command.items.length; i++) {
        const item = command.items[i]!;
        const itemKey = `${command.transactionUuid}-${item.productId}-${i}`;

        const res = await this.mutateSingleItem({
          productId: item.productId,
          warehouseId: command.warehouseId,
          delta: Math.abs(item.quantity),
          docType: 'PURCHASE',
          docId: command.invoiceId,
          movementType: 'PURCHASE',
          unitCost: item.unitCost,
          unitPrice: item.unitPrice,
          batchId: item.batchId,
          batchNumber: item.batchNumber,
          expiryDate: item.expiryDate,
          userId: command.userId,
          tenantId: command.tenantId,
          branchId: command.branchId,
          idempotencyKey: itemKey,
          notes: command.notes || `استلام مشتريات فاتورة #${command.invoiceId}`,
          timestamp,
          periodVerification
        }, activeTx);

        results.push(res);
      }

      return results;
    };

    return tx
      ? execute(tx, command.periodVerification)
      : this.executeAtomicTransaction(execute, {
          timestamp,
          tenantId: command.tenantId,
          movementType: 'PURCHASE',
          provided: command.periodVerification
        });
  }

  /**
   * 3. Process Sales Return (Customer return -> stock IN)
   */
  private async resolveSalesReturnCostSlices(
    command: ProcessSalesReturnStockCommand,
    item: { productId: string; quantity: number },
    tx: any
  ): Promise<Array<{ quantity: number; unitCost: number; originalReferenceId: string; originalLayerId: string; batchNumber?: string; expiryDate?: string }>> {
    const returnQuantity = Math.abs(Number(item.quantity));
    if (!Number.isFinite(returnQuantity) || returnQuantity <= 0) {
      throw new Error('INVALID_SALES_RETURN_QUANTITY: Return quantity must be finite and greater than zero.');
    }

    const invoicesTable = tx.table('invoices');
    let originalSale: any;

    if (command.originalSaleId) {
      originalSale = await invoicesTable.get(command.originalSaleId);
      if (!originalSale) {
        originalSale = await invoicesTable.where('invoice_number').equals(command.originalSaleId).first();
      }
      if (!originalSale) {
        throw new Error(`ORIGINAL_SALE_NOT_FOUND: Source sale ${command.originalSaleId} does not exist.`);
      }
    } else if (command.customerId) {
      const customerSales = await invoicesTable.where('partnerId').equals(command.customerId).toArray();
      originalSale = customerSales
        .filter((sale: any) => {
          const saleItems = Array.isArray(sale.items) ? sale.items : [];
          const status = String(sale.documentStatus || sale.document_status || sale.InvoiceStatus || sale.invoiceStatus || 'POSTED').toUpperCase();
          return sale.tenantId === command.tenantId &&
            sale.branchId === command.branchId &&
            String(sale.type || '').toUpperCase() === 'SALE' &&
            sale.isReturn !== true &&
            ['POSTED', 'CONFIRMED', 'LOCKED'].includes(status) &&
            saleItems.some((saleItem: any) => (saleItem.productId || saleItem.product_id) === item.productId);
        })
        .sort((a: any, b: any) => {
          const aTime = new Date(a.date || a.createdAt || 0).getTime();
          const bTime = new Date(b.date || b.createdAt || 0).getTime();
          return bTime - aTime;
        })[0];
    }

    if (originalSale) {
      const saleItems = Array.isArray(originalSale.items) ? originalSale.items : [];
      const status = String(originalSale.documentStatus || originalSale.document_status || originalSale.InvoiceStatus || originalSale.invoiceStatus || 'POSTED').toUpperCase();
      if (
        originalSale.tenantId !== command.tenantId ||
        originalSale.branchId !== command.branchId ||
        String(originalSale.type || '').toUpperCase() !== 'SALE' ||
        originalSale.isReturn === true ||
        (command.customerId && originalSale.partnerId !== command.customerId) ||
        !['POSTED', 'CONFIRMED', 'LOCKED'].includes(status) ||
        !saleItems.some((saleItem: any) => (saleItem.productId || saleItem.product_id) === item.productId)
      ) {
        throw new Error('ORIGINAL_SALE_NOT_ELIGIBLE: Source sale must be a posted sale for this tenant, customer, and product.');
      }

      const consumptionLogs = await tx.table('fifo_consumption_log')
        .where('sale_id').equals(originalSale.id).toArray();
      const sourceLayers = consumptionLogs
        .filter((log: any) =>
          (log.product_id || log.item_id) === item.productId &&
          (log.tenant_id || log.tenantId) === command.tenantId
        )
        .sort((a: any, b: any) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());

      if (sourceLayers.length > 0) {
        const returnRows = await tx.table('inventoryTransactions').toArray();
        const previouslyReturnedByLayer = new Map<string, number>();
        for (const row of returnRows) {
          const sourceReference = row.originalReferenceId || row.original_reference_id;
          const sourceLayerId = row.originalLayerId || row.original_layer_id;
          const sourceDocId = row.SourceDocumentID || row.sourceDocId || row.source_doc_id;
          const sourceDocType = String(row.SourceDocumentType || row.sourceDocType || row.source_doc_type || '').toUpperCase();
          const rowProductId = row.productId || row.product_id;
          const rowTenantId = row.tenantId || row.tenant_id;
          if (
            sourceReference !== originalSale.id ||
            !sourceLayerId ||
            rowProductId !== item.productId ||
            rowTenantId !== command.tenantId ||
            sourceDocType !== 'SALE_RETURN' ||
            sourceDocId === command.returnInvoiceId
          ) continue;
          const returnedQty = Math.max(0, Number(row.QuantityChange ?? row.quantityChange ?? 0));
          previouslyReturnedByLayer.set(sourceLayerId, (previouslyReturnedByLayer.get(sourceLayerId) || 0) + returnedQty);
        }

        let remaining = returnQuantity;
        const slices: Array<{ quantity: number; unitCost: number; originalReferenceId: string; originalLayerId: string; batchNumber?: string; expiryDate?: string }> = [];
        for (const log of sourceLayers) {
          const layerId = String(log.layer_id || log.layerId || '');
          const layerQuantity = Number(log.quantity_consumed ?? log.quantityConsumed);
          const unitCost = Number(log.unit_cost ?? log.unitCost);
          const currency = String(log.unit_cost_currency ?? log.unitCostCurrency ?? 'BASE').toUpperCase();
          if (currency !== 'BASE' || !layerId || !Number.isFinite(layerQuantity) || layerQuantity <= 0 || !Number.isFinite(unitCost) || unitCost <= 0) {
            throw new Error(`FIFO_INVALID_ORIGINAL_CONSUMPTION: Source sale ${originalSale.id} has an invalid FIFO consumption record.`);
          }
          const available = Math.max(0, layerQuantity - (previouslyReturnedByLayer.get(layerId) || 0));
          const quantity = Math.min(available, remaining);
          if (quantity > 0) {
            const sourceLayer = await tx.table('inventory_layers').get(layerId);
            if (sourceLayer && (sourceLayer.tenant_id || sourceLayer.tenantId) !== command.tenantId) throw new Error('CROSS_TENANT_VIOLATION: Original FIFO layer does not belong to the authoritative tenant.');
            slices.push({ quantity, unitCost, originalReferenceId: originalSale.id, originalLayerId: layerId,
              batchNumber: sourceLayer?.batch_number || sourceLayer?.batchNumber || undefined,
              expiryDate: sourceLayer?.expiry_date || sourceLayer?.expiryDate || undefined });
            remaining -= quantity;
          }
          if (remaining <= 0) break;
        }
        if (remaining > 0.000001) {
          throw new Error('SALES_RETURN_EXCEEDS_ORIGINAL_FIFO_QUANTITY: Return quantity exceeds the unreturned FIFO quantity of the original sale.');
        }
        return slices;
      }
    }

    // No source FIFO consumption is available: use the latest valid non-zero FIFO layer.
    const layers = await tx.table('inventory_layers').toArray();
    const latestValidLayer = layers
      .filter((layer: any) => {
        const productId = layer.product_id || layer.item_id;
        const tenantId = layer.tenant_id || layer.tenantId;
        const unitCost = Number(layer.unit_cost ?? layer.unitCost);
        const currency = String(layer.unit_cost_currency ?? layer.unitCostCurrency ?? 'BASE').toUpperCase();
        return productId === item.productId &&
          tenantId === command.tenantId &&
          Number.isFinite(unitCost) && unitCost > 0 &&
          currency === 'BASE';
      })
      .sort((a: any, b: any) =>
        new Date(b.created_at || b.createdAt || 0).getTime() - new Date(a.created_at || a.createdAt || 0).getTime()
      )[0];

    if (!latestValidLayer) {
      throw new Error(`FIFO_RETURN_COST_UNAVAILABLE: No valid non-zero base-currency FIFO cost exists for product ${item.productId}.`);
    }

    if ((latestValidLayer.tenant_id || latestValidLayer.tenantId) !== command.tenantId) throw new Error('CROSS_TENANT_VIOLATION: Fallback FIFO layer does not belong to the authoritative tenant.');
    return [{ quantity: returnQuantity, unitCost: Number(latestValidLayer.unit_cost ?? latestValidLayer.unitCost),
      originalReferenceId: originalSale?.id || `FIFO_FALLBACK:${latestValidLayer.id}`, originalLayerId: String(latestValidLayer.id),
      batchNumber: latestValidLayer.batch_number || latestValidLayer.batchNumber || undefined,
      expiryDate: latestValidLayer.expiry_date || latestValidLayer.expiryDate || undefined }];
  }

  public async executeSalesReturn(command: ProcessSalesReturnStockCommand, tx: any): Promise<InventoryMutationResult[]> {
    if (!tx || typeof tx.table !== 'function') throw new Error('TRANSACTION_REQUIRED');
    await this.validateCommandBasics(command, 'ProcessSalesReturn');
    if (!Array.isArray(command.items) || command.items.length === 0) {
      throw new Error(`[UnifiedEngine] items[] is required and must be non-empty.`);
    }
    const timestamp = command.timestamp || new Date().toISOString();
    const results: InventoryMutationResult[] = [];
    for (let i = 0; i < command.items.length; i++) {
      const item = command.items[i]!;
      const itemKey = `${command.transactionUuid}-${item.productId}-${i}`;
      const costSlices = await this.resolveSalesReturnCostSlices(command, item, tx);
      for (let sliceIndex = 0; sliceIndex < costSlices.length; sliceIndex++) {
        const slice = costSlices[sliceIndex]!;
        const sourceLayer = await tx.table('inventory_layers').get(slice.originalLayerId);
        if (sourceLayer && (sourceLayer.tenant_id || sourceLayer.tenantId) !== command.tenantId) throw new Error('CROSS_TENANT_VIOLATION: Original FIFO layer does not belong to the authoritative tenant.');
        let resolvedBatchNumber = item.batchNumber || slice.batchNumber;
        let resolvedExpiryDate = item.expiryDate || slice.expiryDate;
        if (!item.batchId && !resolvedBatchNumber) {
          const existingBatches = await tx.table('medicineBatches').filter((batch: any) =>
            (batch.productId === item.productId || batch.product_id === item.productId) &&
            (batch.tenantId || batch.tenant_id) === command.tenantId &&
            (batch.warehouseId || batch.warehouse_id) === command.warehouseId &&
            (!(batch.branchId || batch.branch_id) || (batch.branchId || batch.branch_id) === command.branchId)
          ).toArray();
          if (existingBatches.length > 0) resolvedBatchNumber = `RET-${command.returnInvoiceId}-${slice.originalLayerId}`;
        }
        const res = await this.mutateSingleItem({
          productId: item.productId,
          warehouseId: command.warehouseId,
          delta: slice.quantity,
          docType: 'SALE_RETURN',
          docId: command.returnInvoiceId,
          movementType: 'RETURN',
          unitCost: slice.unitCost,
          batchId: item.batchId,
          batchNumber: resolvedBatchNumber,
          expiryDate: resolvedExpiryDate,
          userId: command.userId,
          tenantId: command.tenantId,
          branchId: command.branchId,
          idempotencyKey: `${itemKey}-fifo-${slice.originalLayerId}-${sliceIndex}`,
          originalReferenceId: slice.originalReferenceId,
          originalLayerId: slice.originalLayerId,
          notes: command.notes || `مرتجع مبيعات #${command.returnInvoiceId} — FIFO ${slice.originalLayerId}`,
          timestamp,
          periodVerification: command.periodVerification
        }, tx);
        results.push(res);
      }
    }
    return results;
  }

  /**
   * 4. Process Purchase Return (Return to supplier -> stock OUT)
   */
  public async executePurchaseReturn(command: ProcessPurchaseReturnStockCommand, tx?: any): Promise<InventoryMutationResult[]> {
    if (tx && typeof tx.table !== 'function') throw new Error('INVALID_INVENTORY_TRANSACTION');
    await this.validateCommandBasics(command, 'ProcessPurchaseReturn');
    if (!Array.isArray(command.items) || command.items.length === 0) {
      throw new Error(`[UnifiedEngine] items[] is required and must be non-empty.`);
    }
    const timestamp = command.timestamp || new Date().toISOString();

    const execute = async (
      activeTx: any,
      verifiedPeriod?: VerifiedPeriodSnapshot
    ): Promise<InventoryMutationResult[]> => {
      const results: InventoryMutationResult[] = [];
      const periodVerification = verifiedPeriod || command.periodVerification;

      for (let i = 0; i < command.items.length; i++) {
        const item = command.items[i]!;
        const itemKey = `${command.transactionUuid}-${item.productId}-${i}`;

        const res = await this.mutateSingleItem({
          productId: item.productId,
          warehouseId: command.warehouseId,
          delta: -Math.abs(item.quantity),
          docType: 'PURCHASE_RETURN',
          docId: command.returnInvoiceId,
          movementType: 'RETURN',
          unitCost: item.unitCost,
          batchId: item.batchId,
          batchNumber: item.batchNumber,
          expiryDate: item.expiryDate,
          userId: command.userId,
          tenantId: command.tenantId,
          branchId: command.branchId,
          idempotencyKey: itemKey,
          notes: command.notes || `مرتجع مشتريات #${command.returnInvoiceId}`,
          timestamp,
          periodVerification
        }, activeTx);

        results.push(res);
      }

      return results;
    };

    return tx
      ? execute(tx, command.periodVerification)
      : this.executeAtomicTransaction(execute, {
          timestamp,
          tenantId: command.tenantId,
          movementType: 'RETURN',
          provided: command.periodVerification
        });
  }

  /**
   * 5. Execute Inventory Adjustment (Physical count reconciliation)
   */
  public async executeAdjustment(
    command: ExecuteInventoryAdjustmentCommand,
    tx?: any
  ): Promise<InventoryMutationResult> {
    if (tx && typeof tx.table !== 'function') {
      throw new Error('INVALID_INVENTORY_TRANSACTION');
    }

    await this.validateCommandBasics(command, 'ExecuteAdjustment');
    const timestamp = command.timestamp || new Date().toISOString();

    // Reuse the caller's transaction when the adjustment is part of a larger
    // business workflow (stock + journal). Keep the standalone API atomic too.
    const execute = async (
      activeTx: any,
      verifiedPeriod?: VerifiedPeriodSnapshot
    ): Promise<InventoryMutationResult> => {
      const existingTx = await this.checkExistingIdempotentTransaction(
        command.transactionUuid,
        command.adjustmentId,
        'ADJUSTMENT',
        command.productId,
        command.tenantId,
        activeTx
      );

      if (existingTx) {
        return {
          success: true,
          transactionId: existingTx.TransactionID || existingTx.id,
          productId: command.productId,
          warehouseId: command.warehouseId,
          previousStock: Number(existingTx.before_qty ?? 0),
          newStock: Number(existingTx.after_qty ?? 0),
          delta: Number(existingTx.QuantityChange ?? existingTx.quantityChange ?? 0),
          calculatedCost: existingTx.unit_cost,
          timestamp: existingTx.TransactionDate || existingTx.created_at || timestamp
        };
      }

      const ws = await this.readWarehouseStock(
        command.warehouseId,
        command.productId,
        command.tenantId,
        activeTx
      );
      const currentWarehouseQty = ws ? Number(ws.quantity || 0) : 0;
      const delta = command.actualQuantity - currentWarehouseQty;

      return this.mutateSingleItem({
        productId: command.productId,
        warehouseId: command.warehouseId,
        delta,
        docType: 'ADJUSTMENT',
        docId: command.adjustmentId,
        movementType: 'ADJUSTMENT',
        unitCost: command.unitCost,
        batchId: command.batchId,
        userId: command.userId,
        tenantId: command.tenantId,
        branchId: command.branchId,
        idempotencyKey: command.transactionUuid,
        notes: command.notes || `تسوية جردية #${command.adjustmentId}: ${command.reason}`,
        timestamp,
        periodVerification: verifiedPeriod || command.periodVerification
      }, activeTx);
    };

    return tx
      ? execute(tx, command.periodVerification)
      : this.executeAtomicTransaction(execute, {
          timestamp,
          tenantId: command.tenantId,
          movementType: 'ADJUSTMENT',
          provided: command.periodVerification
        });
  }

  /**
   * 6. Transfer Warehouse Stock (Inter-warehouse transfer)
   */
  public async executeTransfer(command: TransferWarehouseStockCommand): Promise<{ sourceResult: InventoryMutationResult; targetResult: InventoryMutationResult }> {
    await this.validateCommandBasics(command, 'TransferWarehouseStock');
    if (command.fromWarehouseId === command.toWarehouseId) {
      throw new InvalidWarehouseError(command.toWarehouseId, { message: 'Source and target warehouses cannot be identical.' });
    }
    const timestamp = command.timestamp || new Date().toISOString();
    const sourceKey = `${command.transactionUuid}-SOURCE`;
    const targetKey = `${command.transactionUuid}-TARGET`;

    // Idempotency check (tenant scoped)
    const existingSource = await db.inventoryTransactions
      .filter((tx: any) => tx.idempotencyKey === sourceKey && ((tx.tenantId || tx.tenant_id) === command.tenantId))
      .first();
    const existingTarget = await db.inventoryTransactions
      .filter((tx: any) => tx.idempotencyKey === targetKey && ((tx.tenantId || tx.tenant_id) === command.tenantId))
      .first();

    if (existingSource && existingTarget) {
      return {
        sourceResult: {
          success: true,
          transactionId: existingSource.TransactionID || existingSource.id,
          productId: command.productId,
          warehouseId: command.fromWarehouseId,
          previousStock: Number(existingSource.before_qty ?? 0),
          newStock: Number(existingSource.after_qty ?? 0),
          delta: Number(existingSource.QuantityChange ?? existingSource.quantityChange ?? 0),
          calculatedCost: existingSource.unit_cost,
          timestamp: existingSource.TransactionDate || existingSource.created_at || timestamp
        },
        targetResult: {
          success: true,
          transactionId: existingTarget.TransactionID || existingTarget.id,
          productId: command.productId,
          warehouseId: command.toWarehouseId,
          previousStock: Number(existingTarget.before_qty ?? 0),
          newStock: Number(existingTarget.after_qty ?? 0),
          delta: Number(existingTarget.QuantityChange ?? existingTarget.quantityChange ?? 0),
          calculatedCost: existingTarget.unit_cost,
          timestamp: existingTarget.TransactionDate || existingTarget.created_at || timestamp
        }
      };
    }

    return await this.executeAtomicTransaction(async (_tx, verifiedPeriod) => {
      // Resolve batch info if batchId given
      let resolvedBatchNum = command.batchNumber;
      let resolvedExpiry = command.expiryDate;
      let resolvedCost = command.unitCost;

      if (command.batchId) {
        const srcBatch = await db.medicineBatches.get(command.batchId).catch(() => null);
        if (!srcBatch) {
          throw new Error(`[UnifiedEngine] BATCH_NOT_FOUND: Source batch '${command.batchId}' was not found for transfer.`);
        }
        const batchTenant = (srcBatch as any).tenantId || (srcBatch as any).tenant_id;
        if (!batchTenant || batchTenant !== command.tenantId) {
          throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Source batch '${command.batchId}' does not belong to authoritative tenant '${command.tenantId}' or lacks valid tenant binding.`);
        }
        resolvedBatchNum = resolvedBatchNum || srcBatch.batchNumber || srcBatch.batchId;
        resolvedExpiry = resolvedExpiry || srcBatch.expiryDate;
        resolvedCost = resolvedCost ?? srcBatch.unitCost ?? srcBatch.cost;
      }

      const periodVerification = verifiedPeriod || command.periodVerification;

      // 1. Deduct from source warehouse (does not alter global product stock because + and - cancel out)
      const sourceResult = await this.mutateSingleItem({
        productId: command.productId,
        warehouseId: command.fromWarehouseId,
        delta: -Math.abs(command.quantity),
        docType: 'TRANSFER',
        docId: command.transferId,
        movementType: 'TRANSFER_OUT',
        batchId: command.batchId,
        batchNumber: resolvedBatchNum,
        expiryDate: resolvedExpiry,
        unitCost: resolvedCost,
        userId: command.userId,
        tenantId: command.tenantId,
        branchId: command.branchId,
        idempotencyKey: sourceKey,
        notes: command.notes || `تحويل مخزني إلى ${command.toWarehouseId} (مستند #${command.transferId})`,
        timestamp,
        periodVerification
      });

      // 2. Add to target warehouse
      const targetResult = await this.mutateSingleItem({
        productId: command.productId,
        warehouseId: command.toWarehouseId,
        delta: Math.abs(command.quantity),
        docType: 'TRANSFER',
        docId: command.transferId,
        movementType: 'TRANSFER_IN',
        batchId: undefined, // Create/increment target batch in target warehouse
        batchNumber: resolvedBatchNum,
        expiryDate: resolvedExpiry,
        unitCost: resolvedCost,
        userId: command.userId,
        tenantId: command.tenantId,
        branchId: command.targetBranchId || command.branchId,
        idempotencyKey: targetKey,
        notes: command.notes || `استلام تحويل مخزني من ${command.fromWarehouseId} (مستند #${command.transferId})`,
        timestamp,
        periodVerification
      });

      return { sourceResult, targetResult };
    }, {
      timestamp,
      tenantId: command.tenantId,
      movementType: 'TRANSFER_OUT',
      provided: command.periodVerification
    });
  }

  /**
   * 7. Reverse Document Stock (Compensating reversal movement - NO PHYSICAL DELETES)
   */
  public async executeReversal(command: ReverseDocumentStockCommand, tx: any): Promise<InventoryMutationResult[]> {
    if (!tx || typeof tx.table !== 'function') throw new Error('[UnifiedEngine] TRANSACTION_REQUIRED');
    await this.validateCommandBasics(command, 'ReverseDocumentStock');
    const timestamp = command.timestamp || new Date().toISOString();

    const inventoryTransactionsTable = tx.table('inventoryTransactions');
      // Find all original movements for this document belonging to authoritative tenant.
      // STRICTLY EXCLUDE any prior REVERSAL entries to prevent double-reversal corruption.
      const allMovements = await inventoryTransactionsTable
        .where('source_doc_id')
        .equals(command.originalDocumentId)
        .filter((t: any) => ((t.tenantId || t.tenant_id) === command.tenantId))
        .toArray();

      const baseMovements = allMovements.length > 0
        ? allMovements
        : await inventoryTransactionsTable
            .filter((t: any) =>
              t.SourceDocumentID === command.originalDocumentId &&
              ((t.tenantId || t.tenant_id) === command.tenantId)
            )
            .toArray();

      const alreadyReversedIds = new Set<string>(
        baseMovements
          .filter((t: any) => {
            const txType = t.TransactionType || t.transactionType || t.transaction_type;
            return txType === 'REVERSAL' && (t.reversedMovementId || t.reversal_of_id);
          })
          .map((t: any) => String(t.reversedMovementId || t.reversal_of_id))
      );

      const movementsToReverse = baseMovements.filter((t: any) => {
        const txType = t.TransactionType || t.transactionType || t.transaction_type;
        if (txType === 'REVERSAL') return false;
        const thisId = String(t.id || t.TransactionID);
        if (alreadyReversedIds.has(thisId)) return false;
        return true;
      });

      if (movementsToReverse.length === 0) {
        return [];
      }

      const results: InventoryMutationResult[] = [];

      for (let i = 0; i < movementsToReverse.length; i++) {
        const orig = movementsToReverse[i]!;
        const origQtyChange = Number(orig.QuantityChange ?? orig.quantityChange ?? 0);
        const reversedDelta = -origQtyChange;
        const revKey = `${command.transactionUuid}-REV-${orig.id || orig.TransactionID}-${i}`;

        const res = await this.mutateSingleItem({
          productId: orig.productId || orig.product_id,
          warehouseId: orig.warehouseId || orig.warehouse_id || 'WH-MAIN',
          delta: reversedDelta,
          docType: 'REVERSAL',
          docId: command.originalDocumentId,
          movementType: 'REVERSAL',
          unitCost: orig.unit_cost,
          userId: command.userId,
          tenantId: command.tenantId,
          branchId: command.branchId || orig.branchId,
          idempotencyKey: revKey,
          notes: `قيد عكسي تعويضي للمستند #${command.originalDocumentId}. السبب: ${command.reason}`,
          timestamp,
          reversedMovementId: String(orig.id || orig.TransactionID),
          periodVerification: command.periodVerification
        }, tx);

        results.push(res);
      }

    return results;
  }

  /**
   * 8. Execute Approved Correction (Regulatory correction case)
   */
  public async executeCorrection(command: ExecuteApprovedCorrectionCommand): Promise<InventoryMutationResult> {
    await this.validateCommandBasics(command, 'ExecuteApprovedCorrection');
    const timestamp = command.timestamp || new Date().toISOString();

    if (!command.approverId || typeof command.approverId !== 'string' || command.approverId.trim() === '') {
      throw new Error(`[UnifiedEngine] approverId is required for ExecuteApprovedCorrection (case #${command.caseId}).`);
    }

    const existingTx = await this.checkExistingIdempotentTransaction(command.transactionUuid, command.caseId, 'CORRECTION', command.productId, command.tenantId);
    if (existingTx) {
      return {
        success: true,
        transactionId: existingTx.TransactionID || existingTx.id,
        productId: command.productId,
        warehouseId: command.warehouseId,
        previousStock: Number(existingTx.before_qty ?? 0),
        newStock: Number(existingTx.after_qty ?? 0),
        delta: Number(existingTx.QuantityChange ?? existingTx.quantityChange ?? 0),
        calculatedCost: existingTx.unit_cost,
        timestamp: existingTx.TransactionDate || existingTx.created_at || timestamp
      };
    }

    return await this.executeAtomicTransaction(async (_tx, verifiedPeriod) => {
      const ws = await this.readWarehouseStock(command.warehouseId, command.productId, command.tenantId);
      const currentWarehouseQty = ws ? ws.quantity : 0;
      const delta = command.proposedQty - currentWarehouseQty;

      return await this.mutateSingleItem({
        productId: command.productId,
        warehouseId: command.warehouseId,
        delta,
        docType: 'CORRECTION',
        docId: command.caseId,
        movementType: 'CORRECTION',
        userId: command.approverId,
        tenantId: command.tenantId,
        branchId: command.branchId,
        idempotencyKey: command.transactionUuid,
        notes: `تصحيح رقابي معتمد لقضية #${command.caseId}: ${command.reason}`,
        timestamp,
        periodVerification: verifiedPeriod || command.periodVerification
      });
    }, {
      timestamp,
      tenantId: command.tenantId,
      movementType: 'CORRECTION',
      provided: command.periodVerification
    });
  }

  /**
   * 9. Execute Single Generic Mutation (Single Authorized Portal for legacy callers)
   */
  public async executeMutation(command: GenericMutationCommand): Promise<InventoryMutationResult> {
    await this.validateCommandBasics(command, 'ExecuteMutation');
    const timestamp = command.timestamp || new Date().toISOString();
    const resolvedMovement = command.movementType || (command.delta >= 0 ? 'PURCHASE' : 'SALE');

    return await this.executeAtomicTransaction(async (_tx, verifiedPeriod) => {
      return await this.mutateSingleItem({
        productId: command.productId,
        warehouseId: command.warehouseId,
        delta: command.delta,
        docType: command.docType as any,
        docId: command.docId,
        movementType: resolvedMovement as any,
        unitCost: command.unitCost,
        unitPrice: command.unitPrice,
        batchId: command.batchId,
        batchNumber: command.batchNumber,
        expiryDate: command.expiryDate,
        userId: command.userId,
        tenantId: command.tenantId,
        branchId: command.branchId,
        idempotencyKey: command.transactionUuid,
        notes: command.notes,
        timestamp,
        periodVerification: verifiedPeriod || command.periodVerification
      });
    }, {
      timestamp,
      tenantId: command.tenantId,
      movementType: resolvedMovement,
      provided: command.periodVerification
    });
  }

  /**
   * 10. Execute Batch Generic Mutations
   */
  public async executeBatch(commands: GenericMutationCommand[]): Promise<InventoryMutationResult[]> {
    if (!Array.isArray(commands) || commands.length === 0) {
      return [];
    }

    // Validate basics and resolve authoritative accounting periods BEFORE opening
    // the Dexie transaction so no HTTP period fetch ever runs inside IndexedDB.
    const preparedCommands: Array<{
      cmd: GenericMutationCommand;
      timestamp: string;
      resolvedMovement: string;
      periodVerification: VerifiedPeriodSnapshot;
    }> = [];
    const verifiedByKey = new Map<string, VerifiedPeriodSnapshot>();

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i]!;
      await this.validateCommandBasics(cmd, `ExecuteBatch[${i}]`);
      const timestamp = cmd.timestamp || new Date().toISOString();
      const resolvedMovement = cmd.movementType || (cmd.delta >= 0 ? 'PURCHASE' : 'SALE');
      const cacheKey = `${cmd.tenantId}::${timestamp}`;
      let periodVerification = cmd.periodVerification || verifiedByKey.get(cacheKey);
      periodVerification = await this.resolvePreTransactionPeriod(
        timestamp,
        cmd.tenantId,
        resolvedMovement,
        periodVerification
      );
      verifiedByKey.set(cacheKey, periodVerification);
      preparedCommands.push({ cmd, timestamp, resolvedMovement, periodVerification });
    }

    return await this.executeAtomicTransaction(async () => {
      const results: InventoryMutationResult[] = [];
      for (const { cmd, timestamp, resolvedMovement, periodVerification } of preparedCommands) {
        const res = await this.mutateSingleItem({
          productId: cmd.productId,
          warehouseId: cmd.warehouseId,
          delta: cmd.delta,
          docType: cmd.docType as any,
          docId: cmd.docId,
          movementType: resolvedMovement as any,
          unitCost: cmd.unitCost,
          unitPrice: cmd.unitPrice,
          batchId: cmd.batchId,
          batchNumber: cmd.batchNumber,
          expiryDate: cmd.expiryDate,
          userId: cmd.userId,
          tenantId: cmd.tenantId,
          branchId: cmd.branchId,
          idempotencyKey: cmd.transactionUuid,
          notes: cmd.notes,
          timestamp,
          periodVerification
        });
        results.push(res);
      }
      return results;
    });
  }

  // =========================================================================
  // INTERNAL SINGLE-WRITER MUTATION CORE (STRICTLY PRIVATE)
  // =========================================================================

  private async mutateSingleItem(params: InternalItemMutationParams, tx?: any): Promise<InventoryMutationResult> {
    const {
      productId,
      warehouseId,
      delta,
      docType,
      docId,
      movementType,
      unitCost,
      unitPrice,
      batchId,
      batchNumber,
      expiryDate,
      userId,
      tenantId,
      branchId,
      idempotencyKey,
      notes,
      timestamp,
      originalReferenceId,
      originalLayerId
    } = params;

    const productsTable = tx ? tx.table('products') : db.products;
    const inventoryTransactionsTable = tx ? tx.table('inventoryTransactions') : db.inventoryTransactions;
    const warehouseStockTable = tx ? tx.table('warehouseStock') : db.warehouseStock;
    const branchInventoryTable = tx ? tx.table('branchInventory') : db.branchInventory;

    // 1. Idempotency Check (tenant scoped)
    const existingTx = await this.checkExistingIdempotentTransaction(idempotencyKey, docId, docType, productId, tenantId, tx);
    if (existingTx) {
      return {
        success: true,
        transactionId: existingTx.TransactionID || existingTx.id,
        productId,
        warehouseId,
        previousStock: Number(existingTx.before_qty ?? 0),
        newStock: Number(existingTx.after_qty ?? 0),
        delta: Number(existingTx.QuantityChange ?? existingTx.quantityChange ?? 0),
        calculatedCost: existingTx.unit_cost,
        timestamp: existingTx.TransactionDate || existingTx.created_at || timestamp
      };
    }

    // No-op guard: do not create zero-quantity ledger entries or empty batches
    if (delta === 0) {
      return {
        success: true,
        transactionId: null as any,
        productId,
        warehouseId,
        previousStock: 0,
        newStock: 0,
        delta: 0,
        calculatedCost: 0,
        timestamp
      };
    }

    // 2. Validate Product Existence, Active Status & Strict Tenant Binding
    const product = await productsTable.get(productId);
    if (!product) {
      throw new ProductNotFoundError(productId);
    }
    const productTenant = (product as any).tenantId || (product as any).tenant_id;
    if (!productTenant || productTenant !== tenantId) {
      throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Product '${productId}' does not belong to authoritative tenant '${tenantId}' or lacks valid tenant binding.`);
    }
    const isInactive = product.is_active === false || product.isActive === false || product.Is_Active === false;
    if (isInactive) {
      throw new ProductInactiveError(productId, product.name || product.Name);
    }

    // 3. Validate Warehouse Existence & Format
    if (!warehouseId || typeof warehouseId !== 'string' || warehouseId.trim() === '') {
      throw new InvalidWarehouseError(warehouseId || 'EMPTY_WAREHOUSE_ID');
    }

    // 4. Validate Period Lock (pure synchronous assertion against pre-transaction snapshot)
    const verifiedPeriod = PeriodLockEngine.assertVerifiedPeriodSnapshot(
      params.periodVerification,
      { tenantId, dateStr: timestamp }
    );
    if (verifiedPeriod.isLocked) {
      throw new PeriodLockedInventoryError(timestamp, movementType);
    }

    // 5. Read Existing Balances (Snapshot Before)
    const ws = await this.readWarehouseStock(warehouseId, productId, tenantId, tx);

    // Fail-Closed Warehouse Context Validation
    // If ws exists, warehouseId is already confirmed bound to tenantId (zero extra queries).
    // If ws does not exist, verify that warehouseId belongs to this tenant/branch context before any mutation.
    if (!ws) {
      const allWhRecords = await warehouseStockTable
        .where('warehouseId')
        .equals(warehouseId)
        .toArray()
        .catch(async () => {
          return await warehouseStockTable
            .filter((w: any) => (w.warehouseId === warehouseId || w.warehouse_id === warehouseId))
            .toArray()
            .catch(() => []);
        });

      const tenantWhRecords = allWhRecords.filter(
        (w: any) => ((w.tenantId || w.tenant_id) === tenantId)
      );
      const foreignWhRecords = allWhRecords.filter((w: any) => {
        const t = w.tenantId || w.tenant_id;
        return t && t !== tenantId;
      });

      const defaultWhId = configurationService.getSync<string>('inventory.defaultWarehouseId') || 'WH-MAIN';
      const isDefaultWh = warehouseId === 'WH-MAIN' || warehouseId === defaultWhId;

      if (!isDefaultWh && foreignWhRecords.length > 0 && tenantWhRecords.length === 0) {
        throw new Error(
          `[UnifiedEngine] CROSS_TENANT_VIOLATION: Warehouse '${warehouseId}' belongs to another tenant and cannot be accessed by tenant '${tenantId}'.`
        );
      }

      if (tenantWhRecords.length === 0) {
        const isCurrentBranchWh = branchId && (
          warehouseId === branchId ||
          warehouseId === `WH-${branchId}`
        );

        let isRegisteredTenantBranch = false;
        if (!isCurrentBranchWh) {
          const matchedBranch = await db.branches.get(warehouseId).catch(() => null)
            || await db.branches.where('code').equals(warehouseId).first().catch(() => null);

          if (matchedBranch) {
            const bTenant = (matchedBranch as any).tenantId || (matchedBranch as any).tenant_id;
            if (bTenant === tenantId) {
              isRegisteredTenantBranch = true;
            } else {
              throw new Error(
                `[UnifiedEngine] CROSS_TENANT_VIOLATION: Warehouse '${warehouseId}' belongs to another tenant branch and cannot be accessed by tenant '${tenantId}'.`
              );
            }
          }
        }

        if (!isDefaultWh && !isCurrentBranchWh && !isRegisteredTenantBranch) {
          throw new Error(
            `[UnifiedEngine] CROSS_TENANT_VIOLATION: Warehouse '${warehouseId}' is unknown or not bound to authoritative tenant '${tenantId}'.`
          );
        }
      }
    }
    const beforeWarehouseQty = ws ? Number(ws.quantity || 0) : 0;
    
    // Product Master stock: canonical is 'stock'
    const beforeProductStock = (typeof product.stock === 'number') 
      ? product.stock 
      : ((typeof product.StockQuantity === 'number') ? product.StockQuantity : 0);

    // 6. Calculate New Balances (Snapshot After)
    const afterWarehouseQty = beforeWarehouseQty + delta;

    // Maintain Product Projection Invariant: products.stock = SUM(warehouseStock.quantity) within authoritative tenant
    const allWhs = await warehouseStockTable
      .filter((w: any) => 
        (w.productId === productId || w.product_id === productId) &&
        ((w.tenantId || w.tenant_id) === tenantId)
      )
      .toArray();

    let afterProductStock: number;
    if (allWhs.length > 0) {
      const otherWhsSum = allWhs
        .filter((w: any) => (w.warehouseId || w.warehouse_id) !== warehouseId)
        .reduce((sum: number, w: any) => sum + Number(w.quantity || 0), 0);
      afterProductStock = otherWhsSum + afterWarehouseQty;
    } else {
      afterProductStock = beforeProductStock + delta;
    }

    // 7. Enforce Negative Stock Policy
    if (delta < 0 && (afterWarehouseQty < 0 || afterProductStock < 0)) {
      const allowNegative = 
        configurationService.getSync<boolean>('inventory.allowNegativeStock') ??
        configurationService.getSync<boolean>('sales.allow_negative_stock') ??
        false;
      if (!allowNegative) {
        throw new InsufficientStockError({
          message: `Insufficient stock for product '${product.name || productId}' in warehouse '${warehouseId}'. Available: ${beforeWarehouseQty}, Requested deduction: ${Math.abs(delta)}, Resulting: ${afterWarehouseQty}.`,
          arabicMessage: `الكمية غير متوفرة في المستودع "${warehouseId}" للصنف "${product.name || productId}". المتوفر حالياً: ${beforeWarehouseQty}، المطلوب: ${Math.abs(delta)}.`,
          module: 'INVENTORY',
          metadata: { productId, warehouseId, beforeWarehouseQty, delta, requested: Math.abs(delta), afterWarehouseQty }
        });
      }
      // If allowNegative is true: DO NOT CLAMP TO ZERO. Record exact negative balance.
    }

    // 8. Cost Calculation & FIFO Subsystem
    let resolvedUnitCost = unitCost ?? (product.costPrice || product.CostPrice || product.cost || 0);
    const isInward = delta > 0 && ['PURCHASE', 'RECEIVE', 'TRANSFER_IN', 'ADJUSTMENT', 'CORRECTION', 'RETURN', 'INITIAL'].includes(movementType);
    const isOutward = delta < 0 && ['SALE', 'DISPATCH', 'TRANSFER_OUT', 'ADJUSTMENT', 'CORRECTION', 'DAMAGE', 'RETURN'].includes(movementType);

    if (isInward) {
      await FIFOEngine.addPurchaseLayer(productId, Math.abs(delta), resolvedUnitCost, docId, tenantId, tx, expiryDate ?? null, batchNumber ?? null, branchId ?? null);
    } else if (isOutward) {
      const fifoConsumption = await FIFOEngine.consumeFIFO(docId, productId, Math.abs(delta), tenantId, tx, branchId);
      if (fifoConsumption && fifoConsumption.unitCost > 0) {
        resolvedUnitCost = fifoConsumption.unitCost;
      }
    } else if (movementType === 'REVERSAL') {
      if (delta > 0) {
        await FIFOEngine.reverseFIFO(docId, tx);
      } else if (delta < 0) {
        await FIFOEngine.removePurchaseLayer(docId, tx);
      }
    }

    // 9. Batch & Expiry Subsystem (Pharmacy Tracking)
    await this.mutateMedicineBatch({
      productId,
      warehouseId,
      delta,
      movementType,
      batchId,
      batchNumber,
      expiryDate,
      unitCost: resolvedUnitCost,
      docId,
      tenantId,
      branchId,
      timestamp
    }, tx);

    // 10. Record Canonical Ledger Entry (inventoryTransactionsTable)
    const txId = db.generateId('ITX');
    const ledgerRecord: any = {
      id: txId,
      TransactionID: txId,
      productId,
      product_id: productId,
      warehouseId,
      warehouse_id: warehouseId,
      branchId: branchId,
      branch_id: branchId,
      tenantId: tenantId,
      tenant_id: tenantId,
      SourceDocumentType: docType,
      sourceDocType: docType,
      SourceDocumentID: docId,
      sourceDocId: docId,
      source_doc_id: docId,
      TransactionType: movementType,
      transactionType: movementType,
      transaction_type: movementType,
      QuantityChange: delta,
      quantityChange: delta,
      before_qty: beforeWarehouseQty,
      after_qty: afterWarehouseQty,
      unit_cost: resolvedUnitCost,
      unit_cost_currency: 'BASE',
      unit_price: unitPrice ?? 0,
      total_cost: Math.abs(delta) * resolvedUnitCost,
      TransactionDate: timestamp,
      transactionDate: timestamp,
      transaction_date: timestamp,
      UserID: userId || 'system',
      Created_By: userId || 'system',
      Created_At: timestamp,
      created_at: timestamp,
      lastModified: timestamp,
      notes: notes || `[UnifiedEngine] ${movementType}: ${delta}`,
      idempotencyKey: idempotencyKey || null,
      reversedMovementId: params.reversedMovementId || null,
      reversal_of_id: params.reversedMovementId || null,
      originalReferenceId: originalReferenceId || null,
      original_reference_id: originalReferenceId || null,
      originalLayerId: originalLayerId || null,
      original_layer_id: originalLayerId || null
    };

    await inventoryTransactionsTable.add(ledgerRecord);

    // 11. Update Product Projections (products.stock = canonical, StockQuantity mirrors stock)
    await productsTable.update(productId, {
      stock: afterProductStock,
      StockQuantity: afterProductStock,
      updated_at: timestamp,
      updatedAt: timestamp,
      lastModified: timestamp
    });

    // 12. Update Warehouse Balance Projection (warehouseStock[warehouseId+productId].quantity)
    if (ws) {
      const wsTenant = (ws as any).tenantId || (ws as any).tenant_id;
      if (!wsTenant || wsTenant !== tenantId) {
        throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Warehouse stock record '${ws.id}' does not belong to authoritative tenant '${tenantId}' or lacks valid tenant binding.`);
      }
      // Dexie Table.update() resolves with 0 when the primary key is not found.
      // Do not allow that silent no-op to leave the materialized warehouse balance stale.
      if (ws.id === undefined || ws.id === null) {
        throw new Error(`[UnifiedEngine] WAREHOUSE_STOCK_PRIMARY_KEY_MISSING: Cannot update warehouse balance for ${warehouseId}/${productId}.`);
      }
      await warehouseStockTable.put({
        ...ws,
        quantity: afterWarehouseQty,
        lastUpdated: timestamp,
        lastModified: timestamp
      });
      const persistedWarehouseStock = await warehouseStockTable.get(ws.id);
      if (!persistedWarehouseStock || Number(persistedWarehouseStock.quantity) !== afterWarehouseQty) {
        throw new Error(`[UnifiedEngine] WAREHOUSE_STOCK_PROJECTION_WRITE_FAILED: Expected ${afterWarehouseQty} for ${warehouseId}/${productId}.`);
      }
    } else {
      await warehouseStockTable.add({
        id: db.generateId('WHS'),
        warehouseId,
        productId,
        quantity: afterWarehouseQty,
        lastUpdated: timestamp,
        lastModified: timestamp,
        tenantId: tenantId,
        tenant_id: tenantId,
        branchId: branchId
      });
    }

    // 13. Update Branch Inventory Projection (branchInventory[branchId+productId].stockQuantity)
const activeBranchId = branchId;
if (!activeBranchId) {
   throw new Error(`[UnifiedEngine] activeBranchId is missing for branchInventory projection update for product ${productId}`);
}

// 🚨 SECURITY FIX (P0): Filter by tenant INSIDE the query (same DoS fix as readWarehouseStock).
// A record belonging to another tenant with the same [branchId+productId] must NOT block
// this tenant's legitimate operation — it is simply invisible to us.
const brInv = await branchInventoryTable
  .where('[branchId+productId]')
  .equals([activeBranchId, productId])
  .filter((b: any) => ((b.tenantId || b.tenant_id) === tenantId))
  .first();

    // Enforce negative stock policy at the branch projection level as well
    if (delta < 0) {
      const currentBrQty = brInv ? Number(brInv.stockQuantity || 0) : 0;
      const projectedBrQty = currentBrQty + delta;
      if (projectedBrQty < 0) {
        const allowNegative =
          configurationService.getSync<boolean>('inventory.allowNegativeStock') ??
          configurationService.getSync<boolean>('sales.allow_negative_stock') ??
          false;
        if (!allowNegative) {
          throw new InsufficientStockError({
            message: `Insufficient branch stock for product '${productId}' in branch '${activeBranchId}'. Available: ${currentBrQty}, Requested: ${Math.abs(delta)}.`,
            arabicMessage: `الكمية غير متوفرة في الفرع "${activeBranchId}" للصنف "${productId}". المتوفر: ${currentBrQty}، المطلوب: ${Math.abs(delta)}.`,
            module: 'INVENTORY',
            metadata: { productId, branchId: activeBranchId, currentBrQty, delta, projectedBrQty }
          });
        }
      }
    }

    if (brInv) {
      const newBrQty = (brInv.stockQuantity || 0) + delta;
      await branchInventoryTable.update(brInv.id, {
        stockQuantity: newBrQty,
        updatedAt: timestamp
      });
    } else {
      await branchInventoryTable.add({
        id: `INV-${activeBranchId}-${productId}`,
        branchId: activeBranchId,
        productId,
        stockQuantity: delta,
        reorderPoint: 10,
        reorderQuantity: 50,
        createdAt: timestamp,
        updatedAt: timestamp,
        tenantId: tenantId,
        tenant_id: tenantId
      });
    }

    return {
      success: true,
      transactionId: txId,
      productId,
      warehouseId,
      previousStock: beforeWarehouseQty,
      newStock: afterWarehouseQty,
      delta,
      calculatedCost: resolvedUnitCost,
      timestamp
    };
  }

  // =========================================================================
  // HELPER METHODS
  // =========================================================================

  private async resolvePreTransactionPeriod(
    timestamp: string,
    tenantId: string,
    movementType: string,
    provided?: VerifiedPeriodSnapshot
  ): Promise<VerifiedPeriodSnapshot> {
    if (provided) {
      const verified = PeriodLockEngine.assertVerifiedPeriodSnapshot(provided, {
        tenantId,
        dateStr: timestamp
      });
      if (verified.isLocked) {
        throw new PeriodLockedInventoryError(timestamp, movementType);
      }
      return verified;
    }

    if ((Dexie as any).currentTransaction) {
      throw new Error(
        'ACCOUNTING_PERIOD_VERIFICATION_REQUIRED: Pre-transaction period verification snapshot is required when invoking UnifiedInventoryMutationEngine inside an active Dexie transaction.'
      );
    }

    const verified = await PeriodLockEngine.verifyPeriodForTransaction(timestamp, tenantId);
    if (verified.isLocked) {
      throw new PeriodLockedInventoryError(timestamp, movementType);
    }
    return verified;
  }

  private async executeAtomicTransaction<T>(
    operation: (tx: any, verifiedPeriod?: VerifiedPeriodSnapshot) => Promise<T>,
    periodCheck?: {
      timestamp: string;
      tenantId: string;
      movementType: string;
      provided?: VerifiedPeriodSnapshot;
    }
  ): Promise<T> {
    const verifiedPeriod = periodCheck
      ? await this.resolvePreTransactionPeriod(
          periodCheck.timestamp,
          periodCheck.tenantId,
          periodCheck.movementType,
          periodCheck.provided
        )
      : undefined;

    const tables = [
      'products',
      'inventoryTransactions',
      'warehouseStock',
      'branchInventory',
      'branches',
      'inventory_layers',
      'fifo_consumption_log',
      'medicineBatches',
      'stock_movements',
      'accountingPeriods',
      'settings',
      'systemSettings'
    ];

    return await db.safeTransaction('rw', tables, async (tx) => {
      return await operation(tx, verifiedPeriod);
    });
  }

  private async readWarehouseStock(warehouseId: string, productId: string, tenantId: string, tx?: any): Promise<any | null> {
  const warehouseStockTable = tx ? tx.table('warehouseStock') : db.warehouseStock;
  if (!tenantId) {
    throw new Error(`[UnifiedEngine] TRUSTED_TENANT_CONTEXT_REQUIRED: tenantId is required for readWarehouseStock.`);
  }

  // 🚨 SECURITY FIX (P0): Filter by tenant INSIDE the query — prevents DoS when
  // another tenant has a record with the same [warehouseId+productId] compound key.
  // This is a READ-ONLY function: it must return null for "no record for THIS tenant",
  // not throw when another tenant's record exists.
  try {
    const byCompound = await warehouseStockTable
      .where('[warehouseId+productId]')
      .equals([warehouseId, productId])
      .filter((ws: any) => ((ws.tenantId || ws.tenant_id) === tenantId))
      .first();
    if (byCompound) return byCompound;
  } catch {
    // Fallback if compound index is not directly accessible
  }

  // 🚨 SECURITY FIX (P0): Apply the same tenant filter in the fallback path.
  const byFilter = await warehouseStockTable
    .filter((ws: any) =>
      (ws.warehouseId === warehouseId || ws.warehouse_id === warehouseId) &&
      (ws.productId === productId || ws.product_id === productId) &&
      ((ws.tenantId || ws.tenant_id) === tenantId)
    )
    .first();

  return byFilter || null;
  }

  private async checkExistingIdempotentTransaction(
    idempotencyKey: string,
    _docId: string,
    _docType: string,
    _productId: string,
    tenantId: string,
    tx?: any
  ): Promise<any | null> {
    const inventoryTransactionsTable = tx ? tx.table('inventoryTransactions') : db.inventoryTransactions;
    if (!tenantId) {
      throw new Error(`[UnifiedEngine] TRUSTED_TENANT_CONTEXT_REQUIRED: tenantId is required for checkExistingIdempotentTransaction.`);
    }
    if (!idempotencyKey) return null;

    const matchingTxs = await inventoryTransactionsTable
      .filter((t: any) => t.idempotencyKey === idempotencyKey)
      .toArray();

    for (const tx of matchingTxs) {
      const txTenant = (tx as any).tenantId || (tx as any).tenant_id;
      if (!txTenant) {
        throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Transaction '${tx.id || tx.TransactionID}' lacks tenant binding.`);
      }
      if (txTenant === tenantId) {
        return tx;
      }
      // If txTenant !== tenantId, ignore cross-tenant transaction.
    }

    return null;
  }

  private async mutateMedicineBatch(params: {
    productId: string;
    warehouseId: string;
    delta: number;
    movementType: string;
    batchId?: string;
    batchNumber?: string;
    expiryDate?: string;
    unitCost?: number;
    docId: string;
    tenantId: string;
    branchId?: string;
    timestamp: string;
  }, tx?: any): Promise<void> {
    const { productId, warehouseId, delta, batchId, batchNumber, expiryDate, unitCost, docId, tenantId, branchId, timestamp } = params;
    const medicineBatchesTable = tx ? tx.table('medicineBatches') : db.medicineBatches;

    const getBatchExpiry = (batch: any): any => batch.expiryDate ?? batch.expiry_date ?? null;
    const isExpiredBatch = (batch: any): boolean => {
      const rawExpiry = getBatchExpiry(batch);
      if (rawExpiry === null || rawExpiry === undefined || rawExpiry === '') return false;
      const expiryTime = new Date(rawExpiry).getTime();
      return !Number.isFinite(expiryTime) || expiryTime < Date.now();
    };
    const isEligibleBatch = (batch: any): boolean => {
      const rawExpiry = getBatchExpiry(batch);
      if (rawExpiry === null || rawExpiry === undefined || rawExpiry === '') return true;
      const expiryTime = new Date(rawExpiry).getTime();
      return Number.isFinite(expiryTime) && expiryTime >= Date.now();
    };
    const compareFefoNullsLast = (a: any, b: any): number => {
      const expiryA = getBatchExpiry(a);
      const expiryB = getBatchExpiry(b);
      const timeA = expiryA === null || expiryA === undefined || expiryA === '' ? Number.POSITIVE_INFINITY : new Date(expiryA).getTime();
      const timeB = expiryB === null || expiryB === undefined || expiryB === '' ? Number.POSITIVE_INFINITY : new Date(expiryB).getTime();
      if (timeA !== timeB) return timeA - timeB;
      return new Date(a.created_at || a.createdAt || 0).getTime() - new Date(b.created_at || b.createdAt || 0).getTime();
    };

    // 1. Inward movements (PURCHASE, TRANSFER_IN, positive ADJUSTMENT, positive CORRECTION, positive REVERSAL)
    if (delta > 0) {
      if (batchNumber || expiryDate || batchId) {
        const resolvedBatchNum = String(batchNumber || batchId || `B-${Date.now().toString().slice(-6)}`);
        
        // Search if matching batch already exists in this warehouse for the authoritative tenant
        const existingBatch = await medicineBatchesTable
          .filter((b: any) => 
            (b.productId === productId || b.product_id === productId) &&
            (b.batchNumber === resolvedBatchNum || b.batchId === resolvedBatchNum) &&
            (b.warehouseId || b.warehouse_id) === warehouseId &&
            (b.branchId || b.branch_id) === branchId &&
            ((b.tenantId || b.tenant_id) === tenantId)
          )
          .first();

        if (existingBatch) {
          const newQty = Number(existingBatch.quantity || 0) + delta;
          await medicineBatchesTable.update(existingBatch.id, {
            quantity: newQty,
            unitCost: unitCost || existingBatch.unitCost || 0,
            cost: unitCost || existingBatch.cost || 0,
            updated_at: timestamp,
            lastModified: timestamp
          });
        } else {
          const newBatchId = batchId || `BATCH_${docId}_${warehouseId}_${productId}_${resolvedBatchNum}`;
          await medicineBatchesTable.put({
            id: newBatchId,
            batchId: resolvedBatchNum,
            batchNumber: resolvedBatchNum,
            productId,
            warehouseId,
            warehouse_id: warehouseId,
            branchId,
            branch_id: branchId,
            quantity: delta,
            expiryDate: expiryDate && expiryDate.trim() ? expiryDate : null,
            unitCost: unitCost || 0,
            cost: unitCost || 0,
            sourceInvoiceId: docId,
            reference_id: docId,
            tenantId: tenantId,
            tenant_id: tenantId,
            created_at: timestamp,
            updated_at: timestamp,
            lastModified: timestamp
          });
        }
      }
    } else if (delta < 0) {
      // 2. Outward movements (SALE, TRANSFER_OUT, negative ADJUSTMENT, negative CORRECTION, DAMAGE, negative REVERSAL)
      const deductQty = Math.abs(delta);

      if (batchId) {
        const batch = await medicineBatchesTable.get(batchId).catch(() => null);
        if (!batch) {
          throw new Error(`[UnifiedEngine] BATCH_NOT_FOUND: Specified batchId '${batchId}' does not exist for deduction.`);
        }
        const bTenant = (batch as any).tenantId || (batch as any).tenant_id;
        if (!bTenant || bTenant !== tenantId) {
          throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Batch '${batchId}' does not belong to authoritative tenant '${tenantId}' or lacks valid tenant binding.`);
        }
        if ((batch.productId || batch.product_id) !== productId ||
            (batch.warehouseId || batch.warehouse_id) !== warehouseId ||
            ((batch.branchId || batch.branch_id) && (batch.branchId || batch.branch_id) !== branchId)) {
          throw new Error(`[UnifiedEngine] CROSS_BRANCH_OR_WAREHOUSE_BATCH_FORBIDDEN: Batch '${batchId}' is outside the authoritative product, warehouse, or branch scope.`);
        }
        if (isExpiredBatch(batch)) {
          throw new Error(`EXPIRED_BATCH_REJECTED: Batch '${batch.batchNumber || batchId}' is past its expiry date.`);
        }
        const currentQty = Number(batch.quantity || 0);
        if (currentQty < deductQty) {
          throw new InsufficientStockError({
            message: `Insufficient quantity in batch '${batch.batchNumber || batchId}'. Available: ${currentQty}, Requested: ${deductQty}.`,
            arabicMessage: `الكمية غير متوفرة في التشغيلة "${batch.batchNumber || batchId}". المتوفر: ${currentQty}، المطلوب: ${deductQty}.`,
            module: 'INVENTORY',
            metadata: { productId, warehouseId, batchId, currentQty, deductQty }
          });
        }
        await medicineBatchesTable.update(batch.id, {
          quantity: currentQty - deductQty,
          updated_at: timestamp,
          lastModified: timestamp
        });
      } else if (batchNumber) {
        const batch = await medicineBatchesTable
          .filter((b: any) => 
            (b.productId === productId || b.product_id === productId) &&
            (b.batchNumber === batchNumber || b.batchId === batchNumber) &&
            (b.warehouseId || b.warehouse_id) === warehouseId &&
            (b.branchId || b.branch_id) === branchId &&
            ((b.tenantId || b.tenant_id) === tenantId)
          )
          .first();
        if (!batch) {
          throw new Error(`[UnifiedEngine] BATCH_NOT_FOUND: Specified batchNumber '${batchNumber}' does not exist in warehouse '${warehouseId}' for tenant '${tenantId}'.`);
        }
        const bTenant = (batch as any).tenantId || (batch as any).tenant_id;
        if (!bTenant || bTenant !== tenantId) {
          throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Batch '${batch.id}' does not belong to authoritative tenant '${tenantId}' or lacks valid tenant binding.`);
        }
        if (isExpiredBatch(batch)) {
          throw new Error(`EXPIRED_BATCH_REJECTED: Batch '${batch.batchNumber || batchNumber}' is past its expiry date.`);
        }
        const currentQty = Number(batch.quantity || 0);
        if (currentQty < deductQty) {
          throw new InsufficientStockError({
            message: `Insufficient quantity in batch '${batchNumber}'. Available: ${currentQty}, Requested: ${deductQty}.`,
            arabicMessage: `الكمية غير متوفرة في التشغيلة "${batchNumber}". المتوفر: ${currentQty}، المطلوب: ${deductQty}.`,
            module: 'INVENTORY',
            metadata: { productId, warehouseId, batchNumber, currentQty, deductQty }
          });
        }
        await medicineBatchesTable.update(batch.id, {
          quantity: currentQty - deductQty,
          updated_at: timestamp,
          lastModified: timestamp
        });
      } else {
        // Deduct from earliest expiring batch (FEFO) in warehouse (or globally for product) within authoritative tenant
        let batches = await medicineBatchesTable
          .where('productId')
          .equals(productId)
          .filter((b: any) =>
            ((b.tenantId || b.tenant_id) === tenantId) &&
            (b.warehouseId || b.warehouse_id) === warehouseId &&
            (!(b.branchId || b.branch_id) || (b.branchId || b.branch_id) === branchId) &&
            Number(b.quantity || 0) > 0 &&
            isEligibleBatch(b)
          )
          .toArray();
        batches.sort(compareFefoNullsLast);

        if (batches.length === 0) {
          batches = await medicineBatchesTable
            .where('productId')
            .equals(productId)
            .filter((b: any) =>
              ((b.tenantId || b.tenant_id) === tenantId) &&
              (b.warehouseId || b.warehouse_id) === warehouseId &&
              (!(b.branchId || b.branch_id) || (b.branchId || b.branch_id) === branchId) &&
              Number(b.quantity || 0) > 0 &&
              isEligibleBatch(b)
            )
            .toArray();
          batches.sort(compareFefoNullsLast);
        }

        if (batches.length === 0) {
          // Check if any batches exist for this product in this tenant
          const anyBatchesCount = await medicineBatchesTable
            .where('productId')
            .equals(productId)
            .filter((b: any) =>
              ((b.tenantId || b.tenant_id) === tenantId) &&
              (b.warehouseId || b.warehouse_id) === warehouseId &&
              (!(b.branchId || b.branch_id) || (b.branchId || b.branch_id) === branchId)
            )
            .count();

          if (anyBatchesCount > 0) {
            throw new InsufficientStockError({
              message: `Insufficient batch stock for product '${productId}' under FEFO. Available in batches: 0, Requested deduction: ${deductQty}.`,
              arabicMessage: `لا توجد كميات متوفرة في تشغيلات الصنف "${productId}" لتنفيذ خصم FEFO. المطلوب: ${deductQty}.`,
              module: 'INVENTORY',
              metadata: { productId, warehouseId, totalBatchQty: 0, deductQty }
            });
          }
          // Non-batched product: allowed to proceed with product-level inventory mutation
          return;
        }

        // Pre-flight check: ensure total available across batches covers the required deduction
        const totalBatchQty = batches.reduce((sum: number, b: any) => sum + Number(b.quantity || 0), 0);
        if (totalBatchQty < deductQty) {
          throw new InsufficientStockError({
            message: `Insufficient batch stock for product '${productId}' under FEFO. Available in batches: ${totalBatchQty}, Requested deduction: ${deductQty}.`,
            arabicMessage: `الكمية المتوفرة في تشغيلات الصنف "${productId}" غير كافية لخصم FEFO. المتوفر بالتشغيلات: ${totalBatchQty}، المطلوب: ${deductQty}.`,
            module: 'INVENTORY',
            metadata: { productId, warehouseId, totalBatchQty, deductQty }
          });
        }

        let remainingToDeduct = deductQty;
        for (const b of batches) {
          if (remainingToDeduct <= 0) break;
          const currentBQty = Number(b.quantity || 0);
          const deductFromThis = Math.min(currentBQty, remainingToDeduct);
          await medicineBatchesTable.update(b.id, {
            quantity: currentBQty - deductFromThis,
            updated_at: timestamp,
            lastModified: timestamp
          });
          remainingToDeduct -= deductFromThis;
        }
      }
    }
  }

  private async validateCommandBasics(command: any, opName: string): Promise<void> {
    if (!command) {
      throw new Error(`[UnifiedEngine] Invalid command provided to ${opName}.`);
    }
    const forbiddenTenants = ['TEN-DEV-001', 'tenant_default', 'default', 'default-tenant'];
    if (!command.tenantId || forbiddenTenants.includes(command.tenantId)) {
      throw new Error(`[UnifiedEngine] TRUSTED_TENANT_CONTEXT_REQUIRED: Valid tenantId is required for ${opName}. Got: ${command.tenantId}`);
    }
    const forbiddenBranches = ['branch_default', 'default'];
    if (!command.branchId || forbiddenBranches.includes(command.branchId)) {
      throw new Error(`[UnifiedEngine] TRUSTED_BRANCH_CONTEXT_REQUIRED: Valid branchId is required for ${opName}. Got: ${command.branchId}`);
    }
    if (!command.userId) {
      throw new Error(`[UnifiedEngine] userId is required for ${opName}.`);
    }
    if (!command.transactionUuid) {
      throw new Error(`[UnifiedEngine] transactionUuid (Idempotency Key) is required for ${opName}.`);
    }

    let branch = await db.branches.get(command.branchId).catch(() => null);
    
    if (!branch) {
      branch = await db.branches.where('code').equals(command.branchId).first().catch(() => null);
    }
    
    if (!branch) {
      // Last resort: collection filter (slow but safe for small tables like branches)
      branch = await db.branches.filter((b: any) => b.code === command.branchId || b.id === command.branchId).first().catch(() => null);
    }

    if (!branch) {
      throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Branch '${command.branchId}' is unknown or not registered.`);
    }

    const branchTenant = (branch as any).tenantId || (branch as any).tenant_id;
    if (!branchTenant || branchTenant !== command.tenantId) {
      throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Branch '${command.branchId}' does not belong to authoritative tenant '${command.tenantId}' or lacks valid tenant binding.`);
    }

    if (command.targetBranchId) {
      const targetBranch = await db.branches.get(command.targetBranchId).catch(() => null)
        || await db.branches.where('code').equals(command.targetBranchId).first().catch(() => null);

      if (!targetBranch) {
        throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Target branch '${command.targetBranchId}' is unknown or not registered.`);
      }

      const targetTenant = (targetBranch as any).tenantId || (targetBranch as any).tenant_id;
      if (!targetTenant || targetTenant !== command.tenantId) {
        throw new Error(`[UnifiedEngine] CROSS_TENANT_VIOLATION: Target branch '${command.targetBranchId}' does not belong to authoritative tenant '${command.tenantId}' or lacks valid tenant binding.`);
      }
    }
  }
}

export const unifiedInventoryMutationEngine = UnifiedInventoryMutationEngine.getInstance();
