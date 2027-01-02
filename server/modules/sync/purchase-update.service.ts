import { Prisma } from "@prisma/client";
import { AuthorizationService } from "../../services/rbac/authorization.service.js";
import { FinancialTransactionService } from "../accounting/services/financialTransaction.service.js";
import { PerMutationResult, SyncEffect, SyncMutation } from "./sync.types.js";

const ZERO = new Prisma.Decimal(0);
const CASH_SUPPLIER_LABELS = new Set(["مورد نقدي", "CASH", "CASH_SUPPLIER", "SUPP-GEN"]);

function fail(code: string, message = code): never {
  const error: any = new Error(message);
  error.code = code;
  throw error;
}

export interface PurchaseUpdateExecutionParams {
  mutation: SyncMutation;
  tenantId: string;
  branchId: string | null;
  userId: string;
  userRole?: string;
  deviceId: string;
  version: number;
  tx: Prisma.TransactionClient;
}

export class PurchaseUpdateService {
  private static async assertOpenPeriod(
    tx: Prisma.TransactionClient,
    tenantId: string,
    postingDate: Date
  ): Promise<void> {
    const periods = await tx.$queryRaw<Array<{ id: string; isLocked: boolean }>>(
      Prisma.sql`SELECT id, "isLocked" FROM "accounting_periods"
        WHERE "tenantId" = ${tenantId} AND "startDate" <= ${postingDate} AND "endDate" >= ${postingDate}
        ORDER BY "startDate" DESC FOR UPDATE`
    );
    if (periods.length === 0) {
      fail(
        "ACCOUNTING_PERIOD_NOT_CONFIGURED",
        "لا توجد فترة محاسبية معتمدة تغطي تاريخ الفاتورة."
      );
    }
    if (periods.length !== 1) {
      fail(
        "ACCOUNTING_PERIOD_AMBIGUOUS",
        "تتداخل أكثر من فترة محاسبية مع تاريخ الفاتورة."
      );
    }
    if (periods[0]?.isLocked) {
      fail(
        "ACCOUNTING_PERIOD_LOCKED",
        "الفترة المحاسبية لتاريخ الفاتورة مغلقة، ولا يمكن تعديل الفاتورة."
      );
    }
  }

