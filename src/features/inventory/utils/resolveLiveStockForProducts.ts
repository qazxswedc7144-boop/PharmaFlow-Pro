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
 * intelligence. Tenant ownership is mandatory; branch-owned records are isolated,
 * while legacy FIFO layers without branch metadata remain visible within the tenant.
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
  if (!tenantId) return result;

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
    const layerBranchId = layer.branchId || layer.branch_id;
    if (branchId && layerBranchId && layerBranchId !== branchId) return;

    const productId = String(layer.item_id || layer.product_id || layer.productId || '');
    if (!productIds.includes(productId)) return;
    const rows = scopedLayersByProduct.get(productId) || [];
    rows.push(layer);
    scopedLayersByProduct.set(productId, rows);
  });

  const tenantBatchesByProduct = new Map<string, any[]>();
  batchRows.forEach((batch: any) => {
    if ((batch.tenantId || batch.tenant_id) !== tenantId) return;
    const productId = String(batch.productId || batch.product_id || '');
    if (!productIds.includes(productId)) return;
    const tenantRows = tenantBatchesByProduct.get(productId) || [];
    tenantRows.push(batch);
    tenantBatchesByProduct.set(productId, tenantRows);
  });

  products.forEach(product => {
    const productId = String(product.id || '');
    if (!productId) return;
    const layers = scopedLayersByProduct.get(productId) || [];
    const tenantBatches = tenantBatchesByProduct.get(productId) || [];
    const layerBatchIds = new Set(layers.map((layer: any) => String(layer.batchId || layer.batch_id || '')).filter(Boolean));
    const ownedBatches = layerBatchIds.size > 0
      ? tenantBatches.filter((batch: any) => layerBatchIds.has(String(batch.id || batch.batchId || '')))
      : tenantBatches.filter((batch: any) => {
          const batchBranchId = batch.branchId || batch.branch_id;
          return !branchId || !batchBranchId || batchBranchId === branchId;
        });

    result[productId] = mode === 'sale'
      ? getSellableLayerQuantity(
          layers,
          ownedBatches,
          tenantBatches.length > 0,
          product.ExpiryDate || product.Expiry_Date || product.expiryDate
        )
      : layers.reduce((total, layer) => total + getLayerQuantity(layer), 0);
  });

  return result;
}
