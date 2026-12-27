import { describe, expect, it } from 'vitest';
import { buildGeneralLedgerView, getGeneralLedgerNormalBalance, isJournalEntryBalanced } from './generalLedgerView';
import { buildJournalEntryPrintHtml, resolveJournalAccountName } from './journalDisplay';

const accounts = [
  { id: 'cash', code: 'cash', name: 'الصندوق', type: 'ASSET' },
  { id: 'stock', code: 'stock', name: 'المخزون', type: 'ASSET' },
  { id: 'payable', code: 'payable', name: 'الموردون', type: 'LIABILITY' },
  { id: 'revenue', code: 'revenue', name: 'الإيرادات', type: 'REVENUE' },
  { id: 'expense', code: 'expense', name: 'المصروفات', type: 'EXPENSE' }
];
const entry = (id: string, date: string, lines: any[], extra: Record<string, unknown> = {}) => ({
  id, date, sourceType: 'SALE', sourceId: id, description: 'فاتورة مبيعات', lines, ...extra
});

describe('general ledger view calculations', () => {
  it('does not calculate a mixed running balance for all accounts', () => {
    const view = buildGeneralLedgerView([entry('j1', '2026-01-01', [
      { accountId: 'cash', accountName: 'الصندوق', debit: 100, credit: 0 },
      { accountId: 'revenue', accountName: 'الإيرادات', debit: 0, credit: 100 }
    ])], accounts);
    expect(view.rows.map(row => row.runningBalance)).toEqual([null, null]);
  });

  it('calculates debit-normal account balance oldest-first then displays newest-first', () => {
    const view = buildGeneralLedgerView([
      entry('j2', '2026-01-02', [{ accountId: 'cash', debit: 0, credit: 20 }]),
      entry('j1', '2026-01-01', [{ accountId: 'cash', debit: 100, credit: 0 }])
    ], accounts, { selectedAccountId: 'cash', accountId: 'cash' });
    expect(view.rows.map(row => row.entryId)).toEqual(['j2', 'j1']);
    expect(view.rows.map(row => row.runningBalance)).toEqual([80, 100]);
  });

  it('calculates credit-normal liability and revenue balances as credit-positive', () => {
    expect(getGeneralLedgerNormalBalance('payable', accounts)).toBe('CREDIT');
    expect(getGeneralLedgerNormalBalance('revenue', accounts)).toBe('CREDIT');
    const view = buildGeneralLedgerView([
      entry('p2', '2026-02-02', [{ accountId: 'payable', debit: 10, credit: 0 }]),
      entry('p1', '2026-02-01', [{ accountId: 'payable', debit: 0, credit: 50 }])
    ], accounts, { selectedAccountId: 'payable' });
    expect(view.rows.map(row => row.runningBalance)).toEqual([40, 50]);
  });

  it('resolves tenant-scoped account names and rejects local fallback labels', () => {
    const scopedAccounts = [
      { id: 'cash', code: 'cash', name: 'صندوق المؤسسة أ', tenantId: 'tenant-a' },
      { id: 'cash', code: 'cash', name: 'صندوق المؤسسة ب', tenantId: 'tenant-b' }
    ];
    expect(resolveJournalAccountName('tenant-a::cash', scopedAccounts, 'حساب محلي')).toBe('صندوق المؤسسة أ');
    expect(resolveJournalAccountName('tenant-c::cash', scopedAccounts, 'حساب محلي')).toBe('حساب غير معروف');
    const view = buildGeneralLedgerView([
      entry('tenant-row', '2026-01-01', [{ accountId: 'tenant-a::cash', accountName: 'حساب محلي', debit: 10, credit: 0 }])
    ], scopedAccounts);
    expect(view.rows[0]?.accountName).toBe('صندوق المؤسسة أ');
    expect(view.rows[0]?.accountName).not.toBe('حساب محلي');
  });

  it('defaults to debit normal balance when account type is unavailable', () => {
    expect(getGeneralLedgerNormalBalance('missing', [])).toBe('DEBIT');
  });

  it('sorts entries deterministically newest-first and preserves each entry original line order', () => {
    const view = buildGeneralLedgerView([
      entry('old', '2026-01-01', [
        { accountId: 'cash', debit: 1, credit: 0 },
        { accountId: 'stock', debit: 2, credit: 0 }
      ], { createdAt: '2026-01-01T10:00:00Z' }),
      entry('new-b', '2026-01-02', [{ accountId: 'cash', debit: 0, credit: 3 }], { createdAt: '2026-01-02T11:00:00Z' }),
      entry('new-a', '2026-01-02', [{ accountId: 'cash', debit: 0, credit: 4 }], { createdAt: '2026-01-02T12:00:00Z' })
    ], accounts);
    expect([...new Set(view.rows.map(row => row.entryId))]).toEqual(['new-a', 'new-b', 'old']);
    expect(view.rows.filter(row => row.entryId === 'old').map(row => row.accountId)).toEqual(['cash', 'stock']);
  });

  it('checks individual entries and the displayed entry collection for actual balance', () => {
    const balanced = entry('ok', '2026-03-01', [
      { accountId: 'cash', debit: 100, credit: 0 }, { accountId: 'revenue', debit: 0, credit: 100 }
    ]);
    const unbalanced = entry('bad', '2026-03-02', [
      { accountId: 'cash', debit: 100, credit: 0 }, { accountId: 'revenue', debit: 0, credit: 90 }
    ]);
    expect(isJournalEntryBalanced(balanced.lines)).toBe(true);
    expect(isJournalEntryBalanced(unbalanced.lines)).toBe(false);
    const view = buildGeneralLedgerView([balanced, unbalanced], accounts);
    expect(view.stats.isBalanced).toBe(false);
    expect(view.stats.unbalancedEntryCount).toBe(1);
    expect(view.rows.find(row => row.entryId === 'bad')?.entryBalanced).toBe(false);
  });

  it('filters by account, source type, dates and Arabic source label', () => {
    const data = [
      entry('sale-1', '2026-04-01', [
        { accountId: 'cash', accountName: 'الصندوق', debit: 50, credit: 0 },
        { accountId: 'revenue', accountName: 'الإيرادات', debit: 0, credit: 50 }
      ], { sourceType: 'SALE' }),
      entry('purchase-1', '2026-04-15', [
        { accountId: 'cash', accountName: 'الصندوق', debit: 0, credit: 20 },
        { accountId: 'stock', accountName: 'المخزون', debit: 20, credit: 0 }
      ], { sourceType: 'PURCHASE' }),
      entry('sale-2', '2026-05-01', [
        { accountId: 'cash', accountName: 'الصندوق', debit: 10, credit: 0 },
        { accountId: 'revenue', accountName: 'الإيرادات', debit: 0, credit: 10 }
      ], { sourceType: 'SALE' })
    ];
    expect(buildGeneralLedgerView(data, accounts, { accountId: 'cash' }).rows.every(row => row.accountId === 'cash')).toBe(true);
    expect(buildGeneralLedgerView(data, accounts, { sourceType: 'PURCHASE' }).stats.entryCount).toBe(1);
    expect(buildGeneralLedgerView(data, accounts, { fromDate: '2026-04-10', toDate: '2026-04-30' }).stats.entryCount).toBe(1);
    const arabic = buildGeneralLedgerView(data, accounts, { searchTerm: 'مشتريات' });
    expect(arabic.stats.entryCount).toBe(1);
    expect(arabic.rows.every(row => row.sourceType === 'PURCHASE')).toBe(true);
  });

  it('updates filtered statistics from complete matched journal entries', () => {
    const view = buildGeneralLedgerView([
      entry('one', '2026-06-01', [
        { accountId: 'cash', debit: 25, credit: 0 }, { accountId: 'revenue', debit: 0, credit: 25 }
      ]),
      entry('two', '2026-06-02', [
        { accountId: 'cash', debit: 40, credit: 0 }, { accountId: 'revenue', debit: 0, credit: 40 }
      ])
    ], accounts, { searchTerm: 'two' });
    expect(view.stats).toMatchObject({ entryCount: 1, totalDebit: 40, totalCredit: 40, isBalanced: true });
  });
});

describe('general ledger print balance label', () => {
  const html = (debit: number, credit: number) => buildJournalEntryPrintHtml({
    date: '2026-01-01', sourceType: 'SALE', sourceId: 'SALE-1',
    lines: [{ accountId: 'cash', debit, credit: 0 }, { accountId: 'revenue', debit: 0, credit }],
    accounts
  });
  it('labels balanced totals accurately', () => expect(html(100, 100)).toContain('الإجمالي المتوازن'));
  it('labels unbalanced totals accurately', () => expect(html(100, 90)).toContain('الإجمالي (غير متوازن)'));
  it('does not include the balanced label anywhere in unbalanced HTML', () => expect(html(100, 90)).not.toContain('الإجمالي المتوازن'));
  it('applies the one-cent balance tolerance', () => expect(html(100, 99.995)).toContain('الإجمالي المتوازن'));
});
