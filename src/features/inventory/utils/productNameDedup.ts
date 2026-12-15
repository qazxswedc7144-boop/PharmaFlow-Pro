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
