import { describe, expect, it } from 'vitest';
import { assessBelowCostSale, getFifoUnitCostForQuantity, selectValuationLayersForBranch } from './belowCostSalePolicy';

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

  it('blocks a 1,200 sale against a 1,500 FIFO cost unless override is authorized', () => {
    expect(assessBelowCostSale(1200, 1500, false)).toMatchObject({
      isBelowCost: true, requiresOverride: true, canProceed: false
    });
    expect(assessBelowCostSale(1200, 1500, true)).toMatchObject({
      isBelowCost: true, requiresOverride: false, canProceed: true
    });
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
  it('selects explicitly tagged layers only for the requested tenant and branch', () => {
    const layers = [
      { id: 'current', tenantId: 'tenant-a', branchId: 'branch-a', quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01' },
      { id: 'other-branch', tenantId: 'tenant-a', branchId: 'branch-b', quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01' },
      { id: 'other-tenant', tenantId: 'tenant-b', branchId: 'branch-a', quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01' },
      { id: 'conflicting-tenant-aliases', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a', quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01' }
    ];
    expect(selectValuationLayersForBranch(layers, [], 'tenant-a', 'branch-a').map(layer => layer.id)).toEqual(['current']);
  });

  it('accepts an untagged legacy layer only when its purchase proves tenant and branch ownership', () => {
    const legacy = [
      { id: 'owned', tenantId: 'tenant-a', reference_id: 'purchase-a', quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01' },
      { id: 'wrong-branch', tenantId: 'tenant-a', reference_id: 'purchase-b', quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01' },
      { id: 'unverified', tenantId: 'tenant-a', reference_id: 'missing', quantityRemaining: 2, unitCost: 10, createdAt: '2026-01-01' }
    ];
    const purchases = [
      { id: 'purchase-a', tenantId: 'tenant-a', branchId: 'branch-a' },
      { id: 'purchase-b', tenantId: 'tenant-a', branchId: 'branch-b' },
      { id: 'purchase-conflict', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a' }
    ];
    expect(selectValuationLayersForBranch(legacy, purchases, 'tenant-a', 'branch-a').map(layer => layer.id)).toEqual(['owned']);
  });

  it('fails closed for missing or wildcard tenant and branch context', () => {
    const layers = [{ id: 'layer', tenantId: 'tenant-a', branchId: 'branch-a' }];
    expect(selectValuationLayersForBranch(layers, [], '', 'branch-a')).toEqual([]);
    expect(selectValuationLayersForBranch(layers, [], 'tenant-a', '*')).toEqual([]);
  });

});
