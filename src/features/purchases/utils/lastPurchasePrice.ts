import { db, getCurrentUserSession } from '@/core/db';

export type LastPurchasePriceSource = 'invoice' | 'inventory_layer';
export interface LastPurchasePrice {
  price: number;
  source: LastPurchasePriceSource;
  currency?: string;
  referenceId?: string;
  timestamp?: number;
}
export interface LastPurchasePriceSelectionInput {
  productId: string;
  tenantId: string;
  branchId: string;
  invoices?: any[];
  purchases?: any[];
  inventoryLayers?: any[];
}

const hasExactScope = (record: any, tenantId: string, branchId: string): boolean => {
  const tenantValues = [record?.tenantId, record?.tenant_id].filter(v => v !== undefined && v !== null && v !== '');
  const branchValues = [record?.branchId, record?.branch_id].filter(v => v !== undefined && v !== null && v !== '');
  return tenantValues.length > 0 && branchValues.length > 0 &&
    tenantValues.every(v => v === tenantId) && branchValues.every(v => v === branchId);
};
const parseTimestamp = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    const numeric = Number(text);
    return Number.isFinite(numeric) ? numeric : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
};
const getInvoiceTimestamp = (invoice: any): number => {
  for (const field of ['createdAt', 'created_at', 'Created_At', 'timestamp', 'updatedAt', 'date', 'Date']) {
    const parsed = parseTimestamp(invoice?.[field]);
    if (parsed !== null) return parsed;
  }
  return 0;
};
const isEligiblePurchaseInvoice = (invoice: any, tenantId: string, branchId: string): boolean => {
  if (!invoice || !hasExactScope(invoice, tenantId, branchId) || invoice.isReturn === true) return false;
  const type = String(invoice.type ?? invoice.Type ?? '').trim().toUpperCase();
  if (type === 'RETURN_PURCHASE' || (type && type !== 'PURCHASE')) return false;
  const statuses = [invoice.documentStatus, invoice.document_status, invoice.InvoiceStatus, invoice.invoiceStatus, invoice.status]
    .filter(v => v !== undefined && v !== null && v !== '')
    .map(v => String(v).trim().toUpperCase());
  if (statuses.some(s => ['VOID', 'CANCELLED', 'CANCELED', 'DRAFT'].includes(s))) return false;
  if (!statuses.some(s => ['POSTED', 'LOCKED'].includes(s))) return false;
  const paymentStatus = invoice.paymentStatus ?? invoice.payment_status;
  if (paymentStatus !== undefined && paymentStatus !== null && paymentStatus !== '' &&
      !['CASH', 'CREDIT'].includes(String(paymentStatus).trim().toUpperCase())) return false;
  return true;
};
const getInvoiceId = (invoice: any, fallback: string): string =>
  String(invoice?.id ?? invoice?.invoiceId ?? invoice?.invoice_id ?? invoice?.invoiceNumber ?? fallback);
const getLineProductId = (item: any): string =>
  String(item?.productId ?? item?.product_id ?? item?.itemId ?? item?.item_id ?? '');

export function selectLastPurchasePriceForBranch(input: LastPurchasePriceSelectionInput): LastPurchasePrice | null {
  const { productId, tenantId, branchId, invoices = [], purchases = [], inventoryLayers = [] } = input;
  if (!productId || !tenantId || !branchId) return null;
  const uniqueInvoices = new Map<string, any>();
  [...invoices, ...purchases].forEach((invoice, index) => {
    if (!invoice) return;
    const id = getInvoiceId(invoice, `anonymous-${index}`);
    if (!uniqueInvoices.has(id)) uniqueInvoices.set(id, invoice);
  });
  const invoiceCandidates: Array<{ id: string; price: number; timestamp: number }> = [];
  uniqueInvoices.forEach((invoice, id) => {
    if (!isEligiblePurchaseInvoice(invoice, tenantId, branchId)) return;
    const items = Array.isArray(invoice.items) ? invoice.items
      : Array.isArray(invoice.Items) ? invoice.Items
      : Array.isArray(invoice.invoiceItems) ? invoice.invoiceItems : [];
    items.forEach((item: any) => {
      if (getLineProductId(item) !== productId) return;
      const price = Number(item?.unitPrice ?? item?.price);
      if (Number.isFinite(price) && price > 0) invoiceCandidates.push({ id, price, timestamp: getInvoiceTimestamp(invoice) });
    });
  });
  invoiceCandidates.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));
  const latestInvoice = invoiceCandidates[0];
  if (latestInvoice) return {
    price: latestInvoice.price, source: 'invoice', referenceId: latestInvoice.id, timestamp: latestInvoice.timestamp
  };

  const layerCandidates = inventoryLayers
    .filter((layer: any) =>
      layer && hasExactScope(layer, tenantId, branchId) &&
      String(layer.product_id ?? layer.item_id ?? layer.productId ?? '') === productId &&
      Number.isFinite(Number(layer.unit_cost)) && Number(layer.unit_cost) > 0
    )
    .map((layer: any) => ({
      id: String(layer.id ?? layer.purchase_id ?? layer.reference_id ?? ''),
      price: Number(layer.unit_cost),
      timestamp: parseTimestamp(layer.created_at ?? layer.createdAt) ?? 0,
      currency: String(layer.unit_cost_currency ?? 'BASE')
    }))
    .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));
  const latestLayer = layerCandidates[0];
  return latestLayer ? {
    price: latestLayer.price, source: 'inventory_layer', currency: latestLayer.currency,
    referenceId: latestLayer.id || undefined, timestamp: latestLayer.timestamp
  } : null;
}

export async function resolveLastPurchasePriceForBranch(productId: string): Promise<LastPurchasePrice | null> {
  if (!productId) return null;
  const session = getCurrentUserSession();
  const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
  const branchId = typeof session?.branchId === 'string' ? session.branchId.trim() : '';
  if (!tenantId || !branchId) return null;
  const [invoices, purchases, inventoryLayers] = await Promise.all([
    db.invoices.toArray(), db.purchases.toArray(), db.inventory_layers.toArray()
  ]);
  return selectLastPurchasePriceForBranch({ productId, tenantId, branchId, invoices, purchases, inventoryLayers });
}
