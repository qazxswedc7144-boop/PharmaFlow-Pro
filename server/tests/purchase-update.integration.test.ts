import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { definePostgresHttpSuite, request } from "./helpers/postgres-http.integration.helpers.js";
import { DeviceService } from "../modules/sync/device.service.js";
import { FifoService } from "../modules/inventory/services/fifo.service.js";

async function registerDevice(ctx: any, userId: string, branchId: string, suffix: string) {
  const deviceId = `purchase-upd-${suffix}-${randomUUID().slice(0, 8)}`;
  await DeviceService.registerDevice({
    deviceId,
    deviceName: "Purchase Update Integration Device",
    tenantId: ctx.tenantId,
    branchId,
    userId,
    appVersion: "ci",
    schemaVersion: 1
  });
  return deviceId;
}

async function pushPurchaseMutation(
  ctx: any,
  options: {
    token: string;
    branchId: string;
    deviceId: string;
    operation: "CREATE" | "UPDATE";
    invoiceId: string;
    idempotencyKey?: string;
    payload: Record<string, any>;
  }
) {
  const mutationId = randomUUID();
  const response = await request(ctx, "/api/v1/sync/push", {
    method: "POST",
    token: options.token,
    body: {
      deviceId: options.deviceId,
      branchId: options.branchId,
      schemaVersion: 1,
      mutations: [
        {
          id: mutationId,
          entity: "PURCHASE",
          entityId: options.invoiceId,
          operation: options.operation,
          payload: options.payload,
          idempotencyKey: options.idempotencyKey || randomUUID(),
          timestamp: Date.now(),
          version: 1
        }
      ]
    }
  });
  return { mutationId, response, result: response.body?.results?.[0] };
}

