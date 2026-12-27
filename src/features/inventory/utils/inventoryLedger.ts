import { formatInventoryMovementTypeLabel } from './formatInventoryMovementTypeLabel';
import { formatDateEN } from '@/utils/dateFormat';

export interface ProductFlowTotal { totalIn: number; totalOut: number; }
export interface LedgerRow {
  id: string; typeLabel: string; dateFormatted: string; partyDisplay: string; searchText?: string;
  inQty: number; outQty: number; balanceAfter: number; notes: string;
}
type AnyRecord = Record<string, any>;

const read = (record: AnyRecord, ...keys: string[]) => {
  for (const key of keys) if (record?.[key] !== undefined && record?.[key] !== null) return record[key];
  return undefined;
};
const recordTenant = (r: AnyRecord) => read(r, 'tenantId', 'tenant_id');
const recordBranch = (r: AnyRecord) => read(r, 'branchId', 'branch_id');
const scoped = (r: AnyRecord, tenantId: string, branchId: string) =>
  recordTenant(r) === tenantId && recordBranch(r) === branchId;
const isDeleted = (r: AnyRecord) => Boolean(r.isDeleted || r.deletedAt || r.deleted_at);
const isPosted = (r: AnyRecord) => {
  if (isDeleted(r)) return false;
  const status = String(read(r, 'documentStatus', 'invoiceStatus', 'InvoiceStatus', 'status') || 'POSTED').toUpperCase();
  return !['CANCELLED', 'VOID', 'DELETED', 'DRAFT', 'UNPOSTED', 'PENDING'].includes(status);
};
const idOf = (r: AnyRecord) => String(read(r, 'id', 'invoiceId', 'invoice_id', 'purchase_id', 'SaleID', 'invoice_number') || '');
const typeOf = (r: AnyRecord) => {
  const candidates = ['type', 'entityType', 'documentType', 'DocumentType', 'TransactionType']
    .map(key => String(r?.[key] || '').toUpperCase()).filter(Boolean);
  const priority = ['RETURN_PURCHASE', 'PURCHASE_RETURN', 'SALE_RETURN', 'TRANSFER_IN', 'TRANSFER_OUT', 'PURCHASE', 'SALE', 'ADJUSTMENT', 'DAMAGE', 'INVENTORY_COUNT', 'TRANSFER'];
  return priority.find(type => candidates.includes(type)) || candidates[0] || '';
};
const itemsOf = (r: AnyRecord): AnyRecord[] => Array.isArray(r.items) ? r.items : Array.isArray(r.Items) ? r.Items : [];
const productIdOf = (r: AnyRecord) => String(read(r, 'productId', 'product_id', 'ProductID', 'itemId', 'item_id') || '');
const quantityOf = (r: AnyRecord) => Math.abs(Number(read(r, 'qty', 'quantity', 'Quantity', 'QuantityChange') || 0));

