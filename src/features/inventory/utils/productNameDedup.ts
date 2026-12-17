export interface TenantProductNameRecord {
  id?: string; ProductID?: string; name?: string; Name?: string;
  tenantId?: string; tenant_id?: string; deletedAt?: string | null;
  categoryName?: string; category?: string; Category?: string;
}
function getProductNameForDedup(product: TenantProductNameRecord): unknown {
  const canonicalName = String(product.Name ?? '').trim();
  return canonicalName || product.name;
}
export function normalizeProductNameForDedup(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ')
    .toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه');
}
export function findTenantProductByNormalizedName<T extends TenantProductNameRecord>(
  products: T[], name: unknown, tenantId: string, excludeProductId?: string
): T | null {
  const normalizedName = normalizeProductNameForDedup(name);
  if (!normalizedName || !tenantId) return null;
  return products.find(product => {
    const productTenantId = product.tenantId || product.tenant_id;
    const productId = String(product.id || product.ProductID || '');
    return !product.deletedAt && productTenantId === tenantId &&
      productId !== excludeProductId &&
      normalizeProductNameForDedup(getProductNameForDedup(product)) === normalizedName;
  }) || null;
}


type AutocompleteIdentityRecord = TenantProductNameRecord;
const identityValue = (record: AutocompleteIdentityRecord, keys: string[]): string => {
  for (const key of keys) {
    const value = (record as any)[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).normalize('NFKC').trim().toLowerCase().replace(/\\s+/g, ' ');
    }
  }
  return '';
};
const identityFields = [
  ['barcode', 'Barcode'],
  ['sku', 'SKU'],
  ['strength', 'Strength', 'strengthValue'],
  ['dosage', 'Dosage'],
  ['dosageForm', 'DosageForm', 'dosage_form', 'form', 'Form'],
  ['pack', 'Pack', 'packSize', 'PackSize', 'packageSize', 'PackageSize', 'unitSize', 'UnitSize', 'concentration', 'Concentration']
];
const hasConflictingProductIdentity = (left: AutocompleteIdentityRecord, right: AutocompleteIdentityRecord): boolean =>
  identityFields.some(keys => {
    const a = identityValue(left, keys);
    const b = identityValue(right, keys);
    return Boolean(a && b && a !== b);
  });
const autocompleteStock = (product: AutocompleteIdentityRecord, stockMap: Record<string, number>): number =>
  Number(stockMap[String(product.id || product.ProductID || '')] ?? 0);
const isSyncedProduct = (product: AutocompleteIdentityRecord): boolean =>
  (product as any).isSynced === true || (product as any).is_synced === 1 || (product as any).syncStatus === 'SYNCED';
const catalogCompleteness = (product: AutocompleteIdentityRecord): number =>
  ['categoryName', 'categoryId', 'DefaultUnit', 'MinLevel'].filter(key =>
    (product as any)[key] !== undefined && (product as any)[key] !== null && String((product as any)[key]).trim() !== ''
  ).length;

/** Strictly tenant-owned autocomplete candidates, grouped only when pharmaceutical identity does not conflict. */
export function deduplicateTenantAutocompleteProducts<T extends AutocompleteIdentityRecord>(
  products: T[],
  stockMap: Record<string, number>,
  tenantId: string
): T[] {
  if (!tenantId) return [];
  const groups: T[][] = [];
  for (const product of products) {
    const productId = String(product.id || product.ProductID || '');
    if (!productId || product.tenantId !== tenantId || ((product as any).tenant_id && (product as any).tenant_id !== tenantId) || product.deletedAt) continue;
    const normalizedName = normalizeProductNameForDedup(product.Name ?? product.name);
    if (!normalizedName) continue;
    const matchingGroup = groups.find(group => {
      const representative = group[0];
      return Boolean(representative &&
        normalizeProductNameForDedup(representative.Name ?? representative.name) === normalizedName &&
        group.every(member => !hasConflictingProductIdentity(member, product)));
    });
    if (!matchingGroup) {
      groups.push([product]);
      continue;
    }
    const current = matchingGroup[0]!;
    matchingGroup.push(product);
    const candidateStock = autocompleteStock(product, stockMap);
    const currentStock = autocompleteStock(current, stockMap);
    if (
      candidateStock > currentStock ||
      (candidateStock === currentStock && isSyncedProduct(product) && !isSyncedProduct(current)) ||
      (candidateStock === currentStock && isSyncedProduct(product) === isSyncedProduct(current) &&
        catalogCompleteness(product) > catalogCompleteness(current))
    ) {
      matchingGroup[0] = product;
    }
  }
  return groups.flatMap(group => group[0] ? [group[0]] : []);
}
