import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { definePostgresHttpSuite } from "./helpers/postgres-http.integration.helpers.js";
import { FifoService } from "../modules/inventory/services/fifo.service.js";

function assertTestDatabase(): void {
  const raw = process.env.DATABASE_URL ?? "";
  const url = new URL(raw);
  const database = url.pathname.replace(/^\//, "");
  if (process.env.NODE_ENV !== "test" || !/(^|_)(test|ci)(_|$)/i.test(database)) {
    throw new Error("FIFO provenance tests require an explicitly named PostgreSQL test/CI database.");
  }
}

definePostgresHttpSuite("Phase 4A — PostgreSQL FIFO layer cost provenance", (getContext) => {
  it("keeps repeated receipts as separate cost layers and records exact FEFO/FIFO consumption", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO ${suffix}`,
        sku: `P4-FIFO-${suffix}`,
        barcode: `P4-FIFO-${suffix}`,
        price: 30,
        cost: 10,
        stockQuantity: 0,
      },
    });

    try {
      const expiry = new Date("2099-12-31T00:00:00.000Z");
      await prisma.$transaction(async (tx) => {
        await FifoService.addStock(
          tx, product.id, `BATCH-P4-${suffix}`, 10, 10, expiry,
          `PUR-P4-A-${suffix}`, "INVOICE", "Phase 4 FIFO receipt A",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-A-${suffix}`,
        );
        await FifoService.addStock(
          tx, product.id, `BATCH-P4-${suffix}`, 5, 20, expiry,
          `PUR-P4-B-${suffix}`, "INVOICE", "Phase 4 FIFO receipt B",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-B-${suffix}`,
        );
      });

      const batchBefore = await prisma.inventoryBatch.findFirst({
        where: { tenantId: ctx.tenantAId, productId: product.id },
      });
      const layersBefore = await prisma.inventoryLayer.findMany({
        where: { tenantId: ctx.tenantAId, productId: product.id },
      });
      expect(batchBefore).toBeDefined();
      expect(batchBefore?.initialQty).toBe(15);
      expect(batchBefore?.stockQuantity).toBe(15);
      expect(Number(batchBefore?.cost)).toBeCloseTo(13.3333, 4);
      expect(layersBefore).toHaveLength(2);
      expect(layersBefore.map((layer) => Number(layer.unitCost)).sort((a, b) => a - b)).toEqual([10, 20]);
      expect(layersBefore.every((layer) => layer.quantityInitial === 10 || layer.quantityInitial === 5)).toBe(true);

      // Calculate the expected result using the same documented order: FEFO,
      // then receipt creation time, then stable layer ID for exact ties.
      const orderedLayers = [...layersBefore].sort((a, b) => {
        const expiryA = a.expiryDate?.getTime() ?? Number.POSITIVE_INFINITY;
        const expiryB = b.expiryDate?.getTime() ?? Number.POSITIVE_INFINITY;
        if (expiryA !== expiryB) return expiryA - expiryB;
        const created = a.createdAt.getTime() - b.createdAt.getTime();
        return created || a.id.localeCompare(b.id);
      });
      let needed = 12;
      let expectedCost = 0;
      for (const layer of orderedLayers) {
        const take = Math.min(layer.quantityRemaining, needed);
        expectedCost += take * Number(layer.unitCost);
        needed -= take;
        if (needed === 0) break;
      }
      expect(needed).toBe(0);

      let depletion: Awaited<ReturnType<typeof FifoService.depleteStock>> | undefined;
      await prisma.$transaction(async (tx) => {
        depletion = await FifoService.depleteStock(
          tx,
          product.id,
          12,
          `SALE-P4-${suffix}`,
          "INVOICE",
          "Phase 4 FIFO sale",
          ctx.tenantAId,
          `SALE-LINE-P4-${suffix}`,
          ctx.branchAId,
        );
      });

      expect(depletion?.totalCost).toBeCloseTo(expectedCost, 4);
      expect(depletion?.allocations.reduce((sum, allocation) => sum + allocation.qtyAllocated, 0)).toBe(12);

      const [layersAfter, consumptions, batchAfter, productAfter, movements, branchInventoryAfter] = await Promise.all([
        prisma.inventoryLayer.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.fifoConsumption.findMany({ where: { tenantId: ctx.tenantAId, referenceId: `SALE-P4-${suffix}` } }),
        prisma.inventoryBatch.findFirst({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.product.findFirst({ where: { id: product.id, tenantId: ctx.tenantAId } }),
        prisma.inventoryMovement.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId: ctx.branchAId, productId: product.id } } }),
      ]);
      const remainingLayerQty = layersAfter.reduce((sum, layer) => sum + layer.quantityRemaining, 0);
      const consumedQty = consumptions.reduce((sum, row) => sum + row.quantity, 0);
      const consumedCost = consumptions.reduce((sum, row) => sum + Number(row.totalCost), 0);
      const remainingValue = layersAfter.reduce(
        (sum, layer) => sum + layer.quantityRemaining * Number(layer.unitCost),
        0,
      );

      expect(consumedQty).toBe(12);
      expect(consumedCost).toBeCloseTo(expectedCost, 4);
      expect(remainingLayerQty).toBe(3);
      expect(batchAfter?.stockQuantity).toBe(remainingLayerQty);
      expect(batchAfter?.initialQty).toBe(15);
      expect(Number(batchAfter?.cost)).toBeCloseTo(remainingValue / remainingLayerQty, 4);
      expect(productAfter?.stockQuantity).toBe(3);
      expect(branchInventoryAfter?.stockQuantity).toBe(3);
      expect(movements.reduce((sum, movement) => sum + movement.qty, 0)).toBe(3);
      expect(consumptions.every((row) => row.tenantId === ctx.tenantAId)).toBe(true);
      expect(new Set(consumptions.map((row) => row.idempotencyKey)).size).toBe(consumptions.length);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
    }
  });

  it("never consumes another branch's FIFO layer when branch A stock is insufficient", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO BRANCH ${suffix}`,
        sku: `P4-FIFO-BRANCH-${suffix}`,
        barcode: `P4-FIFO-BRANCH-${suffix}`,
        price: 30,
        cost: 10,
        stockQuantity: 0,
      },
    });
    const branchB = await prisma.branch.create({
      data: {
        tenantId: ctx.tenantAId,
        code: `P4-BRANCH-B-${suffix}`,
        name: `P4 FIFO Branch B ${suffix}`,
      },
    });

    try {
      const expiry = new Date("2099-12-31T00:00:00.000Z");
      await prisma.$transaction(async (tx) => {
        await FifoService.addStock(
          tx, product.id, `BATCH-A-${suffix}`, 2, 10, expiry,
          `PUR-A-${suffix}`, "INVOICE", "Branch A receipt",
          ctx.tenantAId, ctx.branchAId, `LINE-A-${suffix}`,
        );
        await FifoService.addStock(
          tx, product.id, `BATCH-B-${suffix}`, 5, 20, expiry,
          `PUR-B-${suffix}`, "INVOICE", "Branch B receipt",
          ctx.tenantAId, branchB.id, `LINE-B-${suffix}`,
        );
      });

      await expect(prisma.$transaction(async (tx) => FifoService.depleteStock(
        tx,
        product.id,
        4,
        `SALE-A-${suffix}`,
        "INVOICE",
        "Branch A sale must not borrow Branch B stock",
        ctx.tenantAId,
        `SALE-LINE-A-${suffix}`,
        ctx.branchAId,
      ))).rejects.toThrow(/INSUFFICIENT_BRANCH_STOCK|INSUFFICIENT_FIFO_STOCK/);

      const [layers, consumptions, branchAProjection, branchBProjection, productAfter] = await Promise.all([
        prisma.inventoryLayer.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.fifoConsumption.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId: ctx.branchAId, productId: product.id } } }),
        prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId: branchB.id, productId: product.id } } }),
        prisma.product.findFirst({ where: { id: product.id, tenantId: ctx.tenantAId } }),
      ]);
      expect(layers.find((layer) => layer.branchId === ctx.branchAId)?.quantityRemaining).toBe(2);
      expect(layers.find((layer) => layer.branchId === branchB.id)?.quantityRemaining).toBe(5);
      expect(consumptions).toHaveLength(0);
      expect(branchAProjection?.stockQuantity).toBe(2);
      expect(branchBProjection?.stockQuantity).toBe(5);
      expect(productAfter?.stockQuantity).toBe(7);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
      await prisma.branch.deleteMany({ where: { id: branchB.id, tenantId: ctx.tenantAId } });
    }
  });

  it("allocates a sale only from Branch A layers while leaving Branch B layers untouched", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO BRANCH ALLOC ${suffix}`,
        sku: `P4-FIFO-BRANCH-ALLOC-${suffix}`,
        barcode: `P4-FIFO-BRANCH-ALLOC-${suffix}`,
        price: 30,
        cost: 10,
        stockQuantity: 0,
      },
    });
    const branchB = await prisma.branch.create({
      data: {
        tenantId: ctx.tenantAId,
        code: `P4-BRANCH-ALLOC-B-${suffix}`,
        name: `P4 FIFO Branch Alloc B ${suffix}`,
      },
    });

    try {
      const expiry = new Date("2099-12-31T00:00:00.000Z");
      await prisma.$transaction(async (tx) => {
        await FifoService.addStock(
          tx, product.id, `ALLOC-A-${suffix}`, 2, 10, expiry,
          `ALLOC-PUR-A-${suffix}`, "INVOICE", "Branch A allocation fixture",
          ctx.tenantAId, ctx.branchAId, `ALLOC-LINE-A-${suffix}`,
        );
        await FifoService.addStock(
          tx, product.id, `ALLOC-B-${suffix}`, 5, 20, expiry,
          `ALLOC-PUR-B-${suffix}`, "INVOICE", "Branch B allocation fixture",
          ctx.tenantAId, branchB.id, `ALLOC-LINE-B-${suffix}`,
        );
      });

      const result = await prisma.$transaction((tx) => FifoService.depleteStock(
        tx, product.id, 1, `ALLOC-SALE-A-${suffix}`, "INVOICE",
        "Branch A sale", ctx.tenantAId, `ALLOC-SALE-LINE-A-${suffix}`, ctx.branchAId,
      ));

      const [layers, consumption, branchAProjection, branchBProjection] = await Promise.all([
        prisma.inventoryLayer.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.fifoConsumption.findFirst({ where: { tenantId: ctx.tenantAId, referenceId: `ALLOC-SALE-A-${suffix}` } }),
        prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId: ctx.branchAId, productId: product.id } } }),
        prisma.branchInventory.findUnique({ where: { branchId_productId: { branchId: branchB.id, productId: product.id } } }),
      ]);
      const layerA = layers.find((layer) => layer.branchId === ctx.branchAId);
      const layerB = layers.find((layer) => layer.branchId === branchB.id);
      expect(result.allocations).toHaveLength(1);
      expect(result.allocations[0]?.layerId).toBe(layerA?.id);
      expect(consumption?.branchId).toBe(ctx.branchAId);
      expect(layerA?.quantityRemaining).toBe(1);
      expect(layerB?.quantityRemaining).toBe(5);
      expect(branchAProjection?.stockQuantity).toBe(1);
      expect(branchBProjection?.stockQuantity).toBe(5);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
      await prisma.branch.deleteMany({ where: { id: branchB.id, tenantId: ctx.tenantAId } });
    }
  });

  it("refuses to consume legacy FIFO layers whose branchId is null", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO LEGACY ${suffix}`,
        sku: `P4-FIFO-LEGACY-${suffix}`,
        barcode: `P4-FIFO-LEGACY-${suffix}`,
        price: 30,
        cost: 10,
        stockQuantity: 3,
      },
    });
    const batch = await prisma.inventoryBatch.create({
      data: {
        tenantId: ctx.tenantAId,
        productId: product.id,
        batchNumber: `LEGACY-BATCH-${suffix}`,
        initialQty: 3,
        stockQuantity: 3,
        cost: 10,
        expiryDate: new Date("2099-12-31T00:00:00.000Z"),
      },
    });

    try {
      await prisma.branchInventory.create({
        data: { tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: product.id, stockQuantity: 0 },
      });
      const legacyLayer = await prisma.inventoryLayer.create({
        data: {
          tenantId: ctx.tenantAId,
          productId: product.id,
          batchId: batch.id,
          batchNumber: batch.batchNumber,
          sourceReferenceId: `LEGACY-${suffix}`,
          sourceReferenceType: "LEGACY_IMPORT",
          sourceKey: `legacy-fifo:${suffix}`,
          quantityInitial: 3,
          quantityRemaining: 3,
          unitCost: 10,
          expiryDate: batch.expiryDate,
          branchId: null,
          isLegacyBaseline: true,
        },
      });

      await expect(prisma.$transaction(async (tx) => FifoService.depleteStock(
        tx,
        product.id,
        1,
        `SALE-LEGACY-${suffix}`,
        "INVOICE",
        "Legacy unassigned stock must be reconciled",
        ctx.tenantAId,
        `SALE-LINE-LEGACY-${suffix}`,
        ctx.branchAId,
      ))).rejects.toThrow(/FIFO_UNASSIGNED_STOCK_REQUIRES_RECONCILIATION/);

      const [layerAfter, consumptionCount, movementCount] = await Promise.all([
        prisma.inventoryLayer.findUnique({ where: { id: legacyLayer.id } }),
        prisma.fifoConsumption.count({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.inventoryMovement.count({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
      ]);
      expect(layerAfter?.quantityRemaining).toBe(3);
      expect(consumptionCount).toBe(0);
      expect(movementCount).toBe(0);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
    }
  });

  it("prioritizes the earliest expiry before receipt age when both layers are eligible", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO FEFO ${suffix}`,
        sku: `P4-FIFO-FEFO-${suffix}`,
        barcode: `P4-FIFO-FEFO-${suffix}`,
        price: 30,
        cost: 10,
        stockQuantity: 0,
      },
    });

    try {
      // The later-expiring receipt is deliberately inserted first.
      await prisma.$transaction(async (tx) => {
        await FifoService.addStock(
          tx, product.id, `BATCH-LATE-${suffix}`, 1, 50, new Date("2099-12-31T00:00:00.000Z"),
          `PUR-LATE-${suffix}`, "INVOICE", "Older receipt with later expiry",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-LATE-${suffix}`,
        );
        await FifoService.addStock(
          tx, product.id, `BATCH-EARLY-${suffix}`, 1, 10, new Date("2028-12-31T00:00:00.000Z"),
          `PUR-EARLY-${suffix}`, "INVOICE", "Newer receipt with earlier expiry",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-EARLY-${suffix}`,
        );
      });

      const earliestExpiryLayer = await prisma.inventoryLayer.findFirst({
        where: { tenantId: ctx.tenantAId, productId: product.id, batchNumber: `BATCH-EARLY-${suffix}` },
      });
      expect(earliestExpiryLayer).toBeDefined();

      const result = await prisma.$transaction((tx) =>
        FifoService.depleteStock(
          tx, product.id, 1, `SALE-FEFO-${suffix}`, "INVOICE",
          "FEFO priority verification", ctx.tenantAId,
          `SALE-LINE-FEFO-${suffix}`, ctx.branchAId,
        ),
      );

      const consumption = await prisma.fifoConsumption.findFirst({
        where: { tenantId: ctx.tenantAId, referenceId: `SALE-FEFO-${suffix}` },
      });
      expect(consumption?.layerId).toBe(earliestExpiryLayer?.id);
      expect(result.totalCost).toBe(10);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
    }
  });

  it("rejects a repeated consumption identity without decrementing stock twice", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO idempotency ${suffix}`,
        sku: `P4-FIFO-IDEM-${suffix}`,
        barcode: `P4-FIFO-IDEM-${suffix}`,
        price: 20,
        cost: 7,
        stockQuantity: 0,
      },
    });

    try {
      await prisma.$transaction((tx) =>
        FifoService.addStock(
          tx, product.id, `BATCH-IDEM-${suffix}`, 2, 7, null,
          `PUR-IDEM-${suffix}`, "INVOICE", "Idempotency fixture",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-IDEM-${suffix}`,
        ),
      );

      const referenceId = `SALE-IDEM-${suffix}`;
      const referenceLineId = `SALE-LINE-IDEM-${suffix}`;
      await prisma.$transaction((tx) =>
        FifoService.depleteStock(
          tx, product.id, 1, referenceId, "INVOICE", "First posting",
          ctx.tenantAId, referenceLineId, ctx.branchAId,
        ),
      );

      await expect(prisma.$transaction((tx) =>
        FifoService.depleteStock(
          tx, product.id, 1, referenceId, "INVOICE", "Duplicate posting attempt",
          ctx.tenantAId, referenceLineId, ctx.branchAId,
        ),
      )).rejects.toThrow(/Unique constraint failed/);

      const [layer, consumptions, batch, currentProduct, movements] = await Promise.all([
        prisma.inventoryLayer.findFirst({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.fifoConsumption.findMany({ where: { tenantId: ctx.tenantAId, referenceId } }),
        prisma.inventoryBatch.findFirst({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.product.findFirst({ where: { id: product.id, tenantId: ctx.tenantAId } }),
        prisma.inventoryMovement.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
      ]);
      expect(layer?.quantityRemaining).toBe(1);
      expect(consumptions).toHaveLength(1);
      expect(batch?.stockQuantity).toBe(1);
      expect(currentProduct?.stockQuantity).toBe(1);
      expect(movements.reduce((sum, movement) => sum + movement.qty, 0)).toBe(1);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
    }
  });

  it("rolls back every layer, batch, movement and consumption write when stock is insufficient", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO rollback ${suffix}`,
        sku: `P4-FIFO-RB-${suffix}`,
        barcode: `P4-FIFO-RB-${suffix}`,
        price: 20,
        cost: 8,
        stockQuantity: 0,
      },
    });

    try {
      await prisma.$transaction(async (tx) => {
        await FifoService.addStock(
          tx, product.id, `BATCH-RB-VALID-${suffix}`, 2, 8, null,
          `PUR-RB-VALID-${suffix}`, "INVOICE", "Valid rollback fixture",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-RB-VALID-${suffix}`,
        );
        await FifoService.addStock(
          tx, product.id, `BATCH-RB-EXPIRED-${suffix}`, 1, 9, new Date("2000-01-01T00:00:00.000Z"),
          `PUR-RB-EXPIRED-${suffix}`, "INVOICE", "Expired rollback fixture",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-RB-EXPIRED-${suffix}`,
        );
      });

      // Three units exist in total, including the expired unit. Requesting
      // four keeps this rollback case genuinely insufficient under Option 2.
      await expect(prisma.$transaction(async (tx) => {
        await FifoService.depleteStock(
          tx,
          product.id,
          4,
          `SALE-RB-${suffix}`,
          "INVOICE",
          "Expected insufficient total FIFO stock",
          ctx.tenantAId,
          `SALE-LINE-RB-${suffix}`,
          ctx.branchAId,
        );
      })).rejects.toThrow(/INSUFFICIENT_BRANCH_STOCK|INSUFFICIENT_FIFO_STOCK/);

      const [layers, consumptions, batches, currentProduct, movements] = await Promise.all([
        prisma.inventoryLayer.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.fifoConsumption.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.inventoryBatch.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.product.findFirst({ where: { id: product.id, tenantId: ctx.tenantAId } }),
        prisma.inventoryMovement.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
      ]);
      expect(layers).toHaveLength(2);
      expect(layers.reduce((sum, layer) => sum + layer.quantityRemaining, 0)).toBe(3);
      expect(consumptions).toHaveLength(0);
      expect(batches.reduce((sum, batch) => sum + batch.stockQuantity, 0)).toBe(3);
      expect(currentProduct?.stockQuantity).toBe(3);
      expect(movements.reduce((sum, movement) => sum + movement.qty, 0)).toBe(3);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
    }
  });

  it("consumes expired layers when product stock projection reports enough units", async () => {
    assertTestDatabase();
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const product = await prisma.product.create({
      data: {
        tenantId: ctx.tenantAId,
        name: `P4 FIFO expired ${suffix}`,
        sku: `P4-FIFO-EX-${suffix}`,
        barcode: `P4-FIFO-EX-${suffix}`,
        price: 20,
        cost: 8,
        stockQuantity: 0,
      },
    });

    try {
      await prisma.$transaction(async (tx) => {
        await FifoService.addStock(
          tx, product.id, `BATCH-EX-${suffix}`, 4, 8, new Date("2000-01-01T00:00:00.000Z"),
          `PUR-EX-${suffix}`, "INVOICE", "Expired stock fixture",
          ctx.tenantAId, ctx.branchAId, `PUR-LINE-EX-${suffix}`,
        );
      });

      const result = await prisma.$transaction(async (tx) => FifoService.depleteStock(
        tx, product.id, 1, `SALE-EX-${suffix}`, "INVOICE",
        "Option 2 permits consuming expired stock in FEFO order", ctx.tenantAId,
        `SALE-LINE-EX-${suffix}`, ctx.branchAId, true
      ));

      const [layer, consumption, batch, currentProduct, movements] = await Promise.all([
        prisma.inventoryLayer.findFirst({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.fifoConsumption.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.inventoryBatch.findFirst({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
        prisma.product.findFirst({ where: { id: product.id, tenantId: ctx.tenantAId } }),
        prisma.inventoryMovement.findMany({ where: { tenantId: ctx.tenantAId, productId: product.id } }),
      ]);
      expect(result.allocations).toMatchObject([{
        batchNumber: `BATCH-EX-${suffix}`,
        qtyAllocated: 1
      }]);
      expect(layer?.quantityRemaining).toBe(3);
      expect(consumption).toHaveLength(1);
      expect(consumption[0]).toMatchObject({ quantity: 1, referenceType: "INVOICE" });
      expect(batch?.stockQuantity).toBe(3);
      expect(currentProduct?.stockQuantity).toBe(3);
      expect(movements.reduce((sum, movement) => sum + movement.qty, 0)).toBe(-1);
    } finally {
      await prisma.fifoConsumption.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryMovement.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryLayer.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.branchInventory.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.inventoryBatch.deleteMany({ where: { tenantId: ctx.tenantAId, productId: product.id } });
      await prisma.product.deleteMany({ where: { id: product.id, tenantId: ctx.tenantAId } });
    }
  });
});