  private static async refreshBatchCost(
    tx: Prisma.TransactionClient,
    batchId: string,
    tenantId: string
  ): Promise<void> {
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

  private static async assertNoLinkedDependencies(
    tx: Prisma.TransactionClient,
    invoice: { id: string; invoiceNumber: string; tenantId: string; branchId: string; createdAt: Date },
    layers: Array<{
      id: string;
      batchId: string;
      productId: string;
      quantityInitial: number;
      quantityRemaining: number;
      batch?: { batchNumber?: string | null } | null;
    }>
  ): Promise<void> {
    if (layers.length === 0) {
      fail("PURCHASE_FIFO_PROVENANCE_MISSING", "لم يتم العثور على طبقات FIFO أصلية لفاتورة المشتريات.");
    }

    for (const layer of layers) {
      if (layer.quantityRemaining !== layer.quantityInitial) {
        fail(
          "PURCHASE_EDIT_FIFO_CONSUMED",
          "لا يمكن تعديل فاتورة الشراء لأن كمية من طبقاتها استُهلكت في حركات لاحقة."
        );
      }
      if (!Number.isSafeInteger(layer.quantityRemaining) || layer.quantityRemaining <= 0) {
        fail("PURCHASE_FIFO_PROVENANCE_INVALID", "بيانات كميات طبقة FIFO الأصلية غير صالحة.");
      }
    }

    const layerIds = layers.map((l) => l.id);
    const existingConsumption = await tx.fifoConsumption.findFirst({
      where: { tenantId: invoice.tenantId, layerId: { in: layerIds } },
      select: { id: true }
    });
    if (existingConsumption) {
      fail(
        "PURCHASE_EDIT_FIFO_CONSUMED",
        "لا يمكن تعديل فاتورة الشراء لوجود سجلات استهلاك FIFO مرتبطة بطبقاتها."
      );
    }

    const [linkedReturnMovements, linkedReturnInvoices] = await Promise.all([
      tx.inventoryMovement.findMany({
        where: {
          tenantId: invoice.tenantId,
          branchId: invoice.branchId,
          OR: [
            {
              referenceId: invoice.id,
              referenceType: {
                in: ["RETURN_PURCHASE", "PURCHASE_RETURN", "BRANCH_TRANSFER", "STOCK_TRANSFER", "TRANSFER"]
              }
            },
            {
              type: "RETURN",
              OR: [
                { referenceId: invoice.id },
                { reason: { contains: invoice.id } },
                { reason: { contains: invoice.invoiceNumber } }
              ]
            }
          ]
        },
        select: { id: true },
        take: 1
      }),
      tx.invoice.findMany({
        where: {
          tenantId: invoice.tenantId,
          branchId: invoice.branchId,
          type: "RETURN_PURCHASE",
          status: { not: "CANCELLED" },
          documentStatus: "POSTED"
        },
        select: { id: true, items: { select: { note: true } } }
      })
    ]);

    const sourceIdentifiers = [invoice.id, invoice.invoiceNumber, ...layerIds];
    const hasLinkedReturnInvoice = linkedReturnInvoices.some((ret) =>
      ret.items.some(
        (item) => typeof item.note === "string" && sourceIdentifiers.some((id) => item.note!.includes(id))
      )
    );

    const layerProductIds = [...new Set(layers.map((l) => l.productId))];
    const layerBatchNumbers = [
      ...new Set(
        layers
          .map((l) => l.batch?.batchNumber)
          .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
      )
    ];

    const linkedTransferItems =
      layerProductIds.length > 0 && tx.branchTransferItem
        ? await tx.branchTransferItem.findMany({
            where: {
              tenantId: invoice.tenantId,
              productId: { in: layerProductIds },
              transfer: {
                tenantId: invoice.tenantId,
                sourceBranchId: invoice.branchId,
                status: { not: "CANCELLED" }
              }
            },
            select: {
              id: true,
              batchNumber: true,
              createdAt: true,
              transfer: { select: { createdAt: true } }
            }
          })
        : [];

    const hasLinkedBranchTransfer = linkedTransferItems.some((item) => {
      const itemBatch = typeof item.batchNumber === "string" ? item.batchNumber.trim() : "";
      if (itemBatch && layerBatchNumbers.includes(itemBatch)) return true;
      const transferTime = item.transfer?.createdAt ?? item.createdAt;
      if (!itemBatch && transferTime && transferTime.getTime() >= invoice.createdAt.getTime()) return true;
      return false;
    });

    if (linkedReturnMovements.length > 0 || hasLinkedReturnInvoice || hasLinkedBranchTransfer) {
      fail(
        "PURCHASE_EDIT_DEPENDENCY_CONFLICT",
        "لا يمكن تعديل فاتورة الشراء لوجود مرتجع مشتريات أو تحويل مخزني مرتبط بها."
      );
    }
  }

  static async execute(params: PurchaseUpdateExecutionParams): Promise<PerMutationResult> {
    const { mutation, tenantId, branchId, userId, userRole, version, tx } = params;
    const mutationId = mutation.id;
    const payload = (mutation.payload || {}) as Record<string, any>;
    const purchase =
      payload.purchase && typeof payload.purchase === "object"
        ? (payload.purchase as Record<string, any>)
        : payload;

    if (!branchId || !branchId.trim()) {
      fail("PURCHASE_BRANCH_REQUIRED", "A trusted branch context is required for purchase updates.");
    }

    const payloadTenantId = payload.tenantId ?? purchase.tenantId ?? purchase.tenant_id;
    const payloadBranchId = payload.branchId ?? purchase.branchId ?? purchase.branch_id;
    if (payloadTenantId && payloadTenantId !== tenantId) {
      fail("TENANT_MISMATCH", "Purchase payload tenant does not match the authenticated tenant.");
    }
    if (payloadBranchId && payloadBranchId !== branchId) {
      fail("BRANCH_MISMATCH", "Purchase payload branch does not match the authenticated branch.");
    }

    const hasPermission = await AuthorizationService.can(
      { userId, role: userRole, tenantId },
      "purchases.invoice.update",
      { tenantId, branchId }
    );
    if (!hasPermission) {
      fail("PERMISSION_DENIED", "Missing required permission: purchases.invoice.update");
    }

    if (purchase.isReturn === true || purchase.is_return === true) {
      fail("PURCHASE_RETURN_NOT_SUPPORTED", "Purchase returns cannot be modified via PURCHASE:UPDATE.");
    }
    if (purchase.type !== undefined && String(purchase.type).trim().toUpperCase() !== "PURCHASE") {
      fail("INVALID_PURCHASE_TYPE", "The synchronized document must explicitly be a PURCHASE invoice.");
    }
    const rawDocStatus = String(
      purchase.documentStatus ??
        purchase.document_status ??
        purchase.InvoiceStatus ??
        purchase.invoiceStatus ??
        "POSTED"
    )
      .trim()
      .toUpperCase();
    if (rawDocStatus !== "POSTED") {
      fail("PURCHASE_NOT_POSTED", "Only POSTED purchase invoices can be updated via PURCHASE:UPDATE.");
    }

    const payloadId = typeof payload.id === "string" ? payload.id.trim() : "";
    const nestedId = typeof purchase.id === "string" ? purchase.id.trim() : "";
    if (payloadId && nestedId && payloadId !== nestedId) {
      fail("PURCHASE_ID_MISMATCH", "Top-level and nested purchase identifiers do not match.");
    }
    const invoiceId =
      payloadId || nestedId || (mutation.entityId && mutation.entityId !== "unknown" ? mutation.entityId : "");
    if (!invoiceId || invoiceId === "unknown") {
      fail("PURCHASE_ID_REQUIRED", "A stable purchase invoice identifier is required.");
    }
    if (mutation.entityId && mutation.entityId !== "unknown" && mutation.entityId !== invoiceId) {
      fail("PURCHASE_ENTITY_ID_MISMATCH", "Mutation entityId does not match the purchase invoice identifier.");
    }

    // 1. Lock the target invoice row FIRST to serialize concurrent edits/cancellations.
    const lockedInvoices = await tx.$queryRaw<
      Array<{
        id: string;
        invoiceNumber: string;
        type: string;
        status: string;
        documentStatus: string;
        date: Date;
        partnerId: string | null;
        partnerType: string | null;
        paymentStatus: string;
        paidAmount: Prisma.Decimal | null;
        totalAmount: Prisma.Decimal;
        branchId: string | null;
        createdAt: Date;
        updatedAt: Date;
      }>
    >(
      Prisma.sql`SELECT id, "invoiceNumber", type, status, "documentStatus", date, "partnerId",
        "partnerType", "paymentStatus", "paidAmount", "totalAmount", "branchId", "createdAt", "updatedAt"
        FROM "invoices"
        WHERE id = ${invoiceId} AND "tenantId" = ${tenantId}
        FOR UPDATE`
    );

    const existing = lockedInvoices[0];
    if (!existing) {
      fail("PURCHASE_NOT_FOUND", "فاتورة المشتريات المطلوب تعديلها غير موجودة.");
    }
    if (existing.branchId !== branchId) {
      fail("PURCHASE_BRANCH_MISMATCH", "فاتورة المشتريات تنتمي لفرع آخر.");
    }
    if (existing.type !== "PURCHASE") {
      fail("INVALID_PURCHASE_TYPE", "المستند المطلوب تعديله ليس فاتورة مشتريات.");
    }
    if (
      existing.status === "CANCELLED" ||
      (existing.documentStatus !== "POSTED" && existing.status !== "CONFIRMED")
    ) {
      fail("PURCHASE_NOT_POSTED", "لا يمكن تعديل فاتورة مشتريات غير مرحّلة أو ملغاة.");
    }

    // 2. Optimistic concurrency check against Invoice.updatedAt (without modifying Prisma Schema).
    const rawExpectedUpdatedAt = payload.expectedUpdatedAt ?? purchase.expectedUpdatedAt;
    if (rawExpectedUpdatedAt !== undefined && rawExpectedUpdatedAt !== null && String(rawExpectedUpdatedAt).trim() !== "") {
      const parsedExpected = new Date(rawExpectedUpdatedAt);
      if (!Number.isFinite(parsedExpected.getTime())) {
        fail("PURCHASE_EXPECTED_UPDATED_AT_INVALID", "قيمة expectedUpdatedAt غير صالحة.");
      }
      if (existing.updatedAt.toISOString() !== parsedExpected.toISOString()) {
        fail(
          "PURCHASE_VERSION_CONFLICT",
          "تم تعديل فاتورة المشتريات من جلسة أو جهاز آخر. حدّث البيانات قبل إعادة المحاولة."
        );
      }
    }

    // 3. Validate updated fields & recompute totals server-side.
    const newSupplierId = String(
      purchase.partnerId ?? purchase.partner_id ?? purchase.supplierId ?? purchase.supplier_id ?? ""
    ).trim();
    if (!newSupplierId) {
      fail("PURCHASE_SUPPLIER_REQUIRED", "Purchase supplierId is required.");
    }

    const rawDate = purchase.date ?? purchase.Date;
    const newDate = rawDate ? new Date(rawDate) : null;
    if (!newDate || !Number.isFinite(newDate.getTime())) {
      fail("PURCHASE_DATE_INVALID", "Purchase date must be a valid date.");
    }

    const rawItems = purchase.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      fail("PURCHASE_ITEMS_REQUIRED", "A posted purchase must contain at least one invoice item.");
    }

    const normalizedItems: Array<{
      productId: string;
      qty: number;
      price: number;
      cost: number;
      total: number;
      expiryDate: Date | null;
      batchNumber: string;
      note: string;
      category: string | null;
    }> = [];

    for (let index = 0; index < rawItems.length; index++) {
      const item = rawItems[index] as Record<string, any>;
      const productId = String(item.productId ?? item.product_id ?? "").trim();
      const qty = Number(item.quantity ?? item.qty);
      const price = Number(item.unitPrice ?? item.unit_price ?? item.price);
      const itemDiscount = Number(item.discount ?? item.discount_val ?? 0);

      if (!productId) fail("PURCHASE_ITEM_PRODUCT_REQUIRED", `Purchase item ${index + 1} has no productId.`);
      if (!Number.isSafeInteger(qty) || qty <= 0) {
        fail("PURCHASE_ITEM_QUANTITY_INVALID", `Purchase item ${index + 1} quantity must be a positive integer.`);
      }
      if (!Number.isFinite(price) || price < 0) {
        fail("PURCHASE_ITEM_PRICE_INVALID", `Purchase item ${index + 1} has an invalid unit price.`);
      }
      if (!Number.isFinite(itemDiscount) || itemDiscount < 0 || itemDiscount > qty * price) {
        fail("PURCHASE_ITEM_DISCOUNT_INVALID", `Purchase item ${index + 1} has an invalid discount.`);
      }

      const isService =
        item.isService === true ||
        item.trackStock === false ||
        String(item.itemType ?? item.type ?? "").toUpperCase() === "SERVICE";
      if (isService) {
        fail(
          "PURCHASE_NON_STOCK_ITEM_NOT_SUPPORTED",
          `Purchase item ${index + 1} is a non-stock service line; server purchase updates require stock-tracked items.`
        );
      }

      const product = await tx.product.findFirst({
        where: { id: productId, tenantId },
        select: { id: true, cost: true }
      });
      if (!product) {
        fail(
          "PURCHASE_ITEM_PRODUCT_NOT_FOUND",
          `Purchase item ${index + 1} product is missing or belongs to another tenant.`
        );
      }

      const rawCost =
        item.unitCost ?? item.unit_cost ?? item.cost ?? item.costPrice ?? item.cost_price ?? item.unitPrice ?? item.price;
      const cost = rawCost === undefined || rawCost === null ? Number(product.cost) : Number(rawCost);
      if (!Number.isFinite(cost) || cost <= 0) {
        fail("PURCHASE_ITEM_COST_INVALID", `Purchase item ${index + 1} must have a finite positive unit cost.`);
      }

      const lineTotal = Math.round((qty * price - itemDiscount) * 10000) / 10000;
      const rawExpiry = item.expiryDate ?? item.expiry_date ?? null;
      const expiryDate =
        rawExpiry === null || rawExpiry === undefined || rawExpiry === "" ? null : new Date(rawExpiry);
      if (expiryDate && !Number.isFinite(expiryDate.getTime())) {
        fail("PURCHASE_ITEM_EXPIRY_INVALID", `Purchase item ${index + 1} has an invalid expiry date.`);
      }

      const suppliedBatchNumber = String(item.batchNumber ?? item.batch_number ?? item.note ?? "").trim();
      const batchNumber = suppliedBatchNumber || `AUTO-PUR-${invoiceId}-${index + 1}`;

      normalizedItems.push({
        productId,
        qty,
        price,
        cost,
        total: lineTotal,
        expiryDate,
        batchNumber,
        note: batchNumber,
        category: item.category ?? null
      });
    }

    const computedSubtotal = Math.round(normalizedItems.reduce((sum, i) => sum + i.total, 0) * 10000) / 10000;
    const discountPercent = Number(purchase.discountPercent ?? 0);
    if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
      fail("PURCHASE_DISCOUNT_INVALID", "Purchase discountPercent must be between 0 and 100.");
    }
    const rawDiscountAmount =
      purchase.discountAmount ?? purchase.discountTotal ?? purchase.discount ?? purchase.discount_val;
    const discountAmount =
      rawDiscountAmount !== undefined && rawDiscountAmount !== null && rawDiscountAmount !== ""
        ? Number(rawDiscountAmount)
        : Math.round(((computedSubtotal * discountPercent) / 100) * 10000) / 10000;
    const taxRatePercent = Number(purchase.taxRatePercent ?? 0);
    const taxAmount = Number(purchase.taxAmount ?? purchase.taxTotal ?? purchase.tax ?? purchase.tax_val ?? 0);
    const otherFees = Number(purchase.otherFees ?? 0);

