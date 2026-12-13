import { Prisma } from "@prisma/client";
import { AuthorizationService } from "../../../services/rbac/authorization.service.js";
import { SyncEffect } from "../../sync/sync.types.js";

interface InvoiceCancellationScope {
  tx: Prisma.TransactionClient;
  tenantId: string;
  branchId: string;
  userId: string;
  userRole?: string;
}

interface InvoiceCancellationInput {
  invoiceId: string;
  reason?: string | null;
}

const ZERO = new Prisma.Decimal(0);

function fail(code: string, message = code): never {
  const error: any = new Error(message);
  error.code = code;
  throw error;
}

export class InvoiceCancellationService {
  private static async assertOpenPeriod(tx: Prisma.TransactionClient, tenantId: string, postingDate: Date): Promise<void> {
    const periods = await tx.$queryRaw<Array<{ id: string; isLocked: boolean }>>(
      Prisma.sql`SELECT id, "isLocked" FROM "accounting_periods"
        WHERE "tenantId" = ${tenantId} AND "startDate" <= ${postingDate} AND "endDate" >= ${postingDate}
        ORDER BY "startDate" DESC FOR UPDATE`
    );
    if (periods.length === 0) fail("ACCOUNTING_PERIOD_NOT_CONFIGURED");
    if (periods.length !== 1) fail("ACCOUNTING_PERIOD_AMBIGUOUS");
    if (periods[0]?.isLocked) fail("ACCOUNTING_PERIOD_LOCKED");
  }

  private static async refreshBatchCost(tx: Prisma.TransactionClient, batchId: string, tenantId: string): Promise<void> {
    const layers = await tx.inventoryLayer.findMany({
      where: { batchId, tenantId, quantityRemaining: { gt: 0 } },
      select: { quantityRemaining: true, unitCost: true }
    });
    const quantity = layers.reduce((sum, layer) => sum + layer.quantityRemaining, 0);
    if (quantity === 0) return;
    const value = layers.reduce(
      (sum, layer) => sum.plus(new Prisma.Decimal(layer.unitCost.toString()).mul(layer.quantityRemaining)),
      ZERO
    );
    await tx.inventoryBatch.update({
      where: { id: batchId, tenantId },
      data: { cost: value.div(quantity) }
    });
  }

  private static async reverseSaleInventory(
    tx: Prisma.TransactionClient,
    invoice: { id: string; tenantId: string; branchId: string | null; invoiceNumber: string }
  ): Promise<number> {
    const { id: invoiceId, tenantId, branchId } = invoice;
    if (!branchId) fail("INVOICE_BRANCH_REQUIRED");
    const consumptions = await tx.fifoConsumption.findMany({
      where: { tenantId, branchId, referenceId: invoiceId, referenceType: "INVOICE" },
      orderBy: [{ productId: "asc" }, { layerId: "asc" }, { id: "asc" }]
    });
    if (consumptions.length === 0) fail("INVOICE_FIFO_PROVENANCE_MISSING");
    const productIds = [...new Set(consumptions.map(row => row.productId))].sort();
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "products" WHERE "tenantId" = ${tenantId}
        AND id IN (${Prisma.join(productIds)}) ORDER BY id FOR UPDATE`
    );

    const totals = new Map<string, number>();
    for (const row of consumptions) totals.set(row.layerId, (totals.get(row.layerId) || 0) + row.quantity);
    let reversedUnits = 0;
    for (const [layerId, quantity] of [...totals.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const layer = await tx.inventoryLayer.findFirst({
        where: { id: layerId, tenantId, branchId },
        select: { id: true, productId: true, batchId: true }
      });
      if (!layer || !Number.isSafeInteger(quantity) || quantity <= 0) fail("INVOICE_FIFO_PROVENANCE_INVALID");
      const batch = await tx.inventoryBatch.findFirst({ where: { id: layer.batchId, tenantId, productId: layer.productId } });
      if (!batch) fail("INVOICE_FIFO_BATCH_NOT_FOUND");
      const branchInventory = await tx.branchInventory.findUnique({
        where: { branchId_productId: { branchId, productId: layer.productId } }
      });
      if (!branchInventory) fail("BRANCH_INVENTORY_NOT_INITIALIZED");

      await tx.inventoryLayer.update({ where: { id: layer.id }, data: { quantityRemaining: { increment: quantity } } });
      await tx.inventoryBatch.update({
        where: { id: batch.id, tenantId },
        data: { stockQuantity: { increment: quantity }, version: { increment: 1 } }
      });
      await tx.product.update({
        where: { id: layer.productId, tenantId },
        data: { stockQuantity: { increment: quantity }, version: { increment: 1 } }
      });
      await tx.branchInventory.update({
        where: { branchId_productId: { branchId, productId: layer.productId } },
        data: { stockQuantity: { increment: quantity } }
      });
      await tx.inventoryMovement.create({
        data: {
          tenantId, branchId, productId: layer.productId, batchId: batch.id,
          qty: quantity, type: "STOCK_IN", referenceId: invoiceId,
          referenceType: "INVOICE_CANCELLATION",
          reason: `عكس صرف فاتورة ${invoice.invoiceNumber}`,
          previousStock: batch.stockQuantity, currentStock: batch.stockQuantity + quantity
        }
      });
      await this.refreshBatchCost(tx, batch.id, tenantId);
      reversedUnits += quantity;
    }
    return reversedUnits;
  }

  private static async reversePurchaseInventory(
    tx: Prisma.TransactionClient,
    invoice: { id: string; tenantId: string; branchId: string | null; invoiceNumber: string }
  ): Promise<number> {
    const { id: invoiceId, tenantId, branchId } = invoice;
    if (!branchId) fail("INVOICE_BRANCH_REQUIRED");
    const layers = await tx.inventoryLayer.findMany({
      where: { tenantId, branchId, sourceReferenceId: invoiceId, sourceReferenceType: "INVOICE" },
      orderBy: [{ productId: "asc" }, { id: "asc" }]
    });
    if (layers.length === 0) fail("INVOICE_FIFO_PROVENANCE_MISSING");
    const productIds = [...new Set(layers.map(row => row.productId))].sort();
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "products" WHERE "tenantId" = ${tenantId}
        AND id IN (${Prisma.join(productIds)}) ORDER BY id FOR UPDATE`
    );

