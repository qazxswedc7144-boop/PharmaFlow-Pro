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

/**
 * Server-authoritative contract for synchronized returns.
 * The implementation is intentionally incomplete in this TDD red phase.
 */
export class ReturnSyncService {
  static normalizeSalesReturn(_payload: unknown): NormalizedSalesReturn {
    throw new Error("RETURN_SYNC_NOT_IMPLEMENTED");
  }

  static normalizePurchaseReturn(_payload: unknown): NormalizedPurchaseReturn {
    throw new Error("RETURN_SYNC_NOT_IMPLEMENTED");
  }
}
