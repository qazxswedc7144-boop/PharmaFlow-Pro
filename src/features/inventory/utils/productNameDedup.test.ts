import { describe, expect, it } from 'vitest';
import { findTenantProductByNormalizedName, normalizeProductNameForDedup } from './productNameDedup';

describe('normalizeProductNameForDedup', () => {
  it('normalizes Arabic alef variants, taa marbuta, alef maqsura, case and whitespace', () => {
    expect(normalizeProductNameForDedup('  أدوية   آلام  ')).toBe(
      normalizeProductNameForDedup('ادويه الام')
    );
    expect(normalizeProductNameForDedup('Panadol   EXTRA')).toBe('panadol extra');
    expect(normalizeProductNameForDedup('فتى')).toBe('فتي');
  });

  it('matches only within the same tenant and excludes the edited product', () => {
    const products = [
      { id: 'P-1', tenantId: 'TEN-1', Name: 'أموكسيسيلين' },
      { id: 'P-2', tenantId: 'TEN-2', Name: 'اموكسيسيلين' }
    ];
    expect(findTenantProductByNormalizedName(products, 'اموكسيسيلين', 'TEN-1')?.id).toBe('P-1');
    expect(findTenantProductByNormalizedName(products, 'اموكسيسيلين', 'TEN-1', 'P-1')).toBeNull();
    expect(findTenantProductByNormalizedName(products, 'اموكسيسيلين', 'TEN-3')).toBeNull();
  });

  it('keeps genuinely different normalized names distinct', () => {
    expect(normalizeProductNameForDedup('Panadol')).not.toBe(
      normalizeProductNameForDedup('Panadol Extra')
    );
  });
});
