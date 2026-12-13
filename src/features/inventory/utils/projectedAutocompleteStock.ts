type InvoiceStockLine = {
  id?: string;
  productId?: string;
  product_id?: string;
  qty?: number | string;
  quantity?: number | string;
};

type StockProduct = {
  id: string;
  stock?: number;
  StockQuantity?: number;
};

export type ProjectedAutocompleteStockOptions = {
  isReturnMode?: boolean;
  draftQty?: number | string;
  excludeItemId?: string | null;
};

/**
 * Projects stock against the invoice's unsaved lines and the current modal draft.
 * liveStock, when supplied as a finite number, is the authoritative inventory
 * balance; product master stock remains the backward-compatible fallback.
 */
export function getProjectedAutocompleteStock(
  product: StockProduct,
  mode: 'purchase' | 'sale',
  invoiceItems: InvoiceStockLine[] = [],
  liveStock?: number | null,
  options: ProjectedAutocompleteStockOptions = {}
): number {
  const liveStockValue = typeof liveStock === 'number' && Number.isFinite(liveStock)
    ? liveStock
    : mode === 'purchase'
      ? Number(product.StockQuantity ?? product.stock ?? 0)
      : 0;
  const currentStock = Number.isFinite(liveStockValue) ? liveStockValue : 0;
  const pendingQuantity = invoiceItems.reduce((total, item) => {
    const itemProductId = item.productId || item.product_id;
    if (itemProductId !== product.id || (options.excludeItemId && item.id === options.excludeItemId)) {
      return total;
    }

    const quantity = Number(item.quantity ?? item.qty ?? 0);
    return total + (Number.isFinite(quantity) ? quantity : 0);
  }, 0);
  const rawDraftQuantity = Number(options.draftQty ?? 0);
  const draftQuantity = Number.isFinite(rawDraftQuantity) ? rawDraftQuantity : 0;
  const addsStock = (mode === 'purchase' && !options.isReturnMode)
    || (mode === 'sale' && options.isReturnMode);
  const projectedDelta = pendingQuantity + draftQuantity;

  return addsStock
    ? currentStock + projectedDelta
    : currentStock - projectedDelta;
}
