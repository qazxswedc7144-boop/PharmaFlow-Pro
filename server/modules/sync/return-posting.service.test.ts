import { describe, expect, it, vi } from "vitest";
import { resolveUnlinkedPurchaseReturnLayer } from "./return-posting.service.js";

const tenantId = "tenant-return-layer-1";
const branchId = "branch-return-layer-1";
const productId = "product-return-layer-1";
const expiryDate = new Date("2028-12-31T00:00:00.000Z");

function layer(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    tenantId,
    branchId,
    productId,
    batchNumber: "BATCH-RETURN-01",
    expiryDate,
    quantityRemaining: 8,
    sourceReferenceType: "INVOICE",
    sourceReferenceId: "purchase-source-1",
    sourceLineId: "purchase-line-1",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides
  };
}

function transaction(layers: any[], sourcePurchase: any = {
  id: "purchase-source-1",
  items: [{ id: "purchase-line-1", productId }]
}) {
  return {
    inventoryLayer: { findMany: vi.fn().mockResolvedValue(layers) },
    invoice: { findFirst: vi.fn().mockResolvedValue(sourcePurchase) }
  };
}

describe("unlinked purchase return FIFO layer resolution", () => {
  it("rejects an unlinked return when neither inventoryLayerId nor batchNumber is supplied", async () => {
    const tx = transaction([]);
    await expect(resolveUnlinkedPurchaseReturnLayer(tx, {
      tenantId, branchId, productId
    })).rejects.toMatchObject({ code: "UNLINKED_PURCHASE_RETURN_LAYER_REQUIRED" });
    expect(tx.inventoryLayer.findMany).not.toHaveBeenCalled();
  });

  it("resolves exactly one eligible batch layer and validates its complete purchase provenance", async () => {
    const selected = layer("layer-unique-1");
    const tx = transaction([selected]);
    await expect(resolveUnlinkedPurchaseReturnLayer(tx, {
      tenantId, branchId, productId, batchNumber: "BATCH-RETURN-01", expiryDate
    })).resolves.toEqual(selected);
    expect(tx.inventoryLayer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        tenantId, branchId, productId, batchNumber: "BATCH-RETURN-01",
        quantityRemaining: { gt: 0 }, expiryDate
      })
    }));
    expect(tx.invoice.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "purchase-source-1", tenantId, branchId,
        type: "PURCHASE", status: "CONFIRMED", documentStatus: "POSTED"
      },
      include: { items: true }
    }));
  });

  it("fails closed when more than one eligible layer matches the same batch", async () => {
    const tx = transaction([layer("layer-ambiguous-a"), layer("layer-ambiguous-b")]);
    await expect(resolveUnlinkedPurchaseReturnLayer(tx, {
      tenantId, branchId, productId, batchNumber: "BATCH-RETURN-01"
    })).rejects.toMatchObject({ code: "PURCHASE_RETURN_BATCH_LAYER_AMBIGUOUS" });
  });

  it("rejects a layer whose source invoice line does not prove the same product", async () => {
    const tx = transaction([layer("layer-invalid-source")], {
      id: "purchase-source-1",
      items: [{ id: "purchase-line-1", productId: "another-product" }]
    });
    await expect(resolveUnlinkedPurchaseReturnLayer(tx, {
      tenantId, branchId, productId, batchNumber: "BATCH-RETURN-01"
    })).rejects.toMatchObject({ code: "PURCHASE_RETURN_FIFO_PROVENANCE_INVALID" });
  });

  it("rejects a layer with no remaining quantity", async () => {
    const tx = transaction([layer("layer-empty", { quantityRemaining: 0 })]);
    await expect(resolveUnlinkedPurchaseReturnLayer(tx, {
      tenantId, branchId, productId, inventoryLayerId: "layer-empty"
    })).rejects.toMatchObject({ code: "PURCHASE_RETURN_FIFO_LAYER_NOT_FOUND" });
  });
});
