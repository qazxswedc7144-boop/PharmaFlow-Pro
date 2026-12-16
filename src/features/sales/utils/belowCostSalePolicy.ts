export interface FifoCostLayer {
  id?: string;
  quantityRemaining?: number;
  quantity_remaining?: number;
  remainingQty?: number;
  remaining_qty?: number;
  unitCost?: number;
  unit_cost?: number;
  unitCostCurrency?: string;
  unit_cost_currency?: string;
  createdAt?: string | number | Date;
  created_at?: string | number | Date;
  tenantId?: string;
  tenant_id?: string;
  branchId?: string;
  branch_id?: string;
  purchase_id?: string;
  reference_id?: string;
}

export interface BelowCostSaleAssessment {
  isBelowCost: boolean;
  requiresOverride: boolean;
  canProceed: boolean;
}

export function assessBelowCostSale(salePrice: number, fifoUnitCost: number | null | undefined, canOverride: boolean): BelowCostSaleAssessment {
  const price = Number(salePrice);
  const cost = fifoUnitCost == null ? NaN : Number(fifoUnitCost);
  const isBelowCost = Number.isFinite(price) && price > 0 && Number.isFinite(cost) && cost > 0 && price + 0.000001 < cost;
  const requiresOverride = isBelowCost && !canOverride;
  return { isBelowCost, requiresOverride, canProceed: !requiresOverride };
}

/**
 * Select valuation layers for one trusted tenant/branch. Legacy layers without
 * branch metadata are accepted only when their purchase record proves ownership.
 */
export function selectValuationLayersForBranch<T extends FifoCostLayer>(
  layers: T[],
  purchases: Array<Record<string, any>>,
  tenantId: string,
  branchId: string
): T[] {
  if (!tenantId?.trim() || !branchId?.trim() || tenantId === '*' || branchId === '*') return [];
  const purchaseById = new Map<string, Record<string, any>>();
  for (const purchase of purchases || []) {
    const id = typeof purchase?.id === 'string' ? purchase.id.trim() : '';
    if (id) purchaseById.set(id, purchase);
  }
  return (layers || []).filter((layer) => {
    const camelTenant = typeof layer.tenantId === 'string' && layer.tenantId.trim() ? layer.tenantId.trim() : null;
    const snakeTenant = typeof layer.tenant_id === 'string' && layer.tenant_id.trim() ? layer.tenant_id.trim() : null;
    if ((!camelTenant && !snakeTenant) || (camelTenant && camelTenant !== tenantId) || (snakeTenant && snakeTenant !== tenantId)) return false;
    const camelBranch = typeof layer.branchId === 'string' && layer.branchId.trim() ? layer.branchId.trim() : null;
    const snakeBranch = typeof layer.branch_id === 'string' && layer.branch_id.trim() ? layer.branch_id.trim() : null;
    if (camelBranch || snakeBranch) {
      return (!camelBranch || camelBranch === branchId) && (!snakeBranch || snakeBranch === branchId);
    }
    const refs = [layer.purchase_id, layer.reference_id]
      .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
      .map(value => value.trim());
    if (!refs.length) return false;
    return refs.every(ref => {
      const purchase = purchaseById.get(ref);
      return Boolean(purchase) &&
        (purchase!.tenantId === tenantId || purchase!.tenant_id === tenantId) &&
        (!purchase!.tenantId || purchase!.tenantId === tenantId) &&
        (!purchase!.tenant_id || purchase!.tenant_id === tenantId) &&
        (purchase!.branchId === branchId || purchase!.branch_id === branchId) &&
        (!purchase!.branchId || purchase!.branchId === branchId) &&
        (!purchase!.branch_id || purchase!.branch_id === branchId);
    });
  });
}

export function getFifoUnitCostForQuantity(layers: FifoCostLayer[], requestedQuantity: number): number | null {
  const quantity = Number(requestedQuantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || !Array.isArray(layers) || layers.length === 0) return null;
  const normalized = layers.map((layer, index) => {
    const remaining = Number(layer.quantityRemaining ?? layer.quantity_remaining ?? layer.remainingQty ?? layer.remaining_qty);
    const unitCost = Number(layer.unitCost ?? layer.unit_cost);
    const currency = String(layer.unitCostCurrency ?? layer.unit_cost_currency ?? 'BASE').toUpperCase();
    const createdAt = layer.createdAt ?? layer.created_at;
    const timestamp = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt ?? '').getTime();
    return { layer, index, remaining, unitCost, currency, timestamp };
  }).filter(entry => Number.isFinite(entry.remaining) && entry.remaining > 0);
  if (normalized.length === 0 || normalized.some(entry =>
    !Number.isFinite(entry.unitCost) || entry.unitCost <= 0 || entry.currency !== 'BASE' || !Number.isFinite(entry.timestamp)
  )) return null;
  normalized.sort((left, right) =>
    left.timestamp - right.timestamp ||
    String(left.layer.id ?? left.index).localeCompare(String(right.layer.id ?? right.index))
  );
  let remainingToCost = quantity;
  let totalCost = 0;
  for (const entry of normalized) {
    if (remainingToCost <= 0) break;
    const consumed = Math.min(entry.remaining, remainingToCost);
    totalCost += consumed * entry.unitCost;
    remainingToCost -= consumed;
  }
  if (remainingToCost > 0) return null;
  return totalCost / quantity;
}
