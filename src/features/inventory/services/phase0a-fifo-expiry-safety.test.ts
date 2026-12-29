import { afterEach, describe, expect, it, vi } from "vitest";
import { FIFOEngine } from "./fifoEngine";
import { UnifiedInventoryMutationEngine } from "./UnifiedInventoryMutationEngine";
import { FifoService } from "../../../../server/modules/inventory/services/fifo.service";
import { readScopedProductInventoryLayers } from "./ProductTraceabilityService";

const TENANT = "TENANT-PHASE-0A";
const BRANCH = "BRANCH-PHASE-0A";
const WAREHOUSE = "WH-PHASE-0A";
const PRODUCT = "PRODUCT-PHASE-0A";

function makeBatchTable(initial: any[] = []) {
  const rows = initial.map((row) => ({ ...row }));
  const table: any = {
    rows,
    get: vi.fn(async (id: string) => rows.find((row) => row.id === id)),
    update: vi.fn(async (id: string, patch: any) => {
      const row = rows.find((item) => item.id === id);
      if (!row) return 0;
      Object.assign(row, patch);
      return 1;
    }),
    put: vi.fn(async (row: any) => {
      const existing = rows.findIndex((item) => item.id === row.id);
      if (existing >= 0) rows[existing] = row;
      else rows.push(row);
      return row.id;
    }),
    filter: vi.fn((predicate: (row: any) => boolean) => {
      const selected = rows.filter(predicate);
      return {
        first: async () => selected[0],
        count: async () => selected.length,
        toArray: async () => selected,
      };
    }),
    where: vi.fn((field: string) => ({
      equals: (value: unknown) => ({
        filter: (predicate: (row: any) => boolean) => {
          const selected = rows.filter((row) => row[field] === value && predicate(row));
          return {
            sortBy: async (key: string) =>
              [...selected].sort((a, b) => String(a[key] ?? "").localeCompare(String(b[key] ?? ""))),
            count: async () => selected.length,
            first: async () => selected[0],
            toArray: async () => selected,
          };
        },
      }),
    })),
  };
  return table;
}

function makeFifoTable(initial: any[] = []) {
  const rows = initial.map((row) => ({ ...row }));
  return {
    rows,
    filter: vi.fn((predicate: (row: any) => boolean) => ({
      toArray: async () => rows.filter(predicate),
    })),
    update: vi.fn(async (id: string, patch: any) => {
      const row = rows.find((item) => item.id === id);
      if (!row) return 0;
      Object.assign(row, patch);
      return 1;
    }),
    bulkAdd: vi.fn(async (items: any[]) => { rows.push(...items); }),
  };
}

