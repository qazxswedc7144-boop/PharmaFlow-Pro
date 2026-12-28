import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { AuthorizationService } from "../../services/rbac/authorization.service.js";
import { FifoService } from "../inventory/services/fifo.service.js";
import { ReturnSyncService } from "./return-sync.service.js";
import type { NormalizedReturnItem } from "./return-sync.service.js";
import type { PerMutationResult } from "./sync.types.js";

type ReturnScope = {
  mutation: any;
  tenantId: string;
  branchId: string | null;
  userId: string;
  userRole?: string;
  tx: any;
  version: number;
};

const ZERO = new Prisma.Decimal(0);
const TOLERANCE = new Prisma.Decimal("0.01");
const VARIANCE_ACCOUNT = {
  code: "509901",
  name: "Purchase Return Price Variance — فروقات أسعار مرتجعات المشتريات",
  type: "EXPENSE" as const
};

function fail(code: string, message = code): never {
  const error: any = new Error(message);
  error.code = code;
  throw error;
}

export async function resolveUnlinkedPurchaseReturnLayer(
  tx: any,
  params: {
    tenantId: string;
    branchId: string;
    productId: string;
    inventoryLayerId?: string;
    batchNumber?: string;
    expiryDate?: string | Date | null;
  }
): Promise<any> {
  const { tenantId, branchId, productId } = params;
  const inventoryLayerId = String(params.inventoryLayerId || "").trim();
  const batchNumber = String(params.batchNumber || "").trim();
  if (!inventoryLayerId && !batchNumber) {
    fail("UNLINKED_PURCHASE_RETURN_LAYER_REQUIRED");
  }

  const expiryDate = params.expiryDate ? new Date(params.expiryDate) : null;
  if (expiryDate && !Number.isFinite(expiryDate.getTime())) fail("RETURN_EXPIRY_INVALID");
  const candidates = await tx.inventoryLayer.findMany({
    where: {
      tenantId,
      branchId,
      productId,
      quantityRemaining: { gt: 0 },
      ...(inventoryLayerId ? { id: inventoryLayerId } : {}),
      ...(batchNumber ? { batchNumber } : {}),
      ...(expiryDate ? { expiryDate } : {})
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }]
  });
  if (!candidates.length) fail("PURCHASE_RETURN_FIFO_LAYER_NOT_FOUND");

  const qualified: any[] = [];
  for (const layer of candidates) {
    if (Number(layer.quantityRemaining) <= 0) {
      fail("PURCHASE_RETURN_FIFO_LAYER_NOT_FOUND");
    }
    if (
      layer.sourceReferenceType !== "INVOICE" ||
      !String(layer.sourceReferenceId || "").trim() ||
      !String(layer.sourceLineId || "").trim()
    ) {
      fail("PURCHASE_RETURN_FIFO_PROVENANCE_INVALID");
    }
    const sourcePurchase = await tx.invoice.findFirst({
      where: {
        id: layer.sourceReferenceId,
        tenantId,
        branchId,
        type: "PURCHASE",
        status: "CONFIRMED",
        documentStatus: "POSTED"
      },
      include: { items: true }
    });
    if (!sourcePurchase || !sourcePurchase.items?.some((line: any) =>
      line.id === layer.sourceLineId && line.productId === productId
    )) {
      fail("PURCHASE_RETURN_FIFO_PROVENANCE_INVALID");
    }
    qualified.push(layer);
  }

  if (!inventoryLayerId && qualified.length > 1) {
    fail("PURCHASE_RETURN_BATCH_LAYER_AMBIGUOUS");
  }
  if (qualified.length !== 1) fail("PURCHASE_RETURN_FIFO_LAYER_NOT_FOUND");
  return qualified[0];
}

function decimal(value: unknown, code: string): Prisma.Decimal {
  try {
    const result = new Prisma.Decimal(String(value));
    if (!result.isFinite()) fail(code);
    return result;
  } catch {
    return fail(code);
  }
}

function asDate(value: unknown): Date {
  const date = value ? new Date(String(value)) : new Date();
  if (!Number.isFinite(date.getTime())) fail("RETURN_DATE_INVALID");
  return date;
}

export class ReturnPostingService {
  private static async assertOpenPeriod(tx: any, tenantId: string, date: Date): Promise<void> {
    const periods = await tx.$queryRaw(
      Prisma.sql`SELECT id, "isLocked"
        FROM "accounting_periods"
        WHERE "tenantId" = ${tenantId}
          AND "startDate" <= ${date}
          AND "endDate" >= ${date}
        ORDER BY "startDate" DESC
        FOR UPDATE`
    );
    if (periods.length === 0) fail("ACCOUNTING_PERIOD_NOT_CONFIGURED");
    if (periods.length !== 1) fail("ACCOUNTING_PERIOD_AMBIGUOUS");
    if (periods[0]?.isLocked) fail("ACCOUNTING_PERIOD_LOCKED");
  }

