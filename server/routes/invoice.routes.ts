// server/routes/invoice.routes.ts
import { Router, Response } from "express";
import { z } from "zod";
import { tenantPrisma as prisma } from "../database/tenantPrisma.js";
import { OfflineDatabaseError } from "../database/prisma.js";
import { FinancialTransactionService } from "../modules/accounting/services/financialTransaction.service.js";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { requireInvoiceTypePermission, requirePermission } from "../middleware/permission.middleware.js";
import { LockingService } from "../modules/locking/locking.service.js";
import { ReplicationPublisher } from "../modules/replication/replication.publisher.js";
import { InvoiceStatus, DocumentStatus, Prisma } from "@prisma/client";
import { InvoiceSchema } from "../../src/shared/validation/invoice.schema.js";
import { validateRequestBody } from "../middleware/validate.js";
import { UUIDSchema } from "../../src/shared/validation/common.schema.js";
import { SaasService } from "../modules/saas/saas.service.js";
import { SalesPricingService } from "../modules/accounting/services/salesPricing.service.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { authorizeInvoiceTypePermission } from "../services/rbac/route-permission.authorizer.js";

export const invoiceRouter = Router();

/**
 * GET /api/invoices/sales-policy
 * Returns only the authenticated tenant's policy for online use and offline caching.
 */
invoiceRouter.get("/sales-policy", authenticateToken, requirePermission("sales.invoice.view"), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tenantId = req.user?.tenantId?.trim();
    if (!tenantId) {
      return res.status(403).json({ error: "TENANT_REQUIRED" });
    }

    const policy = await prisma.tenantSalesPolicy.findUnique({
      where: { tenantId },
      select: {
        tenantId: true,
        maxDiscountPercent: true,
        taxRatePercent: true,
        taxMode: true,
        updatedAt: true
      }
    });

    res.setHeader("Cache-Control", "private, no-store");
    return res.json({
      success: true,
      policy: {
        tenantId,
        maxDiscountPercent: policy?.maxDiscountPercent.toString() ?? "0",
        taxRatePercent: policy?.taxRatePercent.toString() ?? "0",
        taxMode: policy?.taxMode ?? "NONE",
        updatedAt: policy?.updatedAt.toISOString() ?? new Date(0).toISOString()
      }
    });
  } catch {
    return res.status(503).json({ error: "SALES_POLICY_UNAVAILABLE" });
  }
});

/**
 * POST /api/invoices/create
 * Registers a new invoice. Saved as a DRAFT.
 */
