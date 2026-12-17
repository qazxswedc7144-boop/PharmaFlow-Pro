import { matchesReportBranch, type ReportBranchScope } from './reportBranchScope';
import { formatDateEN } from '@/utils/dateFormat';

/** Formats expiry dates only at display/export boundaries; source rows remain unchanged. */
export const formatExpiryDisplayDate = (value: unknown): string => {
  if (value === null || value === undefined || String(value).trim() === '' || String(value).trim() === 'غير محدد') {
    return 'غير محدد';
  }
  return formatDateEN(value, 'غير محدد');
};

export type ReportCostSource = 'FIFO' | 'ITEM_COST' | 'PRODUCT_CURRENT_COST';

export interface FifoCostEntry {
  saleId: string;
  productId: string;
  totalFifoCost: number;
  totalFifoQty: number;
  weightedUnitCost: number;
}

export interface ResolvedItemCost {
  cost: number;
  source: ReportCostSource;
  fifoCoveredQty: number;
  fallbackQty: number;
  fallbackSource?: ReportCostSource;
}

export function resolveInvoiceItemProductId(item: any): string | null {
  const value = item?.product_id || item?.productId;
  return value === null || value === undefined || String(value).trim() === ''
    ? null
    : String(value);
}

export function getMovementBalanceKey(movement: { productId?: string | null; itemName?: string | null }): string {
  return movement.productId
    ? `product:${movement.productId}`
    : `name:${movement.itemName || ''}`;
}

export function calculateRunningBalances<T extends { productId?: string | null; itemName?: string | null; qty: number }>(
  movements: T[]
): Array<T & { balance: number }> {
  const balances = new Map<string, number>();
  return movements.map(movement => {
    const key = getMovementBalanceKey(movement);
    const balance = (balances.get(key) || 0) + (Number(movement.qty) || 0);
    balances.set(key, balance);
    return { ...movement, balance };
  });
}

export function buildFifoCostIndex(logs: any[], tenantId: string | null | undefined): Map<string, FifoCostEntry> {
  const index = new Map<string, FifoCostEntry>();
  if (!tenantId) return index;

  for (const log of logs || []) {
    const logTenantId = log?.tenant_id || log?.tenantId;
    if (!logTenantId || logTenantId !== tenantId) continue;

    const saleIdValue = log?.sale_id || log?.saleId || log?.invoice_id;
    const productIdValue = log?.product_id || log?.item_id;
    if (!saleIdValue || !productIdValue) continue;

    const quantity = Number(log?.quantity_consumed);
    const unitCost = Number(log?.unit_cost ?? log?.unitCost);
    if (!Number.isFinite(quantity) || quantity === 0 || !Number.isFinite(unitCost) || unitCost <= 0) continue;

    const saleId = String(saleIdValue);
    const productId = String(productIdValue);
    const key = JSON.stringify([saleId, productId]);
    const current = index.get(key) || {
      saleId,
      productId,
      totalFifoCost: 0,
      totalFifoQty: 0,
      weightedUnitCost: 0
    };
    current.totalFifoCost += quantity * unitCost;
    current.totalFifoQty += quantity;
    current.weightedUnitCost = current.totalFifoQty !== 0
      ? current.totalFifoCost / current.totalFifoQty
      : 0;
    index.set(key, current);
  }

  for (const [key, entry] of index) {
    if (!Number.isFinite(entry.weightedUnitCost) || entry.totalFifoQty === 0) index.delete(key);
  }
  return index;
}

export function createInvoiceItemCostResolver(fifoIndex: Map<string, FifoCostEntry>) {
  const remainingFifoQty = new Map<string, number>();

  return (saleIdValue: string | null | undefined, item: any, product?: any): ResolvedItemCost => {
    const quantity = Number(item?.qty ?? item?.quantity ?? 0);
    if (!Number.isFinite(quantity) || quantity === 0) {
      return { cost: 0, source: 'PRODUCT_CURRENT_COST', fifoCoveredQty: 0, fallbackQty: 0 };
    }

    const saleId = saleIdValue ? String(saleIdValue) : '';
    const productId = resolveInvoiceItemProductId(item);
    const sign = quantity < 0 ? -1 : 1;
    const absoluteQty = Math.abs(quantity);
    const key = saleId && productId ? JSON.stringify([saleId, productId]) : '';
    const fifo = key ? fifoIndex.get(key) : undefined;

    let fifoCoveredQty = 0;
    let fifoCost = 0;
    if (fifo) {
      const remaining = remainingFifoQty.has(key)
        ? remainingFifoQty.get(key)!
        : Math.abs(fifo.totalFifoQty);
      fifoCoveredQty = Math.min(absoluteQty, Math.max(0, remaining));
      remainingFifoQty.set(key, Math.max(0, remaining - fifoCoveredQty));
      fifoCost = sign * fifoCoveredQty * fifo.weightedUnitCost;
    }

    const fallbackQty = Math.max(0, absoluteQty - fifoCoveredQty);
    if (fallbackQty === 0) {
      return { cost: fifoCost, source: 'FIFO', fifoCoveredQty, fallbackQty };
    }

    const itemUnitCostValue = item?.costPrice ?? item?.unitCost;
    const itemUnitCost = itemUnitCostValue === null || itemUnitCostValue === undefined
      ? Number.NaN
      : Number(itemUnitCostValue);
    const hasItemUnitCost = Number.isFinite(itemUnitCost) && itemUnitCost >= 0;
    const productUnitCost = Number(product?.CostPrice || product?.avgCost || 0);
    const fallbackUnitCost = hasItemUnitCost
      ? itemUnitCost
      : (Number.isFinite(productUnitCost) && productUnitCost >= 0 ? productUnitCost : 0);
    const fallbackSource: ReportCostSource = hasItemUnitCost ? 'ITEM_COST' : 'PRODUCT_CURRENT_COST';

    return {
      cost: fifoCost + sign * fallbackQty * fallbackUnitCost,
      source: fifoCoveredQty > 0 ? 'FIFO' : fallbackSource,
      fifoCoveredQty,
      fallbackQty,
      ...(fifoCoveredQty > 0 ? { fallbackSource } : {})
    };
  };
}

