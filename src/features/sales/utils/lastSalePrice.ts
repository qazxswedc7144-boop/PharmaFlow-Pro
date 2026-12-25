import { db, getCurrentUserSession } from '@/core/db';

export interface LastSalePrice {
  price: number;
  referenceId: string;
  timestamp: number;
  source: 'customer' | 'branch';
}

type SaleLine = {
  productId?: string;
  product_id?: string;
  itemId?: string;
  item_id?: string;
  unitPrice?: number | string | null;
  unit_price?: number | string | null;
  price?: number | string | null;
};

type SaleInvoiceRecord = {
  id?: string;
  type?: string;
  Type?: string;
  invoiceType?: string;
  invoice_type?: string;
  tenantId?: string;
  tenant_id?: string;
  partnerId?: string | null;
  partner_id?: string | null;
  customerId?: string | null;
  customer_id?: string | null;
  customerName?: string;
  customer_name?: string;
  branchId?: string;
  branch_id?: string;
  isReturn?: boolean;
  documentStatus?: string;
  document_status?: string;
  invoiceStatus?: string;
  InvoiceStatus?: string;
  status?: string;
  paymentStatus?: string;
  payment_status?: string;
  financialStatus?: string;
  financial_status?: string;
  createdAt?: string | number | Date;
  created_at?: string | number | Date;
  Created_At?: string | number | Date;
  timestamp?: string | number | Date;
  updatedAt?: string | number | Date;
  date?: string | number | Date;
  Date?: string | number | Date;
  items?: SaleLine[];
  Items?: SaleLine[];
  invoiceItems?: SaleLine[];
};

export interface LastSalePriceSelectionInput {
  productId: string;
  tenantId: string;
  branchId: string;
  invoices?: readonly SaleInvoiceRecord[];
  sales?: readonly SaleInvoiceRecord[];
}

export function normalizeSpecificCustomerId(customerId: unknown): string | null {
  if (typeof customerId !== 'string') return null;
  const normalized = customerId.trim();
  return normalized && normalized !== 'CUST-GEN' && normalized !== 'عميل نقدي' ? normalized : null;
}

function invoiceCustomerId(invoice: SaleInvoiceRecord): string | null {
  return normalizeSpecificCustomerId(invoice.partnerId ?? invoice.partner_id ?? invoice.customerId ?? invoice.customer_id);
}

const EXCLUDED_LIFECYCLE_STATUSES = new Set(['VOID', 'CANCELLED', 'CANCELED', 'DRAFT', 'DELETED']);
const RETURN_TYPES = new Set(['RETURN_SALE', 'SALE_RETURN', 'RETURN']);

function exactOwnerScope(record: SaleInvoiceRecord, tenantId: string, branchId: string): boolean {
  const tenantValues = [record.tenantId, record.tenant_id]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const branchValues = [record.branchId, record.branch_id]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return tenantValues.length > 0 && branchValues.length > 0 &&
    tenantValues.every(value => value.trim() === tenantId) &&
    branchValues.every(value => value.trim() === branchId);
}

function normalizeType(value: unknown): string {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function isEligibleSaleInvoice(invoice: SaleInvoiceRecord, tenantId: string, branchId: string, legacySalesTable: boolean): boolean {
  if (!exactOwnerScope(invoice, tenantId, branchId) || invoice.isReturn === true) return false;
  const type = normalizeType(invoice.type ?? invoice.Type ?? invoice.invoiceType ?? invoice.invoice_type);
  if (RETURN_TYPES.has(type)) return false;
  if (type ? type !== 'SALE' : !legacySalesTable) return false;

  // Payment state is not an inclusion allow-list; status only excludes explicit lifecycle states.
  const lifecycleValues = [
    invoice.documentStatus, invoice.document_status, invoice.invoiceStatus, invoice.InvoiceStatus, invoice.status
  ].map(normalizeType);
  return !lifecycleValues.some(status => EXCLUDED_LIFECYCLE_STATUSES.has(status));
}

function parseTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  if (typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()))) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    const milliseconds = Math.abs(numeric) < 100_000_000_000 ? numeric * 1000 : numeric;
    return Number.isFinite(milliseconds) ? milliseconds : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function invoiceTimestamp(invoice: SaleInvoiceRecord): number {
  const fields: Array<keyof SaleInvoiceRecord> = [
    'createdAt', 'created_at', 'Created_At', 'timestamp', 'updatedAt', 'date', 'Date'
  ];
  for (const field of fields) {
    const parsed = parseTimestamp(invoice[field]);
    if (parsed !== null) return parsed;
  }
  return 0;
}