  private static async getAccount(tx: any, tenantId: string, code: string, name: string, type: string) {
    const account = await tx.account.upsert({
      where: { code_tenantId: { code, tenantId } },
      create: { tenantId, code, name, type, isSystem: true, balance: ZERO },
      update: {}
    });
    if (!account || account.type !== type || (code === VARIANCE_ACCOUNT.code && account.name !== VARIANCE_ACCOUNT.name)) {
      fail("SYSTEM_ACCOUNT_CODE_CONFLICT", `System account ${code} is missing or has an incompatible definition.`);
    }
    return account;
  }

  private static async postJournal(params: {
    tx: any; tenantId: string; branchId: string; returnId: string; invoiceNumber: string;
    date: Date; sourceType: string; description: string;
    lines: Array<{ accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal; description: string }>;
  }) {
    const { tx, tenantId, branchId, returnId, invoiceNumber, date, sourceType, description, lines } = params;
    const debit = lines.reduce((sum, line) => sum.plus(line.debit), ZERO);
    const credit = lines.reduce((sum, line) => sum.plus(line.credit), ZERO);
    if (!debit.equals(credit) || debit.lte(0)) fail("RETURN_JOURNAL_UNBALANCED");

    const entry = await tx.journalEntry.create({
      data: {
        date, sourceId: returnId, sourceType, referenceId: invoiceNumber, status: "POSTED",
        description, debitTotal: debit, creditTotal: credit, tenantId, branchId
      }
    });
    await tx.journalLine.createMany({
      data: lines.map((line) => ({
        tenantId, entryId: entry.id, accountId: line.accountId,
        debit: line.debit, credit: line.credit, description: line.description
      }))
    });

    const deltas = new Map<string, Prisma.Decimal>();
    for (const line of lines) {
      deltas.set(line.accountId, (deltas.get(line.accountId) || ZERO).plus(line.debit.minus(line.credit)));
    }
    const accountIds = [...deltas.keys()].sort();
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "accounts"
        WHERE "tenantId" = ${tenantId} AND id IN (${Prisma.join(accountIds)})
        ORDER BY id FOR UPDATE`
    );
    for (const accountId of accountIds) {
      await tx.account.update({
        where: { id: accountId, tenantId },
        data: { balance: { increment: deltas.get(accountId)! }, version: { increment: 1 } }
      });
    }
    return entry;
  }

  private static async lockProduct(tx: any, tenantId: string, productId: string, branchId: string) {
    const rows = await tx.$queryRaw(
      Prisma.sql`SELECT id, "stockQuantity", "tenantId" FROM products
        WHERE id = ${productId} AND "tenantId" = ${tenantId} FOR UPDATE`
    );
    const product = rows[0];
    if (!product || product.tenantId !== tenantId) fail("RETURN_PRODUCT_NOT_FOUND_OR_FORBIDDEN");
    const branch = await tx.branch.findFirst({
      where: { id: branchId, tenantId, isActive: true }, select: { id: true }
    });
    if (!branch) fail("RETURN_BRANCH_NOT_FOUND_OR_INACTIVE");
    return product;
  }

  private static async addOverrideSalesReturnLayer(params: {
    tx: any; tenantId: string; branchId: string; returnId: string; userId: string;
    userRole?: string; item: NormalizedReturnItem; payload: Record<string, any>; index: number;
    sourceLineId?: string;
  }): Promise<{ row: any; cost: Prisma.Decimal; audit: any }> {
    const { tx, tenantId, branchId, returnId, userId, userRole, item, payload, index, sourceLineId } = params;
    const permitted = await AuthorizationService.can(
      { userId, role: userRole, tenantId },
      "inventory.return.cost.override",
      { tenantId, branchId }
    );
    if (!permitted) fail("RETURN_COST_OVERRIDE_FORBIDDEN");
    const unitCost = decimal(item.unitCost, "RETURN_COST_BASIS_REQUIRED");
    const reason = String(item.costApprovalReason || payload.costApprovalReason || "").trim();
    if (!reason) fail("RETURN_COST_APPROVAL_REASON_REQUIRED");
    const batchNumber = String(item.batchNumber || `RETURN-SALE-${returnId}-${index + 1}`).trim();
    const expiryDate = item.expiryDate ? new Date(item.expiryDate) : null;
    if (expiryDate && !Number.isFinite(expiryDate.getTime())) fail("RETURN_EXPIRY_INVALID");
    const invoiceItemId = randomUUID();
    await FifoService.addStock(
      tx, item.productId, batchNumber, item.qty, unitCost.toNumber(), expiryDate,
      returnId, "RETURN_SALE", "Sales return — approved manual FIFO valuation",
      tenantId, branchId, sourceLineId
        ? `${invoiceItemId}:${sourceLineId}:OVERRIDE-${index + 1}`
        : `${invoiceItemId}:OVERRIDE-${index + 1}`
    );
    const cost = unitCost.mul(item.qty);
    return {
      row: {
        ...item, invoiceItemId, unitCost, totalCost: cost,
        note: sourceLineId
          ? `RETURN_SALE_OVERRIDE_SOURCE:${sourceLineId}`
          : `RETURN_SALE_OVERRIDE:${returnId}:${index + 1}`
      },
      cost,
      audit: {
        action: "CREATE", entity: "ReturnCostOverride", entityId: returnId,
        tenantId, branchId, userId, before: null,
        after: JSON.stringify({
          approverUserId: userId, permission: "inventory.return.cost.override",
          productId: item.productId, originalSaleItemId: sourceLineId || null,
          unitCost: unitCost.toString(), quantity: item.qty, reason
        }),
        ipAddress: "SYNC"
      }
    };
  }

  private static async allocateSalesReturn(params: {
    tx: any; tenantId: string; branchId: string; returnId: string; userId: string;
    userRole?: string; originalSaleId?: string; items: NormalizedReturnItem[];
    payload: Record<string, any>;
  }): Promise<{ rows: any[]; totalCost: Prisma.Decimal; overrideAudits: any[] }> {
    const { tx, tenantId, branchId, returnId, userId, userRole, originalSaleId, items, payload } = params;
    const rows: any[] = [];
    const overrideAudits: any[] = [];
    const processedOriginalLines = new Set<string>();
    let totalCost = ZERO;

    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      await this.lockProduct(tx, tenantId, item.productId, branchId);
      if (!originalSaleId) {
        const override = await this.addOverrideSalesReturnLayer({
          tx, tenantId, branchId, returnId, userId, userRole, item, payload, index
        });
        totalCost = totalCost.plus(override.cost);
        rows.push(override.row);
        overrideAudits.push(override.audit);
        continue;
      }

      const original = await tx.invoice.findFirst({
        where: { id: originalSaleId, tenantId, branchId, type: "SALE", documentStatus: "POSTED", status: "CONFIRMED" },
        include: { items: true }
      });
      if (!original) fail("ORIGINAL_SALE_NOT_FOUND_OR_NOT_POSTED");
      const requestedOriginalItemId = String(item.originalItemId || "");
      const candidates = original.items.filter((line: any) =>
        line.productId === item.productId && (!requestedOriginalItemId || line.id === requestedOriginalItemId)
      );
      if (candidates.length !== 1) fail("ORIGINAL_SALE_LINE_AMBIGUOUS_OR_NOT_FOUND");
      const sourceItem = candidates[0];
      if (processedOriginalLines.has(sourceItem.id)) fail("DUPLICATE_ORIGINAL_SALE_RETURN_LINE");
      processedOriginalLines.add(sourceItem.id);
      const consumptions = await tx.fifoConsumption.findMany({
        where: {
          tenantId, branchId, productId: item.productId,
          referenceId: originalSaleId, referenceType: "INVOICE", referenceLineId: sourceItem.id
        },
        include: { layer: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }]
      });
      if (!consumptions.length) {
        const overrideMarker = `RETURN_SALE_OVERRIDE_SOURCE:${sourceItem.id}`;
        const priorOverride = await tx.invoiceItem.aggregate({
          where: {
            tenantId, note: overrideMarker,
            invoice: { tenantId, type: "RETURN_SALE", documentStatus: "POSTED" }
          },
          _sum: { qty: true }
        });
        if ((priorOverride._sum.qty || 0) + item.qty > sourceItem.qty) {
          fail("SALES_RETURN_EXCEEDS_ORIGINAL_SALE_QUANTITY");
        }
        const override = await this.addOverrideSalesReturnLayer({
          tx, tenantId, branchId, returnId, userId, userRole, item, payload, index,
          sourceLineId: sourceItem.id
        });
        totalCost = totalCost.plus(override.cost);
        rows.push(override.row);
        overrideAudits.push(override.audit);
        continue;
      }

      const priorOverride = await tx.invoiceItem.aggregate({
        where: {
          tenantId, note: `RETURN_SALE_OVERRIDE_SOURCE:${sourceItem.id}`,
          invoice: { tenantId, type: "RETURN_SALE", documentStatus: "POSTED" }
        },
        _sum: { qty: true }
      });
      let remainingCapacity = Math.max(
        0,
        consumptions.reduce((sum: number, consumption: any) => sum + consumption.quantity, 0) - (priorOverride._sum.qty || 0)
      );
      let remaining = item.qty;
      for (const consumption of consumptions) {
        if (remaining <= 0) break;
        const marker = `RETURN_SALE_SOURCE:${sourceItem.id}:${consumption.layerId}`;
        const prior = await tx.invoiceItem.aggregate({
          where: {
            tenantId, note: marker,
            invoice: { tenantId, type: "RETURN_SALE", documentStatus: "POSTED" }
          },
          _sum: { qty: true }
        });
        const alreadyReturned = prior._sum.qty || 0;
        const capacity = Math.max(0, Math.min(consumption.quantity - alreadyReturned, remainingCapacity));
        const quantity = Math.min(capacity, remaining);
        if (!quantity) continue;
        const layer = consumption.layer;
        if (layer.tenantId !== tenantId || layer.productId !== item.productId || layer.branchId !== branchId) {
          fail("ORIGINAL_SALE_FIFO_PROVENANCE_SCOPE_MISMATCH");
        }
        const unitCost = new Prisma.Decimal(consumption.unitCost.toString());
        const invoiceItemId = randomUUID();
        await FifoService.addStock(
          tx, item.productId, layer.batchNumber, quantity, unitCost.toNumber(),
          layer.expiryDate, returnId, "RETURN_SALE",
          `مرتجع مبيعات — استعادة طبقة FIFO ${layer.id}`,
          tenantId, branchId, `${invoiceItemId}:${sourceItem.id}:${layer.id}:${index + 1}`
        );
        const cost = unitCost.mul(quantity);
        totalCost = totalCost.plus(cost);
        rows.push({
          ...item, invoiceItemId, qty: quantity, unitCost, totalCost: cost,
          note: marker, originalItemId: sourceItem.id, sourceLayerId: layer.id
        });
        remaining -= quantity;
        remainingCapacity -= quantity;
      }
      if (remaining > 0) fail("SALES_RETURN_EXCEEDS_UNRETURNED_FIFO_QUANTITY");
    }
    return { rows, totalCost, overrideAudits };
  }

  private static async depletePurchaseLayers(params: {
    tx: any; tenantId: string; branchId: string; returnId: string;
    originalPurchaseId?: string; items: NormalizedReturnItem[];
  }): Promise<{ rows: any[]; totalCost: Prisma.Decimal }> {
    const { tx, tenantId, branchId, returnId, originalPurchaseId, items } = params;
    const rows: any[] = [];
    let totalCost = ZERO;

    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      const product = await this.lockProduct(tx, tenantId, item.productId, branchId);
      let originalItemId = item.originalItemId || "";
      if (originalPurchaseId) {
        const original = await tx.invoice.findFirst({
          where: { id: originalPurchaseId, tenantId, branchId, type: "PURCHASE", documentStatus: "POSTED", status: "CONFIRMED" },
          include: { items: true }
        });
        if (!original) fail("ORIGINAL_PURCHASE_NOT_FOUND_OR_NOT_POSTED");
        const candidates = original.items.filter((line: any) =>
          line.productId === item.productId && (!originalItemId || line.id === originalItemId)
        );
        if (candidates.length !== 1) fail("ORIGINAL_PURCHASE_LINE_AMBIGUOUS_OR_NOT_FOUND");
        originalItemId = candidates[0].id;
      } else {
        const selectedLayer = await resolveUnlinkedPurchaseReturnLayer(tx, {
          tenantId,
          branchId,
          productId: item.productId,
          inventoryLayerId: item.inventoryLayerId,
          batchNumber: item.batchNumber,
          expiryDate: item.expiryDate
        });
        item.inventoryLayerId = selectedLayer.id;
      }

      const branchInventoryBefore = await tx.branchInventory.findUnique({
        where: { branchId_productId: { branchId, productId: item.productId } },
        select: { stockQuantity: true }
      });
      if (!branchInventoryBefore) fail("BRANCH_INVENTORY_NOT_INITIALIZED");
      const branchLayerBefore = await tx.inventoryLayer.aggregate({
        where: { tenantId, branchId, productId: item.productId },
        _sum: { quantityRemaining: true }
      });
      if (branchInventoryBefore.stockQuantity !== (branchLayerBefore._sum.quantityRemaining ?? 0)) {
        fail("BRANCH_INVENTORY_LAYER_MISMATCH");
      }

      const layers = await tx.$queryRaw(
        Prisma.sql`SELECT l.id, l."batchId", l."batchNumber", l."quantityRemaining",
            l."unitCost", l."expiryDate", l."sourceReferenceId", l."sourceReferenceType",
            l."sourceLineId", b."stockQuantity" AS "batchStock"
          FROM inventory_layers l
          JOIN inventory_batches b ON b.id = l."batchId" AND b."tenantId" = l."tenantId"
         WHERE l."tenantId" = ${tenantId}
           AND l."branchId" = ${branchId}
           AND l."productId" = ${item.productId}
           AND l."quantityRemaining" > 0
           AND (${item.inventoryLayerId || null}::text IS NULL OR l.id = ${item.inventoryLayerId || null})
           AND (${item.batchNumber || null}::text IS NULL OR l."batchNumber" = ${item.batchNumber || null})
           AND (${item.expiryDate ? new Date(item.expiryDate) : null}::timestamp IS NULL OR
                l."expiryDate" = ${item.expiryDate ? new Date(item.expiryDate) : null})
           AND (${originalPurchaseId || null}::text IS NULL OR
                (l."sourceReferenceId" = ${originalPurchaseId} AND l."sourceReferenceType" = 'INVOICE'
                 AND l."sourceLineId" = ${originalItemId}))
         ORDER BY l."expiryDate" ASC NULLS LAST, l."createdAt" ASC, l.id ASC
         FOR UPDATE OF l, b`
      ) as any[];
      if (!layers.length) fail("PURCHASE_RETURN_FIFO_LAYER_NOT_FOUND");
      let remaining = item.qty;
      const lineDiscount = decimal(item.discount ?? 0, "RETURN_ITEM_DISCOUNT_INVALID")
        .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      let remainingDiscount = lineDiscount;
      if (Number(product.stockQuantity) < item.qty) fail("INSUFFICIENT_STOCK");
      const touchedBatchIds = new Set<string>();
      const batchTaken = new Map<string, number>();
      const batchInitialStock = new Map<string, number>();
      const batchCurrentStock = new Map<string, number>();
      for (const layer of layers) {
        if (remaining <= 0) break;
        const quantity = Math.min(Number(layer.quantityRemaining), remaining);
        if (quantity <= 0) continue;
        const isFinalLayerAllocation = quantity === remaining;
        const proportionalDiscount = lineDiscount.mul(quantity).div(item.qty)
          .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
        const allocatedDiscount = isFinalLayerAllocation || proportionalDiscount.greaterThan(remainingDiscount)
          ? remainingDiscount
          : proportionalDiscount;
        remainingDiscount = remainingDiscount.minus(allocatedDiscount);
        const unitCost = new Prisma.Decimal(String(layer.unitCost));
        if (!unitCost.isFinite() || unitCost.lte(0)) fail("FIFO_INVALID_LAYER_COST");
        const currentBatchStock = batchCurrentStock.get(layer.batchId) ?? Number(layer.batchStock);
        if (currentBatchStock < quantity) fail("FIFO_BATCH_STOCK_MISMATCH");
        const nextLayerQty = Number(layer.quantityRemaining) - quantity;
        await tx.inventoryLayer.update({ where: { id: layer.id }, data: { quantityRemaining: nextLayerQty } });
        await tx.inventoryMovement.create({
          data: {
            tenantId, branchId, productId: item.productId, batchId: layer.batchId,
            qty: -quantity, type: "STOCK_OUT", referenceId: returnId,
            referenceType: "RETURN_PURCHASE", reason: `مرتجع مشتريات — خصم طبقة FIFO ${layer.id}`,
            previousStock: currentBatchStock, currentStock: currentBatchStock - quantity
          }
        });
        batchCurrentStock.set(layer.batchId, currentBatchStock - quantity);
        touchedBatchIds.add(layer.batchId);
        batchInitialStock.set(layer.batchId, Number(layer.batchStock));
        batchTaken.set(layer.batchId, (batchTaken.get(layer.batchId) || 0) + quantity);
        const invoiceItemId = randomUUID();
        await tx.fifoConsumption.create({
          data: {
            tenantId, branchId, productId: item.productId, layerId: layer.id,
            referenceId: returnId, referenceType: "RETURN_PURCHASE",
            referenceLineId: invoiceItemId, quantity, unitCost,
            totalCost: unitCost.mul(quantity),
            idempotencyKey: `RETURN_PURCHASE:${returnId}:${index + 1}:${layer.id}`
          }
        });
        const cost = unitCost.mul(quantity);
        totalCost = totalCost.plus(cost);
        rows.push({
          ...item, invoiceItemId, qty: quantity, unitCost, totalCost: cost,
          discount: allocatedDiscount,
          note: `RETURN_PURCHASE_SOURCE:${layer.id}`, sourceLayerId: layer.id
        });
        remaining -= quantity;
      }
      if (remaining > 0) fail("PURCHASE_RETURN_EXCEEDS_SPECIFIC_FIFO_LAYERS");
      if (!remainingDiscount.isZero()) fail("RETURN_ITEM_DISCOUNT_ALLOCATION_MISMATCH");

      for (const batchId of touchedBatchIds) {
        const remainingBatchLayers = await tx.inventoryLayer.findMany({
          where: { tenantId, productId: item.productId, batchId, quantityRemaining: { gt: 0 } },
          select: { quantityRemaining: true, unitCost: true }
        });
        const batchQty = remainingBatchLayers.reduce((sum: number, layer: any) => sum + layer.quantityRemaining, 0);
        const batchValue = remainingBatchLayers.reduce(
          (sum: Prisma.Decimal, layer: any) => sum.plus(new Prisma.Decimal(layer.unitCost.toString()).mul(layer.quantityRemaining)),
          ZERO
        );
        const expectedBatchQty = (batchInitialStock.get(batchId) || 0) - (batchTaken.get(batchId) || 0);
        if (expectedBatchQty !== batchQty) fail("FIFO_BATCH_LAYER_QUANTITY_MISMATCH");
        await tx.inventoryBatch.update({
          where: { id: batchId },
          data: {
            ...(batchQty > 0 ? { cost: batchValue.div(batchQty) } : {}),
            stockQuantity: batchQty,
            version: { increment: 1 }
          }
        });
      }
      const branchLayers = await tx.inventoryLayer.aggregate({
        where: { tenantId, branchId, productId: item.productId }, _sum: { quantityRemaining: true }
      });
      const remainingQty = branchLayers._sum.quantityRemaining ?? 0;
      if (branchInventoryBefore.stockQuantity < item.qty) fail("INSUFFICIENT_BRANCH_STOCK");
      await tx.branchInventory.update({
        where: { branchId_productId: { branchId, productId: item.productId } },
        data: { stockQuantity: remainingQty }
      });
      const updatedProduct = await tx.product.update({
        where: { id: item.productId, tenantId },
        data: { stockQuantity: { decrement: item.qty }, version: { increment: 1 } }
      });
      if (updatedProduct.stockQuantity < 0) fail("NEGATIVE_STOCK_FORBIDDEN");
    }
    return { rows, totalCost };
  }

  static async execute(params: ReturnScope): Promise<PerMutationResult> {
    const { mutation, tenantId, branchId, userId, userRole, tx, version } = params;
    if (!branchId) fail("RETURN_BRANCH_REQUIRED");
    const entity = String(mutation.entity || "").toUpperCase();
    const payload = (mutation.payload || {}) as Record<string, any>;
    const data = payload.return && typeof payload.return === "object" ? payload.return : payload;
    const returnId = String(data.returnId || data.id || mutation.entityId || "").trim();
    if (!returnId || (mutation.entityId && mutation.entityId !== returnId)) fail("RETURN_ID_MISMATCH");
    const isSales = entity === "SALES_RETURN";
    const normalized = isSales
      ? ReturnSyncService.normalizeSalesReturn(data)
      : ReturnSyncService.normalizePurchaseReturn(data);
    if (normalized.returnId !== returnId) fail("RETURN_ID_MISMATCH");
    const originalId = isSales
      ? (normalized as any).originalSaleId
      : (normalized as any).originalPurchaseId;
    const date = asDate(data.date);
    const invoiceNumber = String(data.invoiceNumber || data.returnNumber || `RET-${returnId}`).trim();
    if (!invoiceNumber) fail("RETURN_NUMBER_REQUIRED");
    const existing = await tx.invoice.findFirst({
      where: { tenantId, OR: [{ id: returnId }, { clientRefId: returnId }, { invoiceNumber }] },
      select: { id: true }
    });
    if (existing) fail("RETURN_ALREADY_EXISTS");

    await this.assertOpenPeriod(tx, tenantId, date);

    const requestedPartnerId = isSales ? (normalized as any).customerId : (normalized as any).supplierId;
    let originalInvoice: any = null;
    if (originalId) {
      originalInvoice = await tx.invoice.findFirst({
        where: {
          id: originalId, tenantId, branchId,
          type: isSales ? "SALE" : "PURCHASE",
          status: "CONFIRMED", documentStatus: "POSTED"
        }
      });
      if (!originalInvoice) fail(isSales ? "ORIGINAL_SALE_NOT_FOUND_OR_NOT_POSTED" : "ORIGINAL_PURCHASE_NOT_FOUND_OR_NOT_POSTED");
    }

    const rawPaymentStatus = originalInvoice
      ? originalInvoice.paymentStatus
      : (data.paymentStatus ?? data.settlementStatus);
    if (!originalInvoice && rawPaymentStatus === undefined) fail("RETURN_SETTLEMENT_MODE_REQUIRED");
    const paymentStatus = String(rawPaymentStatus || "UNPAID").toUpperCase();
    if (!["PAID", "CASH", "UNPAID"].includes(paymentStatus)) fail("RETURN_SETTLEMENT_MODE_INVALID");
    const isCash = paymentStatus === "PAID" || paymentStatus === "CASH";

    // A linked return must use the original invoice's trusted partner identity.
    // Unlinked cash returns may legitimately have no customer/supplier record.
    let partnerId: string | null = originalInvoice
      ? (originalInvoice.partnerId || null)
      : (requestedPartnerId || null);
    const cashPartnerLabel = isSales ? "عميل نقدي" : "مورد نقدي";
    if (partnerId === cashPartnerLabel) partnerId = null;
    if (originalInvoice?.partnerId && requestedPartnerId && requestedPartnerId !== originalInvoice.partnerId) {
      fail("RETURN_PARTNER_MISMATCH");
    }
    if (!partnerId && !isCash) fail(isSales ? "RETURN_CUSTOMER_REQUIRED" : "RETURN_SUPPLIER_REQUIRED");
    if (partnerId) {
      const partner = isSales
        ? await tx.customer.findFirst({ where: { id: partnerId, tenantId }, select: { id: true } })
        : await tx.supplier.findFirst({ where: { id: partnerId, tenantId }, select: { id: true } });
      if (!partner) fail(isSales ? "RETURN_CUSTOMER_NOT_FOUND" : "RETURN_SUPPLIER_NOT_FOUND");
    }

    const items = normalized.items;
    const itemSubtotal = items.reduce((sum, item) => {
      const lineAmount = decimal(item.unitPrice, "RETURN_UNIT_PRICE_INVALID").mul(item.qty);
      const lineDiscount = isSales ? ZERO : decimal((item as any).discount ?? 0, "RETURN_ITEM_DISCOUNT_INVALID")
        .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      if (lineDiscount.gt(lineAmount)) fail("RETURN_ITEM_DISCOUNT_INVALID");
      return sum.plus(lineAmount.minus(lineDiscount));
    }, ZERO);
    const subtotalAmount = isSales
      ? itemSubtotal
      : decimal((normalized as any).subtotalAmount ?? itemSubtotal, "RETURN_SUBTOTAL_INVALID");
    const discountAmount = isSales ? ZERO : decimal((normalized as any).discountAmount ?? 0, "RETURN_DISCOUNT_INVALID");
    const taxAmount = isSales ? ZERO : decimal((normalized as any).taxAmount ?? 0, "RETURN_TAX_INVALID");
    const otherFees = isSales ? ZERO : decimal((normalized as any).otherFees ?? 0, "RETURN_FEES_INVALID");
    if (subtotalAmount.minus(itemSubtotal).abs().greaterThan(TOLERANCE) ||
        discountAmount.gt(subtotalAmount) ||
        subtotalAmount.minus(discountAmount).plus(taxAmount).plus(otherFees).minus(normalized.totalAmount).abs().greaterThan(TOLERANCE)) {
      fail("RETURN_TOTAL_MISMATCH");
    }

    const allocation = isSales
      ? await this.allocateSalesReturn({ tx, tenantId, branchId, returnId, userId, userRole, originalSaleId: originalId, items, payload: data })
      : await this.depletePurchaseLayers({ tx, tenantId, branchId, returnId, originalPurchaseId: originalId, items });
    const valuationRows = allocation.rows;
    const totalCost = allocation.totalCost;
    const overrideAudits: any[] = (allocation as { overrideAudits?: any[] }).overrideAudits || [];

    const settlementAmount = new Prisma.Decimal(normalized.totalAmount.toString());
    const invoiceType = isSales ? "RETURN_SALE" : "RETURN_PURCHASE";

    const invoice = await tx.invoice.create({
      data: {
        id: returnId, clientRefId: returnId, invoiceNumber, date, type: invoiceType,
        partnerId, partnerType: isSales ? "CUSTOMER" : "SUPPLIER",
        subtotalAmount,
        discountPercent: isSales ? ZERO : decimal((normalized as any).discountPercent ?? 0, "RETURN_DISCOUNT_PERCENT_INVALID"),
        discountAmount,
        // When the client has no authoritative rate, omit it and let the
        // existing Prisma schema default apply instead of fabricating 0%.
        ...(!isSales && (normalized as any).taxRatePercent !== undefined
          ? { taxRatePercent: decimal((normalized as any).taxRatePercent, "RETURN_TAX_RATE_INVALID") }
          : {}),
        taxAmount,
        totalAmount: settlementAmount,
        status: "CONFIRMED", paymentStatus: isCash ? "PAID" : "UNPAID",
        paidAmount: isCash ? settlementAmount : ZERO,
        documentStatus: "POSTED", isSynced: true, tenantId, branchId
      }
    });

    await tx.invoiceItem.createMany({
      data: valuationRows.map((row: any) => ({
        id: row.invoiceItemId, invoiceId: returnId, tenantId, productId: row.productId,
        qty: row.qty, price: row.unitPrice, cost: row.unitCost,
        total: new Prisma.Decimal(String(row.unitPrice)).mul(row.qty).minus(
          isSales ? ZERO : decimal((row as any).discount ?? 0, "RETURN_ITEM_DISCOUNT_INVALID")
        ), note: row.note || null
      }))
    });

    const cash = await this.getAccount(tx, tenantId, "101001", "الصندوق النقدي", "ASSET");
    const receivables = await this.getAccount(tx, tenantId, "101002", "ذمم العملاء المدينة", "ASSET");
    const inventory = await this.getAccount(tx, tenantId, "101003", "مخزون الأدوية والمواد الطبية", "ASSET");
    const revenue = await this.getAccount(tx, tenantId, "401001", "إيرادات المبيعات الدوائية", "REVENUE");
    const cogs = await this.getAccount(tx, tenantId, "501001", "تكلفة المبيعات (COGS)", "EXPENSE");
    const payables = await this.getAccount(tx, tenantId, "201001", "ذمم الموردين الدائنة", "LIABILITY");
    const lines: Array<{ accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal; description: string }> = [];
    const valuationCost = totalCost;

    if (isSales) {
      lines.push({ accountId: revenue.id, debit: settlementAmount, credit: ZERO, description: `عكس إيراد مرتجع المبيعات #${invoiceNumber}` });
      lines.push({ accountId: isCash ? cash.id : receivables.id, debit: ZERO, credit: settlementAmount, description: `تسوية مرتجع المبيعات #${invoiceNumber}` });
      if (valuationCost.gt(0)) {
        lines.push({ accountId: inventory.id, debit: valuationCost, credit: ZERO, description: `استعادة مخزون مرتجع المبيعات #${invoiceNumber}` });
        lines.push({ accountId: cogs.id, debit: ZERO, credit: valuationCost, description: `عكس تكلفة المبيعات #${invoiceNumber}` });
      }
    } else {
      lines.push({ accountId: isCash ? cash.id : payables.id, debit: settlementAmount, credit: ZERO, description: `تسوية مرتجع المشتريات #${invoiceNumber}` });
      lines.push({ accountId: inventory.id, debit: ZERO, credit: valuationCost, description: `تخفيض تكلفة المخزون لمرتجع المشتريات #${invoiceNumber}` });
      const variance = settlementAmount.minus(valuationCost);
      if (!variance.isZero()) {
        const varianceAccount = await this.getAccount(
          tx, tenantId, VARIANCE_ACCOUNT.code, VARIANCE_ACCOUNT.name, VARIANCE_ACCOUNT.type
        );
        lines.push({
          accountId: varianceAccount.id,
          debit: variance.lt(0) ? variance.abs() : ZERO,
          credit: variance.gt(0) ? variance : ZERO,
          description: `فروقات أسعار مرتجعات المشتريات #${invoiceNumber}`
        });
      }
    }