describe("Phase 0B — FIFO & Expiry safety regression", () => {
  afterEach(() => vi.restoreAllMocks());

  it("T-01: allows an explicitly selected expired batch and deducts its available quantity", async () => {
    const batches = makeBatchTable([{
      id: "BATCH-EXPIRED",
      productId: PRODUCT,
      batchNumber: "EXPIRED-01",
      quantity: 8,
      expiryDate: "2000-01-01",
      tenantId: TENANT,
      warehouseId: WAREHOUSE,
    }]);
    const tx = { table: vi.fn(() => batches) };
    const engine = UnifiedInventoryMutationEngine.getInstance();

    await expect((engine as any).mutateMedicineBatch({
      productId: PRODUCT,
      warehouseId: WAREHOUSE,
      delta: -1,
      movementType: "SALE",
      batchId: "BATCH-EXPIRED",
      docId: "SALE-T01",
      tenantId: TENANT,
      branchId: BRANCH,
      timestamp: new Date().toISOString(),
    }, tx)).resolves.toBeUndefined();

    expect(batches.rows[0].quantity).toBe(7);
    expect(batches.update).toHaveBeenCalledOnce();
  });

  it("T-02: FEFO deduction consumes the earliest expiry first, including expired batches", async () => {
    const batches = makeBatchTable([
      {
        id: "BATCH-EXPIRED",
        productId: PRODUCT,
        batchNumber: "EXPIRED-02",
        quantity: 4,
        expiryDate: "2000-01-01",
        tenantId: TENANT,
        warehouseId: WAREHOUSE,
      },
      {
        id: "BATCH-VALID",
        productId: PRODUCT,
        batchNumber: "VALID-02",
        quantity: 6,
        expiryDate: "2099-12-31",
        tenantId: TENANT,
        warehouseId: WAREHOUSE,
      },
    ]);
    const tx = { table: vi.fn(() => batches) };
    const engine = UnifiedInventoryMutationEngine.getInstance();

    await (engine as any).mutateMedicineBatch({
      productId: PRODUCT,
      warehouseId: WAREHOUSE,
      delta: -2,
      movementType: "SALE",
      docId: "SALE-T02",
      tenantId: TENANT,
      branchId: BRANCH,
      timestamp: new Date().toISOString(),
    }, tx);

    expect(batches.rows.find((row) => row.id === "BATCH-EXPIRED")?.quantity).toBe(2);
    expect(batches.rows.find((row) => row.id === "BATCH-VALID")?.quantity).toBe(6);
  });

  it("T-03: consumes expired layers first by FEFO, preserves FIFO cost, and keeps NULL expiry last", async () => {
    const layers = makeFifoTable([
      { id: "LAYER-EXPIRED", item_id: PRODUCT, quantity_initial: 7, quantity_remaining: 7, unit_cost: 30, expiry_date: "2000-01-01", created_at: "2025-01-01", tenantId: TENANT },
      { id: "LAYER-VALID", item_id: PRODUCT, quantity_initial: 2, quantity_remaining: 2, unit_cost: 10, expiry_date: "2099-12-31", created_at: "2026-01-01", tenantId: TENANT },
      { id: "LAYER-NULL", item_id: PRODUCT, quantity_initial: 5, quantity_remaining: 5, unit_cost: 20, expiry_date: null, created_at: "2026-01-02", tenantId: TENANT },
    ]);
    const logs = makeFifoTable([]);
    const tx = { table: vi.fn((name: string) => name === "inventory_layers" ? layers : logs) };

    const fifoResult = await FIFOEngine.consumeFIFO("SALE-T03-A", PRODUCT, 8, TENANT, tx);
    expect(fifoResult).toEqual({ totalCost: 220, unitCost: 27.5 });
    expect(layers.rows.find((row) => row.id === "LAYER-EXPIRED")?.quantity_remaining).toBe(0);
    expect(layers.rows.find((row) => row.id === "LAYER-VALID")?.quantity_remaining).toBe(1);
    expect(layers.rows.find((row) => row.id === "LAYER-NULL")?.quantity_remaining).toBe(5);
    expect(logs.rows.map((row) => row.layer_id)).toEqual(["LAYER-EXPIRED", "LAYER-VALID"]);

    // The pharmacy batch projection follows the same FEFO + NULLS LAST policy.
    const medicineBatches = makeBatchTable([
      { id: "MED-EXPIRED", productId: PRODUCT, batchNumber: "MED-EXPIRED", quantity: 7, expiryDate: "2000-01-01", tenantId: TENANT, warehouseId: WAREHOUSE },
      { id: "MED-VALID", productId: PRODUCT, batchNumber: "MED-VALID", quantity: 2, expiryDate: "2099-12-31", tenantId: TENANT, warehouseId: WAREHOUSE },
      { id: "MED-NULL", productId: PRODUCT, batchNumber: "MED-NULL", quantity: 5, expiryDate: null, tenantId: TENANT, warehouseId: WAREHOUSE },
    ]);
    const medicineTx = { table: vi.fn(() => medicineBatches) };
    await (UnifiedInventoryMutationEngine.getInstance() as any).mutateMedicineBatch({
      productId: PRODUCT,
      warehouseId: WAREHOUSE,
      delta: -8,
      movementType: "SALE",
      docId: "SALE-T03-MED",
      tenantId: TENANT,
      branchId: BRANCH,
      timestamp: new Date().toISOString(),
    }, medicineTx);
    expect(medicineBatches.rows.find((row) => row.id === "MED-EXPIRED")?.quantity).toBe(0);
    expect(medicineBatches.rows.find((row) => row.id === "MED-VALID")?.quantity).toBe(1);
    expect(medicineBatches.rows.find((row) => row.id === "MED-NULL")?.quantity).toBe(5);

    const nullOnlyBatches = makeBatchTable([
      { id: "MED-NULL-ONLY", productId: PRODUCT, batchNumber: "MED-NULL-ONLY", quantity: 2, expiryDate: "", tenantId: TENANT, warehouseId: WAREHOUSE },
    ]);
    await (UnifiedInventoryMutationEngine.getInstance() as any).mutateMedicineBatch({
      productId: PRODUCT,
      warehouseId: WAREHOUSE,
      delta: -1,
      movementType: "SALE",
      docId: "SALE-T03-MED-NULL",
      tenantId: TENANT,
      branchId: BRANCH,
      timestamp: new Date().toISOString(),
    }, { table: vi.fn(() => nullOnlyBatches) });
    expect(nullOnlyBatches.rows[0].quantity).toBe(1);

    const nullOnlyLayers = makeFifoTable([
      { id: "LAYER-NULL-ONLY", item_id: PRODUCT, quantity_initial: 2, quantity_remaining: 2, unit_cost: 15, expiry_date: "", created_at: "2026-01-03", tenantId: TENANT },
    ]);
    const nullOnlyLogs = makeFifoTable([]);
    const nullOnlyTx = { table: vi.fn((name: string) => name === "inventory_layers" ? nullOnlyLayers : nullOnlyLogs) };

    await expect(FIFOEngine.consumeFIFO("SALE-T03-B", PRODUCT, 1, TENANT, nullOnlyTx))
      .resolves.toMatchObject({ totalCost: 15, unitCost: 15 });
    expect(nullOnlyLayers.rows[0].quantity_remaining).toBe(1);
  });

  it("stores expiry_date and batch_number on purchase FIFO layers", async () => {
    const rows: any[] = [];
    const layers = { add: vi.fn(async (row: any) => { rows.push(row); }) };
    const tx = { table: vi.fn(() => layers) };

    await FIFOEngine.addPurchaseLayer("PROD-META", 4, 12, "PUR-META", TENANT, tx, "2099-10-01", "BATCH-META");

    expect(layers.add).toHaveBeenCalledWith(expect.objectContaining({
      expiry_date: "2099-10-01",
      batch_number: "BATCH-META",
    }));

    await FIFOEngine.addPurchaseLayer("PROD-META-NULL", 2, 8, "PUR-META-NULL", TENANT, tx, "", "");
    expect(layers.add).toHaveBeenLastCalledWith(expect.objectContaining({
      expiry_date: null,
      batch_number: null,
    }));

    const medicineBatches = makeBatchTable([]);
    await (UnifiedInventoryMutationEngine.getInstance() as any).mutateMedicineBatch({
      productId: "PROD-META-NULL",
      warehouseId: WAREHOUSE,
      delta: 2,
      movementType: "PURCHASE",
      batchNumber: "BATCH-NULL-EXPIRY",
      expiryDate: "",
      unitCost: 8,
      docId: "PUR-META-NULL",
      tenantId: TENANT,
      branchId: BRANCH,
      timestamp: new Date().toISOString(),
    }, { table: vi.fn(() => medicineBatches) });
    expect(medicineBatches.rows[0].expiryDate).toBeNull();
  });

  it("T-04: rejects FIFO consumption when requested quantity exceeds all available layers", async () => {
    const layers = makeFifoTable([
      { id: "LAYER-T04", item_id: PRODUCT, quantity_initial: 2, quantity_remaining: 2, unit_cost: 10, created_at: "2026-01-01", tenantId: TENANT },
    ]);
    const logs = makeFifoTable([]);
    const tx = {
      table: vi.fn((name: string) => name === "inventory_layers" ? layers : logs),
    };

    await expect(FIFOEngine.consumeFIFO("SALE-T04", PRODUCT, 3, TENANT, tx))
      .rejects.toThrow(/INSUFFICIENT_FIFO_STOCK|FIFO_UNDERFLOW|INSUFFICIENT/i);
  });

  it("T-05: FIFO underflow leaves every layer and consumption log unchanged", async () => {
    const layers = makeFifoTable([
      { id: "LAYER-T05-A", item_id: PRODUCT, quantity_initial: 1, quantity_remaining: 1, unit_cost: 10, created_at: "2026-01-01", tenantId: TENANT },
      { id: "LAYER-T05-B", item_id: PRODUCT, quantity_initial: 1, quantity_remaining: 1, unit_cost: 20, created_at: "2026-01-02", tenantId: TENANT },
    ]);
    const logs = makeFifoTable([]);
    const tx = {
      table: vi.fn((name: string) => name === "inventory_layers" ? layers : logs),
    };

    await expect(FIFOEngine.consumeFIFO("SALE-T05", PRODUCT, 5, TENANT, tx))
      .rejects.toThrow(/INSUFFICIENT_FIFO_STOCK|FIFO_UNDERFLOW|INSUFFICIENT/i);

    expect(layers.rows.map((row) => row.quantity_remaining)).toEqual([1, 1]);
    expect(layers.update).not.toHaveBeenCalled();
    expect(logs.rows).toHaveLength(0);
    expect(logs.bulkAdd).not.toHaveBeenCalled();
  });

  it.each(["INVOICE", "PURCHASE_RETURN"])("T-06: server depletion accepts expired branch layers for %s and retains FEFO ordering", async (referenceType) => {
    const expiredLayer = {
      id: "LAYER-EXPIRED-SERVER",
      batchId: "BATCH-EXPIRED-SERVER",
      batchNumber: "BATCH-EXPIRED-SERVER",
      quantityRemaining: 1,
      unitCost: 12,
      expiryDate: new Date("2000-01-01T00:00:00.000Z"),
      createdAt: new Date("2026-01-01T00:00:00.000Z")
    };
    const batch = { id: "BATCH-EXPIRED-SERVER", batchNumber: "BATCH-EXPIRED-SERVER", stockQuantity: 1 };
    const tx = {
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([{ id: PRODUCT, tenantId: TENANT, stockQuantity: 10, version: 0 }])
        .mockResolvedValueOnce([expiredLayer]),
      branch: { findFirst: vi.fn().mockResolvedValue({ id: "BRANCH-0A", isActive: true }) },
      branchInventory: {
        findUnique: vi.fn().mockResolvedValue({ stockQuantity: 1 }),
        update: vi.fn()
      },
      inventoryLayer: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { quantityRemaining: 1 } }),
        update: vi.fn(),
        findMany: vi.fn().mockResolvedValue([])
      },
      inventoryBatch: {
        findFirst: vi.fn()
          .mockResolvedValueOnce(batch)
          .mockResolvedValueOnce({ ...batch, stockQuantity: 0 }),
        update: vi.fn()
      },
      inventoryMovement: { create: vi.fn() },
      fifoConsumption: { create: vi.fn() },
      product: { update: vi.fn() },
    } as any;

    const result = await FifoService.depleteStock(
      tx,
      PRODUCT,
      1,
      "SALE-T06",
      referenceType,
      "Phase 0A expired batch test",
      TENANT,
      undefined,
      "BRANCH-0A",
      true
    );

    expect(result.allocations).toEqual([expect.objectContaining({
      layerId: "LAYER-EXPIRED-SERVER",
      qtyAllocated: 1
    })]);
    const batchQuery = tx.$queryRaw.mock.calls[1][0];
    expect(batchQuery.sql).not.toContain('"expiryDate" IS NULL OR');
    expect(batchQuery.sql).toContain('ORDER BY "expiryDate" ASC NULLS LAST, "createdAt" ASC, id ASC');
    expect(tx.inventoryLayer.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "LAYER-EXPIRED-SERVER" },
      data: { quantityRemaining: 0 }
    }));
    expect(tx.inventoryMovement.create).toHaveBeenCalledOnce();
    expect(tx.fifoConsumption.create).toHaveBeenCalledOnce();
  });

  it("T-07: purchase-return stock-out consumes expired layers before later FEFO candidates", async () => {
    const layers = makeFifoTable([
      { id: "PUR-RETURN-EXPIRED", item_id: PRODUCT, quantity_initial: 2, quantity_remaining: 2, unit_cost: 10, expiry_date: "2000-01-01", created_at: "2026-01-01", tenantId: TENANT },
      { id: "PUR-RETURN-VALID", item_id: PRODUCT, quantity_initial: 2, quantity_remaining: 2, unit_cost: 20, expiry_date: "2099-01-01", created_at: "2026-01-02", tenantId: TENANT },
      { id: "PUR-RETURN-NULL", item_id: PRODUCT, quantity_initial: 2, quantity_remaining: 2, unit_cost: 30, expiry_date: null, created_at: "2026-01-03", tenantId: TENANT }
    ]);
    const logs = makeFifoTable([]);
    const tx = { table: vi.fn((name: string) => name === "inventory_layers" ? layers : logs) };

    await FIFOEngine.consumeFIFO("PURCHASE-RETURN-T07", PRODUCT, 1, TENANT, tx);

    expect(logs.rows.map((row) => row.layer_id)).toEqual(["PUR-RETURN-EXPIRED"]);
    expect(layers.rows.find((row) => row.id === "PUR-RETURN-EXPIRED")?.quantity_remaining).toBe(1);
    expect(layers.rows.find((row) => row.id === "PUR-RETURN-VALID")?.quantity_remaining).toBe(2);
    expect(layers.rows.find((row) => row.id === "PUR-RETURN-NULL")?.quantity_remaining).toBe(2);
  });
});