function lineProductId(line: SaleLine): string {
  const value = line.productId ?? line.product_id ?? line.itemId ?? line.item_id;
  return typeof value === 'string' ? value : '';
}

function selectLastSalePrice(input: LastSalePriceSelectionInput, source: LastSalePrice['source'], customerId?: string): LastSalePrice | null {
  const { productId, tenantId, branchId, invoices = [], sales = [] } = input;
  if (!productId.trim() || !tenantId.trim() || !branchId.trim()) return null;
  const uniqueInvoices = new Map<string, { invoice: SaleInvoiceRecord; legacySalesTable: boolean }>();
  for (const [rows, legacySalesTable] of [[invoices, false], [sales, true]] as const) {
    for (const invoice of rows) {
      const id = typeof invoice.id === 'string' ? invoice.id.trim() : '';
      if (!id || uniqueInvoices.has(id)) continue;
      uniqueInvoices.set(id, { invoice, legacySalesTable });
    }
  }

  const candidates: LastSalePrice[] = [];
  for (const [id, entry] of uniqueInvoices) {
    const { invoice, legacySalesTable } = entry;
    if (!isEligibleSaleInvoice(invoice, tenantId, branchId, legacySalesTable)) continue;
    if (source === 'customer' && invoiceCustomerId(invoice) !== customerId) continue;
    const items = Array.isArray(invoice.items) ? invoice.items
      : Array.isArray(invoice.Items) ? invoice.Items
      : Array.isArray(invoice.invoiceItems) ? invoice.invoiceItems : [];
    for (const item of items) {
      if (lineProductId(item) !== productId) continue;
      const price = Number(item.unitPrice ?? item.unit_price ?? item.price);
      if (Number.isFinite(price) && price > 0) candidates.push({ price, referenceId: id, timestamp: invoiceTimestamp(invoice), source });
    }
  }
  candidates.sort((left, right) => right.timestamp - left.timestamp || right.referenceId.localeCompare(left.referenceId));
  return candidates[0] ?? null;
}

export function selectLastSalePriceForBranch(input: LastSalePriceSelectionInput): LastSalePrice | null {
  return selectLastSalePrice(input, 'branch');
}

export function selectLastCustomerSalePriceForBranch(input: LastSalePriceSelectionInput & { customerId: string }): LastSalePrice | null {
  const customerId = normalizeSpecificCustomerId(input.customerId);
  return customerId ? selectLastSalePrice(input, 'customer', customerId) : null;
}

export function selectPreferredLastSalePriceForBranch(input: LastSalePriceSelectionInput & { customerId?: string | null }): LastSalePrice | null {
  const customerId = normalizeSpecificCustomerId(input.customerId);
  if (customerId) {
    const customerPrice = selectLastCustomerSalePriceForBranch({ ...input, customerId });
    if (customerPrice) return customerPrice;
  }
  return selectLastSalePriceForBranch(input);
}

export async function resolveLastSalePriceForBranch(productId: string, customerId?: string | null): Promise<LastSalePrice | null> {
  if (!productId.trim()) return null;
  const session = getCurrentUserSession();
  const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
  const branchId = typeof session?.branchId === 'string' ? session.branchId.trim() : '';
  if (!tenantId || !branchId) return null;
  try {
    const [invoices, sales] = await Promise.all([db.invoices.toArray(), db.sales.toArray()]);
    return selectPreferredLastSalePriceForBranch({
      productId, tenantId, branchId, customerId,
      invoices: invoices as unknown as SaleInvoiceRecord[],
      sales: sales as SaleInvoiceRecord[]
    });
  } catch {
    return null;
  }
}
