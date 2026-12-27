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

/**
 * Produces a compact deterministic branch tag. MAIN remains human-readable.
 * FNV-1a is reduced into the 36^6 namespace; this is a practical compact
 * identifier, not a mathematical collision-free encoding.
 */
export const deriveBranchInvoiceTag = (branchId: string): string => {
  const normalized = readText(branchId);
  if (!normalized) throw new Error('BRANCH_ID_REQUIRED_FOR_INVOICE_NUMBER');
  if (normalized.toUpperCase() === 'MAIN') return 'MAIN';

  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash = Math.imul(hash ^ normalized.charCodeAt(index), 0x01000193) >>> 0;
  }

  const namespaceSize = 36 ** 6;
  return (hash % namespaceSize).toString(36).toUpperCase().padStart(6, '0');
};

export const getNextBranchSalesInvoiceNumber = (
  records: SalesInvoiceRecord[],
  tenantId: string,
  branchId: string
): string => {
  const normalizedTenantId = readText(tenantId);
  if (!normalizedTenantId) throw new Error('TENANT_ID_REQUIRED_FOR_INVOICE_NUMBER');
  const normalizedBranchId = readText(branchId);
  const tag = deriveBranchInvoiceTag(normalizedBranchId);
  const taggedPattern = new RegExp(`^SAL-${tag}-([0-9]+)$`, 'i');
  const legacyPattern = /^SAL-([0-9]+)$/i;

  const highestSequence = records.reduce((highest, record) => {
    if (readText(record.tenantId ?? record.tenant_id) !== normalizedTenantId ||
        readText(record.branchId ?? record.branch_id) !== normalizedBranchId) return highest;

    for (const field of ['invoiceNumber', 'invoice_number']) {
      const value = readText(record[field]);
      const match = value.match(taggedPattern) || value.match(legacyPattern);
      if (match) {
        const sequence = Number(match[1]);
        if (Number.isSafeInteger(sequence) && sequence > highest) return sequence;
      }
    }
    return highest;
  }, 0);

  return `SAL-${tag}-${highestSequence + 1}`;
};

export const resolveArchiveInvoiceDisplayNumber = (
  invoice: SalesInvoiceRecord,
  entityType: 'SALE' | 'PURCHASE'
): string => {
  if (entityType === 'SALE') {
    const invoiceNumber = readText(invoice.invoiceNumber, invoice.invoice_number);
    if (invoiceNumber) return normalizeLegacySalesInvoiceNumber(invoiceNumber);
    return normalizeLegacySalesInvoiceNumber(readText(invoice.SaleID, invoice.saleId, invoice.id));
  }
  return readText(invoice.supplierInvoiceNumber, invoice.supplier_invoice_number, invoice.invoiceNumber,
    invoice.invoice_number, invoice.invoiceId, invoice.purchase_id, invoice.id);
};