describe("ProductTraceabilityService inventory layer scope regression", () => {
  const layerScope = { tenantId: TENANT, branchId: BRANCH };
  const makeLayer = (extra: Record<string, unknown> = {}) => ({
    id: "LAYER-TRACE",
    tenantId: TENANT,
    branchId: BRANCH,
    productId: PRODUCT,
    ...extra,
  });

  it("reads the object store with toArray instead of querying the absent product_id index", async () => {
    const table = {
      toArray: vi.fn().mockResolvedValue([makeLayer()]),
      where: vi.fn(() => { throw new Error("Unindexed product_id lookup"); }),
    };
    await expect(readScopedProductInventoryLayers(table, PRODUCT, layerScope)).resolves.toHaveLength(1);
    expect(table.toArray).toHaveBeenCalledOnce();
    expect(table.where).not.toHaveBeenCalled();
  });

  it("matches productId, product_id, and item_id aliases", async () => {
    const table = {
      toArray: vi.fn().mockResolvedValue([
        makeLayer({ productId: PRODUCT }),
        makeLayer({ productId: undefined, product_id: PRODUCT }),
        makeLayer({ productId: undefined, item_id: PRODUCT }),
      ]),
    };
    const rows = await readScopedProductInventoryLayers(table, PRODUCT, layerScope);
    expect(rows).toHaveLength(3);
  });

  it("rejects a layer owned by another tenant", async () => {
    const rows = await readScopedProductInventoryLayers(
      { toArray: async () => [makeLayer({ tenantId: "TENANT-OTHER" })] },
      PRODUCT,
      layerScope
    );
    expect(rows).toHaveLength(0);
  });

  it("rejects a layer with missing tenant ownership", async () => {
    const rows = await readScopedProductInventoryLayers(
      { toArray: async () => [makeLayer({ tenantId: undefined, tenant_id: undefined })] },
      PRODUCT,
      layerScope
    );
    expect(rows).toHaveLength(0);
  });

  it("rejects a layer owned by another branch", async () => {
    const rows = await readScopedProductInventoryLayers(
      { toArray: async () => [makeLayer({ branchId: "BRANCH-OTHER" })] },
      PRODUCT,
      layerScope
    );
    expect(rows).toHaveLength(0);
  });

  it("rejects a layer with missing branch ownership", async () => {
    const rows = await readScopedProductInventoryLayers(
      { toArray: async () => [makeLayer({ branchId: undefined, branch_id: undefined })] },
      PRODUCT,
      layerScope
    );
    expect(rows).toHaveLength(0);
  });

  it("rejects conflicting tenant and branch aliases", async () => {
    const rows = await readScopedProductInventoryLayers(
      { toArray: async () => [
        makeLayer({ tenant_id: "TENANT-OTHER" }),
        makeLayer({ branch_id: "BRANCH-OTHER" }),
      ] },
      PRODUCT,
      layerScope
    );
    expect(rows).toHaveLength(0);
  });

  it("rejects conflicting product ID aliases", async () => {
    const rows = await readScopedProductInventoryLayers(
      { toArray: async () => [makeLayer({ item_id: "PRODUCT-OTHER" })] },
      PRODUCT,
      layerScope
    );
    expect(rows).toHaveLength(0);
  });

  it("keeps deleted layers excluded", async () => {
    const rows = await readScopedProductInventoryLayers(
      { toArray: async () => [makeLayer({ isDeleted: true }), makeLayer({ deleted_at: "2026-12-18" })] },
      PRODUCT,
      layerScope
    );
    expect(rows).toHaveLength(0);
  });

  it("propagates database read failures instead of returning an empty list", async () => {
    const failure = new Error("IndexedDB read failed");
    const table = { toArray: vi.fn().mockRejectedValue(failure) };
    await expect(readScopedProductInventoryLayers(table, PRODUCT, layerScope)).rejects.toBe(failure);
  });
});
