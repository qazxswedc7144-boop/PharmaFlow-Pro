import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveArchiveInvoiceDisplayNumber } from '../utils/salesInvoiceNumber';

const source = readFileSync(resolve(process.cwd(), 'src/features/sales/pages/InvoicesArchiveModule.tsx'), 'utf8');

describe('invoice archive readable numbering', () => {
  it('uses the display-number resolver in export and archive views', () => {
    expect(source).toContain('resolveArchiveInvoiceDisplayNumber');
    expect(source).toContain("'رقم الفاتورة': displayNumber");
    expect(source).toContain('title={displayNumber}>{displayNumber}</span>');
    expect(source).toContain('<span title={displayNumber}>{displayNumber}</span>');
  });
  it('keeps internal IDs for navigation and financial lookups', () => {
    expect(source).toContain('onNavigate?.(view, { id })');
    expect(source).toContain('const total = finalTotals[id] || 0');
    expect(source).toContain('const isPeriodLocked = lockedInvoices[id] || false');
  });
  it('resolves sale, purchase, and legacy display numbers without rewriting records', () => {
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'SALE-tech', invoice_number: 'SAL-12' }, 'SALE')).toBe('SAL-12');
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'PUR-internal', invoiceNumber: 'PUR-12', supplierInvoiceNumber: 'SUP-55' }, 'PURCHASE')).toBe('SUP-55');
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'SALE-SALE-legacy' }, 'SALE')).toBe('SALE-legacy');
  });
  it('keeps all five row actions visible on touch/small screens', () => {
    const actionGroupStart = source.indexOf('flex justify-end gap-2 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-all');
    expect(actionGroupStart).toBeGreaterThanOrEqual(0);
    const actionGroupEnd = source.indexOf('</div>', actionGroupStart);
    const actionGroup = source.slice(actionGroupStart, actionGroupEnd);
    // Six JSX button nodes encode five actions because the edit action has mutually exclusive POSTED/non-POSTED branches.
    expect((actionGroup.match(/<button\b/g) || []).length).toBe(6);
  });

});
