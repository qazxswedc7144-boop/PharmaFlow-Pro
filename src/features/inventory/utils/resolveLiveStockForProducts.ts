import { db, getCurrentUserSession } from '@/core/db';
import { getSellableLayerQuantity } from '@/features/sales/utils/saleStockAvailability';

type StockMode = 'purchase' | 'sale';

type ProductRef = {
  id: string;
  StockQuantity?: number;
  stock?: number;
  ExpiryDate?: string;
  Expiry_Date?: string;
  expiryDate?: string;
};

type LiveStockDependencies = {
  db: {
    inventory_layers: any;
    medicineBatches: any;
  };
  getCurrentUserSession: () => { tenantId?: string | null; branchId?: string | null };
};

const getLayerQuantity = (layer: any): number => {
  const value = Number(
    layer.quantity_remaining ?? layer.quantityRemaining ??
    layer.remaining_qty ?? layer.remainingQty ?? 0
  );
  return Number.isFinite(value) && value > 0 ? value : 0;
};

/**
 * Resolves one branch-scoped stock snapshot for both autocomplete and modal
 * intelligence. Missing tenant/branch context fails closed to zero stock.
 */
export async function resolveLiveStockForProducts(
  products: ProductRef[],
  mode: StockMode,
  dependencies: LiveStockDependencies = { db, getCurrentUserSession }
): Promise<Record<string, number>> {
  const productIds = Array.from(new Set(products.map(product => String(product.id || '')).filter(Boolean)));
  const result: Record<string, number> = Object.fromEntries(productIds.map(id => [id, 0]));
  if (productIds.length === 0) return result;

  const { tenantId, branchId } = dependencies.getCurrentUserSession();
  if (!tenantId || !branchId) return result;

  const [itemIdLayers, productIdLayers, batchRows] = await Promise.all([
    dependencies.db.inventory_layers.where('item_id').anyOf(productIds).toArray(),
    dependencies.db.inventory_layers.where('productId').anyOf(productIds).toArray(),
    dependencies.db.medicineBatches.where('productId').anyOf(productIds).toArray()
  ]);

  const scopedLayersByProduct = new Map<string, any[]>();
  const seenLayerIds = new Set<string>();
  [...itemIdLayers, ...productIdLayers].forEach((layer: any) => {
    const layerId = String(layer.id || JSON.stringify(layer));
    if (seenLayerIds.has(layerId)) return;
    seenLayerIds.add(layerId);

    if ((layer.tenantId || layer.tenant_id) !== tenantId) return;
    if ((layer.branchId || layer.branch_id) !== branchId) return;

    const productId = String(layer.item_id || layer.product_id || layer.productId || '');
    if (!productIds.includes(productId)) return;
    const rows = scopedLayersByProduct.get(productId) || [];
    rows.push(layer);
    scopedLayersByProduct.set(productId, rows);
  });

  const scopedBatchesByProduct = new Map<string, any[]>();
  batchRows.forEach((batch: any) => {
    if ((batch.tenantId || batch.tenant_id) !== tenantId) return;
    if ((batch.branchId || batch.branch_id) !== branchId) return;

    const productId = String(batch.productId || batch.product_id || '');
    if (!productIds.includes(productId)) return;
    const rows = scopedBatchesByProduct.get(productId) || [];
    rows.push(batch);
    scopedBatchesByProduct.set(productId, rows);
  });

  products.forEach(product => {
    const productId = String(product.id || '');
    if (!productId) return;
    const layers = scopedLayersByProduct.get(productId) || [];
    const batches = scopedBatchesByProduct.get(productId) || [];

    result[productId] = mode === 'sale'
      ? getSellableLayerQuantity(
          layers,
          batches,
          batches.length > 0,
          product.ExpiryDate || product.Expiry_Date || product.expiryDate
        )
      : layers.reduce((total, layer) => total + getLayerQuantity(layer), 0);
  });

  return result;
}