invoiceRouter.post("/create", authenticateToken, validateRequestBody(InvoiceSchema), requireInvoiceTypePermission("create"), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const data = req.body; // sanitized and verified by validateRequestBody
    const tenantId = req.user?.tenantId?.trim();

    // Tenant identity is security context, never optional client input.
    if (!tenantId) {
      return res.status(403).json({
        error: "TENANT_REQUIRED",
        message: "لا يمكن إنشاء فاتورة دون سياق مؤسسة موثوق."
      });
    }

    const branchId = req.user?.branchId?.trim();
    if (!branchId) {
      return res.status(403).json({ error: "TRUSTED_BRANCH_CONTEXT_REQUIRED" });
    }

    if (data.type === "SALE") {
      const checkLimit = await SaasService.checkSubscriptionLimit(tenantId, req.user?.userId);
      if (!checkLimit.allowed) {
        return res.status(403).json({
          error: "SUBSCRIPTION_LIMIT_REACHED",
          message: checkLimit.reason,
          blockReason: checkLimit.blockReason || null
        });
      }
    }

    // Product lookup, authoritative pricing, invoice creation, and audit write
    // must commit or roll back together. Client price/total values are never
    // used for SALE invoices.
    const invoice = await prisma.$transaction(async (tx: any) => {
      const branch = await tx.branch.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true, isActive: true }
      });
      if (!branch || branch.isActive !== true) {
        const error: any = new Error("BRANCH_INACTIVE_OR_FORBIDDEN");
        error.code = "BRANCH_INACTIVE_OR_FORBIDDEN";
        throw error;
      }
      const membership = await tx.branchUser.findFirst({
        where: { userId: req.user?.userId || "", branchId, tenantId },
        select: { id: true }
      });
      if (!membership) {
        const error: any = new Error("BRANCH_MEMBERSHIP_REQUIRED");
        error.code = "BRANCH_MEMBERSHIP_REQUIRED";
        throw error;
      }

      const existing = await tx.invoice.findFirst({
        where: { tenantId, invoiceNumber: data.invoiceNumber },
        select: { id: true }
      });

      if (existing) {
        const error: any = new Error("INVOICE_EXISTS");
        error.code = "INVOICE_EXISTS";
        throw error;
      }

      const partnerId = typeof data.partnerId === "string" ? data.partnerId.trim() : "";
      if (partnerId) {
        const isSalesDocument = data.type === "SALE" || data.type === "RETURN_SALE";
        if (isSalesDocument) {
          if (data.partnerType === "SUPPLIER") {
            const error: any = new Error("CUSTOMER_NOT_FOUND");
            error.code = "CUSTOMER_NOT_FOUND";
            throw error;
          }
          const customer = await tx.customer.findFirst({
            where: { id: partnerId, tenantId },
            select: { id: true }
          });
          if (!customer) {
            const error: any = new Error("CUSTOMER_NOT_FOUND");
            error.code = "CUSTOMER_NOT_FOUND";
            throw error;
          }
        } else {
          if (data.partnerType === "CUSTOMER") {
            const error: any = new Error("SUPPLIER_NOT_FOUND");
            error.code = "SUPPLIER_NOT_FOUND";
            throw error;
          }
          const supplier = await tx.supplier.findFirst({
            where: { id: partnerId, tenantId },
            select: { id: true }
          });
          if (!supplier) {
            const error: any = new Error("SUPPLIER_NOT_FOUND");
            error.code = "SUPPLIER_NOT_FOUND";
            throw error;
          }
        }
      }

      const productIds: string[] = [...new Set<string>(
        data.items.map((item: any) => item.productId as string)
      )];

      const products = await tx.product.findMany({
        where: {
          tenantId,
          id: { in: productIds },
          isActive: true,
          deletedAt: null
        },
        select: { id: true, price: true }
      });

      const productsById = new Map<string, any>(
        products.map((product: any) => [product.id, product])
      );

      if (productsById.size !== productIds.length) {
        const error: any = new Error("PRODUCT_NOT_FOUND_OR_INACTIVE");
        error.code = "PRODUCT_NOT_FOUND_OR_INACTIVE";
        throw error;
      }

      let calculatedTotal = new Prisma.Decimal(0);
      let salesPricing: ReturnType<typeof SalesPricingService.calculate> | null = null;
      const itemData = data.items.map((item: any) => {
        const product = productsById.get(item.productId);
        if (!product) {
          const error: any = new Error("PRODUCT_NOT_FOUND_OR_INACTIVE");
          error.code = "PRODUCT_NOT_FOUND_OR_INACTIVE";
          throw error;
        }

        // SALE may use a user-entered price only when the authenticated user is authorized.
        // PURCHASE continues to use its submitted supplier unit cost.
        const price = data.type === "SALE"
          ? new Prisma.Decimal(item.price ?? product.price)
          : new Prisma.Decimal(item.price);
        const catalogPrice = new Prisma.Decimal(product.price);

        if (!price.isFinite() || price.isNegative() || !catalogPrice.isFinite() || catalogPrice.isNegative()) {
          const error: any = new Error("INVALID_SERVER_PRODUCT_PRICE");
          error.code = "INVALID_SERVER_PRODUCT_PRICE";
          throw error;
        }

        const isPurchase = data.type === "PURCHASE";
        let costValue: Prisma.Decimal;
        if (isPurchase) {
          if (!item.price || Number(item.price) <= 0) {
            const error: any = new Error("INVALID_PURCHASE_COST");
            error.code = "INVALID_PURCHASE_COST";
            throw error;
          }
          // In a purchase invoice, price is the supplier's actual unit cost.
          costValue = new Prisma.Decimal(item.price);
        } else {
          // SALE: placeholder is replaced by FIFO-derived cost during posting.
          costValue = new Prisma.Decimal(0);
        }

        const lineTotal = price.mul(item.qty);
        calculatedTotal = calculatedTotal.plus(lineTotal);
        return {
          product: { connect: { id_tenantId: { id: item.productId, tenantId } } },
          qty: item.qty,
          price,
          cost: costValue,
          total: lineTotal,
          expiryDate: item.expiryDate,
          note: item.note
        };
      });

      if (data.type === "SALE") {
        const manualPriceOverrideRequested = data.items.some((item: any, index: number) =>
          !itemData[index].price.equals(new Prisma.Decimal(productsById.get(item.productId).price))
        );
        if (manualPriceOverrideRequested) {
          const canOverridePrice = await AuthorizationService.can(
            {
              userId: req.user?.userId || "",
              role: req.user?.role,
              tenantId
            },
            "sales.price.override",
            { tenantId }
          );
          if (!canOverridePrice) {
            const error: any = new Error("PRICE_OVERRIDE_FORBIDDEN");
            error.code = "PRICE_OVERRIDE_FORBIDDEN";
            throw error;
          }
        }

        const policy = await tx.tenantSalesPolicy.findUnique({ where: { tenantId } });
        salesPricing = SalesPricingService.calculate(
          data.items.map((item: any, index: number) => ({
            price: itemData[index].price,
            catalogPrice: productsById.get(item.productId).price,
            qty: item.qty
          })),
          {
            maxDiscountPercent: policy?.maxDiscountPercent ?? 0,
            taxRatePercent: policy?.taxRatePercent ?? 0,
            taxMode: policy?.taxMode ?? "NONE"
          },
          data.discountPercent ?? 0
        );
        calculatedTotal = salesPricing.totalAmount;
      } else if (data.discountPercent !== undefined && new Prisma.Decimal(data.discountPercent).greaterThan(0)) {
        const error: any = new Error("DISCOUNT_ONLY_ALLOWED_ON_SALE");
        error.code = "DISCOUNT_ONLY_ALLOWED_ON_SALE";
        throw error;
      }

      const createdInvoice = await tx.invoice.create({
        data: {
          invoiceNumber: data.invoiceNumber,
          type: data.type,
          partnerId: data.partnerId,
          partnerType: data.partnerType,
          totalAmount: calculatedTotal,
          ...(salesPricing ? {
            subtotalAmount: salesPricing.subtotalAmount,
            discountPercent: salesPricing.discountPercent,
            discountAmount: salesPricing.discountAmount,
            taxRatePercent: salesPricing.taxRatePercent,
            taxAmount: salesPricing.taxAmount,
            taxMode: salesPricing.taxMode
          } : {}),
          status: InvoiceStatus.DRAFT,
          paymentStatus: data.paymentStatus,
          documentStatus: DocumentStatus.ACTIVE,
          tenantId,
          branchId,
          items: { create: itemData }
        },
        include: { items: true }
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          userId: req.user?.userId || null,
          action: "CREATE",
          entity: "Invoice",
          entityId: createdInvoice.id,
          before: null,
          after: JSON.stringify(createdInvoice),
          ipAddress: req.ip
        }
      });

      return createdInvoice;
    });

    // Usage is incremented only after the invoice transaction commits.
    await SaasService.incrementUsage(tenantId);

    return res.status(201).json({
      success: true,
      invoice
    });
  } catch (err: any) {
    if (err.code === "BRANCH_INACTIVE_OR_FORBIDDEN" || err.code === "BRANCH_MEMBERSHIP_REQUIRED") {
      return res.status(403).json({ error: err.code });
    }
    if (err.code === "PRICE_OVERRIDE_FORBIDDEN") {
      return res.status(403).json({ error: "PRICE_OVERRIDE_FORBIDDEN", message: "لا تملك صلاحية تعديل سعر البيع." });
    }
    if (err.code === "INVOICE_EXISTS") {
      return res.status(409).json({ error: "INVOICE_EXISTS", message: "رقم الفاتورة مستخدم مسبقاً داخل المؤسسة." });
    }
    if (err.code === "CUSTOMER_NOT_FOUND") {
      return res.status(404).json({ error: "CUSTOMER_NOT_FOUND", message: "العميل غير موجود داخل المؤسسة." });
    }
    if (err.code === "SUPPLIER_NOT_FOUND") {
      return res.status(404).json({ error: "SUPPLIER_NOT_FOUND", message: "المورد غير موجود داخل المؤسسة." });
    }
    if (err.code === "PRODUCT_NOT_FOUND_OR_INACTIVE") {
      return res.status(404).json({ error: "PRODUCT_NOT_FOUND_OR_INACTIVE", message: "أحد المنتجات غير موجود أو غير نشط داخل المؤسسة." });
    }
    if (err.code === "P2002") {
      return res.status(409).json({ error: "INVOICE_EXISTS", message: "رقم الفاتورة مستخدم مسبقاً داخل المؤسسة." });
    }
    if (err.code === "INVALID_PURCHASE_COST") {
      return res.status(422).json({
        error: "INVALID_PURCHASE_COST",
        message: "تكلفة الشراء مفقودة أو غير صالحة. يجب أن تكون أكبر من صفر."
      });
    }
    if (err.code === "INVALID_SERVER_PRODUCT_PRICE") {
      return res.status(422).json({ error: "INVALID_SERVER_PRODUCT_PRICE", message: "سعر المنتج المحفوظ غير صالح." });
    }
    if (err.code === "DISCOUNT_ONLY_ALLOWED_ON_SALE") {
      return res.status(422).json({ error: "DISCOUNT_ONLY_ALLOWED_ON_SALE", message: "الخصم متاح لفواتير المبيعات فقط." });
    }
    if (err.message === "DISCOUNT_LIMIT_EXCEEDED") {
      return res.status(422).json({ error: "DISCOUNT_LIMIT_EXCEEDED", message: "نسبة الخصم تتجاوز الحد المسموح للمؤسسة." });
    }
    if (err.message === "INVALID_SALES_POLICY") {
      return res.status(422).json({ error: "INVALID_SALES_POLICY", message: "إعدادات التسعير والضريبة للمؤسسة غير صالحة." });
    }
    if (err instanceof OfflineDatabaseError) {
      return res.status(503).json({ error: "DATABASE_UNAVAILABLE", message: "قاعدة البيانات غير متاحة حالياً." });
    }
    return res.status(500).json({ error: "INTERNAL_ERROR", message: "تعذر إنشاء الفاتورة حالياً." });
  }
});

