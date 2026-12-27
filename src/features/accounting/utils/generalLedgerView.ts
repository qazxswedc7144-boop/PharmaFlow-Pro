import { extractCanonicalAccountCode, formatJournalReference, formatJournalSourceTypeLabel, normalizeJournalSourceType, resolveJournalAccountName } from './journalDisplay';

export interface GeneralLedgerAccount {
  id?: string; code?: string; name?: string; type?: string; account_type?: string;
  balanceType?: string; balance_type?: string;
}
export interface GeneralLedgerLine {
  id?: string; accountId: string; accountName?: string; debit: number; credit: number;
  description?: string; [key: string]: unknown;
}
export interface GeneralLedgerEntry {
  id: string; date: string; createdAt?: string; created_at?: string; timestamp?: string;
  sourceId?: string; sourceType?: string; description?: string; branchId?: string; status?: string; lines: GeneralLedgerLine[];
  [key: string]: unknown;
}
export interface GeneralLedgerFilters {
  accountId?: string; sourceType?: string; fromDate?: string; toDate?: string;
  searchTerm?: string; selectedAccountId?: string; branchId?: string; requireBranchScope?: boolean;
}
export interface GeneralLedgerRow {
  id: string; entryId: string; date: string; createdAt?: string; description: string;
  accountId: string; accountCode: string; accountName: string; debit: number; credit: number;
  runningBalance: number | null; sourceId?: string; sourceType?: string;
  entryBalanced: boolean; entry: GeneralLedgerEntry; line: GeneralLedgerLine;
}
export interface GeneralLedgerStats {
  entryCount: number; totalDebit: number; totalCredit: number; difference: number;
  rowTotalDebit: number; rowTotalCredit: number;
  isBalanced: boolean; unbalancedEntryCount: number;
}
export interface GeneralLedgerView { rows: GeneralLedgerRow[]; stats: GeneralLedgerStats; }

const numeric = (value: unknown): number => {
  const result = Number(value ?? 0);
  return Number.isFinite(result) ? result : 0;
};
const time = (value?: string): number => {
  if (!value) return 0;
  const result = new Date(value).getTime();
  return Number.isFinite(result) ? result : 0;
};
const createdTime = (entry: GeneralLedgerEntry) => time(entry.createdAt || entry.created_at || entry.timestamp);
const newestFirst = (a: GeneralLedgerEntry, b: GeneralLedgerEntry) =>
  time(b.date) - time(a.date) || createdTime(b) - createdTime(a) || String(b.id).localeCompare(String(a.id));
const oldestFirst = (a: GeneralLedgerEntry, b: GeneralLedgerEntry) =>
  time(a.date) - time(b.date) || createdTime(a) - createdTime(b) || String(a.id).localeCompare(String(b.id));
const key = (value: unknown) => extractCanonicalAccountCode(value).trim();
const accountFor = (id: string, accounts: GeneralLedgerAccount[]) => accounts.find(account => {
  const canonical = key(id);
  const accountId = key(account.id);
  const code = key(account.code);
  const normalizedCode = code && !code.startsWith('ACC-') ? `ACC-${code}` : code;
  return canonical === accountId || canonical === code || canonical === normalizedCode;
});
const sameAccount = (left: string, right: string, accounts: GeneralLedgerAccount[]) => {
  if (key(left) === key(right)) return true;
  const leftAccount = accountFor(left, accounts);
  const rightAccount = accountFor(right, accounts);
  if (!leftAccount || !rightAccount) return false;
  return Boolean(leftAccount.id && rightAccount.id && key(leftAccount.id) === key(rightAccount.id)) ||
    Boolean(leftAccount.code && rightAccount.code && key(leftAccount.code) === key(rightAccount.code));
};
const normalSide = (accountId: string, accounts: GeneralLedgerAccount[]): 'DEBIT' | 'CREDIT' => {
  const account = accountFor(accountId, accounts);
  const explicit = String(account?.balanceType || account?.balance_type || '').toUpperCase();
  if (explicit === 'DEBIT' || explicit === 'CREDIT') return explicit;
  const type = String(account?.type || account?.account_type || '').toUpperCase();
  return ['LIABILITY', 'EQUITY', 'REVENUE'].includes(type) ? 'CREDIT' : 'DEBIT';
};
const normalizedText = (value: unknown) => String(value ?? '').toLocaleLowerCase().trim();

export function getGeneralLedgerNormalBalance(accountId: string, accounts: GeneralLedgerAccount[]): 'DEBIT' | 'CREDIT' {
  return normalSide(accountId, accounts);
}
export function isJournalEntryBalanced(lines: GeneralLedgerLine[], tolerance = 0.01): boolean {
  const debit = lines.reduce((sum, line) => sum + numeric(line.debit), 0);
  const credit = lines.reduce((sum, line) => sum + numeric(line.credit), 0);
  return Math.abs(debit - credit) < tolerance;
}

