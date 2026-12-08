export interface InventoryMutationCostRow {
  productId: string;
  calculatedCost?: number;
  delta?: number;
}

/**
 * UnifiedInventoryMutationEngine returns calculatedCost as a per-unit value.
 * Convert its mutation rows into document-level totals for accounting.
 */
export function aggregateInventoryMutationCosts(results: InventoryMutationCostRow[]): {
  totalCost: number;
  itemCosts: Record<string, number>;
  currency: 'BASE';
} {
  const itemCosts: Record<string, number> = {};
  let totalCost = 0;

  for (const result of results) {
    const unitCost = Number(result.calculatedCost) || 0;
    const quantity = Math.abs(Number(result.delta) || 0);
    const lineCost = unitCost * quantity;

    itemCosts[result.productId] = (itemCosts[result.productId] || 0) + lineCost;
    totalCost += lineCost;
  }

  return { totalCost, itemCosts, currency: 'BASE' };
}
