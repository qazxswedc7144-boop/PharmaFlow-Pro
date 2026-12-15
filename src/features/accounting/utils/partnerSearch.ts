import { shouldRunAutocompleteSearch } from '@/utils/autocomplete';
type PartnerRecord = Record<string, unknown> | null | undefined;
export function normalizePartnerSearchValue(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ')
    .toLocaleLowerCase().replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه');
}
export function resolvePartnerDisplayName(partner: PartnerRecord): string {
  if (!partner) return '';
  for (const key of ['Customer_Name','Supplier_Name','name','customer_name','supplier_name']) {
    const value=partner[key];
    if (typeof value==='string' && value.trim()) return value.trim();
  }
  return '';
}
export function resolvePartnerId(partner: PartnerRecord): string {
  if (!partner) return '';
  for (const key of ['id','Customer_ID','Supplier_ID']) {
    const value=partner[key];
    if (typeof value==='string' && value.trim()) return value.trim();
  }
  return '';
}
export function matchesPartnerId(partner: PartnerRecord, id: string | null | undefined): boolean {
  if (!partner || !id) return false;
  const target = String(id).trim();
  return ['id','Customer_ID','Supplier_ID'].some(key =>
    typeof partner[key] === 'string' && String(partner[key]).trim() === target
  );
}
export function matchesPartnerExactSearch(partner: PartnerRecord, query: string | null | undefined): boolean {
  if (!partner || !shouldRunAutocompleteSearch(query)) return false;
  const target = normalizePartnerSearchValue(query);
  return [resolvePartnerDisplayName(partner),partner.id,partner.Customer_ID,partner.Supplier_ID,partner.Phone,partner.phone]
    .some(value => normalizePartnerSearchValue(value) === target);
}
export function filterPartnersForSearch<T extends Record<string, unknown>>(
  partners: T[], query: string | null | undefined
): T[] {
  if (!shouldRunAutocompleteSearch(query)) return partners.filter(partner => Number(partner.balance || 0) > 0);
  return partners.filter(partner => matchesPartnerSearch(partner, query));
}
export function matchesPartnerSearch(partner: PartnerRecord, query: string | null | undefined): boolean {
  if (!shouldRunAutocompleteSearch(query)) return false;
  const q=normalizePartnerSearchValue(query);
  if (!q) return false;
  return [resolvePartnerDisplayName(partner),partner?.id,partner?.Customer_ID,partner?.Supplier_ID,partner?.Phone,partner?.phone]
    .some(value=>normalizePartnerSearchValue(value).includes(q));
}
