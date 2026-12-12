import { describe, expect, it } from 'vitest';
import { isInvoiceCancelled } from './invoiceStatus';

describe('isInvoiceCancelled', () => {
  it.each(['CANCELLED', 'VOID'])('treats %s as a cancelled invoice status', status => {
    expect(isInvoiceCancelled({ status })).toBe(true);
  });

  it('normalizes legacy lifecycle values before checking cancellation', () => {
    expect(isInvoiceCancelled({ InvoiceStatus: ' void ' })).toBe(true);
    expect(isInvoiceCancelled({ documentStatus: 'CANCELLED' })).toBe(true);
  });

  it('does not treat active invoices as cancelled', () => {
    expect(isInvoiceCancelled({ status: 'CONFIRMED', documentStatus: 'POSTED' })).toBe(false);
  });
});