    if (
      !Number.isFinite(discountAmount) ||
      discountAmount < 0 ||
      discountAmount > computedSubtotal ||
      !Number.isFinite(taxRatePercent) ||
      taxRatePercent < 0 ||
      !Number.isFinite(taxAmount) ||
      taxAmount < 0 ||
      !Number.isFinite(otherFees) ||
      otherFees < 0
    ) {
      fail("PURCHASE_TOTAL_INVALID", "Purchase discount, tax, or otherFees values are invalid.");
    }
    if (otherFees > 0) {
      fail(
        "PURCHASE_UPDATE_OTHER_FEES_NOT_SUPPORTED",
        "لا يمكن تعديل فاتورة مشتريات تتضمن رسوماً إضافية (otherFees) لأن نموذج الفاتورة الحالي لا يحفظها بشكل مستقل."
      );
    }

    const computedTotal =
      Math.round((computedSubtotal - discountAmount + taxAmount + otherFees) * 10000) / 10000;
    if (!Number.isFinite(computedTotal) || computedTotal < 0) {
      fail("PURCHASE_TOTAL_INVALID", "Computed purchase total must be a finite non-negative number.");
    }

    const suppliedTotal = purchase.totalAmount ?? purchase.finalTotal ?? purchase.grandTotal;
    if (suppliedTotal !== undefined && suppliedTotal !== null && suppliedTotal !== "") {
      const numericSuppliedTotal = Number(suppliedTotal);
      if (!Number.isFinite(numericSuppliedTotal) || Math.abs(computedTotal - numericSuppliedTotal) > 0.02) {
        fail("PURCHASE_TOTAL_MISMATCH", "Purchase item totals, discounts, tax and totalAmount are inconsistent.");
      }
    }

