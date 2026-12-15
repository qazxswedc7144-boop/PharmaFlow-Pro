import { describe, expect, it } from 'vitest';
import { normalizeProductNameForDedup } from './productNameDedup';

describe('normalizeProductNameForDedup', () => {
  it('normalizes Arabic alef variants, taa marbuta, alef maqsura, case and whitespace', () => {
    expect(normalizeProductNameForDedup('  أدوية   آلام  ')).toBe(
      normalizeProductNameForDedup('ادويه الام')
    );
    expect(normalizeProductNameForDedup('Panadol   EXTRA')).toBe('panadol extra');
    expect(normalizeProductNameForDedup('فتى')).toBe('فتي');
  });

  it('keeps genuinely different normalized names distinct', () => {
    expect(normalizeProductNameForDedup('Panadol')).not.toBe(
      normalizeProductNameForDedup('Panadol Extra')
    );
  });
});
