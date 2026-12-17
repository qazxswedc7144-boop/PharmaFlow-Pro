export type ProductStockTable = {
  bulkGet: (ids: string[]) => Promise<Array<any | undefined>>;
  bulkPut: (rows: any[]) => Promise<unknown>;
};
export type InventoryLayerReadTable = { toArray: () => Promise<any[]> };

export function mergePulledProduct(existing: any, incoming: any, tenantId: string): any {
  const local = existing?.tenantId === tenantId ? existing : undefined;
  const merged = { ...(local || {}), ...(incoming || {}) };
  const name = incoming?.Name ?? incoming?.name ?? local?.Name ?? local?.name;
  const unitPrice = incoming?.UnitPrice ?? incoming?.unitPrice ?? incoming?.price ?? local?.UnitPrice ?? local?.unitPrice ?? local?.price;
  const costPrice = incoming?.CostPrice ?? incoming?.costPrice ?? incoming?.cost ?? local?.CostPrice ?? local?.costPrice ?? local?.cost;
  const stock = incoming?.stockQuantity ?? incoming?.stock ?? incoming?.StockQuantity ??
    local?.stock ?? local?.StockQuantity ?? local?.stockQuantity;
  return {
    ...merged,
    id: incoming?.id ?? local?.id,
    tenantId,
    ...(name !== undefined ? { Name: name, name } : {}),
    ...(unitPrice !== undefined ? { UnitPrice: unitPrice, price: unitPrice } : {}),
    ...(costPrice !== undefined ? { CostPrice: costPrice, cost: costPrice } : {}),
    ...(stock !== undefined ? { stock, StockQuantity: stock } : {}),
    categoryName: incoming?.categoryName ?? local?.categoryName,
    categoryId: incoming?.categoryId ?? local?.categoryId,
    DefaultUnit: incoming?.DefaultUnit ?? incoming?.defaultUnit ?? local?.DefaultUnit ?? local?.defaultUnit,
    MinLevel: incoming?.MinLevel ?? incoming?.minLevel ?? local?.MinLevel ?? local?.minLevel,
    ExpiryDate: incoming?.ExpiryDate ?? incoming?.expiryDate ?? local?.ExpiryDate ?? local?.expiryDate,
    is_synced: 1,
    isSynced: true,
    syncStatus: 'SYNCED',
    updatedAt: incoming?.updatedAt || new Date().toISOString()
  };
}

export async function projectBranchStockToProducts(args: {
  productsTable: ProductStockTable;
  inventoryLayersTable: InventoryLayerReadTable;
  branchInventoryRows: any[];
  affectedProductIds: string[];
  tenantId: string;
  branchId: string;
}): Promise<any[]> {
  const { productsTable, inventoryLayersTable, tenantId, branchId } = args;
  if (!tenantId || !branchId) return [];
  const productIds = Array.from(new Set(args.affectedProductIds.map(String).filter(Boolean)));
  if (!productIds.length) return [];

  // Read the complete local layer table: the pull response's inventoryLayers
  // are a snapshot today, but the persisted table is the projection source so
  // an incremental future response can never undercount stock.
  const [existingProducts, persistedLayers] = await Promise.all([
    productsTable.bulkGet(productIds),
    inventoryLayersTable.toArray()
  ]);

  const branchStock = new Map<string, number>();
  for (const row of args.branchInventoryRows || []) {
    if (row?.tenantId !== tenantId || row?.branchId !== branchId) continue;
    const productId = String(row.productId || row.product_id || '');
    if (!productId) continue;
    const quantity = row.stockQuantity;
    if (quantity !== undefined && quantity !== null && Number.isFinite(Number(quantity))) {
      branchStock.set(productId, Number(quantity));
    }
  }

  const layerStock = new Map<string, number>();
  for (const layer of persistedLayers) {
    if (layer?.tenantId !== tenantId || layer?.branchId !== branchId) continue;
    const productId = String(layer.productId || layer.product_id || layer.item_id || '');
    if (!productIds.includes(productId)) continue;
    const rawQuantity = layer.quantityRemaining ?? layer.quantity_remaining;
    const quantity = Number(rawQuantity ?? 0);
    if (!Number.isFinite(quantity) || quantity < 0) continue;
    layerStock.set(productId, (layerStock.get(productId) || 0) + quantity);
  }

  const updates = existingProducts.flatMap((product, index) => {
    const productId = productIds[index];
    if (!product || !productId || product.tenantId !== tenantId) return [];
    const quantity = branchStock.has(productId)
      ? branchStock.get(productId)!
      : (layerStock.get(productId) || 0);
    return [{ ...product, stock: quantity, StockQuantity: quantity }];
  });
  if (updates.length) await productsTable.bulkPut(updates);
  return updates;
}

export async function runProjectionBeforeCursor(
  project: () => Promise<unknown>,
  advanceCursor: () => void
): Promise<void> {
  await project();
  advanceCursor();
}
