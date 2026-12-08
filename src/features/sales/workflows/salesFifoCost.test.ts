import { describe, expect, it } from 'vitest';
import { aggregateInventoryMutationCosts } from './salesFifoCost';

describe('aggregateInventoryMutationCosts', () => {
  it('reconstructs total FIFO cost from weighted unit costs and consumed quantities', () => {
    // FIFO layers: 2 × 10 + 3 × 20 = 80; engine returns weighted unit cost 16.
    const result = aggregateInventoryMutationCosts([
      { productId: 'PRODUCT-001', calculatedCost: 16, delta: -5 },
      { productId: 'PRODUCT-002', calculatedCost: 7, delta: -2 }
    ]);

    expect(result.totalCost).toBe(94);
    expect(result.itemCosts).toEqual({
      'PRODUCT-001': 80,
      'PRODUCT-002': 14
    });
    expect(result.currency).toBe('BASE');
  });

  it('uses absolute quantity for returned stock mutations as well as sale issues', () => {
    const result = aggregateInventoryMutationCosts([
      { productId: 'PRODUCT-RETURN-001', calculatedCost: 16, delta: 5 }
    ]);

    expect(result.totalCost).toBe(80);
    expect(result.itemCosts['PRODUCT-RETURN-001']).toBe(80);
    expect(result.currency).toBe('BASE');
  });
});
