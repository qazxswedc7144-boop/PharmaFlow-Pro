import { describe, expect, it } from 'vitest';
import { buildGeneralLedgerView, getGeneralLedgerNormalBalance, isJournalEntryBalanced } from './generalLedgerView';
import { buildJournalEntryPrintHtml, formatJournalSourceTypeLabel, normalizeJournalSourceType, resolveJournalAccountName } from './journalDisplay';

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
  it('fails closed when branch scope is required but the active branch is missing', () => {
    const view = buildGeneralLedgerView([
      entry('unscoped', '2026-01-01', [{ accountId: 'cash', debit: 10, credit: 0 }], { branchId: 'branch-a' })
    ], accounts, { requireBranchScope: true, branchId: '  ' });
    expect(view.rows).toEqual([]);
    expect(view.stats).toEqual({
      entryCount: 0, totalDebit: 0, totalCredit: 0, difference: 0,
      rowTotalDebit: 0, rowTotalCredit: 0, isBalanced: true, unbalancedEntryCount: 0
    });
  });

  it('isolates branch history before calculating rows, totals, and running balances', () => {
    const view = buildGeneralLedgerView([
      entry('a1', '2026-01-01', [
        { accountId: 'cash', debit: 100, credit: 0 },
        { accountId: 'revenue', debit: 0, credit: 100 }
      ], { branchId: 'branch-a' }),
      entry('b1', '2026-01-02', [
        { accountId: 'cash', debit: 900, credit: 0 },
        { accountId: 'revenue', debit: 0, credit: 900 }
      ], { branchId: 'branch-b' }),
      entry('a2', '2026-01-03', [
        { accountId: 'cash', debit: 0, credit: 20 },
        { accountId: 'revenue', debit: 20, credit: 0 }
      ], { branchId: 'branch-a' }),
      entry('legacy-no-branch', '2026-01-04', [
        { accountId: 'cash', debit: 5000, credit: 0 }
      ])
    ], accounts, {
      requireBranchScope: true, branchId: ' branch-a ', selectedAccountId: 'cash', accountId: 'cash'
    });

    expect([...new Set(view.rows.map(row => row.entryId))]).toEqual(['a2', 'a1']);
    expect(view.rows.map(row => row.runningBalance)).toEqual([80, 100]);
    expect(view.stats).toMatchObject({
      entryCount: 2, totalDebit: 120, totalCredit: 120,
      rowTotalDebit: 100, rowTotalCredit: 20, isBalanced: true
    });
  });

  it('includes only Posted and legacy entries without status; excludes Saved, DRAFT, and CANCELLED', () => {
    const view = buildGeneralLedgerView([
      entry('posted', '2026-02-01', [{ accountId: 'cash', debit: 10, credit: 10 }], { status: 'pOsTeD' }),
      entry('saved', '2026-02-02', [{ accountId: 'cash', debit: 20, credit: 20 }], { status: 'Saved' }),
      entry('draft', '2026-02-03', [{ accountId: 'cash', debit: 30, credit: 30 }], { status: 'dRaFt' }),
      entry('cancelled', '2026-02-04', [{ accountId: 'cash', debit: 40, credit: 40 }], { status: 'CANCELLED' }),
      entry('legacy', '2026-02-05', [{ accountId: 'cash', debit: 50, credit: 50 }])
    ], accounts);

    expect([...new Set(view.rows.map(row => row.entryId))]).toEqual(['legacy', 'posted']);
    expect(view.stats).toMatchObject({ entryCount: 2, totalDebit: 60, totalCredit: 60, isBalanced: true });
  });

  it('normalizes known source aliases without classifying generic vouchers as receipt or payment', () => {
    const data = [
      entry('return', '2026-03-01', [
        { accountId: 'cash', debit: 10, credit: 0 }, { accountId: 'revenue', debit: 0, credit: 10 }
      ], { sourceType: 'RETURN' }),
      entry('manual', '2026-03-02', [
        { accountId: 'cash', debit: 20, credit: 0 }, { accountId: 'revenue', debit: 0, credit: 20 }
      ], { sourceType: 'JOURNAL_WORKFLOW' }),
      entry('voucher', '2026-03-03', [
        { accountId: 'cash', debit: 30, credit: 0 }, { accountId: 'revenue', debit: 0, credit: 30 }
      ], { sourceType: 'VOUCHER' })
    ];

    expect(buildGeneralLedgerView(data, accounts, { sourceType: 'SALES_RETURN' }).rows.map(row => row.entryId)).toEqual(['return', 'return']);
    expect(buildGeneralLedgerView(data, accounts, { sourceType: 'MANUAL' }).rows.map(row => row.entryId)).toEqual(['manual', 'manual']);
    expect(normalizeJournalSourceType('VOUCHER')).toBe('VOUCHER');
    expect(normalizeJournalSourceType('VOUCHER')).not.toBe('VOUCHER_RECEIPT');
    expect(normalizeJournalSourceType('VOUCHER')).not.toBe('VOUCHER_PAYMENT');
    expect(formatJournalSourceTypeLabel('VOUCHER')).toBe('سند مالي');
    expect(formatJournalSourceTypeLabel('JOURNAL_WORKFLOW')).toBe('قيد يدوي');
    expect(normalizeJournalSourceType('RETURN')).toBe('SALES_RETURN');
    expect(normalizeJournalSourceType('MANUAL_JOURNAL')).toBe('MANUAL');
  });

  it('keeps visible-row totals separate from full-entry balance checks', () => {
    const balanced = entry('partial', '2026-04-01', [
      { accountId: 'cash', accountName: 'الصندوق', debit: 100, credit: 0 },
      { accountId: 'revenue', accountName: 'الإيرادات', debit: 0, credit: 100 }
    ]);

    const accountView = buildGeneralLedgerView([balanced], accounts, {
      selectedAccountId: 'cash', accountId: 'cash'
    });
    expect(accountView.rows).toHaveLength(1);
    expect(accountView.stats).toMatchObject({
      rowTotalDebit: 100, rowTotalCredit: 0,
      totalDebit: 100, totalCredit: 100, isBalanced: true
    });

    const searchView = buildGeneralLedgerView([balanced], accounts, { searchTerm: 'الصندوق' });
    expect(searchView.rows).toHaveLength(1);
    expect(searchView.stats).toMatchObject({
      rowTotalDebit: 100, rowTotalCredit: 0,
      totalDebit: 100, totalCredit: 100, isBalanced: true
    });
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
