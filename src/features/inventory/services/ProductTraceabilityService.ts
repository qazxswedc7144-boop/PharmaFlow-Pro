import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { normalizeToISODate } from '@/utils/expiryUtils';
import { InventoryReconciliationService, ProductReconciliationAudit } from './InventoryReconciliationService';

export interface SupplierPurchaseRecord {
  invoiceId: string;
  supplierId: string;
  supplierName: string;
  date: string;
  qty: number;
  price: number;
  total: number;
  status: string;
  batchNumber?: string;
  expiryDate?: string;
}

export interface CustomerSaleRecord {
  invoiceId: string;
  customerId: string;
  customerName: string;
  date: string;
  qty: number;
  price: number;
  total: number;
  status: string;
}

export interface ProductMovementRecord {
  id: string;
  date: string;
  createdAt?: string;
  type: 'PURCHASE' | 'SALE' | 'PURCHASE_RETURN' | 'SALE_RETURN' | 'ADJUSTMENT' | 'TRANSFER';
  documentId: string;
  partyName: string;
  quantityChange: number;
  unitPrice?: number;
  balanceAfter?: number;
  notes?: string;
  batchNumber?: string;
  expiryDate?: string;
}

export interface ProductTraceabilitySummary {
  productId: string;
  productName: string;
  categoryName: string;
  totalPurchasedQty: number;
  totalSoldQty: number;
  totalReturnedPurchaseQty: number;
  totalReturnedSaleQty: number;
  remainingStock: number;
  minLevel: number;
  lastPurchaseCost: number;
  averagePurchaseCost: number;
  lastSellingPrice: number;
  suppliers: SupplierPurchaseRecord[];
  customers: CustomerSaleRecord[];
  movements: ProductMovementRecord[];
  batches: Array<{
    batchNumber: string;
    expiryDate: string;
    remainingQty: number;
    costPrice?: number;
  }>;
  reconciliation: ProductReconciliationAudit;
}

export type TraceabilityScope = { tenantId: string; branchId: string };

const normalizeTraceabilityId = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim();
  return normalized || null;
};

const resolveConsistentTraceabilityId = (values: unknown[]): string | null => {
  const populated = values
    .map(normalizeTraceabilityId)
    .filter((value): value is string => value !== null);
  if (populated.length === 0) return null;
  const unique = new Set(populated);
  return unique.size === 1 ? (populated[0] ?? null) : null;
};

function getTrustedTraceabilityScope(): TraceabilityScope {
  const session = TokenProvider.getCurrentSession();
  const tenantId = resolveConsistentTraceabilityId([
    session.tenantId, session.user?.tenantId, session.user?.tenant_id
  ]);
  const branchId = resolveConsistentTraceabilityId([
    session.branchId, session.user?.branchId, session.user?.branch_id
  ]);
  if (!session.isAuthenticated || !tenantId || !branchId ||
      ['TEN-DEV-001', 'tenant_default', 'default', 'default-tenant'].includes(tenantId) ||
      ['BR-MAIN', 'branch_default'].includes(branchId)) {
    throw new Error('TRUSTED_INVENTORY_SCOPE_REQUIRED: authenticated tenant and branch are required.');
  }
  return { tenantId, branchId };
}
const inTraceScope = (record: any, scope: TraceabilityScope) =>
  (record?.tenantId || record?.tenant_id) === scope.tenantId &&
  (record?.branchId || record?.branch_id) === scope.branchId;
const notDeletedTraceRecord = (record: any) => !record?.isDeleted && !record?.deletedAt && !record?.deleted_at;

const resolveCreatedAt = (...values: unknown[]): string | undefined => {
  const value = values.find(candidate => candidate instanceof Date || (typeof candidate === 'string' && candidate.trim()));
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : undefined;
};

const resolveLayerAliases = (record: any, aliases: string[]) =>
  resolveConsistentTraceabilityId(aliases.map(alias => record?.[alias]));