const emptyGeneralLedgerView = (): GeneralLedgerView => ({
  rows: [],
  stats: {
    entryCount: 0, totalDebit: 0, totalCredit: 0, difference: 0,
    rowTotalDebit: 0, rowTotalCredit: 0,
    isBalanced: true, unbalancedEntryCount: 0
  }
});

export function buildGeneralLedgerView(
  entries: GeneralLedgerEntry[], accounts: GeneralLedgerAccount[], filters: GeneralLedgerFilters = {}
): GeneralLedgerView {
  const activeBranchId = typeof filters.branchId === 'string' ? filters.branchId.trim() : '';
  if (filters.requireBranchScope && !activeBranchId) return emptyGeneralLedgerView();

  // Missing status is accepted only for legacy rows; all explicit statuses must be Posted.
  // Saved is intentionally excluded because no journal-posting path establishes it as posted.
  const scopedEntries = entries.filter(entry => {
    if (activeBranchId && String(entry.branchId || '').trim() !== activeBranchId) return false;
    if (entry.status == null) return true;
    return String(entry.status).trim().toUpperCase() === 'POSTED';
  });

  const selected = filters.selectedAccountId || filters.accountId || '';
  const accountFilter = filters.accountId || '';
  const sourceFilter = normalizeJournalSourceType(filters.sourceType);
  const search = normalizedText(filters.searchTerm);
  const balances = new Map<string, number>();

  // Balances use the full account history; presentation filters must not reset opening balances.
  if (selected) {
    let balance = 0;
    const side = normalSide(selected, accounts);
    [...scopedEntries].sort(oldestFirst).forEach(entry => entry.lines.forEach((line, index) => {
      if (!sameAccount(line.accountId, selected, accounts)) return;
      const movement = numeric(line.debit) - numeric(line.credit);
      balance += side === 'DEBIT' ? movement : -movement;
      balances.set(`${entry.id}::${index}`, balance);
    }));
  }

  const rows: GeneralLedgerRow[] = [];
  const matchedEntries: GeneralLedgerEntry[] = [];
  [...scopedEntries].sort(newestFirst).forEach(entry => {
    const dateKey = String(entry.date || '').slice(0, 10);
    if (filters.fromDate && dateKey < filters.fromDate) return;
    if (filters.toDate && dateKey > filters.toDate) return;
    if (sourceFilter && normalizeJournalSourceType(entry.sourceType) !== sourceFilter) return;
    const matches = entry.lines.map((line, index) => ({ line, index })).filter(({ line }) => {
      if (accountFilter && !sameAccount(line.accountId, accountFilter, accounts)) return false;
      if (selected && !sameAccount(line.accountId, selected, accounts)) return false;
      if (!search) return true;
      const matchedAccount = accountFor(line.accountId, accounts);
      const searchable = [
        entry.id, entry.date, entry.sourceId, entry.sourceType,
        formatJournalSourceTypeLabel(entry.sourceType),
        formatJournalReference(entry.sourceType, entry.sourceId),
        entry.description, line.description, line.accountName, matchedAccount?.name,
        matchedAccount?.code, line.accountId
      ].map(normalizedText).join(' ');
      return searchable.includes(search);
    });
    if (!matches.length) return;
    matchedEntries.push(entry);
    const balanced = isJournalEntryBalanced(entry.lines);
    matches.forEach(({ line, index }) => {
      const account = accountFor(line.accountId, accounts);
      rows.push({
        id: `${entry.id}::${index}`, entryId: entry.id, date: entry.date,
        createdAt: entry.createdAt || entry.created_at || entry.timestamp,
        description: String(line.description || entry.description || ''),
        accountId: key(line.accountId),
        accountCode: String(account?.code || key(line.accountId)),
        accountName: resolveJournalAccountName(line.accountId, accounts, line.accountName),
        debit: numeric(line.debit), credit: numeric(line.credit),
        runningBalance: selected ? (balances.get(`${entry.id}::${index}`) ?? 0) : null,
        sourceId: entry.sourceId, sourceType: entry.sourceType,
        entryBalanced: balanced, entry, line
      });
    });
  });

  const totalDebit = matchedEntries.reduce((sum, entry) =>
    sum + entry.lines.reduce((lineSum, line) => lineSum + numeric(line.debit), 0), 0);
  const totalCredit = matchedEntries.reduce((sum, entry) =>
    sum + entry.lines.reduce((lineSum, line) => lineSum + numeric(line.credit), 0), 0);
  const rowTotalDebit = rows.reduce((sum, row) => sum + row.debit, 0);
  const rowTotalCredit = rows.reduce((sum, row) => sum + row.credit, 0);
  const unbalancedEntryCount = matchedEntries.filter(entry => !isJournalEntryBalanced(entry.lines)).length;
  const difference = totalDebit - totalCredit;
  return {
    rows,
    stats: {
      entryCount: matchedEntries.length, totalDebit, totalCredit, difference,
      rowTotalDebit, rowTotalCredit, unbalancedEntryCount,
      isBalanced: unbalancedEntryCount === 0 && Math.abs(difference) < 0.01
    }
  };
}
