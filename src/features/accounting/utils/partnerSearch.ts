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


function partnerIsInactive(partner: PartnerRecord): boolean {
  if (!partner) return true;
  const legacyActive = partner.Is_Active;
  return legacyActive === false || legacyActive === 0 || legacyActive === 'false' ||
    partner.isActive === false || Boolean(partner.deletedAt);
}

function partnerTimestamp(partner: PartnerRecord): number {
  if (!partner) return 0;
  const value = partner.Updated_At ?? partner.updatedAt ?? partner.Created_At ?? partner.createdAt;
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(String(value ?? ''));
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function partnerIdentityValues(partner: PartnerRecord): { phone: string; taxNumber: string } {
  const phone = normalizePartnerSearchValue(partner?.Phone ?? partner?.phone);
  const taxNumber = normalizePartnerSearchValue(partner?.Tax_Number ?? partner?.taxNumber);
  return { phone, taxNumber };
}

function hasPartnerIdentityConflict(partners: PartnerRecord[]): boolean {
  for (const key of ['phone', 'taxNumber'] as const) {
    const values = new Set(partners.map(partner => partnerIdentityValues(partner)[key]).filter(Boolean));
    if (values.size > 1) return true;
  }
  return false;
}

/** Remove inactive records and collapse only records whose identity metadata agrees. */
export function deduplicatePartnersByName<T extends object>(partners: T[]): T[] {
  const ordered = [...partners]
    .filter(partner => !partnerIsInactive(partner as PartnerRecord))
    .sort((a, b) => partnerTimestamp(b as PartnerRecord) - partnerTimestamp(a as PartnerRecord));
  const groups = new Map<string, T[]>();
  const unnamed: T[][] = [];
  for (const partner of ordered) {
    const key = normalizePartnerSearchValue(resolvePartnerDisplayName(partner as PartnerRecord));
    if (!key) {
      unnamed.push([partner]);
      continue;
    }
    const group = groups.get(key) || [];
    group.push(partner);
    groups.set(key, group);
  }
  return [...groups.values(), ...unnamed].flatMap(group =>
    group.length > 1 && hasPartnerIdentityConflict(group as PartnerRecord[]) ? group : group.slice(0, 1)
  ).sort((a, b) => partnerTimestamp(b as unknown as PartnerRecord) - partnerTimestamp(a as unknown as PartnerRecord));
}

export type PartnerNameMatch<T> =
  | { status: 'none'; partner: null; matches: T[] }
  | { status: 'matched'; partner: T; matches: T[] }
  | { status: 'ambiguous'; partner: null; matches: T[] };

/** Exact normalized-name resolution. Conflicting phone/tax identities are never silently merged. */
export function findPartnerByNormalizedName<T extends object>(
  partners: T[], rawName: string
): PartnerNameMatch<T> {
  const target = normalizePartnerSearchValue(String(rawName ?? '').trim());
  if (!target) return { status: 'none', partner: null, matches: [] };
  const matches = partners.filter(partner =>
    !partnerIsInactive(partner as PartnerRecord) &&
    normalizePartnerSearchValue(resolvePartnerDisplayName(partner as PartnerRecord)) === target
  ).sort((a, b) => partnerTimestamp(b as unknown as PartnerRecord) - partnerTimestamp(a as unknown as PartnerRecord));
  if (matches.length === 0) return { status: 'none', partner: null, matches: [] };
  if (matches.length > 1 && hasPartnerIdentityConflict(matches as PartnerRecord[])) {
    return { status: 'ambiguous', partner: null, matches };
  }
  return { status: 'matched', partner: matches[0]!, matches };
}
