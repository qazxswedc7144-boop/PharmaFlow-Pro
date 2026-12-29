type AnyRecord = Record<string, unknown>;

const readConsistentScopeValue = (
  record: AnyRecord,
  camelKey: string,
  snakeKey: string
): string | null => {
  const values = [record[camelKey], record[snakeKey]]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(value => value.trim());
  if (values.length === 0 || new Set(values).size > 1) return null;
  return values[0] || null;
};

const readConsistentProductId = (record: AnyRecord): string | null => {
  const values = [record.productId, record.product_id]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(value => value.trim());
  if (values.length === 0 || new Set(values).size > 1) return null;
  return values[0] || null;
};

/**
 * Computes the displayed branch stock exclusively from warehouseStock.
 * Rows without exact, consistent tenant and branch ownership fail closed.
 */
export function computeWarehouseStockByProduct(
  warehouseStocks: AnyRecord[],
  activeTenantId: string,
  activeBranchId: string
): Map<string, number> {
  const tenantId = typeof activeTenantId === 'string' ? activeTenantId.trim() : '';
  const branchId = typeof activeBranchId === 'string' ? activeBranchId.trim() : '';
  if (!tenantId || !branchId) {
    throw new Error('WAREHOUSE_STOCK_SCOPE_REQUIRED: tenantId and branchId are required.');
  }

  const totals = new Map<string, number>();
  for (const stock of warehouseStocks || []) {
    if (
      readConsistentScopeValue(stock, 'tenantId', 'tenant_id') !== tenantId ||
      readConsistentScopeValue(stock, 'branchId', 'branch_id') !== branchId
    ) continue;

    const productId = readConsistentProductId(stock);
    if (!productId) continue;
    const rawQuantity = stock.quantity ?? stock.Quantity ?? stock.stock;
    const quantity = Number(rawQuantity ?? 0);
    if (!Number.isFinite(quantity)) continue;
    totals.set(productId, (totals.get(productId) || 0) + quantity);
  }
  return totals;
}
