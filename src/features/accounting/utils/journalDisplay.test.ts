import { describe, expect, it } from 'vitest';
import {
  extractCanonicalAccountCode,
  formatJournalReference,
  resolveJournalAccountName,
  buildJournalEntryPrintHtml
} from './journalDisplay';

describe('journal display formatting', () => {
  it('never exposes tenant-prefixed internal account IDs', () => {
    expect(extractCanonicalAccountCode('11111111-1111::ACC-102')).toBe('ACC-102');
    expect(extractCanonicalAccountCode('ACC-102')).toBe('ACC-102');
  });

  it('resolves chart account names using the canonical code', () => {
    expect(resolveJournalAccountName(
      '11111111-1111::ACC-102',
      [{ code: 'ACC-102', name: 'الصندوق' }]
    )).toBe('الصندوق');
  });

  it('removes duplicated source type prefixes from references', () => {
    expect(formatJournalReference('PURCHASE', 'PUR-PURCHASE-20261215-001')).toBe(
      'PURCHASE #20261215-001'
    );
    expect(formatJournalReference('SALE', 'SALE-SALE-20261215-001')).toBe(
      'SALE #20261215-001'
    );
  });

  it('builds a standalone A4 RTL voucher with all debit and credit columns', () => {
    const html = buildJournalEntryPrintHtml({
      date: '2026-12-15',
      sourceType: 'SALE',
      sourceId: 'SALE-SALE-001',
      description: 'فاتورة مبيعات',
      lines: [{ accountId: 'TENANT::ACC-102', accountName: 'الصندوق', debit: 100, credit: 0 }]
    });
    expect(html).toContain('@page');
    expect(html).toContain('A4');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('الحساب');
    expect(html).toContain('مدين');
    expect(html).toContain('دائن');
    expect(html).toContain('الإجمالي المتوازن');
    expect(html).not.toContain('TENANT::ACC-102');
    expect(html).not.toContain('SALE-SALE-001');
  });
});
