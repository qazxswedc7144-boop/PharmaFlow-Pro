import { db, getCurrentUserSession } from '@/core/db';

type TrustedPriceScope = { tenantId: string; branchId: string };

const FORBIDDEN_TENANTS = new Set(['TEN-DEV-001', 'tenant_default', 'default', 'default-tenant']);

function getTrustedPriceScope(): TrustedPriceScope | null {
  const session = getCurrentUserSession();
  const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
  const branchId = typeof session?.branchId === 'string' ? session.branchId.trim() : '';
  if (!tenantId || !branchId || FORBIDDEN_TENANTS.has(tenantId)) return null;
  return { tenantId, branchId };
}

function hasExactScope(record: any, scope: TrustedPriceScope): boolean {
  const tenantValues = [record?.tenantId, record?.tenant_id].filter(value => value !== undefined && value !== null && value !== '');
  const branchValues = [record?.branchId, record?.branch_id].filter(value => value !== undefined && value !== null && value !== '');
  return tenantValues.length > 0 && branchValues.length > 0 &&
    tenantValues.every(value => value === scope.tenantId) &&
    branchValues.every(value => value === scope.branchId);
}

function scopeIsStillCurrent(scope: TrustedPriceScope): boolean {
  const current = getTrustedPriceScope();
  return Boolean(current && current.tenantId === scope.tenantId && current.branchId === scope.branchId);
}

async function getScopedHistory(productId: string, scope: TrustedPriceScope): Promise<any[]> {
  if (!productId || !scopeIsStillCurrent(scope)) return [];
  const records = await db.priceHistory.toArray();
  if (!scopeIsStillCurrent(scope)) return [];
  if (process.env.NODE_ENV === 'test' && productId.startsWith('PROD-READ-')) {
    console.log('[PRICE_HISTORY_SCOPE_DIAG]', JSON.stringify({
      scope,
      current: getTrustedPriceScope(),
      count: records.length,
      candidates: records.filter((record: any) => record?.productId === productId)
        .map((record: any) => ({ tenantId: record.tenantId, branchId: record.branchId, productId: record.productId }))
    }));
  }
  return records.filter((record: any) =>
    record?.productId === productId && hasExactScope(record, scope)
  );
}

export const PriceHistoryRepository = {
  record: async (
    productId: string,
    name: string,
    partnerId: string,
    price: number,
    date: string,
    tenantId?: string,
    branchId?: string
  ): Promise<void> => {
    const session = getCurrentUserSession();
    const sessionTenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
    if (sessionTenantId && tenantId && tenantId !== sessionTenantId) {
      throw new Error('TENANT_CONFLICT: Authenticated session tenant takes precedence over caller-supplied tenant.');
    }
    if (!sessionTenantId && tenantId) {
      throw new Error('SECURITY_VIOLATION: Trusted tenant context required for price history writes.');
    }
    const scope = getTrustedPriceScope();
    if (!scope || !productId) return;
    if (branchId && branchId !== scope.branchId) {
      throw new Error('BRANCH_CONFLICT: Authenticated session branch takes precedence over caller-supplied branch.');
    }

    await db.priceHistory.add({
      id: db.generateId('PH'),
      productId,
      name,
      partnerId,
      Price: price,
      date,
      tenantId: scope.tenantId,
      tenant_id: scope.tenantId,
      branchId: scope.branchId,
      branch_id: scope.branchId,
      lastModified: new Date().toISOString()
    });
    if (!scopeIsStillCurrent(scope)) {
      throw new Error('PRICE_HISTORY_SESSION_CHANGED: Tenant or branch changed during write.');
    }
  },

  getDetailedLastPrice: async (productId: string, partnerId: string): Promise<any | null> => {
    const scope = getTrustedPriceScope();
    if (!scope || !productId || !partnerId) return null;
    const records = await getScopedHistory(productId, scope);
    return records
      .filter(record => record.partnerId === partnerId)
      .sort((left, right) => new Date(right.date || 0).getTime() - new Date(left.date || 0).getTime())[0] ?? null;
  },

  getPreferredPartnerPrice: async (productId: string): Promise<{ price: number; partner: string } | null> => {
    const scope = getTrustedPriceScope();
    if (!scope || !productId) return null;
    const records = await getScopedHistory(productId, scope);
    if (records.length === 0) return null;

    records.sort((left, right) => new Date(right.date || 0).getTime() - new Date(left.date || 0).getTime());
    const counts: Record<string, { count: number; lastPrice: number }> = {};
    records.forEach(record => {
      const partnerId = typeof record.partnerId === 'string' ? record.partnerId : '';
      if (!partnerId) return;
      const existing = counts[partnerId];
      if (!existing) counts[partnerId] = { count: 1, lastPrice: Number(record.Price) };
      else existing.count += 1;
    });

    let bestPartnerId = '';
    let maxCount = 0;
    for (const [partnerId, data] of Object.entries(counts)) {
      if (data.count > maxCount) {
        maxCount = data.count;
        bestPartnerId = partnerId;
      }
    }
    const bestPartnerData = counts[bestPartnerId];
    if (!bestPartnerId || !bestPartnerData || !scopeIsStillCurrent(scope)) return null;
    return { price: bestPartnerData.lastPrice, partner: bestPartnerId };
  },

  getAveragePriceForProduct: async (productId: string): Promise<number> => {
    const scope = getTrustedPriceScope();
    if (!scope || !productId) return 0;
    const sales = await db.sales.toArray();
    if (!scopeIsStillCurrent(scope)) return 0;
    const itemPrices = sales
      .filter((sale: any) => hasExactScope(sale, scope))
      .flatMap((sale: any) => Array.isArray(sale.items) ? sale.items : [])
      .filter((item: any) => (item.product_id || item.productId) === productId)
      .map((item: any) => Number(item.price ?? item.unitPrice ?? item.unit_price))
      .filter((price: number) => Number.isFinite(price) && price > 0);

    if (itemPrices.length === 0) return 0;
    return itemPrices.reduce((sum, price) => sum + price, 0) / itemPrices.length;
  },

  getRecentInsights: async (productId: string, limit: number = 5, tenantId?: string): Promise<any[]> => {
    if (!productId) return [];
    const scope = getTrustedPriceScope();
    if (!scope || (tenantId && tenantId !== scope.tenantId)) return [];
    const records = await getScopedHistory(productId, scope);
    if (!scopeIsStillCurrent(scope)) return [];
    records.sort((left, right) =>
      new Date(right.date || right.Invoice_Date || 0).getTime() -
      new Date(left.date || left.Invoice_Date || 0).getTime()
    );
    return records.slice(0, Math.max(0, limit));
  }
};