/**
 * POST /api/invoices/post
 * Enterprise endpoint to post and freeze an active draft invoice into General Ledger.
 */
invoiceRouter.post("/post", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    // Validate request UUID with strict validator
    const bodyValidation = z.object({ invoiceId: UUIDSchema }).strict().safeParse(req.body);
    if (!bodyValidation.success) {
      return res.status(400).json({
        error: "VALIDATION_FAILED",
        message: "معرّف الفاتورة غير صالح أو مفقود."
      });
    }

    const { invoiceId } = bodyValidation.data;
    const tenantId = req.user?.tenantId?.trim();
    if (!tenantId || !req.user?.userId) {
      return res.status(403).json({ error: "TENANT_REQUIRED" });
    }

    const invoiceRecord = await prisma.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      select: { id: true, type: true, branchId: true }
    });
    if (!invoiceRecord) {
      return res.status(404).json({ error: "INVOICE_NOT_FOUND" });
    }

    const branchId = invoiceRecord.branchId?.trim();
    if (!branchId) {
      return res.status(403).json({ error: "INVOICE_BRANCH_REQUIRED" });
    }
    const activeBranch = await prisma.branch.findFirst({
      where: { id: branchId, tenantId, isActive: true },
      select: { id: true, isActive: true }
    });
    if (!activeBranch || activeBranch.isActive !== true) {
      return res.status(403).json({ error: "BRANCH_INACTIVE_OR_FORBIDDEN" });
    }
    const membership = await prisma.branchUser.findFirst({
      where: { userId: req.user.userId, branchId, tenantId },
      select: { id: true }
    });
    if (!membership) {
      return res.status(403).json({ error: "BRANCH_MEMBERSHIP_REQUIRED" });
    }
    const decision = await authorizeInvoiceTypePermission(
      req.user,
      invoiceRecord.type,
      "approve",
      branchId
    );
    if (!decision.allowed) {
      return res.status(403).json({
        error: "PERMISSION_DENIED",
        requiredPermission: decision.permission
      });
    }

    const isSalesInvoice = invoiceRecord.type === "SALE" || invoiceRecord.type === "RETURN_SALE";
    const key = `${isSalesInvoice ? "sales" : "purchases"}:${invoiceId}`;
    const lockType = isSalesInvoice ? "SALES" : "PURCHASE";
    const userId = req.user.userId;

    const lock = await LockingService.acquireLock({
      tenantId,
      key,
      branchId,
      lockType,
      ownerId: userId,
      ttl: 20000
    });

    if (!lock) {
      return res.status(423).json({
        error: "LOCK_CONFLICT",
        message: "The requested invoice is currently being posted. Please wait."
      });
    }

    try {
      const result = await FinancialTransactionService.postInvoiceToLedger(
        invoiceId,
        req.user?.userId || null,
        req.ip || "127.0.0.1",
        req.user?.tenantId || null,
        req.user?.role
      );

      // Distribute replication events in real-time
      try {
        const postedInvoice = await prisma.invoice.findFirst({
          where: { id: invoiceId, tenantId },
          include: { items: true }
        });

        if (postedInvoice) {
          const type = (postedInvoice.type === "SALE" || postedInvoice.type === "RETURN_SALE") ? "InvoicePosted" : "PurchasePosted";
          await ReplicationPublisher.publish({
            type,
            branchId: postedInvoice.branchId || branchId,
            userId: req.user?.userId || "SYSTEM",
            tenantId: postedInvoice.tenantId || tenantId,
            payload: {
              invoiceId: postedInvoice.id,
              invoiceNumber: postedInvoice.invoiceNumber,
              totalAmount: Number(postedInvoice.totalAmount),
              type: postedInvoice.type,
              itemsCount: postedInvoice.items.length,
            }
          });
        }
      } catch (repErr: any) {
        console.warn("[REPLICATION] Failed to publish post-invoice event:", repErr.message);
      }

      return res.json({
        success: true,
        message: "Invoice successfully validated, costed via FIFO/FEFO, and posted to General Ledger accounts.",
        data: result
      });
    } finally {
      await LockingService.releaseLock(tenantId, key, lock.id, branchId, userId);
    }
  } catch (err: any) {
    if (err.code === "ACCOUNTING_PERIOD_LOCKED") {
      return res.status(423).json({ error: "ACCOUNTING_PERIOD_LOCKED", message: "الفترة المحاسبية لتاريخ الفاتورة مغلقة، ولا يمكن ترحيلها." });
    }
    if (err.code === "ACCOUNTING_PERIOD_NOT_CONFIGURED") {
      return res.status(409).json({ error: "ACCOUNTING_PERIOD_NOT_CONFIGURED", message: "لا توجد فترة محاسبية معتمدة تغطي تاريخ الفاتورة. قم بمزامنة أو إنشاء الفترة أولاً." });
    }
    if (err.code === "ACCOUNTING_PERIOD_AMBIGUOUS") {
      return res.status(409).json({ error: "ACCOUNTING_PERIOD_AMBIGUOUS", message: "تتداخل أكثر من فترة محاسبية مع تاريخ الفاتورة. يلزم تصحيح الفترات قبل الترحيل." });
    }
    if (err.code === "PRICE_OVERRIDE_FORBIDDEN") return res.status(403).json({ error: "PRICE_OVERRIDE_FORBIDDEN", message: "لا تملك صلاحية تعديل سعر البيع." });
    if (err.message === "DISCOUNT_LIMIT_EXCEEDED") return res.status(422).json({ error: "DISCOUNT_LIMIT_EXCEEDED", message: "نسبة الخصم تتجاوز الحد المسموح للمؤسسة." });
    if (err.code === "SALES_PRICE_POLICY_MISMATCH") return res.status(422).json({ error: "SALES_PRICE_POLICY_MISMATCH", message: "إجمالي الفاتورة لا يطابق سياسة التسعير المعتمدة." });
    if (err instanceof OfflineDatabaseError) return res.status(503).json({ success: false, offline: true, message: "Database unavailable." });
    return res.status(400).json({
      error: "POST_FAILED",
      message: err.message || err
    });
  }
});