export function computeProductFlowTotals(
  invoices: AnyRecord[],
  inventoryTransactions: AnyRecord[],
  activeTenantId: string,
  activeBranchId: string
): Map<string, ProductFlowTotal> {
  if (!activeTenantId?.trim() || !activeBranchId?.trim()) {
    throw new Error('INVENTORY_SCOPE_REQUIRED: tenantId and branchId are required.');
  }
  const totals = new Map<string, ProductFlowTotal>();
  const add = (productId: string, direction: 'in' | 'out', qty: number) => {
    if (!productId || !Number.isFinite(qty) || qty <= 0) return;
    const current = totals.get(productId) || { totalIn: 0, totalOut: 0 };
    if (direction === 'in') current.totalIn += qty;
    else current.totalOut += qty;
    totals.set(productId, current);
  };

  // Unified invoices take precedence over legacy copies. Match every known
  // document identifier so an old row with a different local key is still deduplicated.
  const canonical = new Map<string, AnyRecord>();
  const canonicalKeys = new Set<string>();
  const legacy: AnyRecord[] = [];
  const invoiceKeys = (record: AnyRecord) => [
    record.id, record.invoiceId, record.invoice_id, record.purchase_id,
    record.SaleID, record.invoice_number, record.invoiceNumber
  ].filter(value => value !== undefined && value !== null && String(value).trim()).map(String);
  for (const invoice of invoices || []) {
    if (!invoice || !scoped(invoice, activeTenantId, activeBranchId) || !isPosted(invoice)) continue;
    const keys = invoiceKeys(invoice);
    const isLegacy = Boolean(invoice.SaleID || invoice.purchase_id || invoice.invoice_id) && !invoice.entityType && !invoice.documentType;
    if (isLegacy) { legacy.push(invoice); continue; }
    const id = idOf(invoice) || keys[0];
    if (!id || keys.some(key => canonicalKeys.has(key))) continue;
    canonical.set(id, invoice);
    keys.forEach(key => canonicalKeys.add(key));
  }
  for (const invoice of legacy) {
    const keys = invoiceKeys(invoice);
    if (keys.some(key => canonicalKeys.has(key))) continue;
    const id = idOf(invoice) || keys[0];
    if (!id) continue;
    canonical.set(id, invoice);
    keys.forEach(key => canonicalKeys.add(key));
  }

  const invoiceDocumentIds = new Set<string>();
  const salesByProduct = new Map<string, number>();
  const saleReturnsByProduct = new Map<string, number>();
  const accumulate = (map: Map<string, number>, productId: string, qty: number) => {
    if (!productId || !Number.isFinite(qty) || qty <= 0) return;
    map.set(productId, (map.get(productId) || 0) + qty);
  };
  for (const invoice of canonical.values()) {
    if (!isPosted(invoice)) continue;
    const rawType = typeOf(invoice);
    const isReturn = Boolean(invoice.isReturn) || invoice.invoiceType === 'مرتجع';
    let direction: 'in' | 'out' | null = null;
    let saleKind: 'sale' | 'sale-return' | null = null;
    if (rawType === 'RETURN_PURCHASE' || rawType === 'PURCHASE_RETURN' || (rawType === 'PURCHASE' && isReturn)) direction = 'out';
    else if (rawType === 'SALE_RETURN' || rawType === 'RETURN_SALE' || (rawType === 'SALE' && isReturn)) saleKind = 'sale-return';
    else if (rawType === 'PURCHASE') direction = 'in';
    else if (rawType === 'SALE') saleKind = 'sale';
    if (!direction && !saleKind) continue;
    invoiceKeys(invoice).forEach(key => invoiceDocumentIds.add(key));
    for (const item of itemsOf(invoice)) {
      const productId = productIdOf(item);
      const qty = quantityOf(item);
      if (direction) add(productId, direction, qty);
      else if (saleKind === 'sale') accumulate(salesByProduct, productId, qty);
      else if (saleKind === 'sale-return') accumulate(saleReturnsByProduct, productId, qty);
    }
  }
  const saleProductIds = new Set([...salesByProduct.keys(), ...saleReturnsByProduct.keys()]);
  for (const productId of saleProductIds) {
    const netSales = Math.max(0, (salesByProduct.get(productId) || 0) - (saleReturnsByProduct.get(productId) || 0));
    add(productId, 'out', netSales);
  }

  for (const tx of inventoryTransactions || []) {
    if (!tx || !scoped(tx, activeTenantId, activeBranchId) || isDeleted(tx)) continue;
    const type = typeOf(tx);
    const sourceType = String(read(tx, 'sourceDocType', 'SourceDocumentType', 'docType', 'DocType') || '').toUpperCase();
    const sourceId = String(read(tx, 'sourceDocId', 'SourceDocumentID', 'docId', 'DocID') || '');
    if (['SALE', 'PURCHASE', 'SALE_RETURN', 'PURCHASE_RETURN', 'RETURN_PURCHASE'].includes(type) ||
        ['SALE', 'PURCHASE', 'SALE_RETURN', 'PURCHASE_RETURN', 'RETURN_PURCHASE'].includes(sourceType) ||
        (sourceId && invoiceDocumentIds.has(sourceId))) continue;
    const productId = productIdOf(tx);
    const qtyChange = Number(read(tx, 'QuantityChange', 'quantityChange', 'change_quantity', 'changeQty', 'change') || 0);
    if (!Number.isFinite(qtyChange) || qtyChange === 0) continue;
    if (type === 'DAMAGE') {
      add(productId, 'out', Math.abs(qtyChange));
      continue;
    }
    if (type === 'ADJUSTMENT' || type === 'INVENTORY_COUNT') {
      add(productId, qtyChange > 0 ? 'in' : 'out', Math.abs(qtyChange));
      continue;
    }
    // Branch-level totals ignore internal transfers. Count a transfer only when its
    // direction explicitly identifies this branch; ambiguous legacy transfers fail closed.
    if (type === 'TRANSFER_IN' || type === 'TRANSFER_OUT') {
      add(productId, type === 'TRANSFER_IN' ? 'in' : 'out', Math.abs(qtyChange));
    } else if (type === 'TRANSFER') {
      const fromBranch = read(tx, 'fromBranchId', 'sourceBranchId', 'from_branch_id');
      const toBranch = read(tx, 'toBranchId', 'destinationBranchId', 'to_branch_id');
      if (toBranch === activeBranchId && fromBranch !== activeBranchId) add(productId, 'in', Math.abs(qtyChange));
      else if (fromBranch === activeBranchId && toBranch !== activeBranchId) add(productId, 'out', Math.abs(qtyChange));
    }
  }
  return totals;
}