    // 4. Payment method validation (v1 strictly supports CASH and CREDIT only).
    const rawPaymentMethodValue = purchase.paymentMethod ?? purchase.payment_method;
    const rawPaymentStatus = String(purchase.paymentStatus ?? purchase.payment_status ?? "").trim().toUpperCase();
    const rawFinancialStatus = String(purchase.financialStatus ?? purchase.financial_status ?? "").trim().toUpperCase();

    let newIsCash: boolean;
    if (
      rawPaymentMethodValue !== undefined &&
      rawPaymentMethodValue !== null &&
      String(rawPaymentMethodValue).trim() !== ""
    ) {
      const normalizedMethod = String(rawPaymentMethodValue).trim().toUpperCase();
      if (normalizedMethod === "CASH") {
        newIsCash = true;
      } else if (normalizedMethod === "CREDIT") {
        newIsCash = false;
      } else {
        fail(
          "PURCHASE_UPDATE_PAYMENT_METHOD_UNSUPPORTED",
          "PURCHASE:UPDATE supports CASH and CREDIT payment methods only."
        );
      }
    } else if (rawPaymentStatus === "CASH" || rawPaymentStatus === "PAID" || rawFinancialStatus === "PAID") {
      newIsCash = true;
    } else if (
      rawPaymentStatus === "CREDIT" ||
      rawPaymentStatus === "UNPAID" ||
      rawFinancialStatus === "UNPAID" ||
      rawPaymentStatus === ""
    ) {
      newIsCash = false;
    } else {
      fail(
        "PURCHASE_UPDATE_PAYMENT_METHOD_UNSUPPORTED",
        "Unsupported payment status for PURCHASE:UPDATE."
      );
    }

    const rawPaidAmount = purchase.paidAmount ?? purchase.paid_amount;
    if (rawPaidAmount !== undefined && rawPaidAmount !== null && rawPaidAmount !== "") {
      const paidNum = Number(rawPaidAmount);
      if (!Number.isFinite(paidNum) || paidNum < 0 || paidNum > computedTotal + 0.02) {
        fail("PURCHASE_PAID_AMOUNT_INVALID", "Purchase paidAmount must be between zero and totalAmount.");
      }
      if (paidNum > 0 && Math.abs(paidNum - computedTotal) > 0.02) {
        fail(
          "PURCHASE_UPDATE_PARTIAL_PAYMENT_NOT_SUPPORTED",
          "Partial payment settlements are not supported in PURCHASE:UPDATE v1."
        );
      }
      if (!newIsCash && paidNum > 0) {
        fail(
          "PURCHASE_UPDATE_PARTIAL_PAYMENT_NOT_SUPPORTED",
          "CREDIT purchase updates must not include an inline paidAmount."
        );
      }
    }

    const newPaymentStatus = newIsCash ? "PAID" : "UNPAID";
    const newPaidAmount = newIsCash ? computedTotal : 0;
    const oldIsCash = existing.paymentStatus === "PAID" || existing.paymentStatus === ("CASH" as any);

    // 5. Accounting period lock checks — Fail-Closed for BOTH original date AND new date.
    const periodDates =
      existing.date.getTime() === newDate.getTime()
        ? [existing.date]
        : [existing.date, newDate].sort((a, b) => a.getTime() - b.getTime());
    for (const d of periodDates) {
      await this.assertOpenPeriod(tx, tenantId, d);
    }

    // 6. Active payment allocation checks.
    const activeAllocations = await tx.invoicePaymentAllocation.findMany({
      where: { tenantId, invoiceId, status: "ACTIVE" },
      select: { id: true, amount: true }
    });
    if (activeAllocations.length > 0) {
      const supplierChanged = newSupplierId !== (existing.partnerId || "");
      const paymentModeChanged = newIsCash !== oldIsCash;
      const allocatedSum = activeAllocations.reduce(
        (sum, alloc) => sum.plus(new Prisma.Decimal(alloc.amount.toString())),
        ZERO
      );
      if (supplierChanged || paymentModeChanged || new Prisma.Decimal(computedTotal).lessThan(allocatedSum)) {
        fail(
          "PURCHASE_HAS_ACTIVE_PAYMENT_ALLOCATIONS",
          "لا يمكن تغيير المورد أو طريقة الدفع أو تخفيض الإجمالي دون المبلغ المخصص لوجود تخصيصات سداد نشطة."
        );
      }
    }

