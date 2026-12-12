export interface NormalizedReturnItem {
  productId: string;
  qty: number;
  unitPrice: number;
  unitCost?: number;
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

function normalizeItems(rawItems: unknown, allowMissingCost: boolean): NormalizedReturnItem[] {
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
    if (unitCost === undefined || Number.isNaN(unitCost)) {
      if (!allowMissingCost) throw new Error("RETURN_COST_BASIS_REQUIRED");
      return { productId, qty, unitPrice, unitCost: undefined };
    }
    if (!Number.isFinite(unitCost) || unitCost <= 0) {
      throw new Error("RETURN_COST_BASIS_REQUIRED");
    }

    return { productId, qty, unitPrice, unitCost };
  });
}

function normalizeCommon(payload: unknown, allowMissingCost: boolean) {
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
  return { data, returnId, totalAmount, items: normalizeItems(data.items, allowMissingCost) };
}

/**
 * Server-authoritative return command contract. Original invoice references
 * remain optional; unitPrice is commercial while unitCost is valuation-only.
 */
export class ReturnSyncService {
  static normalizeSalesReturn(payload: unknown): NormalizedSalesReturn {
    const raw = payload && typeof payload === "object" ? payload as RawReturnPayload : {};
    const originalSaleId = String(raw.originalSaleId ?? raw.originalInvoiceId ?? "").trim();
    const { data, returnId, totalAmount, items } = normalizeCommon(payload, Boolean(originalSaleId));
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
    const raw = payload && typeof payload === "object" ? payload as RawReturnPayload : {};
    const originalPurchaseId = String(raw.originalPurchaseId ?? "").trim();
    const { data, returnId, totalAmount, items } = normalizeCommon(payload, Boolean(originalPurchaseId));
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
