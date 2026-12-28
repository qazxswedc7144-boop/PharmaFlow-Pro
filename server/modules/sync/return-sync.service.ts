export interface NormalizedReturnItem {
  productId: string;
  qty: number;
  unitPrice: number;
  discount?: number;
  unitCost?: number;
  originalItemId?: string;
  inventoryLayerId?: string;
  costApprovalReason?: string;
  batchNumber?: string;
  expiryDate?: string | Date | null;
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
  subtotalAmount?: number;
  discountPercent?: number;
  discountAmount?: number;
  taxRatePercent?: number;
  taxAmount?: number;
  otherFees?: number;
  items: NormalizedReturnItem[];
}

type RawReturnPayload = Record<string, any>;

function normalizeItems(rawItems: unknown, allowMissingCost: boolean, ignoreClientCost = false): NormalizedReturnItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error("RETURN_ITEMS_REQUIRED");
  }

  return rawItems.map((raw) => {
    const item = raw && typeof raw === "object" ? raw as RawReturnPayload : {};
    const productId = String(item.productId ?? item.product_id ?? "").trim();
    const qty = Number(item.qty ?? item.quantity);
    const unitPrice = Number(item.unitPrice ?? item.unit_price ?? item.price);
    const discount = ignoreClientCost ? Number(item.discount ?? item.discount_val ?? 0) : 0;
    // Purchase-return valuation is always resolved from the server-owned FIFO layer.
    const unitCost = ignoreClientCost ? Number.NaN : Number(item.unitCost ?? item.unit_cost ?? item.cost);
    const rawExpiry = item.expiryDate ?? item.expiry_date ?? null;
    let expiryDate: string | null = null;
    if (rawExpiry !== null && rawExpiry !== undefined && rawExpiry !== "") {
      const parsedExpiry = new Date(String(rawExpiry));
      if (!Number.isFinite(parsedExpiry.getTime())) throw new Error("RETURN_EXPIRY_INVALID");
      expiryDate = parsedExpiry.toISOString();
    }

    if (!productId) throw new Error("RETURN_PRODUCT_REQUIRED");
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      throw new Error("RETURN_QUANTITY_INVALID");
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new Error("RETURN_UNIT_PRICE_INVALID");
    }
    if (ignoreClientCost && (!Number.isFinite(discount) || discount < 0 || discount > qty * unitPrice)) {
      throw new Error("RETURN_ITEM_DISCOUNT_INVALID");
    }
    // Inventory valuation must never be inferred from the commercial return price.
    if (unitCost === undefined || Number.isNaN(unitCost)) {
      if (!allowMissingCost) throw new Error("RETURN_COST_BASIS_REQUIRED");
      return {
        productId, qty, unitPrice, discount, unitCost: undefined,
        originalItemId: String(item.originalItemId ?? item.originalItemID ?? "").trim() || undefined,
        inventoryLayerId: String(item.inventoryLayerId ?? item.layerId ?? "").trim() || undefined,
        costApprovalReason: String(item.costApprovalReason ?? item.cost_approval_reason ?? "").trim() || undefined,
        batchNumber: String(item.batchNumber ?? item.batch_number ?? "").trim() || undefined,
        expiryDate
      };
    }
    if (!Number.isFinite(unitCost) || unitCost <= 0) {
      throw new Error("RETURN_COST_BASIS_REQUIRED");
    }

    return {
      productId, qty, unitPrice, discount, unitCost,
      originalItemId: String(item.originalItemId ?? item.originalItemID ?? "").trim() || undefined,
      inventoryLayerId: String(item.inventoryLayerId ?? item.layerId ?? "").trim() || undefined,
      costApprovalReason: String(item.costApprovalReason ?? item.cost_approval_reason ?? "").trim() || undefined,
      batchNumber: String(item.batchNumber ?? item.batch_number ?? "").trim() || undefined,
      expiryDate
    };
  });
}

function optionalNonNegativeAmount(data: RawReturnPayload, key: string, code: string): number | undefined {
  const raw = data[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(code);
  return value;
}

function normalizeCommon(payload: unknown, allowMissingCost: boolean, ignoreClientCost = false) {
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
  return { data, returnId, totalAmount, items: normalizeItems(data.items, allowMissingCost, ignoreClientCost) };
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
    // Purchase return valuation always comes from the server-owned FIFO layer,
    // including unlinked returns. Client unitCost is never authoritative here.
    const { data, returnId, totalAmount, items } = normalizeCommon(payload, true, true);
    const supplierId = String(data.supplierId ?? data.partnerId ?? "").trim();
    const subtotalAmount = optionalNonNegativeAmount(data, "subtotalAmount", "RETURN_SUBTOTAL_INVALID");
    const discountPercent = optionalNonNegativeAmount(data, "discountPercent", "RETURN_DISCOUNT_PERCENT_INVALID");
    const discountAmount = optionalNonNegativeAmount(data, "discountAmount", "RETURN_DISCOUNT_INVALID");
    const taxRatePercent = optionalNonNegativeAmount(data, "taxRatePercent", "RETURN_TAX_RATE_INVALID");
    const taxAmount = optionalNonNegativeAmount(data, "taxAmount", "RETURN_TAX_INVALID");
    const otherFees = optionalNonNegativeAmount(data, "otherFees", "RETURN_FEES_INVALID");
    return {
      returnId,
      ...(originalPurchaseId ? { originalPurchaseId } : {}),
      ...(supplierId ? { supplierId } : {}),
      totalAmount,
      ...(subtotalAmount !== undefined ? { subtotalAmount } : {}),
      ...(discountPercent !== undefined ? { discountPercent } : {}),
      ...(discountAmount !== undefined ? { discountAmount } : {}),
      ...(taxRatePercent !== undefined ? { taxRatePercent } : {}),
      ...(taxAmount !== undefined ? { taxAmount } : {}),
      ...(otherFees !== undefined ? { otherFees } : {}),
      items
    };
  }
}