    // 7. Canonical lock order matching FinancialTransactionService:
    //    (a) Original journal accounts -> (b) Suppliers -> (c) Products -> (d) FIFO layers FOR UPDATE.
    const originalJournal = await tx.journalEntry.findFirst({
      where: { sourceId: invoiceId, sourceType: "INVOICE", tenantId, branchId, status: "POSTED" },
      include: { lines: true },
      orderBy: { createdAt: "desc" }
    });
    if (!originalJournal || originalJournal.lines.length < 2) {
      fail("PURCHASE_JOURNAL_ENTRY_MISSING", "لم يتم العثور على القيد المحاسبي المرحّل لفاتورة المشتريات.");
    }
    const existingReversal = await tx.journalEntry.findFirst({
      where: { tenantId, reversalOfId: originalJournal.id },
      select: { id: true }
    });
    if (existingReversal) {
      fail("PURCHASE_JOURNAL_STATE_INCONSISTENT", "القيد المحاسبي الأصلي معكوس مسبقاً.");
    }

    const accountIds = [...new Set(originalJournal.lines.map((line) => line.accountId))].sort();
    if (accountIds.length > 0) {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "accounts" WHERE "tenantId" = ${tenantId}
          AND id IN (${Prisma.join(accountIds)}) ORDER BY id FOR UPDATE`
      );
    }

    const isNewCashSupplierPlaceholder = CASH_SUPPLIER_LABELS.has(newSupplierId) && newIsCash;
    const isOldCashSupplierPlaceholder =
      !existing.partnerId || (CASH_SUPPLIER_LABELS.has(existing.partnerId) && oldIsCash);

    const supplierIdsToLock = [
      ...new Set(
        [
          !isOldCashSupplierPlaceholder ? existing.partnerId : null,
          !isNewCashSupplierPlaceholder ? newSupplierId : null
        ].filter((id): id is string => Boolean(id && id.trim()))
      )
    ].sort();

    if (supplierIdsToLock.length > 0) {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "suppliers" WHERE "tenantId" = ${tenantId}
          AND id IN (${Prisma.join(supplierIdsToLock)}) ORDER BY id FOR UPDATE`
      );
    }

    if (!isNewCashSupplierPlaceholder) {
      const newSupplier = await tx.supplier.findFirst({
        where: { id: newSupplierId, tenantId },
        select: { id: true }
      });
      if (!newSupplier) {
        fail("PURCHASE_SUPPLIER_NOT_FOUND", "The supplier does not belong to the authenticated tenant.");
      }
    }

    // 8. Lock all affected products (old + new) in sorted order BEFORE reading/verifying FIFO layers.
    const preLockLayerProducts = await tx.inventoryLayer.findMany({
      where: { tenantId, branchId, sourceReferenceId: invoiceId, sourceReferenceType: "INVOICE" },
      select: { productId: true }
    });
    const allProductIds = [
      ...new Set([...preLockLayerProducts.map((l) => l.productId), ...normalizedItems.map((i) => i.productId)])
    ].sort();
    if (allProductIds.length > 0) {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "products" WHERE "tenantId" = ${tenantId}
          AND id IN (${Prisma.join(allProductIds)}) ORDER BY id FOR UPDATE`
      );
    }

    // 9. Lock original FIFO layers FOR UPDATE, then re-fetch authoritative state and verify zero dependencies.
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "inventory_layers"
        WHERE "tenantId" = ${tenantId} AND "branchId" = ${branchId}
          AND "sourceReferenceId" = ${invoiceId} AND "sourceReferenceType" = 'INVOICE'
        ORDER BY id FOR UPDATE`
    );

    const originalLayers = await tx.inventoryLayer.findMany({
      where: { tenantId, branchId, sourceReferenceId: invoiceId, sourceReferenceType: "INVOICE" },
      include: { batch: { select: { batchNumber: true } } },
      orderBy: [{ productId: "asc" }, { id: "asc" }]
    });

    await this.assertNoLinkedDependencies(
      tx,
      {
        id: invoiceId,
        invoiceNumber: existing.invoiceNumber,
        tenantId,
        branchId,
        createdAt: existing.createdAt ?? existing.date
      },
      originalLayers
    );

    // 10. Reverse old FIFO layers across all 4 inventory tables + movement log.
    let reversedInventoryUnits = 0;
    for (const layer of originalLayers) {
      const quantity = layer.quantityRemaining;
      const batch = await tx.inventoryBatch.findFirst({
        where: { id: layer.batchId, tenantId, productId: layer.productId }
      });
      if (!batch || batch.stockQuantity < quantity) {
        fail("PURCHASE_FIFO_BATCH_STOCK_MISMATCH", "رصيد الدفعة أقل من الكمية المطلوب عكسها.");
      }
      const product = await tx.product.findFirst({
        where: { id: layer.productId, tenantId },
        select: { stockQuantity: true }
      });
      const branchInventory = await tx.branchInventory.findUnique({
        where: { branchId_productId: { branchId, productId: layer.productId } }
      });
      if (!product || product.stockQuantity < quantity) {
        fail("PURCHASE_PRODUCT_STOCK_MISMATCH", "رصيد الصنف الإجمالي أقل من الكمية المطلوب عكسها.");
      }
      if (!branchInventory || branchInventory.stockQuantity < quantity) {
        fail("PURCHASE_BRANCH_STOCK_MISMATCH", "رصيد الفرع أقل من الكمية المطلوب عكسها.");
      }

      // Mark layer reversed so subsequent edits never mistake it for a consumed layer.
      await tx.inventoryLayer.update({
        where: { id: layer.id },
        data: { quantityRemaining: 0, sourceReferenceType: "INVOICE_EDIT_REVERSED" }
      });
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
          tenantId,
          branchId,
          productId: layer.productId,
          batchId: batch.id,
          qty: -quantity,
          type: "STOCK_OUT",
          referenceId: invoiceId,
          referenceType: "PURCHASE_UPDATE_REVERSAL",
          reason: `عكس استلام لتعديل فاتورة مشتريات ${existing.invoiceNumber}`,
          previousStock: batch.stockQuantity,
          currentStock: batch.stockQuantity - quantity
        }
      });
      await this.refreshBatchCost(tx, batch.id, tenantId);
      reversedInventoryUnits += quantity;
    }

    // 11. Reverse old supplier open balance (if original was CREDIT / PARTIAL).
    let oldPartnerReversalAmount = ZERO;
    if (!oldIsCash && !isOldCashSupplierPlaceholder && existing.partnerId) {
      const oldTotal = new Prisma.Decimal(existing.totalAmount.toString());
      const oldPaid =
        existing.paidAmount === null || existing.paidAmount === undefined
          ? ZERO
          : new Prisma.Decimal(existing.paidAmount.toString());
      oldPartnerReversalAmount = oldTotal.minus(oldPaid);
      if (oldPartnerReversalAmount.greaterThan(ZERO)) {
        await tx.supplier.update({
          where: { id: existing.partnerId, tenantId },
          data: { balance: { decrement: oldPartnerReversalAmount } }
        });
      }
    }

    // 12. Create balanced reversal JournalEntry (preserving accounting history).
    // originalJournal and its accounts were already validated & locked in canonical order in Step 7.
    const originalDebit = new Prisma.Decimal(originalJournal.debitTotal.toString());
    const originalCredit = new Prisma.Decimal(originalJournal.creditTotal.toString());
    if (!originalDebit.equals(originalCredit)) {
      fail("PURCHASE_ORIGINAL_JOURNAL_UNBALANCED", "القيد المحاسبي الأصلي غير متوازن.");
    }

    const reversalLines = originalJournal.lines.map((line) => ({
      tenantId,
      accountId: line.accountId,
      debit: new Prisma.Decimal(line.credit.toString()),
      credit: new Prisma.Decimal(line.debit.toString()),
      description: `عكس تعديل: ${line.description || existing.invoiceNumber}`
    }));
    const reversalDebit = reversalLines.reduce((sum, line) => sum.plus(line.debit), ZERO);
    const reversalCredit = reversalLines.reduce((sum, line) => sum.plus(line.credit), ZERO);
    if (!reversalDebit.equals(reversalCredit) || !reversalDebit.equals(originalDebit)) {
      fail("PURCHASE_REVERSAL_UNBALANCED", "القيد العكسي غير متوازن.");
    }

    const reversalJournal = await tx.journalEntry.create({
      data: {
        date: existing.date,
        sourceId: invoiceId,
        sourceType: "INVOICE_REVERSAL",
        referenceId: existing.invoiceNumber,
        status: "POSTED",
        description: `عكس قيد لتعديل فاتورة مشتريات ${existing.invoiceNumber}`,
        debitTotal: reversalDebit,
        creditTotal: reversalCredit,
        reversalOfId: originalJournal.id,
        tenantId,
        branchId
      }
    });
    await tx.journalLine.createMany({
      data: reversalLines.map((line) => ({
        tenantId,
        entryId: reversalJournal.id,
        accountId: line.accountId,
        debit: line.debit,
        credit: line.credit,
        description: line.description
      }))
    });
    for (const line of reversalLines) {
      await tx.account.update({
        where: { id: line.accountId, tenantId },
        data: { balance: { increment: line.debit.minus(line.credit) }, version: { increment: 1 } }
      });
    }
    await tx.journalEntry.update({
      where: { id: originalJournal.id, tenantId },
      data: { status: "REVERSED" }
    });

    // 13. Update invoice header & replace items, then atomically re-post via FinancialTransactionService.
    await tx.invoice.update({
      where: { id: invoiceId, tenantId },
      data: {
        date: newDate,
        partnerId: newSupplierId,
        partnerType: "SUPPLIER",
        subtotalAmount: computedSubtotal,
        discountPercent,
        discountAmount,
        taxRatePercent,
        taxAmount,
        totalAmount: computedTotal,
        paymentStatus: newPaymentStatus,
        paidAmount: newPaidAmount,
        status: "DRAFT",
        documentStatus: "ACTIVE",
        isSynced: true
      }
    });

    await tx.invoiceItem.deleteMany({
      where: { invoiceId, tenantId }
    });

    await tx.invoiceItem.createMany({
      data: normalizedItems.map((item) => ({
        invoiceId,
        tenantId,
        productId: item.productId,
        qty: item.qty,
        price: item.price,
        cost: item.cost,
        total: item.total,
        expiryDate: item.expiryDate,
        note: item.note,
        category: item.category
      }))
    });

    const reloadedForPosting = await tx.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      include: { items: { include: { product: true } } }
    });
    if (!reloadedForPosting) {
      fail("PURCHASE_POSTING_INVOICE_NOT_FOUND", "Updated purchase invoice could not be reloaded for re-posting.");
    }

    const postingResult = await FinancialTransactionService.executeInvoiceLedgerPosting(
      tx,
      reloadedForPosting,
      userId,
      "SYNC",
      tenantId,
      userRole
    );

    const updatedInvoice = await tx.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      include: { items: true }
    });

    await tx.auditLog.create({
      data: {
        userId,
        action: "UPDATE",
        entity: "Invoice",
        entityId: invoiceId,
        before: JSON.stringify({
          date: existing.date,
          partnerId: existing.partnerId,
          paymentStatus: existing.paymentStatus,
          totalAmount: existing.totalAmount.toString(),
          originalJournalId: originalJournal.id
        }),
        after: JSON.stringify({
          date: newDate,
          partnerId: newSupplierId,
          paymentStatus: newPaymentStatus,
          totalAmount: computedTotal,
          reversalJournalId: reversalJournal.id,
          newJournalId: postingResult.journalId,
          reversedInventoryUnits
        }),
        ipAddress: "SYNC",
        tenantId,
        branchId
      }
    });

    const effects: SyncEffect[] = [
      {
        entity: "INVOICE",
        entityId: invoiceId,
        operation: "UPDATE",
        payload: updatedInvoice as any
      }
    ];

    return {
      id: mutationId,
      mutationId,
      status: "SUCCESS",
      success: true,
      serverVersion: version + 1,
      processedAt: new Date().toISOString(),
      details: {
        invoiceId,
        invoiceNumber: existing.invoiceNumber,
        updatedAt: updatedInvoice?.updatedAt?.toISOString?.() ?? new Date().toISOString(),
        itemCount: normalizedItems.length,
        reversedInventoryUnits,
        reversalJournalId: reversalJournal.id,
        journalId: postingResult.journalId,
        totalAmount: computedTotal
      },
      effects
    };
  }

  static async unpost(params: PurchaseUpdateExecutionParams): Promise<PerMutationResult> {
    const { mutation, tenantId, branchId, userId, userRole, version, tx } = params;
    const mutationId = mutation.id;
    const payload = (mutation.payload || {}) as Record<string, any>;
    const purchase = payload.purchase && typeof payload.purchase === "object" ? payload.purchase : payload;
    const invoiceId = String(purchase.id || mutation.entityId || "").trim();
    if (!branchId?.trim()) fail("PURCHASE_BRANCH_REQUIRED");
    if (!invoiceId || (mutation.entityId && mutation.entityId !== invoiceId)) fail("PURCHASE_ENTITY_ID_MISMATCH");
    if (purchase.type && String(purchase.type).toUpperCase() !== "PURCHASE") fail("INVALID_PURCHASE_TYPE");
    if (purchase.tenantId && purchase.tenantId !== tenantId) fail("TENANT_MISMATCH");
    if (purchase.branchId && purchase.branchId !== branchId) fail("BRANCH_MISMATCH");
    if (!await AuthorizationService.can({ userId, role: userRole, tenantId }, "purchases.invoice.update", { tenantId, branchId })) {
      fail("PERMISSION_DENIED", "Missing required permission: purchases.invoice.update");
    }

    await tx.$queryRaw(Prisma.sql`SELECT id FROM "invoices"
      WHERE id = ${invoiceId} AND "tenantId" = ${tenantId} AND "branchId" = ${branchId} FOR UPDATE`);
    const existing = await tx.invoice.findFirst({
      where: { id: invoiceId, tenantId, branchId, type: "PURCHASE" },
      include: { items: true }
    });
    if (!existing) fail("PURCHASE_NOT_FOUND_OR_FORBIDDEN");
    if (existing.status === "DRAFT" && existing.documentStatus === "ACTIVE") {
      return {
        id: mutationId, mutationId, status: "SUCCESS", success: true,
        serverVersion: version + 1, processedAt: new Date().toISOString(),
        details: { invoiceId, status: "DRAFT", documentStatus: "ACTIVE", clientStatus: "DRAFT_EDIT", alreadyUnposted: true },
        effects: [{
          entity: "INVOICE", entityId: invoiceId, operation: "UPDATE",
          payload: { id: invoiceId, type: "PURCHASE", status: "DRAFT", documentStatus: "ACTIVE", clientStatus: "DRAFT_EDIT", tenantId, branchId }
        }]
      };
    }
    if (existing.status !== "CONFIRMED" || existing.documentStatus !== "POSTED") fail("PURCHASE_NOT_POSTED");
    const expected = purchase.expectedUpdatedAt ? new Date(purchase.expectedUpdatedAt) : null;
    if (!expected || !Number.isFinite(expected.getTime()) || expected.getTime() !== existing.updatedAt.getTime()) {
      fail("PURCHASE_VERSION_CONFLICT", "Purchase changed on the server. Refresh before unposting.");
    }
    await this.assertOpenPeriod(tx, tenantId, existing.date);

    const allocations = await tx.invoicePaymentAllocation.findMany({
      where: { tenantId, invoiceId, status: "ACTIVE" }, select: { id: true, amount: true }
    });
    if (allocations.length) fail("PURCHASE_HAS_ACTIVE_PAYMENT_ALLOCATIONS");

    const originalJournal = await tx.journalEntry.findFirst({
      where: { sourceId: invoiceId, sourceType: "INVOICE", tenantId, branchId, status: "POSTED" },
      include: { lines: true }, orderBy: { createdAt: "desc" }
    });
    if (!originalJournal || originalJournal.lines.length < 2) fail("PURCHASE_JOURNAL_ENTRY_MISSING");
    const priorReversal = await tx.journalEntry.findFirst({
      where: { tenantId, reversalOfId: originalJournal.id }, select: { id: true }
    });
    if (priorReversal) fail("PURCHASE_JOURNAL_STATE_INCONSISTENT");

    const accountIds = [...new Set(originalJournal.lines.map((line: any) => line.accountId))].sort();
    if (accountIds.length) await tx.$queryRaw(Prisma.sql`SELECT id FROM "accounts"
      WHERE "tenantId" = ${tenantId} AND id IN (${Prisma.join(accountIds)}) ORDER BY id FOR UPDATE`);

    const isCash = existing.paymentStatus === "PAID" || (existing.paymentStatus as any) === "CASH";
    const isCashSupplier = !existing.partnerId || CASH_SUPPLIER_LABELS.has(existing.partnerId);
    if (!isCash && !isCashSupplier && existing.partnerId) {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "suppliers"
        WHERE "tenantId" = ${tenantId} AND id = ${existing.partnerId} ORDER BY id FOR UPDATE`);
    }

    const preLockLayers = await tx.inventoryLayer.findMany({
      where: { tenantId, branchId, sourceReferenceId: invoiceId, sourceReferenceType: "INVOICE" },
      select: { productId: true }
    });
    if (!preLockLayers.length) fail("PURCHASE_FIFO_PROVENANCE_MISSING");
    const productIds = [...new Set(preLockLayers.map((layer: any) => layer.productId))].sort();
    if (productIds.length) await tx.$queryRaw(Prisma.sql`SELECT id FROM "products"
      WHERE "tenantId" = ${tenantId} AND id IN (${Prisma.join(productIds)}) ORDER BY id FOR UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "inventory_layers"
      WHERE "tenantId" = ${tenantId} AND "branchId" = ${branchId}
        AND "sourceReferenceId" = ${invoiceId} AND "sourceReferenceType" = 'INVOICE'
      ORDER BY id FOR UPDATE`);
    const layers = await tx.inventoryLayer.findMany({
      where: { tenantId, branchId, sourceReferenceId: invoiceId, sourceReferenceType: "INVOICE" },
      include: { batch: { select: { batchNumber: true } } },
      orderBy: [{ productId: "asc" }, { id: "asc" }]
    });
    await this.assertNoLinkedDependencies(tx, {
      id: invoiceId, invoiceNumber: existing.invoiceNumber, tenantId, branchId,
      createdAt: existing.createdAt ?? existing.date
    }, layers);

    let reversedInventoryUnits = 0;
    for (const layer of layers) {
      const quantity = layer.quantityRemaining;
      const batch = await tx.inventoryBatch.findFirst({ where: { id: layer.batchId, tenantId, productId: layer.productId } });
      const product = await tx.product.findFirst({ where: { id: layer.productId, tenantId }, select: { stockQuantity: true } });
      const branchInventory = await tx.branchInventory.findUnique({
        where: { branchId_productId: { branchId, productId: layer.productId } }
      });
      if (!Number.isSafeInteger(quantity) || quantity <= 0 || !batch || batch.stockQuantity < quantity ||
          !product || product.stockQuantity < quantity || !branchInventory || branchInventory.stockQuantity < quantity) {
        fail("PURCHASE_UNPOST_STOCK_MISMATCH", "رصيد المخزون لا يسمح بعكس استلام فاتورة الشراء بأمان.");
      }
      await tx.inventoryLayer.update({ where: { id: layer.id }, data: { quantityRemaining: 0, sourceReferenceType: "PURCHASE_UNPOST_REVERSED" } });
      await tx.inventoryBatch.update({
        where: { id: batch.id, tenantId }, data: { stockQuantity: { decrement: quantity }, version: { increment: 1 } }
      });
      await tx.product.update({
        where: { id: layer.productId, tenantId }, data: { stockQuantity: { decrement: quantity }, version: { increment: 1 } }
      });
      await tx.branchInventory.update({
        where: { branchId_productId: { branchId, productId: layer.productId } },
        data: { stockQuantity: { decrement: quantity } }
      });
      await tx.inventoryMovement.create({
        data: {
          tenantId, branchId, productId: layer.productId, batchId: batch.id, qty: -quantity,
          type: "STOCK_OUT", referenceId: invoiceId, referenceType: "PURCHASE_UNPOST_REVERSAL",
          reason: `عكس استلام فاتورة مشتريات ${existing.invoiceNumber}`,
          previousStock: batch.stockQuantity, currentStock: batch.stockQuantity - quantity
        }
      });
      await this.refreshBatchCost(tx, batch.id, tenantId);
      reversedInventoryUnits += quantity;
    }

    let supplierBalanceReversed = 0;
    if (!isCash && !isCashSupplier && existing.partnerId) {
      const total = new Prisma.Decimal(existing.totalAmount.toString());
      const paid = existing.paidAmount == null ? ZERO : new Prisma.Decimal(existing.paidAmount.toString());
      const outstanding = total.minus(paid);
      if (outstanding.lessThan(ZERO)) fail("PURCHASE_SUPPLIER_BALANCE_INVALID");
      if (outstanding.greaterThan(ZERO)) {
        await tx.supplier.update({
          where: { id: existing.partnerId, tenantId }, data: { balance: { decrement: outstanding } }
        });
        supplierBalanceReversed = outstanding.toNumber();
      }
    }

    const originalDebit = new Prisma.Decimal(originalJournal.debitTotal.toString());
    const originalCredit = new Prisma.Decimal(originalJournal.creditTotal.toString());
    if (!originalDebit.equals(originalCredit) || originalDebit.lte(ZERO)) fail("PURCHASE_ORIGINAL_JOURNAL_UNBALANCED");
    const reversalLines = originalJournal.lines.map((line: any) => ({
      tenantId, accountId: line.accountId,
      debit: new Prisma.Decimal(line.credit.toString()),
      credit: new Prisma.Decimal(line.debit.toString()),
      description: `عكس ترحيل: ${line.description || existing.invoiceNumber}`
    }));
    const debit = reversalLines.reduce((sum: Prisma.Decimal, line: any) => sum.plus(line.debit), ZERO);
    const credit = reversalLines.reduce((sum: Prisma.Decimal, line: any) => sum.plus(line.credit), ZERO);
    if (!debit.equals(credit) || !debit.equals(originalDebit)) fail("PURCHASE_UNPOST_REVERSAL_UNBALANCED");

    const reversalJournal = await tx.journalEntry.create({
      data: {
        date: existing.date, sourceId: invoiceId, sourceType: "INVOICE_REVERSAL",
        referenceId: existing.invoiceNumber, status: "POSTED",
        description: `عكس ترحيل فاتورة مشتريات ${existing.invoiceNumber}`,
        debitTotal: debit, creditTotal: credit, reversalOfId: originalJournal.id, tenantId, branchId
      }
    });
    await tx.journalLine.createMany({
      data: reversalLines.map((line: any) => ({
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
    await tx.journalEntry.update({ where: { id: originalJournal.id, tenantId }, data: { status: "REVERSED" } });
    const updatedInvoice = await tx.invoice.update({
      where: { id: invoiceId, tenantId },
      data: { status: "DRAFT", documentStatus: "ACTIVE", isSynced: true }
    });
    await tx.auditLog.create({
      data: {
        userId, action: "UPDATE", entity: "Invoice", entityId: invoiceId,
        before: JSON.stringify({ status: existing.status, documentStatus: existing.documentStatus, journalId: originalJournal.id, totalAmount: existing.totalAmount.toString() }),
        after: JSON.stringify({ status: "DRAFT", documentStatus: "ACTIVE", clientStatus: "DRAFT_EDIT", reversalJournalId: reversalJournal.id, reversedInventoryUnits, supplierBalanceReversed }),
        ipAddress: "SYNC", tenantId, branchId
      }
    });
    return {
      id: mutationId, mutationId, status: "SUCCESS", success: true,
      serverVersion: version + 1, processedAt: new Date().toISOString(),
      details: {
        invoiceId, status: "DRAFT", documentStatus: "ACTIVE", clientStatus: "DRAFT_EDIT",
        alreadyUnposted: false, reversalJournalId: reversalJournal.id, reversedInventoryUnits, supplierBalanceReversed
      },
      effects: [{
        entity: "INVOICE", entityId: invoiceId, operation: "UPDATE",
        payload: { ...(updatedInvoice as any), status: "DRAFT", documentStatus: "ACTIVE", clientStatus: "DRAFT_EDIT", tenantId, branchId } as any
      }]
    };
  }


}