    let reversedUnits = 0;
    for (const layer of layers) {
      if (layer.quantityRemaining !== layer.quantityInitial) {
        fail("INVOICE_CANCELLATION_INVENTORY_DEPENDENCY", "لا يمكن إلغاء فاتورة الشراء لأن كمية من طبقاتها استُهلكت في حركات لاحقة.");
      }
      const quantity = layer.quantityRemaining;
      if (!Number.isSafeInteger(quantity) || quantity <= 0) fail("INVOICE_FIFO_PROVENANCE_INVALID");
      const batch = await tx.inventoryBatch.findFirst({ where: { id: layer.batchId, tenantId, productId: layer.productId } });
      if (!batch || batch.stockQuantity < quantity) fail("INVOICE_FIFO_BATCH_STOCK_MISMATCH");
      const product = await tx.product.findFirst({ where: { id: layer.productId, tenantId }, select: { stockQuantity: true } });
      const branchInventory = await tx.branchInventory.findUnique({
        where: { branchId_productId: { branchId, productId: layer.productId } }
      });
      if (!product || product.stockQuantity < quantity) fail("INVOICE_PRODUCT_STOCK_MISMATCH");
      if (!branchInventory || branchInventory.stockQuantity < quantity) fail("INVOICE_BRANCH_STOCK_MISMATCH");

      await tx.inventoryLayer.update({ where: { id: layer.id }, data: { quantityRemaining: 0 } });
      await tx.inventoryBatch.update({
        where: { id: batch.id, tenantId },
        data: { stockQuantity: { decrement: quantity }, version: { increment: 1 } }
      });
      await tx.product.update({
        where: { id: layer.productId, tenantId },
        data: { stockQuantity: { decrement: quantity }, version: { increment: 1 } }
      });
      await tx.branchInventory.update({
        where: { branchId_productId: { branchId, productId: layer.productId } },
        data: { stockQuantity: { decrement: quantity } }
      });
      await tx.inventoryMovement.create({
        data: {
          tenantId, branchId, productId: layer.productId, batchId: batch.id,
          qty: -quantity, type: "STOCK_OUT", referenceId: invoiceId,
          referenceType: "INVOICE_CANCELLATION",
          reason: `عكس استلام فاتورة مشتريات ${invoice.invoiceNumber}`,
          previousStock: batch.stockQuantity, currentStock: batch.stockQuantity - quantity
        }
      });
      await this.refreshBatchCost(tx, batch.id, tenantId);
      reversedUnits += quantity;
    }
    return reversedUnits;
  }

  private static async assertNoLinkedSalesReturns(
    tx: Prisma.TransactionClient,
    invoice: { id: string; invoiceNumber: string; tenantId: string; branchId: string | null; items: Array<{ id: string; note: string | null }> }
  ): Promise<void> {
    const sourceIdentifiers = [invoice.id, invoice.invoiceNumber, ...invoice.items.map(item => item.id)];
    const postedReturns = await tx.invoice.findMany({
      where: {
        tenantId: invoice.tenantId,
        branchId: invoice.branchId,
        type: "RETURN_SALE",
        status: { not: "CANCELLED" },
        documentStatus: "POSTED"
      },
      select: { id: true, items: { select: { note: true } } }
    });
    const linkedByInvoiceItemNote = postedReturns.some(returnInvoice =>
      returnInvoice.items.some(item =>
        typeof item.note === "string" && sourceIdentifiers.some(identifier => item.note!.includes(identifier))
      )
    );

    const [returnMovements, returnConsumptions, returnLayers] = await Promise.all([
      tx.inventoryMovement.findMany({
        where: {
          tenantId: invoice.tenantId,
          branchId: invoice.branchId,
          type: "RETURN",
          OR: [
            { referenceId: invoice.id },
            { reason: { contains: invoice.id } },
            { reason: { contains: invoice.invoiceNumber } }
          ]
        },
        select: { id: true },
        take: 1
      }),
      tx.fifoConsumption.findMany({
        where: {
          tenantId: invoice.tenantId,
          branchId: invoice.branchId,
          referenceId: invoice.id,
          referenceType: { in: ["RETURN_SALE", "SALE_RETURN"] }
        },
        select: { id: true },
        take: 1
      }),
      tx.inventoryLayer.findMany({
        where: {
          tenantId: invoice.tenantId,
          branchId: invoice.branchId,
          sourceReferenceId: invoice.id,
          sourceReferenceType: { in: ["RETURN_SALE", "SALE_RETURN"] }
        },
        select: { id: true },
        take: 1
      })
    ]);

    if (linkedByInvoiceItemNote || returnMovements.length > 0 ||
        returnConsumptions.length > 0 || returnLayers.length > 0) {
      fail("INVOICE_HAS_LINKED_RETURNS", "لا يمكن إلغاء فاتورة البيع لوجود مرتجع مبيعات مرحّل مرتبط بها.");
    }
  }

  static async cancel(scope: InvoiceCancellationScope, input: InvoiceCancellationInput) {
    const { tx, tenantId, branchId, userId, userRole } = scope;
    if (!tenantId?.trim() || !branchId?.trim() || !userId?.trim()) fail("INVOICE_CANCELLATION_CONTEXT_REQUIRED");
    if (!input.invoiceId?.trim()) fail("INVOICE_ID_REQUIRED");

    const locked = await tx.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT id FROM "invoices" WHERE id = ${input.invoiceId}
        AND "tenantId" = ${tenantId} AND "branchId" = ${branchId} FOR UPDATE`
    );
    if (locked.length !== 1) fail("INVOICE_NOT_FOUND_OR_FORBIDDEN");
    const invoice = await tx.invoice.findFirst({
      where: { id: input.invoiceId, tenantId, branchId }, include: { items: true }
    });
    if (!invoice) fail("INVOICE_NOT_FOUND_OR_FORBIDDEN");
    if (invoice.type !== "SALE" && invoice.type !== "PURCHASE") fail("INVOICE_TYPE_NOT_CANCELLABLE");

    const permission = invoice.type === "SALE" ? "sales.invoice.delete" : "purchases.invoice.delete";
    if (!(await AuthorizationService.can({ userId, role: userRole, tenantId }, permission, { tenantId, branchId }))) {
      fail("PERMISSION_DENIED");
    }
    if (invoice.status === "CANCELLED") {
      return { invoiceId: invoice.id, status: "CANCELLED", alreadyCancelled: true, reversed: false };
    }

    const activeAllocations = await tx.invoicePaymentAllocation.count({
      where: { tenantId, invoiceId: invoice.id, status: "ACTIVE" }
    });
    if (activeAllocations > 0) fail("INVOICE_HAS_ACTIVE_PAYMENT_ALLOCATIONS");

    let partnerReversalAmount = ZERO;
    const isPosted = invoice.documentStatus === "POSTED" || invoice.status === "CONFIRMED";
    if (!isPosted) {
      const updated = await tx.invoice.update({ where: { id: invoice.id, tenantId }, data: { status: "CANCELLED" } });
      await tx.auditLog.create({
        data: {
          userId, action: "UPDATE", entity: "Invoice", entityId: invoice.id,
          before: JSON.stringify({ status: invoice.status, documentStatus: invoice.documentStatus }),
          after: JSON.stringify({
            status: updated.status, documentStatus: updated.documentStatus,
            partnerReversalAmount: partnerReversalAmount.toString(),
            cancellationReason: input.reason || null
          }),
          ipAddress: "SYNC", tenantId, branchId
        }
      });
      return {
        invoiceId: invoice.id, status: "CANCELLED", alreadyCancelled: false, reversed: false,
        effects: [{ entity: "INVOICE", entityId: updated.id, operation: "CANCEL", payload: updated } as SyncEffect]
      };
    }

    if (invoice.type === "SALE") {
      await this.assertNoLinkedSalesReturns(tx, invoice);
    }

    if (invoice.partnerId) {
      const paymentStatus = String(invoice.paymentStatus);
      const totalAmount = new Prisma.Decimal(invoice.totalAmount.toString());
      if (!totalAmount.isFinite() || totalAmount.isNegative()) fail("INVOICE_TOTAL_AMOUNT_INVALID");

      if (paymentStatus === "UNPAID") {
        partnerReversalAmount = totalAmount;
      } else if (paymentStatus === "PARTIALLY_PAID" || paymentStatus === "PARTIAL") {
        if (invoice.paidAmount === null || invoice.paidAmount === undefined) {
          fail("INVOICE_PARTIAL_PAID_AMOUNT_REQUIRED");
        }
        const paidAmount = new Prisma.Decimal(invoice.paidAmount.toString());
        if (!paidAmount.isFinite() || paidAmount.isNegative() || paidAmount.greaterThan(totalAmount)) {
          fail("INVOICE_PARTIAL_PAID_AMOUNT_INVALID");
        }
        partnerReversalAmount = totalAmount.minus(paidAmount);
      } else if (paymentStatus !== "PAID" && paymentStatus !== "CASH") {
        fail("INVOICE_PAYMENT_STATUS_UNSUPPORTED");
      }

      if (partnerReversalAmount.greaterThan(ZERO)) {
        if (invoice.type === "SALE") {
          if (invoice.partnerType && invoice.partnerType !== "CUSTOMER") fail("INVOICE_PARTNER_TYPE_MISMATCH");
          const lockedCustomers = await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT id FROM "customers"
              WHERE id = ${invoice.partnerId} AND "tenantId" = ${tenantId}
              FOR UPDATE`
          );
          if (lockedCustomers.length !== 1) fail("INVOICE_PARTNER_NOT_FOUND_OR_FORBIDDEN");
          await tx.customer.update({
            where: { id: invoice.partnerId, tenantId },
            data: { balance: { decrement: partnerReversalAmount } }
          });
        } else {
          if (invoice.partnerType && invoice.partnerType !== "SUPPLIER") fail("INVOICE_PARTNER_TYPE_MISMATCH");
          const lockedSuppliers = await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT id FROM "suppliers"
              WHERE id = ${invoice.partnerId} AND "tenantId" = ${tenantId}
              FOR UPDATE`
          );
          if (lockedSuppliers.length !== 1) fail("INVOICE_PARTNER_NOT_FOUND_OR_FORBIDDEN");
          await tx.supplier.update({
            where: { id: invoice.partnerId, tenantId },
            data: { balance: { decrement: partnerReversalAmount } }
          });
        }
      }
    }

    // The reversal is a new accounting event: validate and persist it on the same server timestamp.
    const cancellationDate = new Date();
    await this.assertOpenPeriod(tx, tenantId, cancellationDate);
    const originalJournal = await tx.journalEntry.findFirst({
      where: { sourceId: invoice.id, sourceType: "INVOICE", tenantId, branchId, status: "POSTED" },
      include: { lines: true }
    });
    if (!originalJournal || originalJournal.lines.length < 2) fail("INVOICE_JOURNAL_ENTRY_MISSING");
    const existingReversal = await tx.journalEntry.findFirst({
      where: { tenantId, reversalOfId: originalJournal.id }, select: { id: true }
    });
    if (existingReversal) fail("INVOICE_CANCELLATION_STATE_INCONSISTENT");

    const originalDebit = new Prisma.Decimal(originalJournal.debitTotal.toString());
    const originalCredit = new Prisma.Decimal(originalJournal.creditTotal.toString());
    if (!originalDebit.equals(originalCredit)) fail("INVOICE_ORIGINAL_JOURNAL_UNBALANCED");
    const reversalLines = originalJournal.lines.map(line => ({
      tenantId, accountId: line.accountId,
      debit: new Prisma.Decimal(line.credit.toString()),
      credit: new Prisma.Decimal(line.debit.toString()),
      description: `عكس: ${line.description || invoice.invoiceNumber}`
    }));
    const reversalDebit = reversalLines.reduce((sum, line) => sum.plus(line.debit), ZERO);
    const reversalCredit = reversalLines.reduce((sum, line) => sum.plus(line.credit), ZERO);
    if (!reversalDebit.equals(reversalCredit) || !reversalDebit.equals(originalDebit)) fail("INVOICE_REVERSAL_UNBALANCED");

    const accountIds = [...new Set(originalJournal.lines.map(line => line.accountId))].sort();
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "accounts" WHERE "tenantId" = ${tenantId}
        AND id IN (${Prisma.join(accountIds)}) ORDER BY id FOR UPDATE`
    );
    const reversalJournal = await tx.journalEntry.create({
      data: {
        date: cancellationDate, sourceId: invoice.id, sourceType: "INVOICE_REVERSAL",
        referenceId: invoice.invoiceNumber, status: "POSTED",
        description: `عكس قيد فاتورة ${invoice.invoiceNumber}`,
        debitTotal: reversalDebit, creditTotal: reversalCredit,
        reversalOfId: originalJournal.id, tenantId, branchId
      }
    });
    await tx.journalLine.createMany({
      data: reversalLines.map(line => ({
        tenantId, entryId: reversalJournal.id, accountId: line.accountId,
        debit: line.debit, credit: line.credit, description: line.description
      }))
    });
    for (const line of reversalLines) {
      await tx.account.update({
        where: { id: line.accountId, tenantId },
        data: { balance: { increment: line.debit.minus(line.credit) }, version: { increment: 1 } }
      });
    }

    const reversedInventoryUnits = invoice.type === "SALE"
      ? await this.reverseSaleInventory(tx, invoice)
      : await this.reversePurchaseInventory(tx, invoice);
    await tx.journalEntry.update({ where: { id: originalJournal.id, tenantId }, data: { status: "REVERSED" } });
    const updated = await tx.invoice.update({ where: { id: invoice.id, tenantId }, data: { status: "CANCELLED" } });
    await tx.auditLog.create({
      data: {
        userId, action: "UPDATE", entity: "Invoice", entityId: invoice.id,
        before: JSON.stringify({ status: invoice.status, documentStatus: invoice.documentStatus, journalId: originalJournal.id }),
        after: JSON.stringify({
          status: updated.status, documentStatus: updated.documentStatus,
          reversalJournalId: reversalJournal.id, reversedInventoryUnits,
          partnerReversalAmount: partnerReversalAmount.toString(),
          cancellationReason: input.reason || null
        }),
        ipAddress: "SYNC", tenantId, branchId
      }
    });
    const reversalWithLines = await tx.journalEntry.findFirst({
      where: { id: reversalJournal.id, tenantId },
      include: { lines: true }
    });
    const cancellationMovements = await tx.inventoryMovement.findMany({
      where: { tenantId, branchId, referenceId: invoice.id, referenceType: "INVOICE_CANCELLATION" },
      orderBy: { createdAt: "asc" }
    });
    const effects: SyncEffect[] = [
      { entity: "INVOICE", entityId: updated.id, operation: "CANCEL", payload: updated },
      { entity: "JOURNAL_ENTRY", entityId: reversalJournal.id, operation: "CREATE", payload: reversalWithLines as any },
      ...cancellationMovements.map((movement): SyncEffect => ({
        entity: "INVENTORY_MOVEMENT",
        entityId: movement.id,
        operation: "CREATE",
        payload: movement as any
      }))
    ];
    return {
      invoiceId: invoice.id, status: "CANCELLED", alreadyCancelled: false, reversed: true,
      reversalJournalId: reversalJournal.id, reversedInventoryUnits, effects
    };
  }
}