export function isScopedProductInventoryLayer(
  layer: any,
  productId: string,
  scope: TraceabilityScope
): boolean {
  if (!layer || !notDeletedTraceRecord(layer)) return false;

  const tenantId = resolveLayerAliases(layer, ['tenantId', 'tenant_id']);
  const branchId = resolveLayerAliases(layer, ['branchId', 'branch_id']);
  const layerProductId = resolveLayerAliases(layer, ['productId', 'product_id', 'item_id']);

  return tenantId === normalizeTraceabilityId(scope.tenantId) &&
    branchId === normalizeTraceabilityId(scope.branchId) &&
    layerProductId === normalizeTraceabilityId(productId);
}

/**
 * inventory_layers has no product_id index in the active Dexie schema.
 * This intentionally scans the object store and filters in memory; read errors
 * are allowed to propagate so an unavailable database is never reported as empty stock.
 */
export async function readScopedProductInventoryLayers(
  table: { toArray: () => Promise<any[]> },
  productId: string,
  scope: TraceabilityScope
): Promise<any[]> {
  const layers = await table.toArray();
  return layers.filter(layer => isScopedProductInventoryLayer(layer, productId, scope));
}

export const classifyTraceabilityInvoice = (inv: any) => {
  const type = String(inv?.type || '').toUpperCase();
  return {
    isPurchase: type === 'PURCHASE' || type === 'PURCHASE_RETURN' || type === 'RETURN_PURCHASE' || inv?.entityType === 'PURCHASE',
    isSale: type === 'SALE' || type === 'SALE_RETURN' || type === 'RETURN_SALE' || inv?.entityType === 'SALE',
    isReturn: Boolean(inv?.isReturn) || inv?.invoiceType === 'مرتجع' ||
      ['PURCHASE_RETURN', 'RETURN_PURCHASE', 'SALE_RETURN', 'RETURN_SALE'].includes(type)
  };
};

