import { describe, expect, it } from 'vitest';
import { deduplicatePartnersByName, findPartnerByNormalizedName, normalizePartnerSearchValue } from './partnerSearch';

describe('partner name deduplication', () => {
  it('normalizes Arabic letter variants and whitespace for exact matches', () => {
    expect(normalizePartnerSearchValue('  آلاء   شركة   النور ')).toBe('الاء شركه النور');
    expect(normalizePartnerSearchValue('مدرسة الهدى')).toBe('مدرسه الهدي');
    expect(findPartnerByNormalizedName([{ id: '1', Supplier_Name: 'إدارة  الأدوية' }], 'اداره الادويه').status).toBe('matched');
  });

  it('collapses 10+ identical partner records before limiting and keeps the newest', () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: String(index), Supplier_Name: 'مورد واحد', Phone: '777', Created_At: new Date(2026, 0, index + 1).toISOString()
    }));
    const result = deduplicatePartnersByName(rows);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('11');
  });

  it('excludes deleted and inactive partner records', () => {
    const rows = [
      { id: 'a', Supplier_Name: 'A', Is_Active: false },
      { id: 'b', Supplier_Name: 'B', Is_Active: 0 },
      { id: 'c', Supplier_Name: 'C', Is_Active: 'false' },
      { id: 'd', Supplier_Name: 'D', isActive: false },
      { id: 'e', Supplier_Name: 'E', deletedAt: '2026-01-01' },
      { id: 'f', Supplier_Name: 'F', Is_Active: true }
    ];
    expect(deduplicatePartnersByName(rows).map(row => row.id)).toEqual(['f']);
  });

  it('keeps conflicting identities visible and reports exact-name ambiguity', () => {
    const rows = [
      { id: 'a', Supplier_Name: 'مؤسسة النور', Phone: '777', Tax_Number: 'T1' },
      { id: 'b', Supplier_Name: 'مؤسسه   النور', Phone: '888', Tax_Number: 'T2' }
    ];
    expect(deduplicatePartnersByName(rows)).toHaveLength(2);
    expect(findPartnerByNormalizedName(rows, 'مؤسسة النور').status).toBe('ambiguous');
    expect(findPartnerByNormalizedName([], 'مؤسسة النور').status).toBe('none');
  });
});