    const journal = await this.postJournal({
      tx, tenantId, branchId, returnId, invoiceNumber, date,
      sourceType: invoiceType, description: isSales ? "قيد مرتجع مبيعات" : "قيد مرتجع مشتريات",
      lines
    });

    // Mirror the established sales/purchase workflows: credit returns reduce
    // the partner balance, while cash returns do not affect the partner subledger.
    if (!isCash && partnerId) {
      if (isSales) {
        await tx.customer.update({
          where: { id: partnerId, tenantId },
          data: { balance: { decrement: settlementAmount } }
        });
      } else {
        await tx.supplier.update({
          where: { id: partnerId, tenantId },
          data: { balance: { decrement: settlementAmount } }
        });
      }
    }
    await tx.auditLog.create({
      data: {
        userId, action: "POST_JOURNAL", entity: "Invoice", entityId: returnId,
        before: originalInvoice ? JSON.stringify({ originalInvoiceId: originalId }) : null,
        after: JSON.stringify({
          type: invoiceType, invoiceNumber, totalAmount: settlementAmount.toString(),
          inventoryCost: valuationCost.toString(), variance: isSales ? "0" : settlementAmount.minus(valuationCost).toString(),
          originalInvoiceId: originalId || null, journalId: journal.id
        }),
        ipAddress: "SYNC", tenantId, branchId
      }
    });
    for (const audit of overrideAudits) {
      await tx.auditLog.create({ data: audit });
    }

    return {
      id: mutation.id, mutationId: mutation.id, status: "SUCCESS", success: true,
      serverVersion: version + 1, processedAt: new Date().toISOString(),
      details: {
        invoiceId: invoice.id, invoiceNumber, type: invoiceType,
        journalId: journal.id, totalAmount: settlementAmount.toString(),
        inventoryCost: valuationCost.toString(),
        variance: isSales ? "0" : settlementAmount.minus(valuationCost).toString()
      }
    };
  }
}