const INVOICE_READ_TYPES = ["SALE", "RETURN_SALE", "PURCHASE", "RETURN_PURCHASE"] as const;

async function resolveInvoiceReadScope(user: AuthenticatedRequest["user"]): Promise<{
  tenantId: string;
  branchId: string;
  allowedTypes: Array<(typeof INVOICE_READ_TYPES)[number]>;
} | null> {
  const tenantId = user?.tenantId?.trim();
  const userId = user?.userId?.trim();
  const branchId = user?.branchId?.trim();

  if (!tenantId || !userId || !branchId) return null;

  const [branch, membership] = await Promise.all([
    prisma.branch.findFirst({
      where: { id: branchId, tenantId, isActive: true },
      select: { id: true }
    }),
    prisma.branchUser.findFirst({
      where: { userId, tenantId, branchId },
      select: { userId: true }
    })
  ]);

  if (!branch || !membership) return null;

  const decisions = await Promise.all(
    INVOICE_READ_TYPES.map((type) =>
      authorizeInvoiceTypePermission(user, type, "view", branchId)
    )
  );

  return {
    tenantId,
    branchId,
    allowedTypes: INVOICE_READ_TYPES.filter((_, index) => decisions[index]?.allowed === true)
  };
}

/**
 * GET /api/invoices
 * Returns only invoice types the authenticated user may view in their active branch.
 * The trusted branch is taken exclusively from the signed session and verified in PostgreSQL.
 */