export class ProductTraceabilityService {
  /**
   * Builds an authoritative, multi-source trace for a single product.
   * Leverages unified invoices, invoiceItems, stock movements, and inventory layers.
   */
  static async getProductTraceability(productId: string): Promise<ProductTraceabilitySummary> {
    if (!productId) {
      throw new Error("Product ID is required for traceability lookup");
    }

    const scope = getTrustedTraceabilityScope();
    // Product master data is organization-level.
    const product = await db.products.get(productId);
    if (!product || ((product as any).tenantId || (product as any).tenant_id) !== scope.tenantId) throw new Error('PRODUCT_NOT_FOUND_OR_OUT_OF_TENANT_SCOPE');
    const productName = product?.name || product?.Name || 'صنف';
    const categoryName = product?.categoryName || (product as any)?.category || 'عام';
    const minLevel = product?.MinLevel ?? (product as any)?.minStockLevel ?? 5;
    let currentStock = 0;

    // 2. Fetch all purchases and sales involving this product from unified invoices & legacy tables
    const [rawInvoices, rawLegacySales, rawLegacyPurchases, rawSuppliers, rawCustomers, rawTransactions, rawLayers, rawWarehouseStocks] = await Promise.all([
      db.invoices.toArray(), db.sales.toArray(), db.purchases.toArray(),
      db.suppliers.toArray(), db.customers.toArray(),
      db.inventoryTransactions.where('productId').equals(productId).toArray(),
      readScopedProductInventoryLayers(db.inventory_layers, productId, scope),
      db.warehouseStock.where('productId').equals(productId).toArray()
    ]);
    const allInvoices = rawInvoices.filter((r: any) => inTraceScope(r, scope) && notDeletedTraceRecord(r));
    const legacySales = rawLegacySales.filter((r: any) => inTraceScope(r, scope) && notDeletedTraceRecord(r));
    const legacyPurchases = rawLegacyPurchases.filter((r: any) => inTraceScope(r, scope) && notDeletedTraceRecord(r));
    const suppliers = rawSuppliers.filter((r: any) => (r.tenantId || r.tenant_id) === scope.tenantId);
    const customers = rawCustomers.filter((r: any) => (r.tenantId || r.tenant_id) === scope.tenantId);
    const inventoryTransactions = rawTransactions.filter((r: any) => inTraceScope(r, scope) && notDeletedTraceRecord(r));
    const inventoryLayers = rawLayers;
    const branchStocks = rawWarehouseStocks.filter((r: any) => inTraceScope(r, scope) && notDeletedTraceRecord(r));
    currentStock = branchStocks.reduce((sum: number, stock: any) => sum + Number(stock.quantity ?? stock.Quantity ?? stock.stock ?? 0), 0);

    const supplierMap = new Map<string, string>();
    suppliers.forEach((s: any) => {
      const sId = s.Supplier_ID || s.id;
      const sName = s.Supplier_Name || s.name || s.supplierName;
      if (sId && sName) supplierMap.set(String(sId), sName);
    });

    const customerMap = new Map<string, string>();
    customers.forEach((c: any) => {
      const cId = c.Customer_ID || c.id;
      const cName = c.Customer_Name || c.name || c.Supplier_Name;
      if (cId && cName) customerMap.set(String(cId), cName);
    });

    // Deduplicate unified and legacy documents using every known document key.
    const invoiceMap = new Map<string, any>();
    const seenInvoiceKeys = new Set<string>();
    const invoiceKeys = (record: any) => [
      record.id, record.invoiceId, record.invoice_id, record.purchase_id,
      record.SaleID, record.invoice_number, record.invoiceNumber
    ].filter(value => value !== undefined && value !== null && String(value).trim()).map(String);
    const addInvoice = (record: any, fallbackType?: string) => {
      const keys = invoiceKeys(record);
      if (!keys.length || keys.some(key => seenInvoiceKeys.has(key))) return;
      const id = keys[0];
      if (!id) return;
      invoiceMap.set(id, fallbackType ? { ...record, type: record.type || record.entityType || fallbackType } : record);
      keys.forEach(key => seenInvoiceKeys.add(key));
    };
    allInvoices.forEach((record: any) => addInvoice(record));
    legacyPurchases.forEach((record: any) => addInvoice(record, 'PURCHASE'));
    legacySales.forEach((record: any) => addInvoice(record, 'SALE'));

    const supplierRecords: SupplierPurchaseRecord[] = [];
    const customerRecords: CustomerSaleRecord[] = [];
    const movements: ProductMovementRecord[] = [];

    let totalPurchased = 0;
    let totalSold = 0;
    let totalReturnedPurchase = 0;
    let totalReturnedSale = 0;
    let lastPurchaseCost = product?.LastPurchasePrice || product?.CostPrice || 0;
    let totalPurchaseCostSum = 0;
    let totalPurchaseCostQty = 0;
    let lastSellingPrice = product?.UnitPrice || product?.price || 0;
    let latestPurchaseDate = '';
    let latestSaleDate = '';

    // Iterate through all invoices to extract item-level movements
    for (const inv of invoiceMap.values()) {
      const items = inv.items || [];
      if (!Array.isArray(items)) continue;

      const { isPurchase, isSale, isReturn } = classifyTraceabilityInvoice(inv);
      const status = String(inv.documentStatus || inv.invoiceStatus || inv.InvoiceStatus || inv.status || 'POSTED').toUpperCase();
      const invDate = inv.date || inv.Date || inv.createdAt || '';
      const invCreatedAt = resolveCreatedAt(inv.createdAt, inv.created_at, inv.Created_At);
      const docId = inv.invoice_number || inv.invoiceNumber || inv.invoiceId || inv.SaleID || inv.id || '';

      // Skip voided / cancelled documents
      if (['VOID', 'CANCELLED', 'DELETED', 'DRAFT', 'UNPOSTED', 'PENDING'].includes(status) || inv.isDeleted || inv.deletedAt || inv.deleted_at) continue;

      for (const it of items) {
        const itProdId = it.product_id || it.productId || it.ProductID;
        const itName = it.name || it.productName || (it as any).Name || '';
        
        // Match either exact ID or exact normalized name if ID is missing
        const isMatched = itProdId === productId || 
          (!itProdId && itName && itName.trim().toLowerCase() === productName.trim().toLowerCase());

        if (!isMatched) continue;

        const qty = Number(it.qty ?? it.quantity ?? 0);
        const price = Number(it.price ?? it.unitPrice ?? it.costPrice ?? 0);
        const rawExpiry = it.expiryDate || it.ExpiryDate || (it as any).expirationDate || '';
        const expiry = normalizeToISODate(rawExpiry);
        const batchNum = it.batchNumber || it.batch_number || '';

        if (isPurchase) {
          const suppId = String(inv.partnerId || inv.supplierId || inv.Supplier_ID || 'مورد نقدي');
          const suppName = supplierMap.get(suppId) || inv.partnerName || inv.supplierName || 'مورد نقدي';

          if (isReturn) {
            totalReturnedPurchase += qty;
            movements.push({
              id: `MOV-PR-${inv.id}-${it.id || Math.random()}`,
              date: invDate,
              createdAt: invCreatedAt,
              type: 'PURCHASE_RETURN',
              documentId: docId,
              partyName: suppName,
              quantityChange: -qty,
              unitPrice: price,
              notes: inv.notes || 'مرتجع مشتريات للمورد',
              batchNumber: batchNum,
              expiryDate: expiry
            });
          } else {
            totalPurchased += qty;
            totalPurchaseCostSum += (price * qty);
            totalPurchaseCostQty += qty;

            if (!latestPurchaseDate || new Date(invDate).getTime() >= new Date(latestPurchaseDate).getTime()) {
              latestPurchaseDate = invDate;
              if (price > 0) lastPurchaseCost = price;
            }

            supplierRecords.push({
              invoiceId: docId,
              supplierId: suppId,
              supplierName: suppName,
              date: invDate,
              qty,
              price,
              total: qty * price,
              status,
              batchNumber: batchNum,
              expiryDate: expiry
            });

            movements.push({
              id: `MOV-PUR-${inv.id}-${it.id || Math.random()}`,
              date: invDate,
              createdAt: invCreatedAt,
              type: 'PURCHASE',
              documentId: docId,
              partyName: suppName,
              quantityChange: qty,
              unitPrice: price,
              notes: inv.notes || 'فاتورة توريد مشتريات',
              batchNumber: batchNum,
              expiryDate: expiry
            });
          }
        } else if (isSale) {
          const custId = String(inv.partnerId || inv.customerId || inv.Customer_ID || 'عميل نقدي');
          const custName = customerMap.get(custId) || inv.partnerName || inv.customerName || 'عميل نقدي';

          if (isReturn) {
            totalReturnedSale += qty;
            movements.push({
              id: `MOV-SR-${inv.id}-${it.id || Math.random()}`,
              date: invDate,
              createdAt: invCreatedAt,
              type: 'SALE_RETURN',
              documentId: docId,
              partyName: custName,
              quantityChange: qty,
              unitPrice: price,
              notes: inv.notes || 'مرتجع مبيعات من العميل',
              batchNumber: batchNum,
              expiryDate: expiry
            });
          } else {
            totalSold += qty;

            if (!latestSaleDate || new Date(invDate).getTime() >= new Date(latestSaleDate).getTime()) {
              latestSaleDate = invDate;
              if (price > 0) lastSellingPrice = price;
            }

            customerRecords.push({
              invoiceId: docId,
              customerId: custId,
              customerName: custName,
              date: invDate,
              qty,
              price,
              total: qty * price,
              status
            });

            movements.push({
              id: `MOV-SALE-${inv.id}-${it.id || Math.random()}`,
              date: invDate,
              createdAt: invCreatedAt,
              type: 'SALE',
              documentId: docId,
              partyName: custName,
              quantityChange: -qty,
              unitPrice: price,
              notes: inv.notes || 'فاتورة بيع كاشير',
              batchNumber: batchNum,
              expiryDate: expiry
            });
          }
        }
      }
    }

    // Add scoped manual adjustments and explicitly directed branch transfers.
    for (const tx of inventoryTransactions) {
      const rawType = String(tx.TransactionType || tx.type || '').toUpperCase();
      if (!['ADJUSTMENT', 'DAMAGE', 'INVENTORY_COUNT', 'TRANSFER', 'TRANSFER_IN', 'TRANSFER_OUT'].includes(rawType)) continue;
      const txDate = tx.TransactionDate || tx.date || tx.createdAt || '';
      const txCreatedAt = resolveCreatedAt(tx.createdAt, tx.created_at, tx.Created_At);
      const rawQty = Number(tx.QuantityChange ?? tx.quantityChange ?? tx.quantity ?? 0);
      const qtyChange = rawType === 'TRANSFER_IN' ? Math.abs(rawQty)
        : rawType === 'TRANSFER_OUT' || rawType === 'DAMAGE' ? -Math.abs(rawQty)
        : rawQty;
      const movementType = rawType === 'DAMAGE' || rawType === 'INVENTORY_COUNT' ? 'ADJUSTMENT'
        : rawType.startsWith('TRANSFER') ? 'TRANSFER' : 'ADJUSTMENT';
      movements.push({
        id: tx.TransactionID || tx.id || `TX-${Date.now()}`,
        date: txDate,
        createdAt: txCreatedAt,
        type: movementType as any,
        documentId: tx.SourceDocumentID || tx.sourceDocId || tx.id || 'ADJ-MANUAL',
        partyName: 'المستودع الرئيسي',
        quantityChange: qtyChange,
        unitPrice: 0,
        notes: tx.Notes || tx.notes || 'تسوية مخزنية يدوية'
      });
    }

    // Sort movements chronologically (newest first for UI inspection)
    movements.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());

