import { describe, expect, it } from 'vitest';
import { assessBelowCostSale, getFifoUnitCostForQuantity } from './belowCostSalePolicy';

describe('below-cost sale policy', () => {
  it('detects a positive sale price below the FIFO valuation cost', () => {
    expect(assessBelowCostSale(8, 10, false)).toMatchObject({
      isBelowCost: true, requiresOverride: true, canProceed: false
    });
  });

  it('allows an explicitly authorized sales.price.override without suppressing the warning', () => {
    expect(assessBelowCostSale(8, 10, true)).toMatchObject({
      isBelowCost: true, requiresOverride: false, canProceed: true
    });
  });

  it('does not warn when sale price is equal to or above cost', () => {
    expect(assessBelowCostSale(10, 10, false).isBelowCost).toBe(false);
    expect(assessBelowCostSale(12, 10, false).canProceed).toBe(true);
  });

  it('does not infer a below-cost violation when price or cost is unavailable', () => {
    expect(assessBelowCostSale(0, 10, false).isBelowCost).toBe(false);
    expect(assessBelowCostSale(8, null, false).isBelowCost).toBe(false);
  });

  it('uses FIFO receipt order, not FEFO expiry order, to calculate the cost for the requested quantity', () => {
    const layers = [
      { quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01', expiryDate: '2027-12-31' },
      { quantityRemaining: 4, unitCost: 20, createdAt: '2026-02-01', expiryDate: '2026-12-31' }
    ];
    expect(getFifoUnitCostForQuantity(layers, 3)).toBeCloseTo(13.333333, 5);
  });

  it('returns null when FIFO layers cannot cover the requested quantity', () => {
    expect(getFifoUnitCostForQuantity([
      { quantityRemaining: 1, unitCost: 10, createdAt: '2026-01-01' }
    ], 2)).toBeNull();
  });
});
