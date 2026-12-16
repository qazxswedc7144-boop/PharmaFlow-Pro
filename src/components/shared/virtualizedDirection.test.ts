import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('react-window RTL direction regression', () => {
  it('defaults VirtualizedTable to RTL and supports an explicit LTR override', () => {
    const code = source('src/components/shared/VirtualizedTable.tsx');
    expect(code).toContain("direction?: 'rtl' | 'ltr'");
    expect(code).toContain("direction = 'rtl'");
    expect(code).toContain('<List\n          direction={direction}');
  });

  it('defaults VirtualizedList to RTL and supports an explicit LTR override', () => {
    const code = source('src/components/shared/VirtualizedList.tsx');
    expect(code).toContain("direction?: 'rtl' | 'ltr'");
    expect(code).toContain("direction = 'rtl'");
    expect(code).toContain('<List\n        direction={direction}');
  });

  it('passes RTL to all eleven react-window List instances across the nine source files', () => {
    const paths = [
      'src/features/sales/pages/InvoicesArchiveModule.tsx',
      'src/features/accounting/pages/AccountingModule.tsx',
      'src/features/reports/pages/AccountMovementReport.tsx',
      'src/features/reports/pages/ItemMovementDetailsReport.tsx',
      'src/features/inventory/pages/InventoryModule.tsx',
      'src/features/inventory/pages/AdjustmentsArchiveModule.tsx',
      'src/features/settings/components/AuditLogModule.tsx'
    ];
    const counts = [3, 1, 1, 1, 1, 1, 1];
    paths.forEach((file, index) => {
      const tags = [...source(file).matchAll(/<List\b[^>]*>/gs)].map(match => match[0]);
      expect(tags).toHaveLength(counts[index]!);
      tags.forEach(tag => expect(tag).toContain('direction="rtl"'));
    });
    expect(source('src/components/shared/VirtualizedTable.tsx')).toMatch(/<List\b[^>]*direction=\{direction\}/s);
    expect(source('src/components/shared/VirtualizedList.tsx')).toMatch(/<List\b[^>]*direction=\{direction\}/s);
  });

  it('keeps four archive data columns separate from the five action buttons in a 92px row', () => {
    const code = source('src/features/sales/pages/InvoicesArchiveModule.tsx');
    expect(code).toContain('filteredInvoices.length * 92');
    expect(code).toContain('itemSize={92}');
    expect(code).toContain('className="flex h-full flex-col border-b');
    expect(code).toMatch(/\{formatArchiveDate\(inv\.date \|\| inv\.Date\)\}<\/div>\s*<\/div>\s*<div className="flex h-8 shrink-0 items-center justify-end gap-1">/);
    const actionStart = code.indexOf('className="flex h-8 shrink-0 items-center justify-end gap-1"');
    const actionEnd = code.indexOf('</div>', actionStart);
    const actionBar = code.slice(actionStart, actionEnd);
    expect((actionBar.match(/<button/g) || [])).toHaveLength(5);
  });

  it('keeps AccountingModule and AccountMovementReport explicitly RTL', () => {
    for (const file of [
      'src/features/accounting/pages/AccountingModule.tsx',
      'src/features/reports/pages/AccountMovementReport.tsx'
    ]) {
      expect(source(file)).toMatch(/<List\b[^>]*direction="rtl"/s);
    }
  });

  it('resolves the supplier balance from current accounting state before using the selected object fallback', () => {
    const code = source('src/features/purchases/hooks/usePurchases.ts');
    expect(code).toContain('const resolvedSupplier = suppliers.find(sup => sup.id === s.id || sup.Supplier_ID === s.id)');
    expect(code).toContain('const currentBalance = resolvedSupplier?.balance ?? s.balance ?? 0');
    expect(code).toContain('currentBalance.toLocaleString');
    expect(code).toContain('[showNotification, currency, suppliers]');
  });
});