definePostgresHttpSuite("Real PostgreSQL HTTP — PURCHASE:UPDATE sync contract (Wave 2C)", (getContext) => {
  it("atomically updates an unconsumed purchase, switches supplier and CREDIT->CASH, and preserves journal audit trail", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await registerDevice(
      { tenantId: ctx.tenantAId },
      ctx.userAId,
      ctx.branchAId,
      "happy"
    );

    const [supplier1, supplier2, product] = await Promise.all([
      prisma.supplier.create({ data: { tenantId: ctx.tenantAId, name: `Sup1 ${ctx.suffix}`, balance: 0 } }),
      prisma.supplier.create({ data: { tenantId: ctx.tenantAId, name: `Sup2 ${ctx.suffix}`, balance: 0 } }),
      prisma.product.create({
        data: {
          tenantId: ctx.tenantAId,
          name: `PurUpd Prod ${ctx.suffix}`,
          sku: `PU-SKU-${randomUUID().slice(0, 8)}`,
          price: 100,
          cost: 50,
          stockQuantity: 0,
          isActive: true
        }
      })
    ]);

    const invoiceId = randomUUID();
    const invoiceNumber = `PUR-UPD-${randomUUID().slice(0, 8)}`;
    const invoiceDate = new Date().toISOString();

    const createRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId,
      operation: "CREATE",
      invoiceId,
      payload: {
        id: invoiceId,
        type: "PURCHASE",
        documentStatus: "POSTED",
        invoiceNumber,
        date: invoiceDate,
        supplierId: supplier1.id,
        paymentStatus: "UNPAID",
        paidAmount: 0,
        totalAmount: 500,
        items: [{ productId: product.id, qty: 10, unitPrice: 50, cost: 50, batchNumber: "B-ORIG" }]
      }
    });
    expect(createRes.response.status, JSON.stringify(createRes.response.body)).toBe(200);
    expect(createRes.result?.status).toBe("SUCCESS");

    const createdInvoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    expect(createdInvoice).toBeTruthy();

    const updateKey = `PU-KEY-${randomUUID()}`;
    const updatePayload = {
      id: invoiceId,
      expectedUpdatedAt: createdInvoice!.updatedAt.toISOString(),
      type: "PURCHASE",
      documentStatus: "POSTED",
      date: invoiceDate,
      supplierId: supplier2.id,
      paymentMethod: "CASH",
      totalAmount: 720,
      items: [{ productId: product.id, qty: 12, unitPrice: 60, cost: 60, batchNumber: "B-NEW" }]
    };

    const updateRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId,
      operation: "UPDATE",
      invoiceId,
      idempotencyKey: updateKey,
      payload: updatePayload
    });
    expect(updateRes.response.status, JSON.stringify(updateRes.response.body)).toBe(200);
    expect(updateRes.result?.status, JSON.stringify(updateRes.result)).toBe("SUCCESS");

    // Verify stock, supplier balances, and immutable journals
    const [updatedProd, branchInv, sup1After, sup2After, journals, layers] = await Promise.all([
      prisma.product.findUnique({ where: { id: product.id } }),
      prisma.branchInventory.findUnique({
        where: { branchId_productId: { branchId: ctx.branchAId, productId: product.id } }
      }),
      prisma.supplier.findUnique({ where: { id: supplier1.id } }),
      prisma.supplier.findUnique({ where: { id: supplier2.id } }),
      prisma.journalEntry.findMany({ where: { tenantId: ctx.tenantAId, sourceId: invoiceId } }),
      prisma.inventoryLayer.findMany({ where: { tenantId: ctx.tenantAId, sourceReferenceId: invoiceId } })
    ]);

    expect(updatedProd?.stockQuantity).toBe(12);
    expect(branchInv?.stockQuantity).toBe(12);
    expect(Number(sup1After?.balance)).toBe(0);
    expect(Number(sup2After?.balance)).toBe(0); // CASH update does not increase supplier AP
    expect(journals.filter((j) => j.status === "REVERSED")).toHaveLength(1);
    expect(journals.filter((j) => j.sourceType === "INVOICE_REVERSAL" && j.status === "POSTED")).toHaveLength(1);
    expect(journals.filter((j) => j.sourceType === "INVOICE" && j.status === "POSTED")).toHaveLength(1);
    expect(layers.filter((l) => l.sourceReferenceType === "INVOICE_EDIT_REVERSED" && l.quantityRemaining === 0)).toHaveLength(1);
    expect(layers.filter((l) => l.sourceReferenceType === "INVOICE" && l.quantityRemaining === 12)).toHaveLength(1);

    // Replay with identical idempotency key -> DUPLICATE
    const replayRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId,
      operation: "UPDATE",
      invoiceId,
      idempotencyKey: updateKey,
      payload: updatePayload
    });
    expect(replayRes.result?.status).toBe("DUPLICATE");

    // Reuse same key with altered payload -> IDEMPOTENCY_PAYLOAD_MISMATCH
    const mismatchRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId,
      operation: "UPDATE",
      invoiceId,
      idempotencyKey: updateKey,
      payload: { ...updatePayload, totalAmount: 800 }
    });
    expect(mismatchRes.result?.status).toBe("REJECTED");
    expect(mismatchRes.result?.errorCode).toBe("IDEMPOTENCY_PAYLOAD_MISMATCH");

    // Stale expectedUpdatedAt -> CONFLICT
    const conflictRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId,
      operation: "UPDATE",
      invoiceId,
      payload: {
        ...updatePayload,
        expectedUpdatedAt: createdInvoice!.updatedAt.toISOString() // stale!
      }
    });
    expect(conflictRes.result?.status).toBe("CONFLICT");
    expect(conflictRes.result?.errorCode).toBe("PURCHASE_VERSION_CONFLICT");
  });

  it("rejects PURCHASE:UPDATE when any original FIFO layer has been consumed or cross-tenant attempted", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const [deviceA, deviceB] = await Promise.all([
      registerDevice({ tenantId: ctx.tenantAId }, ctx.userAId, ctx.branchAId, "fifo-a"),
      registerDevice({ tenantId: ctx.tenantBId }, ctx.userBId, ctx.branchBId, "fifo-b")
    ]);

    const [supplier, product] = await Promise.all([
      prisma.supplier.create({ data: { tenantId: ctx.tenantAId, name: `SupFifo ${ctx.suffix}`, balance: 0 } }),
      prisma.product.create({
        data: {
          tenantId: ctx.tenantAId,
          name: `PurFifo Prod ${ctx.suffix}`,
          sku: `PF-SKU-${randomUUID().slice(0, 8)}`,
          price: 100,
          cost: 40,
          stockQuantity: 0,
          isActive: true
        }
      })
    ]);

    const invoiceId = randomUUID();
    const invoiceDate = new Date().toISOString();
    const createRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId: deviceA,
      operation: "CREATE",
      invoiceId,
      payload: {
        id: invoiceId,
        type: "PURCHASE",
        documentStatus: "POSTED",
        invoiceNumber: `PUR-FIFO-${randomUUID().slice(0, 8)}`,
        date: invoiceDate,
        supplierId: supplier.id,
        paymentStatus: "UNPAID",
        paidAmount: 0,
        totalAmount: 400,
        items: [{ productId: product.id, qty: 10, unitPrice: 40, cost: 40, batchNumber: "B-FIFO" }]
      }
    });
    expect(createRes.result?.status).toBe("SUCCESS");

    // Cross-tenant attempt must fail cleanly
    const crossTenantRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenB,
      branchId: ctx.branchBId,
      deviceId: deviceB,
      operation: "UPDATE",
      invoiceId,
      payload: {
        id: invoiceId,
        type: "PURCHASE",
        documentStatus: "POSTED",
        date: invoiceDate,
        supplierId: supplier.id,
        paymentMethod: "CREDIT",
        totalAmount: 400,
        items: [{ productId: product.id, qty: 10, unitPrice: 40, cost: 40, batchNumber: "B-FIFO" }]
      }
    });
    expect(crossTenantRes.result?.status).toBe("REJECTED");
    expect(crossTenantRes.result?.errorCode).toBe("PURCHASE_NOT_FOUND");

    // Deplete 2 units from the purchase layer -> subsequent PURCHASE:UPDATE must fail closed
    await prisma.$transaction((tx: any) =>
      FifoService.depleteStock(
        tx,
        product.id,
        2,
        randomUUID(),
        "INVOICE",
        "Consume layer before purchase edit",
        ctx.tenantAId,
        randomUUID(),
        ctx.branchAId
      )
    );

    const consumedUpdateRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId: deviceA,
      operation: "UPDATE",
      invoiceId,
      payload: {
        id: invoiceId,
        type: "PURCHASE",
        documentStatus: "POSTED",
        date: invoiceDate,
        supplierId: supplier.id,
        paymentMethod: "CREDIT",
        totalAmount: 480,
        items: [{ productId: product.id, qty: 12, unitPrice: 40, cost: 40, batchNumber: "B-FIFO" }]
      }
    });
    expect(consumedUpdateRes.result?.status).toBe("REJECTED");
    expect(consumedUpdateRes.result?.errorCode).toBe("PURCHASE_EDIT_FIFO_CONSUMED");

    const prodAfter = await prisma.product.findUnique({ where: { id: product.id } });
    expect(prodAfter?.stockQuantity).toBe(8);
  });

  it("rejects PURCHASE:UPDATE when a real BranchTransferItem exists or when otherFees > 0", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await registerDevice(
      { tenantId: ctx.tenantAId },
      ctx.userAId,
      ctx.branchAId,
      "transfer"
    );

    const [supplier, product, targetBranch] = await Promise.all([
      prisma.supplier.create({ data: { tenantId: ctx.tenantAId, name: `SupTr ${ctx.suffix}`, balance: 0 } }),
      prisma.product.create({
        data: {
          tenantId: ctx.tenantAId,
          name: `PurTr Prod ${ctx.suffix}`,
          sku: `PT-SKU-${randomUUID().slice(0, 8)}`,
          price: 100,
          cost: 40,
          stockQuantity: 0,
          isActive: true
        }
      }),
      prisma.branch.create({
        data: {
          tenantId: ctx.tenantAId,
          name: `Target Branch ${ctx.suffix}`,
          code: `TB-${randomUUID().slice(0, 6)}`
        }
      })
    ]);

    const invoiceId = randomUUID();
    const invoiceDate = new Date().toISOString();
    const createRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId,
      operation: "CREATE",
      invoiceId,
      payload: {
        id: invoiceId,
        type: "PURCHASE",
        documentStatus: "POSTED",
        invoiceNumber: `PUR-TR-${randomUUID().slice(0, 8)}`,
        date: invoiceDate,
        supplierId: supplier.id,
        paymentStatus: "UNPAID",
        paidAmount: 0,
        totalAmount: 400,
        items: [{ productId: product.id, qty: 10, unitPrice: 40, cost: 40, batchNumber: "B-TR-1" }]
      }
    });
    expect(createRes.result?.status).toBe("SUCCESS");

    // 1. Reject otherFees > 0 (fail-closed without schema column)
    const feesRes = await pushPurchaseMutation(ctx, {
      token: ctx.tokenA,
      branchId: ctx.branchAId,
      deviceId,
      operation: "UPDATE",
      invoiceId,
      payload: {
        id: invoiceId,
        type: "PURCHASE",
        documentStatus: "POSTED",
        date: invoiceDate,
        supplierId: supplier.id,
        paymentMethod: "CREDIT",
        otherFees: 25,
        totalAmount: 425,
        items: [{ productId: product.id, qty: 10, unitPrice: 40, cost: 40, batchNumber: "B-TR-1" }]
      }
    });
    expect(feesRes.result?.status).toBe("REJECTED");
    expect(feesRes.result?.errorCode).toBe("PURCHASE_UPDATE_OTHER_FEES_NOT_SUPPORTED");

    // 2. Create real BranchTransfer + BranchTransferItem for the purchased batch -> must fail closed
    const transfer = await prisma.branchTransfer.create({
      data: {
        tenantId: ctx.tenantAId,
        transferNumber: `TR-${randomUUID().slice(0, 8)}`,
        sourceBranchId: ctx.branchAId,
        targetBranchId: targetBranch.id,
        status: "IN_TRANSIT",
        items: {
          create: [
            {
              tenantId: ctx.tenantAId,
              productId: product.id,
              qty: 3,
              batchNumber: "B-TR-1"
            }
          ]
        }
      }
    });

    try {
      const transferUpdateRes = await pushPurchaseMutation(ctx, {
        token: ctx.tokenA,
        branchId: ctx.branchAId,
        deviceId,
        operation: "UPDATE",
        invoiceId,
        payload: {
          id: invoiceId,
          type: "PURCHASE",
          documentStatus: "POSTED",
          date: invoiceDate,
          supplierId: supplier.id,
          paymentMethod: "CREDIT",
          totalAmount: 480,
          items: [{ productId: product.id, qty: 12, unitPrice: 40, cost: 40, batchNumber: "B-TR-1" }]
        }
      });
      expect(transferUpdateRes.result?.status).toBe("REJECTED");
      expect(transferUpdateRes.result?.errorCode).toBe("PURCHASE_EDIT_DEPENDENCY_CONFLICT");
    } finally {
      await prisma.branchTransferItem.deleteMany({ where: { transferId: transfer.id } });
      await prisma.branchTransfer.delete({ where: { id: transfer.id } });
      await prisma.branch.delete({ where: { id: targetBranch.id } });
    }
  });
}, { includeSyncRoutes: true });
