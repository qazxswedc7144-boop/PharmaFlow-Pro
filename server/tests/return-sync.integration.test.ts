import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { definePostgresHttpSuite, request } from "./helpers/postgres-http.integration.helpers.js";
import { FifoService } from "../modules/inventory/services/fifo.service.js";
import { DeviceService } from "../modules/sync/device.service.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { prisma } from "../database/prisma.js";

async function createProduct(ctx: any, suffix: string) {
  return ctx.prisma.product.create({
    data: {
      tenantId: ctx.tenantId,
      name: `Return Sync Product ${suffix}`,
      sku: `RET-SKU-${suffix}`,
      price: 20,
      cost: 4,
      stockQuantity: 0,
      isActive: true
    }
  });
}

async function createPurchaseReceipt(
  ctx: any, productId: string, quantity: number, unitCost: number,
  unitPrice = unitCost, requestedBatchNumber?: string
) {
  const supplier = await ctx.prisma.supplier.create({
    data: { tenantId: ctx.tenantId, name: `Return Supplier ${randomUUID()}`, balance: quantity * unitPrice }
  });
  const invoiceId = randomUUID();
  const itemId = randomUUID();
  const invoiceNumber = `PUR-RET-${randomUUID().slice(0, 8)}`;
  const date = new Date();
  await ctx.prisma.invoice.create({
    data: {
      id: invoiceId, invoiceNumber, date, type: "PURCHASE",
      partnerId: supplier.id, partnerType: "SUPPLIER",
      subtotalAmount: quantity * unitPrice, totalAmount: quantity * unitPrice,
      status: "CONFIRMED", paymentStatus: "UNPAID", documentStatus: "POSTED",
      branchId: ctx.branchId, tenantId: ctx.tenantId
    }
  });
  await ctx.prisma.invoiceItem.create({
    data: {
      id: itemId, invoiceId, tenantId: ctx.tenantId, productId,
      qty: quantity, price: unitPrice, cost: unitCost, total: quantity * unitPrice
    }
  });
  const batchNumber = requestedBatchNumber || `RET-BATCH-${randomUUID().slice(0, 8)}`;
  await ctx.prisma.$transaction((tx: any) => FifoService.addStock(
    tx, productId, batchNumber, quantity, unitCost,
    new Date("2099-12-31T00:00:00.000Z"), invoiceId, "INVOICE",
    "Return integration purchase receipt", ctx.tenantId, ctx.branchId, itemId
  ));
  const layer = await ctx.prisma.inventoryLayer.findFirst({
    where: { tenantId: ctx.tenantId, sourceReferenceId: invoiceId, sourceLineId: itemId }
  });
  if (!layer) throw new Error("Purchase receipt did not create its FIFO source layer.");
  return { supplier, invoiceId, invoiceNumber, itemId, layer };
}

async function createSale(ctx: any, productId: string, qty: number, unitPrice: number) {
  const customer = await ctx.prisma.customer.create({
    data: { tenantId: ctx.tenantId, name: `Return Customer ${randomUUID()}`, balance: qty * unitPrice }
  });
  const saleId = randomUUID();
  const saleItemId = randomUUID();
  const saleNumber = `SALE-RET-${randomUUID().slice(0, 8)}`;
  await ctx.prisma.invoice.create({
    data: {
      id: saleId, invoiceNumber: saleNumber, date: new Date(), type: "SALE",
      partnerId: customer.id, partnerType: "CUSTOMER",
      subtotalAmount: qty * unitPrice, totalAmount: qty * unitPrice,
      status: "CONFIRMED", paymentStatus: "UNPAID", documentStatus: "POSTED",
      branchId: ctx.branchId, tenantId: ctx.tenantId
    }
  });
  await ctx.prisma.invoiceItem.create({
    data: {
      id: saleItemId, invoiceId: saleId, tenantId: ctx.tenantId, productId,
      qty, price: unitPrice, cost: 4, total: qty * unitPrice
    }
  });
  await ctx.prisma.$transaction((tx: any) => FifoService.depleteStock(
    tx, productId, qty, saleId, "INVOICE", "Return integration sale",
    ctx.tenantId, saleItemId, ctx.branchId
  ));
  return { customer, saleId, saleItemId, saleNumber };
}

