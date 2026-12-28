import { describe, expect, it } from "vitest";
import { ReturnSyncService } from "./return-sync.service.js";
import { SyncIdempotencyService } from "./sync-idempotency.service.js";

describe("ReturnSyncService contract normalization", () => {
  it("accepts a sales return without originalSaleId and keeps custom unitPrice separate from unitCost", () => {
    const result = ReturnSyncService.normalizeSalesReturn({
      returnId: "return-sale-1",
      customerId: "customer-1",
      totalAmount: 14,
      items: [{ productId: "product-1", qty: 2, unitPrice: 7, unitCost: 3 }]
    });

    expect(result.originalSaleId).toBeUndefined();
    expect(result.items[0]).toMatchObject({
      productId: "product-1",
      qty: 2,
      unitPrice: 7,
      unitCost: 3
    });
    expect(result.items[0].unitPrice).not.toBe(result.items[0].unitCost);
  });

  it("ignores client unitCost for purchase returns and leaves FIFO valuation server-owned", () => {
    const result = ReturnSyncService.normalizePurchaseReturn({
      returnId: "return-purchase-1",
      supplierId: "supplier-1",
      totalAmount: 18,
      items: [{ productId: "product-1", qty: 2, unitPrice: 9, unitCost: 4 }]
    });

    expect(result.originalPurchaseId).toBeUndefined();
    expect(result.items[0]).toMatchObject({
      productId: "product-1",
      qty: 2,
      unitPrice: 9
    });
    expect(result.items[0].unitCost).toBeUndefined();
  });

  it("preserves the purchase return financial breakdown for server total validation", () => {
    const result = ReturnSyncService.normalizePurchaseReturn({
      returnId: "return-purchase-adjusted",
      supplierId: "supplier-1",
      subtotalAmount: 98,
      discountPercent: 10,
      discountAmount: 9.8,
      taxRatePercent: 5,
      taxAmount: 5,
      otherFees: 2,
      totalAmount: 95.2,
      items: [{ productId: "product-1", qty: 2, unitPrice: 50, discount: 2 }]
    });
    expect(result).toMatchObject({
      subtotalAmount: 98,
      discountPercent: 10,
      discountAmount: 9.8,
      taxRatePercent: 5,
      taxAmount: 5,
      otherFees: 2,
      totalAmount: 95.2
    });
    expect(result.items[0].discount).toBe(2);
  });

  it("requires a client cost only for sales returns and ignores it for purchase-return valuation", () => {
    expect(() => ReturnSyncService.normalizeSalesReturn({
      returnId: "return-sale-invalid",
      totalAmount: 10,
      items: [{ productId: "product-1", qty: 1, unitPrice: 10 }]
    })).toThrow("RETURN_COST_BASIS_REQUIRED");

    const purchaseReturn = ReturnSyncService.normalizePurchaseReturn({
      returnId: "return-purchase-invalid",
      totalAmount: 10,
      items: [{ productId: "product-1", qty: 1, unitPrice: 10, unitCost: 0 }]
    });
    expect(purchaseReturn.items[0].unitCost).toBeUndefined();
  });

  it("rejects fractional and non-positive return quantities", () => {
    expect(() => ReturnSyncService.normalizeSalesReturn({
      returnId: "return-sale-qty",
      totalAmount: 10,
      items: [{ productId: "product-1", qty: 0.5, unitPrice: 10, unitCost: 3 }]
    })).toThrow("RETURN_QUANTITY_INVALID");
  });
  it("accepts unlinked purchase returns with a specific server-owned FIFO layer and no client unitCost", () => {
    const result = ReturnSyncService.normalizePurchaseReturn({
      returnId: "return-purchase-layer",
      supplierId: "supplier-1",
      totalAmount: 9,
      items: [{ productId: "product-1", qty: 1, unitPrice: 9, inventoryLayerId: "layer-1" }]
    });
    expect(result.items[0].inventoryLayerId).toBe("layer-1");
    expect(result.items[0].unitCost).toBeUndefined();
  });

  it("allows the server to derive unitCost from FIFO when an original invoice reference is supplied", () => {
    const result = ReturnSyncService.normalizeSalesReturn({
      returnId: "return-sale-linked",
      originalSaleId: "sale-1",
      totalAmount: 10,
      items: [{ productId: "product-1", qty: 1, unitPrice: 10 }]
    });
    expect(result.originalSaleId).toBe("sale-1");
    expect(result.items[0].unitCost).toBeUndefined();
  });

});

describe("Return sync idempotency replay safety", () => {
  it("rejects a reused idempotency key when the payload hash differs", () => {
    const result = SyncIdempotencyService.resolveReplay("mutation-1", {
      isDuplicate: true,
      isPayloadMismatch: true,
      previousResult: { mutationId: "mutation-1", status: "SUCCESS", success: true }
    });

    expect(result).toMatchObject({
      id: "mutation-1",
      mutationId: "mutation-1",
      status: "REJECTED",
      success: false,
      errorCode: "IDEMPOTENCY_PAYLOAD_MISMATCH"
    });
  });

  it("returns an exact replay as a duplicate without reapplying it", () => {
    const result = SyncIdempotencyService.resolveReplay("mutation-2", {
      isDuplicate: true,
      isPayloadMismatch: false,
      previousResult: { mutationId: "mutation-2", status: "SUCCESS", success: true }
    });

    expect(result).toMatchObject({ mutationId: "mutation-2", status: "DUPLICATE", success: true });
  });

  it("does not classify a new key as a replay", () => {
    expect(SyncIdempotencyService.resolveReplay("mutation-3", {
      isDuplicate: false,
      isPayloadMismatch: false
    })).toBeNull();
  });
});
