export type SalesInvoiceRecord = Record<string, unknown>;
const readText = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === 'string' || typeof value === 'number') {
      const normalized = String(value).trim();
      if (normalized) return normalized;
    }
  }
  return '';
};
export const normalizeLegacySalesInvoiceNumber = (value: unknown): string =>
  readText(value).replace(/^(?:SALE-){2,}/i, 'SALE-');
export const normalizeSalesTechnicalId = (operationKey: string): string => {
  const normalized = readText(operationKey);
  if (!normalized) throw new Error('SALE_OPERATION_KEY_REQUIRED');
  return normalizeLegacySalesInvoiceNumber(/^SALE-/i.test(normalized) ? normalized : `SALE-${normalized}`);
};
export const getNextBranchSalesInvoiceNumber = (records: SalesInvoiceRecord[], tenantId: string, branchId: string): string => {
  const highestSequence = records.reduce((highest, record) => {
    if (readText(record.tenantId ?? record.tenant_id) !== tenantId ||
        readText(record.branchId ?? record.branch_id) !== branchId) return highest;
    for (const field of ['invoiceNumber', 'invoice_number']) {
      const match = readText(record[field]).match(/^SAL-(\\d+)$/i);
      if (match) {
        const sequence = Number(match[1]);
        if (Number.isSafeInteger(sequence) && sequence > highest) return sequence;
      }
    }
    return highest;
  }, 0);
  return `SAL-${highestSequence + 1}`;
};
export const resolveArchiveInvoiceDisplayNumber = (invoice: SalesInvoiceRecord, entityType: 'SALE' | 'PURCHASE'): string => {
  if (entityType === 'SALE') {
    const invoiceNumber = readText(invoice.invoiceNumber, invoice.invoice_number);
    if (invoiceNumber) return normalizeLegacySalesInvoiceNumber(invoiceNumber);
    return normalizeLegacySalesInvoiceNumber(readText(invoice.SaleID, invoice.saleId, invoice.id));
  }
  return readText(invoice.supplierInvoiceNumber, invoice.supplier_invoice_number, invoice.invoiceNumber,
    invoice.invoice_number, invoice.invoiceId, invoice.purchase_id, invoice.id);
};
