export interface NormalizedReturnItem {
  productId: string;
  qty: number;
  unitPrice: number;
  unitCost: number;
}

export interface NormalizedSalesReturn {
  returnId: string;
  originalSaleId?: string;
  customerId?: string;
  totalAmount: number;
  items: NormalizedReturnItem[];
}

export interface NormalizedPurchaseReturn {
  returnId: string;
  originalPurchaseId?: string;
  supplierId?: string;
  totalAmount: number;
  items: NormalizedReturnItem[];
}

type RawReturnPayload = Record<string, any>;

function normalizeItems(rawItems: unknown): NormalizedReturnItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error("RETURN_ITEMS_REQUIRED");
  }

  return rawItems.map((raw, index) => {
    const item = raw && typeof raw === "object" ? raw as RawReturnPayload : {};
    const productId = String(item.productId ?? item.product_id ?? "").trim();
    const qty = Number(item.qty ?? item.quantity);
    const unitPrice = Number(item.unitPrice ?? item.unit_price ?? item.price);
    const unitCost = Number(item.unitCost ?? item.unit_cost ?? item.cost);

    if (!productId) throw new Error("RETURN_PRODUCT_REQUIRED");
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      throw new Error("RETURN_QUANTITY_INVALID");
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new Error("RETURN_UNIT_PRICE_INVALID");
    }
    // Inventory valuation must never be inferred from the commercial return price.
    if (!Number.isFinite(unitCost) || unitCost <= 0) {
      throw new Error("RETURN_COST_BASIS_REQUIRED");
    }

    return { productId, qty, unitPrice, unitCost };
  });
}

function normalizeCommon(payload: unknown) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("RETURN_PAYLOAD_INVALID");
  }
  const data = payload as RawReturnPayload;
  const returnId = String(data.returnId ?? data.id ?? "").trim();
  const totalAmount = Number(data.totalAmount ?? data.total ?? data.finalTotal);
  if (!returnId) throw new Error("RETURN_ID_REQUIRED");
  if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
    throw new Error("RETURN_TOTAL_INVALID");
  }
  return { data, returnId, totalAmount, items: normalizeItems(data.items) };
}

/**
 * Server-authoritative return command contract. Original invoice references
 * remain optional; unitPrice is commercial while unitCost is valuation-only.
 */
export class ReturnSyncService {
  static normalizeSalesReturn(payload: unknown): NormalizedSalesReturn {
    const { data, returnId, totalAmount, items } = normalizeCommon(payload);
    const originalSaleId = String(data.originalSaleId ?? data.originalInvoiceId ?? "").trim();
    const customerId = String(data.customerId ?? data.partnerId ?? "").trim();
    return {
      returnId,
      ...(originalSaleId ? { originalSaleId } : {}),
      ...(customerId ? { customerId } : {}),
      totalAmount,
      items
    };
  }

  static normalizePurchaseReturn(payload: unknown): NormalizedPurchaseReturn {
    const { data, returnId, totalAmount, items } = normalizeCommon(payload);
    const originalPurchaseId = String(data.originalPurchaseId ?? "").trim();
    const supplierId = String(data.supplierId ?? data.partnerId ?? "").trim();
    return {
      returnId,
      ...(originalPurchaseId ? { originalPurchaseId } : {}),
      ...(supplierId ? { supplierId } : {}),
      totalAmount,
      items
    };
  }
}
