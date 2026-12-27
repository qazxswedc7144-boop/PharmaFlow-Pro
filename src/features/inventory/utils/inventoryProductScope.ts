import type { ProductFlowTotal } from './inventoryLedger';

type BranchCatalogProduct = {
  id?: string;
  ProductID?: string;
  tenantId?: string;
  tenant_id?: string;
  branchId?: string;
  branch_id?: string;
};

/**
 * Limits the digital warehouse display to products with real ownership in the
 * active branch. The tenant catalog remains shared; this helper is display-only.
 */
export function filterProductsForActiveBranch<T extends BranchCatalogProduct>(
  products: T[],
  activeTenantId: string | null | undefined,
  activeBranchId: string | null | undefined,
  branchStockProductIds: ReadonlySet<string>,
  branchFlowTotals: ReadonlyMap<string, ProductFlowTotal>
): T[] {
  const tenantId = String(activeTenantId || '').trim();
  const branchId = String(activeBranchId || '').trim();
  if (!tenantId || !branchId) return [];

  return (products || []).filter(product => {
    const productId = String(product.id || product.ProductID || '').trim();
    const productTenantId = product.tenantId || product.tenant_id;
    if (!productId || productTenantId !== tenantId) return false;

    const productBranchId = product.branchId || product.branch_id;
    if (productBranchId === branchId || branchStockProductIds.has(productId)) return true;

    const flow = branchFlowTotals.get(productId);
    return Boolean(flow && (Number(flow.totalIn) > 0 || Number(flow.totalOut) > 0));
  });
}