/**
 * Digital warehouse display columns are invoice-based by contract:
 * inbound = posted purchases; outbound = net sales + purchase returns.
 * Other branch movements still establish product visibility, but do not alter
 * these two invoice-flow columns.
 */
export function computeDigitalWarehouseColumnTotals(
  invoices: AnyRecord[],
  activeTenantId: string,
  activeBranchId: string
): Map<string, ProductFlowTotal> {
  return computeProductFlowTotals(invoices, [], activeTenantId, activeBranchId);
}

const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const cleanText = (value: unknown) => String(value ?? '').replace(uuidPattern, '').replace(/\s+/g, ' ').trim();
const shortDocument = (value: unknown) => {
  const text = cleanText(value);
  if (!text || uuidPattern.test(text)) { uuidPattern.lastIndex = 0; return ''; }
  uuidPattern.lastIndex = 0;
  return text.length > 24 ? text.slice(0, 24) : text;
};

export function buildLedgerRows(movements: AnyRecord[], currentStock: number): LedgerRow[] {
  if (!Number.isFinite(currentStock)) throw new Error('VERIFIED_CURRENT_STOCK_REQUIRED');
  const dayKey = (value: unknown): string => {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '';
    const raw = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
    if (!raw) return '';
    const isoDay = raw.match(/^([0-9]{4}-[0-9]{2}-[0-9]{2})/);
    if (isoDay) return isoDay[1] || '';
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : '';
  };
  const parseMovementTime = (value: unknown): number | null => {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
    const raw = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
    if (!raw || /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw)) return raw ? 0 : null;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const timeValue = (movement: AnyRecord): number => {
    const explicitTime = parseMovementTime(read(movement, 'createdAt', 'created_at', 'Created_At'));
    if (explicitTime !== null) return explicitTime;
    return parseMovementTime(read(movement, 'date', 'TransactionDate')) ?? 0;
  };
  const ordered = [...(movements || [])].map((movement, index) => ({ movement, index }))
    .sort((a, b) => {
      const dayA = dayKey(read(a.movement, 'date', 'TransactionDate'));
      const dayB = dayKey(read(b.movement, 'date', 'TransactionDate'));
      const dayOrder = dayB.localeCompare(dayA);
      const timeOrder = timeValue(b.movement) - timeValue(a.movement);
      return dayOrder || timeOrder ||
        String(read(a.movement, 'id', 'TransactionID') || '').localeCompare(String(read(b.movement, 'id', 'TransactionID') || '')) ||
        a.index - b.index;
    });
  let balance = currentStock;
  return ordered.map(({ movement }, rowIndex) => {
    const rawType = typeOf(movement);
    const displayType = rawType.startsWith('TRANSFER_') ? 'TRANSFER' : rawType;
    const qty = Number(read(movement, 'quantityChange', 'QuantityChange', 'change', 'qty') || 0);
    const inQty = qty > 0 ? qty : 0;
    const outQty = qty < 0 ? Math.abs(qty) : 0;
    const partyName = cleanText(read(movement, 'partyName', 'supplierName', 'customerName', 'partnerName'));
    const documentSearch = shortDocument(read(movement, 'documentId', 'SourceDocumentID', 'invoiceNumber', 'invoice_number'));
    const row = {
      id: cleanText(read(movement, 'id', 'TransactionID', 'transactionId') || '') || `movement-${rowIndex}`,
      typeLabel: formatInventoryMovementTypeLabel(displayType),
      dateFormatted: formatDateEN(read(movement, 'date', 'TransactionDate', 'createdAt')),
      partyDisplay: partyName || 'غير محدد', searchText: documentSearch,
      inQty, outQty, balanceAfter: balance, notes: cleanText(read(movement, 'notes', 'Notes'))
    };
    balance -= qty;
    return row;
  });
}

export function filterLedgerRows(rows: LedgerRow[], query: string): LedgerRow[] {
  const q = cleanText(query).toLocaleLowerCase();
  if (!q) return rows;
  return rows.filter(row => [row.typeLabel, row.dateFormatted, row.partyDisplay, row.searchText || '', row.notes]
    .some(value => cleanText(value).toLocaleLowerCase().includes(q)));
}