invoiceRouter.get("/", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const scope = await resolveInvoiceReadScope(req.user);
    if (!scope) {
      return res.status(403).json({ error: "BRANCH_PERMISSION_CONTEXT_INVALID" });
    }
    if (scope.allowedTypes.length === 0) {
      return res.status(403).json({ error: "PERMISSION_DENIED" });
    }

    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
    const whereClause = {
      tenantId: scope.tenantId,
      branchId: scope.branchId,
      type: { in: scope.allowedTypes }
    };

    const invoices = await prisma.invoice.findMany({
      where: whereClause,
      take: limit,
      skip: offset,
      orderBy: { date: "desc" },
      include: { items: true }
    });

    const total = await prisma.invoice.count({ where: whereClause });

    return res.json({ success: true, total, limit, offset, invoices });
  } catch (err: any) {
    if (err instanceof OfflineDatabaseError) return res.status(503).json({ success: false, offline: true, message: "Database unavailable." });
    return res.status(500).json({ error: "INTERNAL_ERROR", message: err.message });
  }
});

/**
 * GET /api/invoices/:id
 * Retrieves an invoice only within the authenticated tenant and active branch,
 * then checks the permission for the actual persisted invoice type.
 */
invoiceRouter.get("/:id", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const scope = await resolveInvoiceReadScope(req.user);
    if (!scope) {
      return res.status(403).json({ error: "BRANCH_PERMISSION_CONTEXT_INVALID" });
    }
    if (scope.allowedTypes.length === 0) {
      return res.status(403).json({ error: "PERMISSION_DENIED" });
    }

    const invoice = await prisma.invoice.findFirst({
      where: {
        id: req.params.id,
        tenantId: scope.tenantId,
        branchId: scope.branchId
      },
      include: {
        items: {
          include: { product: true }
        }
      }
    });

    if (!invoice) {
      return res.status(404).json({ error: "NOT_FOUND", message: "Invoice not found." });
    }

    if (!scope.allowedTypes.includes(invoice.type as (typeof INVOICE_READ_TYPES)[number])) {
      return res.status(403).json({ error: "PERMISSION_DENIED" });
    }

    return res.json({ success: true, invoice });
  } catch (err: any) {
    if (err instanceof OfflineDatabaseError) return res.status(503).json({ success: false, offline: true, message: "Database unavailable." });
    return res.status(500).json({ error: "INTERNAL_ERROR", message: err.message });
  }
});
