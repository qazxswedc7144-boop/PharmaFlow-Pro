import { describe, expect, it } from 'vitest';
import {
  filterPartnersForSearch,
  matchesPartnerExactSearch,
  matchesPartnerId,
  matchesPartnerSearch,
  resolvePartnerDisplayName,
  resolvePartnerId
} from './partnerSearch';

describe('partner search and display compatibility', () => {
  it('resolves customer and supplier names and IDs from legacy and canonical fields', () => {
    expect(resolvePartnerDisplayName({ Customer_Name: 'عميل' })).toBe('عميل');
    expect(resolvePartnerDisplayName({ supplier_name: 'مورد' })).toBe('مورد');
    expect(resolvePartnerDisplayName({ name: 'Partner' })).toBe('Partner');
    expect(resolvePartnerId({ Customer_ID: 'C-1' })).toBe('C-1');
    expect(resolvePartnerId({ Supplier_ID: 'S-1' })).toBe('S-1');
    expect(resolvePartnerId({ id: 'P-1' })).toBe('P-1');
    expect(matchesPartnerId({ id: 'P-1', Customer_ID: 'C-1' }, 'C-1')).toBe(true);
  });

  it('matches from the first character across normalized name, ID and phone', () => {
    const partner = { Customer_Name: 'أحمد   علي', Customer_ID: 'CUS-42', Phone: '777123456' };
    expect(matchesPartnerSearch(partner, 'أ')).toBe(true);
    expect(matchesPartnerSearch(partner, 'cus-')).toBe(true);
    expect(matchesPartnerSearch(partner, '777')).toBe(true);
    expect(matchesPartnerSearch(partner, 'غير موجود')).toBe(false);
    expect(matchesPartnerExactSearch(partner, 'CUS-42')).toBe(true);
    expect(matchesPartnerExactSearch(partner, 'CUS')).toBe(false);
  });

  it('shows searched zero-balance partners but defaults to positive balances when search is empty', () => {
    const partners = [{ name: 'عميل صفر', balance: 0 }, { name: 'عميل مدين', balance: 10 }];
    expect(filterPartnersForSearch(partners, '').map(p => p.name)).toEqual(['عميل مدين']);
    expect(filterPartnersForSearch(partners, 'عميل صفر').map(p => p.name)).toEqual(['عميل صفر']);
  });

  it('does not search for empty or whitespace-only input', () => {
    expect(matchesPartnerSearch({ name: 'عميل' }, '   ')).toBe(false);
  });
});