    // Compute running balances backwards or forward
    let runningBalance = currentStock;
    for (let i = 0; i < movements.length; i++) {
      const mov = movements[i];
      if (mov) {
        mov.balanceAfter = runningBalance;
        // The balance before this movement was:
        runningBalance = runningBalance - mov.quantityChange;
      }
    }

    // Sort supplier & customer records by date desc
    supplierRecords.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
    customerRecords.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());

    // Batches from inventory_layers & product
    const activeBatches: Array<{ batchNumber: string; expiryDate: string; remainingQty: number; costPrice?: number }> = [];
    inventoryLayers.forEach((l: any) => {
      const rem = Number(l.remaining_qty ?? l.remainingQty ?? 0);
      if (rem > 0) {
        activeBatches.push({
          batchNumber: l.batch_number || l.batchNumber || 'دفعة رئيسية',
          expiryDate: normalizeToISODate(l.expiry_date || l.expiryDate || ''),
          remainingQty: rem,
          costPrice: Number(l.unit_cost ?? l.unitCost ?? 0)
        });
      }
    });

    if (activeBatches.length === 0 && product?.ExpiryDate) {
      activeBatches.push({
        batchNumber: 'دفعة أساسية',
        expiryDate: normalizeToISODate(product.ExpiryDate),
        remainingQty: currentStock,
        costPrice: lastPurchaseCost
      });
    }

    const averagePurchaseCost = totalPurchaseCostQty > 0 ? (totalPurchaseCostSum / totalPurchaseCostQty) : lastPurchaseCost;

    // Run authoritative read-only reconciliation audit
    const reconciliation = await InventoryReconciliationService.auditProduct(productId, scope);

    return {
      productId,
      productName,
      categoryName,
      totalPurchasedQty: totalPurchased,
      totalSoldQty: totalSold,
      totalReturnedPurchaseQty: totalReturnedPurchase,
      totalReturnedSaleQty: totalReturnedSale,
      remainingStock: currentStock,
      minLevel,
      lastPurchaseCost,
      averagePurchaseCost,
      lastSellingPrice,
      suppliers: supplierRecords,
      customers: customerRecords,
      movements,
      batches: activeBatches,
      reconciliation
    };
  }
}
