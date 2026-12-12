export type InvoiceLifecycleFields = {
  status?: unknown;
  documentStatus?: unknown;
  invoiceStatus?: unknown;
  InvoiceStatus?: unknown;
};

function lifecycleValues(invoice: unknown): string[] {
  const row = (invoice && typeof invoice === 'object' ? invoice : {}) as InvoiceLifecycleFields;
  return [row.status, row.documentStatus, row.invoiceStatus, row.InvoiceStatus]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim().toUpperCase());
}

/**
 * Invoice.status is the authoritative cancellation marker. Legacy document-status
 * fields are also checked so older local records fail closed when marked cancelled.
 */
export function isInvoiceCancelled(invoice: unknown): boolean {
  const values = lifecycleValues(invoice);
  return values.includes('CANCELLED') || values.includes('VOID');
}

export function isInvoiceDraft(invoice: unknown): boolean {
  return !isInvoiceCancelled(invoice) && lifecycleValues(invoice).includes('DRAFT');
}

export function isInvoicePosted(invoice: unknown): boolean {
  if (isInvoiceCancelled(invoice) || isInvoiceDraft(invoice)) return false;
  return lifecycleValues(invoice).includes('POSTED');
}