async function registerDevice(ctx: any, userId: string, branchId: string, suffix: string) {
  const deviceId = `return-sync-${suffix}-${randomUUID().slice(0, 8)}`;
  await DeviceService.registerDevice({
    deviceId, deviceName: "Return Sync Integration Device",
    tenantId: ctx.tenantId, branchId, userId, appVersion: "ci", schemaVersion: 1
  });
  return deviceId;
}

async function pushReturn(ctx: any, options: {
  token: string; branchId: string; deviceId: string; entity: "SALES_RETURN" | "PURCHASE_RETURN";
  returnId: string; idempotencyKey?: string; payload: Record<string, any>;
}) {
  const mutationId = randomUUID();
  const response = await request(ctx, "/api/v1/sync/push", {
    method: "POST",
    token: options.token,
    body: {
      deviceId: options.deviceId,
      branchId: options.branchId,
      schemaVersion: 1,
      mutations: [{
        id: mutationId,
        entity: options.entity,
        entityId: options.returnId,
        operation: "CREATE",
        payload: options.payload,
        idempotencyKey: options.idempotencyKey || randomUUID(),
        timestamp: Date.now(),
        version: 1
      }]
    }
  });
  return { ...response, result: response.body?.results?.[0], mutationId };
}

function testContext(ctx: any, tenant: "A" | "B" = "A") {
  return tenant === "A"
    ? { prisma, tenantId: ctx.tenantAId, branchId: ctx.branchAId, userId: ctx.userAId, token: ctx.tokenA, baseUrl: ctx.baseUrl }
    : { prisma, tenantId: ctx.tenantBId, branchId: ctx.branchBId, userId: ctx.userBId, token: ctx.tokenB, baseUrl: ctx.baseUrl };
}

