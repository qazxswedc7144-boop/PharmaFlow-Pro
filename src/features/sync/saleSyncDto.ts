import { InvoiceSchema, type InvoiceDTO } from '@/shared/validation/invoice.schema';

/** Normalize optional expiry metadata without permitting calendar rollover. */
function normalizeExpiryDate(value: unknown): Date | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('SALE_SYNC_DTO_INVALID_EXPIRY_DATE');
    return value;
  }
  if (typeof value !== 'string') throw new Error('SALE_SYNC_DTO_INVALID_EXPIRY_DATE');
  const text = value.trim();
  if (!text) return undefined;

  const dateOnly = text.match(/^([0-9]{4})[-/]([0-9]{2})[-/]([0-9]{2})$/);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const maxDay = daysInMonth[month - 1] ?? 0;
    if (month < 1 || month > 12 || day < 1 || day > maxDay) {
      throw new Error('SALE_SYNC_DTO_INVALID_EXPIRY_DATE');
    }
    const normalized = new Date(0);
    normalized.setUTCHours(0, 0, 0, 0);
    normalized.setUTCFullYear(year, month - 1, day);
    return normalized;
  }

  const isoMatch = text.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})T/);
  if (!isoMatch) throw new Error('SALE_SYNC_DTO_INVALID_EXPIRY_DATE');
  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maxDay = daysInMonth[month - 1] ?? 0;
  if (month < 1 || month > 12 || day < 1 || day > maxDay) {
    throw new Error('SALE_SYNC_DTO_INVALID_EXPIRY_DATE');
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) throw new Error('SALE_SYNC_DTO_INVALID_EXPIRY_DATE');
  return parsed;
}

/**
 * Converts the local workflow envelope into the strict, flat SALE command
 * accepted by the server's InvoiceSchema. Tenant and branch identity are
 * deliberately omitted: the server derives those from the authenticated session.
 */
export function toSaleSyncDTO(result: unknown): InvoiceDTO {
  if (!result || typeof result !== 'object') {
    throw new Error('SALE_SYNC_DTO_INVALID_RESULT');
  }

  const workflowResult = result as Record<string, any>;
  const sale = workflowResult.sale;
  if (!sale || typeof sale !== 'object') {
    throw new Error('SALE_SYNC_DTO_MISSING_SALE');
  }
  if (sale.isReturn === true || String(sale.type || '').toUpperCase() === 'RETURN_SALE') {
    throw new Error('SALE_SYNC_DTO_UNSUPPORTED_RETURN: Return documents must use the dedicated return sync command.');
  }

  const invoiceNumber = sale.invoiceNumber ?? sale.SaleID ?? sale.invoice_number ?? sale.invoiceId;
  const rawItems = Array.isArray(sale.items) ? sale.items : [];
  const items = rawItems.map((item: Record<string, any>) => {
    const productId = item.productId ?? item.product_id;
    const qty = Number(item.qty ?? item.quantity);
    const price = Number(item.price ?? item.unitPrice ?? item.unit_price);
    const expiryDate = normalizeExpiryDate(item.expiryDate);
    return {
      productId,
      qty,
      price,
      ...(expiryDate !== undefined ? { expiryDate } : {}),
      ...(item.note !== undefined ? { note: item.note } : {}),
    };
  });

  const rawPartnerId = sale.partnerId ?? sale.partner_id ?? sale.customerId ?? sale.customer_id;
  const normalizedPartnerId = typeof rawPartnerId === 'string' ? rawPartnerId.trim() : rawPartnerId;
  const partnerId = !normalizedPartnerId || normalizedPartnerId === 'CUST-GEN' || normalizedPartnerId === 'عميل نقدي'
    ? null
    : normalizedPartnerId;

  const rawPaymentStatus = String(sale.paymentStatus ?? sale.payment_status ?? sale.financialStatus ?? '').toUpperCase();
  const paymentStatus =
    ['CASH', 'PAID'].includes(rawPaymentStatus) ? 'PAID' :
    ['CREDIT', 'UNPAID'].includes(rawPaymentStatus) ? 'UNPAID' :
    ['PARTIALLY_PAID', 'PARTIAL', 'PARTIALLY PAID'].includes(rawPaymentStatus) ? 'PARTIALLY_PAID' :
    rawPaymentStatus || 'UNPAID';

  const dto = {
    invoiceNumber,
    type: 'SALE' as const,
    ...(partnerId !== null || rawPartnerId !== undefined
      ? { partnerId }
      : {}),
    partnerType: 'CUSTOMER' as const,
    totalAmount: Number(sale.totalAmount ?? sale.grandTotal ?? sale.finalTotal ?? sale.total),
    paymentStatus,
    items,
  };

  // Zod strict parsing both validates the server contract and strips no unknown
  // business fields silently: any accidental extra field is a programming error.
  return InvoiceSchema.parse(dto);
}
