import { db, getCurrentUserSession } from '@/core/db';
import type { InvoiceItem, ItemUsageLog } from '@/types';
import { PriceHistoryRepository } from '@/database/repositories/PriceHistoryRepository';

interface SuggestedPriceResult {
  suggestedPrice: number | null;
  basis: 'partner' | 'preferred' | 'average' | 'none';
  insight?: string;
}

type TrustedPriceScope = { tenantId: string; branchId: string; userId?: string };

function getTrustedPriceScope(): TrustedPriceScope | null {
  const session = getCurrentUserSession();
  const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
  const branchId = typeof session?.branchId === 'string' ? session.branchId.trim() : '';
  if (!tenantId || !branchId) return null;
  return {
    tenantId,
    branchId,
    userId: typeof session?.userId === 'string' ? session.userId.trim() : undefined
  };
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

function getLineProductId(item: any): string {
  return String(item?.product_id ?? item?.productId ?? item?.ProductID ?? '');
}

function getInvoiceItems(record: any): any[] {
  if (Array.isArray(record?.items)) return record.items;
  if (Array.isArray(record?.Items)) return record.Items;
  return [];
}

function getRecordDate(record: any): string {
  return String(record?.date ?? record?.Date ?? record?.createdAt ?? record?.created_at ?? '');
}

function isInvalidRecord(record: any): boolean {
  const status = String(record?.documentStatus ?? record?.document_status ?? record?.InvoiceStatus ?? record?.invoiceStatus ?? record?.status ?? '').toUpperCase();
  return record?.isReturn === true || ['VOID', 'CANCELLED', 'CANCELED', 'DRAFT', 'DELETED'].includes(status);
}

function emptyResult(): SuggestedPriceResult {
  return { suggestedPrice: null, basis: 'none' };
}

/**
 * Price Intelligence reads and writes are restricted to the active tenant and branch.
 * Product master prices are intentionally not used: catalog products are shared
 * across branches, while operational prices are branch-owned.
 */
export const priceIntelligenceService = {
  async recordInvoiceUsage(items: InvoiceItem[], type: 'SALE' | 'PURCHASE', partnerId: string, userId: string): Promise<void> {
    const scope = getTrustedPriceScope();
    if (!scope || !Array.isArray(items)) return;

    const timestamp = new Date().toISOString();
    for (const item of items) {
      if (!scopeIsStillCurrent(scope)) return;
      const productId = item.product_id || (item as any).productId;
      if (!productId) continue;

      await PriceHistoryRepository.record(
        productId,
        item.name || (item as any).productName || 'صنف',
        partnerId,
        item.price,
        timestamp,
        scope.tenantId,
        scope.branchId
      );

      if (!scopeIsStillCurrent(scope)) return;
      const logEntry = {
        id: db.generateId('USG'),
        productId,
        timestamp,
        type,
        partnerId,
        userId: scope.userId || userId,
        qty: item.qty,
        price: item.price,
        tenantId: scope.tenantId,
        tenant_id: scope.tenantId,
        branchId: scope.branchId,
        branch_id: scope.branchId
      } as ItemUsageLog;

      await db.itemUsageLog.add(logEntry);
      if (!scopeIsStillCurrent(scope)) return;
    }
  },

  async getSuggestedPrice(productId: string, type: 'SALE' | 'PURCHASE', partnerId?: string): Promise<SuggestedPriceResult> {
    if (!productId) return emptyResult();
    const scope = getTrustedPriceScope();
    if (!scope) return emptyResult();

    let allInvoices: any[];
    let legacySales: any[];
    let legacyPurchases: any[];
    try {
      [allInvoices, legacySales, legacyPurchases] = await Promise.all([
        db.invoices.toArray(),
        db.sales.toArray(),
        db.purchases.toArray()
      ]);
    } catch {
      return emptyResult();
    }
    if (!scopeIsStillCurrent(scope)) return emptyResult();

    const matchingRecords: Array<{ price: number; date: string; partnerId?: string }> = [];
    for (const invoice of allInvoices.filter(record => hasExactScope(record, scope))) {
      if (isInvalidRecord(invoice)) continue;
      const invoiceType = String(invoice.type || invoice.entityType || '').toUpperCase();
      if (invoiceType !== type) continue;
      for (const item of getInvoiceItems(invoice)) {
        if (getLineProductId(item) !== productId) continue;
        const price = Number(item?.price ?? item?.unitPrice ?? item?.unit_price);
        if (Number.isFinite(price) && price > 0) {
          matchingRecords.push({ price, date: getRecordDate(invoice), partnerId: invoice.partnerId || invoice.partner_id });
        }
      }
    }

    const legacyRecords = type === 'SALE' ? legacySales : legacyPurchases;
    for (const record of legacyRecords.filter(row => hasExactScope(row, scope))) {
      if (isInvalidRecord(record)) continue;
      for (const item of getInvoiceItems(record)) {
        if (getLineProductId(item) !== productId) continue;
        const price = Number(item?.price ?? item?.unitPrice ?? item?.unit_price);
        if (Number.isFinite(price) && price > 0) {
          matchingRecords.push({
            price,
            date: getRecordDate(record),
            partnerId: type === 'SALE'
              ? record.customerId || record.customer_id || record.partnerId
              : record.supplierId || record.supplier_id || record.partnerId
          });
        }
      }
    }

    matchingRecords.sort((left, right) =>
      new Date(right.date || 0).getTime() - new Date(left.date || 0).getTime()
    );
    if (!scopeIsStillCurrent(scope)) return emptyResult();

    if (partnerId) {
      const partnerMatch = matchingRecords.find(record => record.partnerId === partnerId);
      if (partnerMatch) {
        return {
          suggestedPrice: partnerMatch.price,
          basis: 'partner',
          insight: `آخر سعر فعلي مع هذا الشريك: ${partnerMatch.price}`
        };
      }
    }

    const latest = matchingRecords[0];
    if (latest) {
      return {
        suggestedPrice: latest.price,
        basis: 'preferred',
        insight: `آخر سعر ${type === 'SALE' ? 'بيع' : 'شراء'} مسجل: ${latest.price}`
      };
    }

    if (partnerId) {
      const partnerLast = await PriceHistoryRepository.getDetailedLastPrice(productId, partnerId);
      if (!scopeIsStillCurrent(scope)) return emptyResult();
      if (partnerLast && hasExactScope(partnerLast, scope)) {
        return {
          suggestedPrice: Number(partnerLast.Price),
          basis: 'partner',
          insight: `آخر سعر تم التعامل به مع ${partnerId}`
        };
      }
    }

    const preferred = await PriceHistoryRepository.getPreferredPartnerPrice(productId);
    if (!scopeIsStillCurrent(scope)) return emptyResult();
    if (preferred) {
      return {
        suggestedPrice: preferred.price,
        basis: 'preferred',
        insight: `السعر المقترح (${preferred.partner})`
      };
    }

    const average = await PriceHistoryRepository.getAveragePriceForProduct(productId);
    if (!scopeIsStillCurrent(scope)) return emptyResult();
    if (average > 0) {
      return {
        suggestedPrice: average,
        basis: 'average',
        insight: 'متوسط السعر التاريخي للفرع الحالي'
      };
    }

    return emptyResult();
  }
};