definePostgresHttpSuite(
  "Return sync — real PostgreSQL + HTTP transactional acceptance",
  (getContext) => {
    it("posts a linked sales return atomically, serializes concurrent replay, and rejects a mismatched replay", async () => {
      const raw = getContext();
      const ctx = testContext(raw);
      const product = await createProduct(ctx, raw.suffix);
      await createPurchaseReceipt(ctx, product.id, 2, 4);
      const sale = await createSale(ctx, product.id, 2, 10);
      const deviceId = await registerDevice(ctx, ctx.userId, ctx.branchId, raw.suffix);
      const returnId = randomUUID();
      const idempotencyKey = randomUUID();
      const payload = {
        returnId, originalSaleId: sale.saleId, customerId: sale.customer.id,
        invoiceNumber: `RET-SALE-${raw.suffix}`, totalAmount: 10, paymentStatus: "UNPAID",
        items: [{ productId: product.id, originalItemId: sale.saleItemId, qty: 1, unitPrice: 10 }]
      };
      const options = {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "SALES_RETURN" as const,
        returnId, idempotencyKey, payload
      };
      const [first, second] = await Promise.all([pushReturn(ctx, options), pushReturn(ctx, options)]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect([first.result?.status, second.result?.status].sort()).toEqual(["DUPLICATE", "SUCCESS"]);

      const [postedReturn, productAfter, branchInventory, journalCount, returnLayers, idempotencyRecord, syncChange] = await Promise.all([
        ctx.prisma.invoice.findFirst({ where: { id: returnId, tenantId: ctx.tenantId, type: "RETURN_SALE" } }),
        ctx.prisma.product.findFirst({ where: { id: product.id, tenantId: ctx.tenantId } }),
        ctx.prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId: ctx.branchId, productId: product.id } } }),
        ctx.prisma.journalEntry.count({ where: { tenantId: ctx.tenantId, sourceId: returnId, sourceType: "RETURN_SALE" } }),
        ctx.prisma.inventoryLayer.count({ where: { tenantId: ctx.tenantId, sourceReferenceId: returnId, sourceReferenceType: "RETURN_SALE" } }),
        ctx.prisma.idempotencyKey.findFirst({ where: { tenantId: ctx.tenantId, key: `${ctx.tenantId}:${deviceId}:${idempotencyKey}` } }),
        ctx.prisma.syncEvent.findFirst({ where: { tenantId: ctx.tenantId, deviceId, entityType: "SALES_RETURN", entityId: returnId, eventType: "CREATE" } })
      ]);
      expect(postedReturn?.documentStatus).toBe("POSTED");
      expect(productAfter?.stockQuantity).toBe(1);
      expect(branchInventory?.stockQuantity).toBe(1);
      expect(journalCount).toBe(1);
      expect(returnLayers).toBe(1);
      expect(await ctx.prisma.customer.findUnique({ where: { id: sale.customer.id } }).then((row: any) => Number(row.balance))).toBe(10);
      expect(idempotencyRecord).toBeTruthy();
      expect(syncChange?.userId).toBe(ctx.userId);

      const mismatch = await pushReturn(ctx, {
        ...options,
        payload: { ...payload, totalAmount: 11, items: [{ productId: product.id, originalItemId: sale.saleItemId, qty: 1, unitPrice: 11 }] }
      });
      expect(mismatch.result).toMatchObject({ status: "REJECTED", errorCode: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
      expect(await ctx.prisma.journalEntry.count({ where: { tenantId: ctx.tenantId, sourceId: returnId } })).toBe(1);

      const overReturnId = randomUUID();
      const overReturn = await pushReturn(ctx, {
        ...options,
        returnId: overReturnId,
        idempotencyKey: randomUUID(),
        payload: {
          ...payload, returnId: overReturnId, invoiceNumber: `RET-SALE-OVER-${raw.suffix}`,
          totalAmount: 20,
          items: [{ productId: product.id, originalItemId: sale.saleItemId, qty: 2, unitPrice: 10 }]
        }
      });
      expect(overReturn.result?.status).toBe("REJECTED");
      expect(overReturn.result?.errorCode).toBe("SALES_RETURN_EXCEEDS_UNRETURNED_FIFO_QUANTITY");
      expect(await ctx.prisma.invoice.findFirst({ where: { id: overReturnId, tenantId: ctx.tenantId } })).toBeNull();
    });

    it("derives purchase return cost from the specific source FIFO layer and posts price variance without touching COGS", async () => {
      const raw = getContext();
      const ctx = testContext(raw);
      const product = await createProduct(ctx, `purchase-${raw.suffix}`);
      const receipt = await createPurchaseReceipt(ctx, product.id, 2, 4, 7);
      const deviceId = await registerDevice(ctx, ctx.userId, ctx.branchId, `purchase-${raw.suffix}`);

      const linkedReturnId = randomUUID();
      const linked = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "PURCHASE_RETURN",
        returnId: linkedReturnId,
        payload: {
          returnId: linkedReturnId, originalPurchaseId: receipt.invoiceId, supplierId: receipt.supplier.id,
          invoiceNumber: `RET-PUR-LINKED-${raw.suffix}`, totalAmount: 7, paymentStatus: "UNPAID",
          items: [{ productId: product.id, originalItemId: receipt.itemId, qty: 1, unitPrice: 7 }]
        }
      });
      expect(linked.result?.status).toBe("SUCCESS");

      const linkedJournal = await ctx.prisma.journalEntry.findFirst({
        where: { tenantId: ctx.tenantId, sourceId: linkedReturnId, sourceType: "RETURN_PURCHASE" },
        include: { lines: { include: { account: true } } }
      });
      expect(linkedJournal).toBeTruthy();
      expect(Number(linkedJournal?.debitTotal)).toBeCloseTo(7, 4);
      expect(Number(linkedJournal?.creditTotal)).toBeCloseTo(7, 4);
      const varianceLine = linkedJournal?.lines.find((line: any) => line.account.code === "509901");
      expect(Number(varianceLine?.credit)).toBeCloseTo(3, 4);
      expect(Number(varianceLine?.debit)).toBe(0);
      expect(await ctx.prisma.supplier.findUnique({ where: { id: receipt.supplier.id } }).then((row: any) => Number(row.balance))).toBe(7);
      const [linkedReturnItems, linkedFifoConsumptions] = await Promise.all([
        ctx.prisma.invoiceItem.findMany({ where: { invoiceId: linkedReturnId, tenantId: ctx.tenantId } }),
        ctx.prisma.fifoConsumption.findMany({ where: { referenceId: linkedReturnId, referenceType: "RETURN_PURCHASE", tenantId: ctx.tenantId } })
      ]);
      expect(linkedFifoConsumptions).toHaveLength(1);
      expect(linkedFifoConsumptions[0].referenceLineId).toBe(linkedReturnItems[0].id);
      const cogsLine = linkedJournal?.lines.find((line: any) => line.account.code === "501001");
      expect(cogsLine).toBeUndefined();

      const unlinkedReturnId = randomUUID();
      const unlinkedIdempotencyKey = randomUUID();
      const unlinkedOptions = {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "PURCHASE_RETURN" as const,
        returnId: unlinkedReturnId, idempotencyKey: unlinkedIdempotencyKey,
        payload: {
          returnId: unlinkedReturnId, supplierId: receipt.supplier.id,
          invoiceNumber: `RET-PUR-UNLINKED-${raw.suffix}`, totalAmount: 6, paymentStatus: "UNPAID",
          items: [{
            productId: product.id, batchNumber: receipt.layer.batchNumber,
            expiryDate: receipt.layer.expiryDate?.toISOString(),
            qty: 1, unitPrice: 6, unitCost: 999
          }]
        }
      };
      const [unlinked, unlinkedReplay] = await Promise.all([
        pushReturn(ctx, unlinkedOptions), pushReturn(ctx, unlinkedOptions)
      ]);
      expect([unlinked.result?.status, unlinkedReplay.result?.status].sort()).toEqual(["DUPLICATE", "SUCCESS"]);
      const unlinkedJournal = await ctx.prisma.journalEntry.findFirst({
        where: { tenantId: ctx.tenantId, sourceId: unlinkedReturnId },
        include: { lines: { include: { account: true } } }
      });
      const unlinkedVariance = unlinkedJournal?.lines.find((line: any) => line.account.code === "509901");
      expect(Number(unlinkedVariance?.credit)).toBeCloseTo(2, 4);
      const [unlinkedReturnItems, unlinkedFifoConsumptions] = await Promise.all([
        ctx.prisma.invoiceItem.findMany({ where: { invoiceId: unlinkedReturnId, tenantId: ctx.tenantId } }),
        ctx.prisma.fifoConsumption.findMany({ where: { referenceId: unlinkedReturnId, referenceType: "RETURN_PURCHASE", tenantId: ctx.tenantId } })
      ]);
      expect(unlinkedReturnItems).toHaveLength(1);
      expect(Number(unlinkedReturnItems[0].cost)).toBeCloseTo(4, 4);
      expect(unlinkedFifoConsumptions).toHaveLength(1);
      expect(Number(unlinkedFifoConsumptions[0].unitCost)).toBeCloseTo(4, 4);
      expect(await ctx.prisma.supplier.findUnique({ where: { id: receipt.supplier.id } }).then((row: any) => Number(row.balance))).toBe(1);
      expect(await ctx.prisma.product.findFirst({ where: { id: product.id, tenantId: ctx.tenantId } }).then((row: any) => row.stockQuantity)).toBe(0);

      const exhaustedLayerReturnId = randomUUID();
      const exhaustedLayer = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "PURCHASE_RETURN",
        returnId: exhaustedLayerReturnId,
        payload: {
          returnId: exhaustedLayerReturnId, supplierId: receipt.supplier.id,
          invoiceNumber: `RET-PUR-EXHAUSTED-${raw.suffix}`, totalAmount: 6, paymentStatus: "UNPAID",
          items: [{ productId: product.id, inventoryLayerId: receipt.layer.id, qty: 1, unitPrice: 6 }]
        }
      });
      expect(exhaustedLayer.result?.status).toBe("REJECTED");
      expect(exhaustedLayer.result?.errorCode).toBe("PURCHASE_RETURN_FIFO_LAYER_NOT_FOUND");
      expect(await ctx.prisma.invoice.findFirst({ where: { id: exhaustedLayerReturnId, tenantId: ctx.tenantId } })).toBeNull();
    });

    it("distributes a purchase return line discount across FIFO layers with exact rounding and preserves the schema tax-rate default", async () => {
      const raw = getContext();
      const ctx = testContext(raw);
      const product = await createProduct(ctx, `purchase-discount-layers-${raw.suffix}`);
      const receipt = await createPurchaseReceipt(ctx, product.id, 1, 4, 10);
      const secondBatchNumber = `RET-DISCOUNT-LAYER-${raw.suffix}`;
      const expiryDate = new Date("2099-12-31T00:00:00.000Z");

      // A single source invoice line is deliberately represented by two immutable FIFO layers.
      await ctx.prisma.$transaction((tx: any) => FifoService.addStock(
        tx, product.id, secondBatchNumber, 2, 4, expiryDate,
        receipt.invoiceId, "INVOICE", "Second FIFO layer for the same purchase source line",
        ctx.tenantId, ctx.branchId, receipt.itemId
      ));
      await ctx.prisma.invoiceItem.update({
        where: { id: receipt.itemId },
        data: { qty: 3, total: 30 }
      });
      await ctx.prisma.invoice.update({
        where: { id: receipt.invoiceId },
        data: { subtotalAmount: 30, totalAmount: 30 }
      });
      await ctx.prisma.supplier.update({
        where: { id: receipt.supplier.id },
        data: { balance: { increment: 20 } }
      });

      const deviceId = await registerDevice(ctx, ctx.userId, ctx.branchId, `purchase-discount-layers-${raw.suffix}`);
      const returnId = randomUUID();
      const response = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "PURCHASE_RETURN",
        returnId,
        payload: {
          returnId, originalPurchaseId: receipt.invoiceId, supplierId: receipt.supplier.id,
          invoiceNumber: `RET-PUR-DISCOUNT-LAYERS-${raw.suffix}`,
          subtotalAmount: 29, totalAmount: 29, paymentStatus: "UNPAID",
          items: [{
            productId: product.id, originalItemId: receipt.itemId,
            qty: 3, unitPrice: 10, discount: 1
          }]
        }
      });
      expect(response.result?.status, `Unexpected purchase return rejection: ${JSON.stringify(response.result)}`).toBe("SUCCESS");

      const [postedReturn, returnedItems, returnedItemTotal, sourceLayers, consumptions] = await Promise.all([
        ctx.prisma.invoice.findFirst({ where: { id: returnId, tenantId: ctx.tenantId } }),
        ctx.prisma.invoiceItem.findMany({
          where: { invoiceId: returnId, tenantId: ctx.tenantId },
          orderBy: [{ total: "asc" }, { id: "asc" }]
        }),
        ctx.prisma.invoiceItem.aggregate({
          where: { invoiceId: returnId, tenantId: ctx.tenantId },
          _sum: { total: true }
        }),
        ctx.prisma.inventoryLayer.findMany({
          where: {
            tenantId: ctx.tenantId, branchId: ctx.branchId,
            sourceReferenceId: receipt.invoiceId, sourceLineId: receipt.itemId
          }
        }),
        ctx.prisma.fifoConsumption.findMany({
          where: { tenantId: ctx.tenantId, referenceId: returnId, referenceType: "RETURN_PURCHASE" }
        })
      ]);

      expect(sourceLayers).toHaveLength(2);
      expect(sourceLayers.every((layer: any) => layer.sourceLineId === receipt.itemId)).toBe(true);
      expect(consumptions).toHaveLength(2);
      expect(returnedItems).toHaveLength(2);
      expect(Number(returnedItems[0].total)).toBeCloseTo(9.6667, 4);
      expect(Number(returnedItems[1].total)).toBeCloseTo(19.3333, 4);
      expect(Number(returnedItemTotal._sum.total)).toBeCloseTo(Number(postedReturn?.subtotalAmount), 4);
      expect(Number(postedReturn?.subtotalAmount)).toBeCloseTo(29, 4);
      // taxRatePercent was omitted from the mutation; PostgreSQL applies the schema's existing 0 default.
      expect(Number(postedReturn?.taxRatePercent)).toBe(0);
    });

    it("rejects ambiguous unlinked purchase batch layers and missing layer identifiers atomically", async () => {
      const raw = getContext();
      const ctx = testContext(raw);
      const product = await createProduct(ctx, `purchase-batch-ambiguity-${raw.suffix}`);
      const batchNumber = `RET-BATCH-AMBIG-${raw.suffix}`;
      const firstReceipt = await createPurchaseReceipt(ctx, product.id, 1, 4, 6, batchNumber);
      const secondReceipt = await createPurchaseReceipt(ctx, product.id, 1, 4, 6, batchNumber);
      const deviceId = await registerDevice(ctx, ctx.userId, ctx.branchId, `purchase-batch-ambiguity-${raw.suffix}`);

      const ambiguousReturnId = randomUUID();
      const ambiguous = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "PURCHASE_RETURN",
        returnId: ambiguousReturnId,
        payload: {
          returnId: ambiguousReturnId, supplierId: firstReceipt.supplier.id,
          invoiceNumber: `RET-PUR-AMBIG-${raw.suffix}`, totalAmount: 6, paymentStatus: "UNPAID",
          items: [{
            productId: product.id, batchNumber,
            expiryDate: firstReceipt.layer.expiryDate?.toISOString(),
            qty: 1, unitPrice: 6
          }]
        }
      });
      expect(ambiguous.result).toMatchObject({
        status: "REJECTED", errorCode: "PURCHASE_RETURN_BATCH_LAYER_AMBIGUOUS"
      });
      expect(await ctx.prisma.invoice.findFirst({ where: { id: ambiguousReturnId, tenantId: ctx.tenantId } })).toBeNull();
      const remainingAfterAmbiguity = await ctx.prisma.inventoryLayer.aggregate({
        where: { tenantId: ctx.tenantId, branchId: ctx.branchId, productId: product.id },
        _sum: { quantityRemaining: true }
      });
      expect(remainingAfterAmbiguity._sum.quantityRemaining).toBe(2);

      const missingIdentifierReturnId = randomUUID();
      const missingIdentifier = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "PURCHASE_RETURN",
        returnId: missingIdentifierReturnId,
        payload: {
          returnId: missingIdentifierReturnId, supplierId: firstReceipt.supplier.id,
          invoiceNumber: `RET-PUR-NO-LAYER-${raw.suffix}`, totalAmount: 6, paymentStatus: "UNPAID",
          items: [{ productId: product.id, qty: 1, unitPrice: 6 }]
        }
      });
      expect(missingIdentifier.result).toMatchObject({
        status: "REJECTED", errorCode: "UNLINKED_PURCHASE_RETURN_LAYER_REQUIRED"
      });
      expect(await ctx.prisma.invoice.findFirst({ where: { id: missingIdentifierReturnId, tenantId: ctx.tenantId } })).toBeNull();
      expect(await ctx.prisma.fifoConsumption.count({
        where: { tenantId: ctx.tenantId, referenceType: "RETURN_PURCHASE", referenceId: { in: [ambiguousReturnId, missingIdentifierReturnId] } }
      })).toBe(0);
      expect(secondReceipt.layer.batchNumber).toBe(firstReceipt.layer.batchNumber);
    });

    it("fails closed for unlinked sales cost override until the independent permission is explicitly granted and audited", async () => {
      const raw = getContext();
      const ctx = testContext(raw);
      const product = await createProduct(ctx, `override-${raw.suffix}`);
      const customer = await ctx.prisma.customer.create({
        data: { tenantId: ctx.tenantId, name: `Override Customer ${raw.suffix}` }
      });
      const deviceId = await registerDevice(ctx, ctx.userId, ctx.branchId, `override-${raw.suffix}`);
      const deniedId = randomUUID();
      const basePayload = {
        customerId: customer.id, totalAmount: 8, paymentStatus: "CASH",
        costApprovalReason: "Physical return verified by manager",
        items: [{ productId: product.id, qty: 1, unitPrice: 8, unitCost: 3, batchNumber: `OVERRIDE-${raw.suffix}` }]
      };
      const denied = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "SALES_RETURN",
        returnId: deniedId, payload: { ...basePayload, returnId: deniedId }
      });
      expect(denied.result).toMatchObject({ status: "UNAUTHORIZED", errorCode: "RETURN_COST_OVERRIDE_FORBIDDEN" });
      expect(await ctx.prisma.invoice.findFirst({ where: { id: deniedId, tenantId: ctx.tenantId } })).toBeNull();

      const permission = await ctx.prisma.permission.upsert({
        where: { key: "inventory.return.cost.override" },
        update: { module: "inventory", action: "approve" },
        create: { key: "inventory.return.cost.override", module: "inventory", action: "approve", description: "Approved return valuation override" }
      });
      await ctx.prisma.userPermissionOverride.create({
        data: { userId: ctx.userId, tenantId: ctx.tenantId, permissionId: permission.id, effect: "ALLOW" }
      });
      PermissionService.invalidateUserCache(ctx.tenantId, ctx.userId);

      const allowedId = randomUUID();
      const allowed = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "SALES_RETURN",
        returnId: allowedId, payload: { ...basePayload, returnId: allowedId }
      });
      expect(allowed.result?.status).toBe("SUCCESS");
      expect(await ctx.prisma.customer.findUnique({ where: { id: customer.id } }).then((row: any) => Number(row.balance))).toBe(0);
      const audit = await ctx.prisma.auditLog.findFirst({
        where: { tenantId: ctx.tenantId, entity: "ReturnCostOverride", entityId: allowedId }
      });
      expect(audit?.after).toContain("inventory.return.cost.override");
      expect(audit?.after).toContain("Physical return verified by manager");
      expect(audit?.after).toContain(ctx.userId);

      // Legacy linked sale with no server FIFO consumption provenance must use
      // the same explicit override permission and create a second audit record.
      const legacySaleId = randomUUID();
      const legacySaleItemId = randomUUID();
      await ctx.prisma.invoice.create({
        data: {
          id: legacySaleId, invoiceNumber: `LEGACY-SALE-${raw.suffix}`, date: new Date(),
          type: "SALE", partnerId: customer.id, partnerType: "CUSTOMER",
          subtotalAmount: 8, totalAmount: 8, status: "CONFIRMED",
          paymentStatus: "UNPAID", documentStatus: "POSTED",
          branchId: ctx.branchId, tenantId: ctx.tenantId
        }
      });
      await ctx.prisma.invoiceItem.create({
        data: {
          id: legacySaleItemId, invoiceId: legacySaleId, tenantId: ctx.tenantId,
          productId: product.id, qty: 1, price: 8, cost: 3, total: 8
        }
      });
      await ctx.prisma.customer.update({
        where: { id: customer.id }, data: { balance: { increment: 8 } }
      });
      const linkedOverrideId = randomUUID();
      const linkedOverride = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "SALES_RETURN",
        returnId: linkedOverrideId,
        payload: {
          returnId: linkedOverrideId, originalSaleId: legacySaleId, customerId: customer.id,
          totalAmount: 8, paymentStatus: "CASH", costApprovalReason: "Legacy FIFO provenance missing",
          items: [{ productId: product.id, originalItemId: legacySaleItemId, qty: 1, unitPrice: 8, unitCost: 3 }]
        }
      });
      expect(linkedOverride.result?.status).toBe("SUCCESS");
      expect(await ctx.prisma.customer.findUnique({ where: { id: customer.id } }).then((row: any) => Number(row.balance))).toBe(0);
      const linkedOverrideAudit = await ctx.prisma.auditLog.findFirst({
        where: { tenantId: ctx.tenantId, entity: "ReturnCostOverride", entityId: linkedOverrideId }
      });
      expect(linkedOverrideAudit?.after).toContain("Legacy FIFO provenance missing");

      const overReturnId = randomUUID();
      const overReturn = await pushReturn(ctx, {
        token: ctx.token, branchId: ctx.branchId, deviceId, entity: "SALES_RETURN",
        returnId: overReturnId,
        payload: {
          returnId: overReturnId, originalSaleId: legacySaleId, customerId: customer.id,
          totalAmount: 8, paymentStatus: "CASH", costApprovalReason: "Attempted repeated legacy return",
          items: [{ productId: product.id, originalItemId: legacySaleItemId, qty: 1, unitPrice: 8, unitCost: 3 }]
        }
      });
      expect(overReturn.result?.status).toBe("REJECTED");
      expect(overReturn.result?.errorCode).toBe("SALES_RETURN_EXCEEDS_ORIGINAL_SALE_QUANTITY");
      expect(await ctx.prisma.invoice.findFirst({ where: { id: overReturnId, tenantId: ctx.tenantId } })).toBeNull();
    });

    it("rolls back FIFO depletion, invoice, journal and idempotency on variance-account conflict; rejects cross-tenant source references", async () => {
      const raw = getContext();
      const ctxB = testContext(raw, "B");
      const product = await createProduct(ctxB, `rollback-${raw.suffix}`);
      const receipt = await createPurchaseReceipt(ctxB, product.id, 2, 4, 8);
      const existingVarianceCode = await ctxB.prisma.account.findFirst({
        where: { tenantId: ctxB.tenantId, code: "509901" }
      });
      if (existingVarianceCode) {
        await ctxB.prisma.account.update({
          where: { id: existingVarianceCode.id },
          data: { name: "Conflicting account fixture", type: "ASSET" }
        });
      } else {
        await ctxB.prisma.account.create({
          data: {
            tenantId: ctxB.tenantId, code: "509901",
            name: "Conflicting account fixture", type: "ASSET", isSystem: true
          }
        });
      }
      const deviceB = await registerDevice(ctxB, ctxB.userId, ctxB.branchId, `rollback-${raw.suffix}`);
      const returnId = randomUUID();
      const idempotencyKey = randomUUID();
      const beforeLayer = await ctxB.prisma.inventoryLayer.findUnique({ where: { id: receipt.layer.id } });
      const beforeProduct = await ctxB.prisma.product.findUnique({ where: { id: product.id } });

      const failed = await pushReturn(ctxB, {
        token: ctxB.token, branchId: ctxB.branchId, deviceId: deviceB,
        entity: "PURCHASE_RETURN", returnId, idempotencyKey,
        payload: {
          returnId, originalPurchaseId: receipt.invoiceId, supplierId: receipt.supplier.id,
          invoiceNumber: `RET-ROLLBACK-${raw.suffix}`, totalAmount: 8, paymentStatus: "UNPAID",
          items: [{ productId: product.id, originalItemId: receipt.itemId, qty: 1, unitPrice: 8 }]
        }
      });
      expect(failed.result?.status).toBe("REJECTED");
      expect(failed.result?.errorCode).toBe("SYSTEM_ACCOUNT_CODE_CONFLICT");
      const [afterLayer, afterProduct, invoice, movementCount, consumptionCount, journalCount, keyRecord] = await Promise.all([
        ctxB.prisma.inventoryLayer.findUnique({ where: { id: receipt.layer.id } }),
        ctxB.prisma.product.findUnique({ where: { id: product.id } }),
        ctxB.prisma.invoice.findFirst({ where: { id: returnId, tenantId: ctxB.tenantId } }),
        ctxB.prisma.inventoryMovement.count({ where: { tenantId: ctxB.tenantId, referenceId: returnId } }),
        ctxB.prisma.fifoConsumption.count({ where: { tenantId: ctxB.tenantId, referenceId: returnId, referenceType: "RETURN_PURCHASE" } }),
        ctxB.prisma.journalEntry.count({ where: { tenantId: ctxB.tenantId, sourceId: returnId } }),
        ctxB.prisma.idempotencyKey.findFirst({ where: { tenantId: ctxB.tenantId, key: `${ctxB.tenantId}:${deviceB}:${idempotencyKey}` } })
      ]);
      expect(afterLayer?.quantityRemaining).toBe(beforeLayer?.quantityRemaining);
      expect(afterProduct?.stockQuantity).toBe(beforeProduct?.stockQuantity);
      expect(await ctxB.prisma.supplier.findUnique({ where: { id: receipt.supplier.id } }).then((row: any) => Number(row.balance))).toBe(16);
      expect(invoice).toBeNull();
      expect(movementCount).toBe(0);
      expect(consumptionCount).toBe(0);
      expect(journalCount).toBe(0);
      expect(keyRecord).toBeNull();

      const ctxA = testContext(raw, "A");
      const deviceA = await registerDevice(ctxA, ctxA.userId, ctxA.branchId, `cross-tenant-${raw.suffix}`);
      const crossTenantId = randomUUID();
      const crossTenant = await pushReturn(ctxA, {
        token: ctxA.token, branchId: ctxA.branchId, deviceId: deviceA,
        entity: "PURCHASE_RETURN", returnId: crossTenantId,
        payload: {
          returnId: crossTenantId, originalPurchaseId: receipt.invoiceId,
          supplierId: receipt.supplier.id, totalAmount: 8, paymentStatus: "UNPAID",
          items: [{ productId: product.id, inventoryLayerId: receipt.layer.id, qty: 1, unitPrice: 8 }]
        }
      });
      expect(crossTenant.result?.status).toBe("REJECTED");
      expect(crossTenant.result?.errorCode).toBe("ORIGINAL_PURCHASE_NOT_FOUND_OR_NOT_POSTED");
      const wrongBranch = await pushReturn(ctxA, {
        token: ctxA.token, branchId: ctxB.branchId, deviceId: deviceA,
        entity: "PURCHASE_RETURN", returnId: randomUUID(),
        payload: { returnId: randomUUID(), supplierId: receipt.supplier.id, totalAmount: 8, paymentStatus: "UNPAID", items: [{ productId: product.id, inventoryLayerId: receipt.layer.id, qty: 1, unitPrice: 8 }] }
      });
      expect(["BRANCH_NOT_IN_TENANT", "DEVICE_BRANCH_MISMATCH", "BRANCH_ACCESS_DENIED", "PERMISSION_FETCH_FAILED"]).toContain(wrongBranch.result?.errorCode);
    });
  },
  { includeSyncRoutes: true }
);