export type ReportReadResult<T> =
  | { status: 'ready'; data: T[] }
  | { status: 'error'; error: unknown };

export async function readReportCollection<T>(reader: () => Promise<T[]>): Promise<ReportReadResult<T>> {
  try {
    const data = await reader();
    return { status: 'ready', data: Array.isArray(data) ? data : [] };
  } catch (error) {
    return { status: 'error', error };
  }
}

export interface ExpiryReportRow {
  id: string;
  productId: string;
  name: string;
  qty: number;
  expiryDate: string;
  batchNumber: string | null;
  daysUntil: number;
  status: 'valid' | 'expiring_soon' | 'expired';
  unit: string;
}

export function buildExpiryReportRows(
  products: any[],
  batches: any[],
  branchInventory: any[],
  scope: ReportBranchScope,
  now: number = Date.now()
): ExpiryReportRow[] {
  if (!scope.tenantId) return [];

  const productMap = new Map<string, any>();
  for (const product of products || []) {
    const productTenant = product?.tenantId || product?.tenant_id;
    if (!productTenant || productTenant !== scope.tenantId || !product?.id) continue;
    productMap.set(String(product.id), product);
  }

  const batchesByProduct = new Map<string, any[]>();
  for (const batch of batches || []) {
    const batchTenant = batch?.tenantId || batch?.tenant_id;
    if (!batchTenant || batchTenant !== scope.tenantId) continue;
    if (!matchesReportBranch(batch?.branchId || batch?.BranchID, scope)) continue;
    if (!(Number(batch?.quantity ?? batch?.Quantity ?? 0) > 0)) continue;
    const productId = batch?.productId || batch?.product_id;
    if (!productId || !productMap.has(String(productId))) continue;
    const list = batchesByProduct.get(String(productId)) || [];
    list.push(batch);
    batchesByProduct.set(String(productId), list);
  }

  const branchStock = new Map<string, number>();
  for (const row of branchInventory || []) {
    const rowTenant = row?.tenantId || row?.tenant_id;
    if (!rowTenant || rowTenant !== scope.tenantId) continue;
    const rowBranch = row?.branchId || row?.BranchID;
    if (!matchesReportBranch(rowBranch, scope)) continue;
    const productId = row?.productId || row?.product_id;
    if (!productId) continue;
    const key = String(productId);
    branchStock.set(key, (branchStock.get(key) || 0) + Number(row?.stockQuantity ?? row?.quantity ?? 0));
  }

  const rows: ExpiryReportRow[] = [];
  for (const [productId, product] of productMap) {
    const productBatches = batchesByProduct.get(productId) || [];
    const base = {
      id: String(product.id),
      productId,
      name: product.Name || product.name || 'بدون اسم',
      unit: product.DefaultUnit || product.defaultUnit || 'قطعة'
    };

    if (productBatches.length > 0) {
      for (const batch of productBatches) {
        const expiryValue = batch.expiryDate ?? batch.expiry_date;
        const expiryDate = expiryValue ? String(expiryValue) : 'غير محدد';
        const daysUntil = expiryValue ? (new Date(expiryValue).getTime() - now) / 86400000 : 9999;
        rows.push({
          ...base,
          id: String(batch.id || `${productId}:${batch.batchId || batch.batchNumber || rows.length}`),
          qty: Number(batch.quantity ?? batch.Quantity ?? 0),
          expiryDate,
          batchNumber: batch.batchNumber || batch.batchId || null,
          daysUntil: Number.isFinite(daysUntil) ? daysUntil : 9999,
          status: !Number.isFinite(daysUntil) || daysUntil > 90 ? 'valid' : daysUntil <= 0 ? 'expired' : 'expiring_soon'
        });
      }
      continue;
    }

    const expiryValue = product.ExpiryDate || product.expiryDate;
    const expiryDate = expiryValue ? String(expiryValue) : 'غير محدد';
    const daysUntil = expiryValue ? (new Date(expiryValue).getTime() - now) / 86400000 : 9999;
    rows.push({
      ...base,
      qty: branchStock.get(productId) || 0,
      expiryDate,
      batchNumber: null,
      daysUntil: Number.isFinite(daysUntil) ? daysUntil : 9999,
      status: !Number.isFinite(daysUntil) || daysUntil > 90 ? 'valid' : daysUntil <= 0 ? 'expired' : 'expiring_soon'
    });
  }
  return rows;
}

export function matchesExpiryDateRange(expiryDate: string, from: string, to: string): boolean {
  if (!from && !to) return true;
  if (!expiryDate || expiryDate === 'غير محدد') return false;
  const expiryTime = new Date(expiryDate).getTime();
  if (!Number.isFinite(expiryTime)) return false;
  if (from && expiryTime < new Date(from).getTime()) return false;
  if (to) {
    const toTime = new Date(to).getTime();
    if (Number.isFinite(toTime) && expiryTime > toTime) return false;
  }
  return true;
}
