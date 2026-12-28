import Decimal from 'decimal.js-light';
import { db, getCurrentUserSession } from '@/core/db';
import { Account, AccountingEntry, CashFlow, Transaction } from '@/types';
import { useAuthStore } from '@/store/authStore';
import { generateTransactionUuid } from '@/utils/uuid';
import { resolveTrustedSessionScope, type TrustedSessionScope } from '@/core/security/trustedScope';

const MAX_ACCOUNTING_SLICE = 200;

const sameTrustedScope = (left: TrustedSessionScope, right: TrustedSessionScope): boolean =>
  left.tenantId === right.tenantId &&
  left.branchId === right.branchId &&
  left.userId === right.userId;

const sameTrustedTenantUserScope = (left: TrustedSessionScope, right: TrustedSessionScope): boolean =>
  left.tenantId === right.tenantId && left.userId === right.userId;

function assertTrustedScopeUnchanged(initial: TrustedSessionScope, requireBranch: boolean): void {
  const current = resolveTrustedSessionScope({ requireAuth: true, requireBranch });
  const unchanged = requireBranch ? sameTrustedScope(initial, current) : sameTrustedTenantUserScope(initial, current);
  if (!unchanged) throw new Error('ACCOUNTING_SCOPE_CHANGED: Trusted tenant, branch, or user changed during the operation.');
}

/**
 * Reads journal entries only for the authenticated tenant and active branch.
 * Scope-resolution failures are expected during bootstrap/logout and fail closed;
 * IndexedDB failures are deliberately allowed to propagate to the caller.
 */
async function readActiveBranchJournalEntries(tx?: any): Promise<AccountingEntry[]> {
  let initialScope: TrustedSessionScope;
  try {
    initialScope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: true });
  } catch {
    return [];
  }

  if (tx !== undefined && (!tx || typeof tx.table !== 'function')) {
    throw new Error('ACCOUNTING_READ_REJECTED: INVALID_ACTIVE_TRANSACTION');
  }
  const journalEntriesTable = tx ? tx.table('journalEntries') : db.journalEntries;
  const entries = await journalEntriesTable
    .where('[tenantId+branchId]')
    .equals([initialScope.tenantId, initialScope.branchId])
    .toArray();

  let currentScope: TrustedSessionScope;
  try {
    currentScope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: true });
  } catch {
    return [];
  }

  if (!sameTrustedScope(initialScope, currentScope)) return [];

  return entries.filter((entry) => {
    const record = entry as AccountingEntry & { tenantId?: unknown; branchId?: unknown };
    return (
      typeof record.tenantId === 'string' &&
      record.tenantId.trim() === initialScope.tenantId &&
      typeof record.branchId === 'string' &&
      record.branchId.trim() === initialScope.branchId
    );
  });
}

export const AccountingRepository = {
  // --- دليل الحسابات ---
  getAccounts: async (): Promise<Account[]> => {
    return await db.getAccounts();
  },

  getAccountById: async (id: string): Promise<Account | undefined> => {
    return await db.accounts.get(id);
  },

  saveAccount: async (account: Account) => {
    await db.accounts.put(account);
  },

  deleteAccount: async (id: string) => {
    await db.accounts.delete(id);
  },

  // --- القيود اليومية ---
  getAllJournalEntries: async (): Promise<AccountingEntry[]> => {
    return await readActiveBranchJournalEntries();
  },

  getEntries: async (tx?: any): Promise<AccountingEntry[]> => {
    return await readActiveBranchJournalEntries(tx);
  },

  getRecentJournalEntries: async (): Promise<AccountingEntry[]> => {
    const entries = await readActiveBranchJournalEntries();
    return entries
      .sort((left, right) => {
        const leftDate = new Date((left as any).date || 0).getTime();
        const rightDate = new Date((right as any).date || 0).getTime();
        return rightDate - leftDate;
      })
      .slice(0, MAX_ACCOUNTING_SLICE);
  },

  addEntry: async (entry: AccountingEntry, tx?: any, assertWriteContext?: () => void) => {
    const totalDebit = entry.lines.reduce(
      (sum, l) => sum + (l.debit || 0),
      0
    );

    const totalCredit = entry.lines.reduce(
      (sum, l) => sum + (l.credit || 0),
      0
    );

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      throw new Error(
        `قيد غير متزن: إجمالي المدين (${totalDebit}) لا يساوي إجمالي الدائن (${totalCredit}) للفاتورة #${entry.sourceId}`
      );
    }

    const performWrite = async (t: any) => {
      assertWriteContext?.();
      if (!t || typeof t.table !== 'function') {
        throw new Error(
          'ACCOUNTING_WRITE_REJECTED: ACTIVE_TRANSACTION_REQUIRED'
        );
      }

      const entryId =
        entry.id || generateTransactionUuid('JE');

      const authState = useAuthStore.getState();
      const user = authState.user;
      const sessionTenantId =
        getCurrentUserSession()?.tenantId ||
        (user as any)?.tenantId ||
        (user as any)?.tenant_id ||
        authState.tenantId ||
        null;
      const entryTenantId = (entry as any).tenantId;
      const tenantId = sessionTenantId;

      if (
        !tenantId ||
        tenantId === 'default' ||
        tenantId === 'default-tenant' ||
        tenantId === 'tenant-default' ||
        tenantId === 'main'
      ) {
        throw new Error(
          'FAIL_CLOSED: قيد اليومية يتطلب سياق مؤسسة موثوق (Trusted Tenant Context Required).'
        );
      }
      if (entryTenantId && entryTenantId !== tenantId) {
        throw new Error(
          `CROSS_TENANT_ENTRY_FORBIDDEN: Journal entry tenant "${entryTenantId}" does not match authenticated tenant "${tenantId}".`
        );
      }

      let branchId = (entry as any).branchId;
      if (
        !branchId ||
        branchId === 'main' ||
        branchId === 'default' ||
        branchId === 'default-branch' ||
        branchId === 'BRH-DEFAULT'
      ) {
        const authState = useAuthStore.getState();
        const user = authState.user;

        branchId =
          (user as any)?.branchId ||
          (user as any)?.branch_id ||
          authState.branchId ||
          null;
      }

      if (
        !tenantId ||
        tenantId === 'default' ||
        tenantId === 'default-tenant' ||
        tenantId === 'tenant-default' ||
        tenantId === 'main'
      ) {
        throw new Error(
          'FAIL_CLOSED: قيد اليومية يتطلب سياق مؤسسة موثوق (Trusted Tenant Context Required).'
        );
      }

      if (
        !branchId ||
        branchId === 'main' ||
        branchId === 'default' ||
        branchId === 'default-branch' ||
        branchId === 'BRH-DEFAULT'
      ) {
        throw new Error(
          'FAIL_CLOSED: قيد اليومية يتطلب فرع موثوق للمؤسسة (Trusted Branch Context Required).'
        );
      }

      /*
       * IMPORTANT:
       * t is the real Dexie Transaction supplied by safeTransaction().
       * Never fall back to global db tables here.
       */
      const jeTbl = t.table('journalEntries');
      const accTbl = t.table('accounts');
      const jlTbl = t.table('journalLines');

      const now = new Date().toISOString();

      /*
       * Transaction-scoped idempotency.
       *
       * If the same journal entry was already committed,
       * do not apply account balances or journal lines again.
       */
      const existingEntry = await jeTbl.get(entryId);
      assertWriteContext?.();

      if (existingEntry) {
        const sameScope =
          (existingEntry as any).tenantId === tenantId &&
          (existingEntry as any).branchId === branchId &&
          (existingEntry as any).sourceId === entry.sourceId &&
          (existingEntry as any).sourceType === entry.sourceType;

        if (!sameScope) {
          throw new Error(
            `ACCOUNTING_IDEMPOTENCY_CONFLICT: Journal entry ${entryId} already exists in a different scope or source.`
          );
        }

        return;
      }

      assertWriteContext?.();
      await jeTbl.put({
        ...entry,
        id: entryId,
        createdAt:
          (entry as any).createdAt ||
          entry.created_at ||
          now,
        created_at:
          entry.created_at ||
          (entry as any).createdAt ||
          now,
        tenantId,
        branchId,
        status: entry.status || 'Posted'
      });

      /*
       * Update account balances and persist journal lines
       * inside the SAME Dexie transaction.
       */
      for (const line of entry.lines) {
        const lineAccId =
          line.accountId ||
          line.account_id ||
          'ACC-GENERIC';

        const lineEntryId =
          line.entryId ||
          line.entry_id ||
          entryId;

        const amount =
          (line.debit || 0) -
          (line.credit || 0);

        const account = await accTbl.get(lineAccId);
        if (!account) {
          throw new Error(
            `ACCOUNT_BALANCE_ACCOUNT_NOT_FOUND: Account "${lineAccId}" referenced by journal entry "${entryId}" does not exist.`
          );
        }
        if (account.tenantId !== tenantId) {
          throw new Error(
            `CROSS_TENANT_ACCOUNT_FORBIDDEN: Account "${lineAccId}" is not owned by entry tenant "${tenantId}".`
          );
        }

        assertWriteContext?.();
        const updated = await accTbl.update(lineAccId, {
          balance:
            (Number(account.balance) || 0) +
            amount,
          updatedAt: now
        });
        if (updated !== 1) {
          throw new Error(
            `ACCOUNT_BALANCE_UPDATE_FAILED: Account "${lineAccId}" for journal entry "${entryId}" was not updated.`
          );
        }

        assertWriteContext?.();
        await jlTbl.add({
          ...line,
          id:
            line.id ||
            line.lineId ||
            generateTransactionUuid('JL'),
          entryId: lineEntryId,
          entry_id: lineEntryId,
          accountId: lineAccId,
          account_id: lineAccId,
          tenantId,
          branchId
        });
      }
    };

    if (tx) {
      await performWrite(tx);
    } else {
      await db.safeTransaction(
        'rw',
        [
          'journalEntries',
          'accounts',
          'journalLines'
        ],
        performWrite
      );
    }
  },
    // Alias for addEntry to support legacy code
  addJournalEntry: async (entry: AccountingEntry) => {
    return await AccountingRepository.addEntry(entry);
  },

  deleteEntry: async (entryId: string, tx?: any) => {
    const performDelete = async (t: any) => {
      if (!t || typeof t.table !== 'function') throw new Error('ACCOUNTING_WRITE_REJECTED: ACTIVE_TRANSACTION_REQUIRED');
      const scope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: true });
      const je = t.table('journalEntries'), accounts = t.table('accounts'), lines = t.table('journalLines');
      const entry = await je.get(entryId);
      if (!entry) throw new Error(`JOURNAL_ENTRY_NOT_FOUND: Entry ${entryId} does not exist or was already deleted.`);
      if (entry.tenantId !== scope.tenantId || entry.branchId !== scope.branchId) {
        throw new Error('CROSS_SCOPE_JOURNAL_ENTRY_FORBIDDEN: Journal entry does not belong to the authenticated tenant and active branch.');
      }
      const saved = await lines.where('entryId').equals(entryId).toArray();
      const inline = Array.isArray(entry.lines) ? entry.lines : [];
      if (!saved.length && !inline.length) throw new Error(`JOURNAL_LINES_MISSING: Entry ${entryId} has no journal lines.`);
      if (!saved.length) throw new Error(`PERSISTED_JOURNAL_LINES_MISSING: Entry ${entryId} has no persisted journal lines.`);
      if (!inline.length) throw new Error(`INLINE_JOURNAL_LINES_MISSING: Entry ${entryId} has no inline journal lines.`);
      if (saved.length !== inline.length) throw new Error(`JOURNAL_LINE_COUNT_MISMATCH: Saved and inline line counts differ for ${entryId}.`);
      if (saved.length < 2) throw new Error(`INVALID_JOURNAL_LINE_COUNT: Entry ${entryId} must contain at least 2 lines.`);
      if (saved.some((line: any) => line.tenantId !== scope.tenantId || line.branchId !== scope.branchId)) {
        throw new Error('CROSS_SCOPE_JOURNAL_LINE_FORBIDDEN: Persisted journal lines must belong to the authenticated tenant and branch.');
      }
      const parse = (raw: unknown, field: string): Decimal => {
        if (raw == null) return new Decimal(0);
        if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) throw new Error(`INVALID_JOURNAL_AMOUNTS: ${field} in entry ${entryId} is invalid.`);
        return new Decimal(raw);
      };
      const normalize = (line: any) => {
        const rawId = line?.accountId ?? line?.account_id;
        const accountId = typeof rawId === 'string' ? rawId.trim() : '';
        if (!accountId || accountId === 'ACC-GENERIC') throw new Error(`INVALID_ACCOUNT_ID: Entry ${entryId} has a missing or generic account ID.`);
        const debit = parse(line?.debit, 'Debit'), credit = parse(line?.credit, 'Credit');
        if ((debit.greaterThan(0) && credit.greaterThan(0)) || (debit.equals(0) && credit.equals(0))) throw new Error(`INVALID_JOURNAL_AMOUNTS: Entry ${entryId} has an invalid debit/credit line.`);
        return { accountId, debit, credit, signature: `${accountId}|${debit.toFixed(4)}|${credit.toFixed(4)}` };
      };
      const savedN = saved.map(normalize), inlineN = inline.map(normalize);
      const savedS = savedN.map((x: any) => x.signature).sort(), inlineS = inlineN.map((x: any) => x.signature).sort();
      if (savedS.some((signature: string, i: number) => signature !== inlineS[i])) throw new Error(`JOURNAL_LINE_DATA_MISMATCH: Persisted lines differ from inline lines for ${entryId}.`);
      let debitTotal = new Decimal(0), creditTotal = new Decimal(0);
      const deltas = new Map<string, Decimal>();
      for (const line of savedN) {
        debitTotal = debitTotal.plus(line.debit); creditTotal = creditTotal.plus(line.credit);
        deltas.set(line.accountId, (deltas.get(line.accountId) ?? new Decimal(0)).plus(line.credit.minus(line.debit)));
      }
      if (debitTotal.lessThanOrEqualTo(0) || debitTotal.minus(creditTotal).abs().greaterThan('0.01')) throw new Error(`UNBALANCED_JOURNAL_ENTRY: Entry ${entryId} is unbalanced.`);
      const updates: Array<{ id: string; balance: number }> = [];
      for (const [id, delta] of deltas) {
        const account = await accounts.get(id);
        if (!account) throw new Error(`ACCOUNT_NOT_FOUND: Account ${id} does not exist.`);
        if (account.tenantId !== scope.tenantId) throw new Error(`CROSS_TENANT_ACCOUNT_FORBIDDEN: Account ${id} must belong to tenant ${scope.tenantId}.`);
        if (account.branchId != null && account.branchId !== scope.branchId) throw new Error(`CROSS_BRANCH_ACCOUNT_FORBIDDEN: Account ${id} belongs to another branch.`);
        const balance = account.balance ?? 0;
        if (typeof balance !== 'number' || !Number.isFinite(balance)) throw new Error(`INVALID_ACCOUNT_BALANCE: Account ${id} has an invalid balance.`);
        const next = new Decimal(balance).plus(delta).toNumber();
        if (!Number.isFinite(next)) throw new Error(`INVALID_REVERSAL_AMOUNT: Account ${id} reversal is not finite.`);
        updates.push({ id, balance: next });
      }
      assertTrustedScopeUnchanged(scope, true);
      const now = new Date().toISOString();
      for (const item of updates) {
        assertTrustedScopeUnchanged(scope, true);
        const changed = await accounts.update(item.id, { balance: item.balance, updatedAt: now });
        if (changed !== 1) throw new Error(`ACCOUNT_BALANCE_UPDATE_FAILED: Account ${item.id} was not updated.`);
        assertTrustedScopeUnchanged(scope, true);
      }
      assertTrustedScopeUnchanged(scope, true);
      await je.delete(entryId);
      assertTrustedScopeUnchanged(scope, true);
      await lines.where('entryId').equals(entryId).delete();
      assertTrustedScopeUnchanged(scope, true);
    };
    if (tx !== undefined) await performDelete(tx);
    else await db.safeTransaction('rw', ['journalEntries', 'accounts', 'journalLines'], performDelete);
  },

  deleteEntriesBySource: async (sourceId: string, tx?: any) => {
    const performDelete = async (t: any) => {
      if (!t || typeof t.table !== 'function') throw new Error('ACCOUNTING_WRITE_REJECTED: ACTIVE_TRANSACTION_REQUIRED');
      const scope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: true });
      const entries = await t.table('journalEntries').where('[tenantId+branchId]').equals([scope.tenantId, scope.branchId]).toArray();
      assertTrustedScopeUnchanged(scope, true);
      const matches = entries.filter((entry: any) => entry.tenantId === scope.tenantId && entry.branchId === scope.branchId && entry.sourceId === sourceId);
      for (const entry of matches) {
        assertTrustedScopeUnchanged(scope, true);
        await AccountingRepository.deleteEntry(entry.id, t);
        assertTrustedScopeUnchanged(scope, true);
      }
    };
    if (tx !== undefined) await performDelete(tx);
    else await db.safeTransaction('rw', ['journalEntries', 'accounts', 'journalLines'], performDelete);
  },

  getAccountBalance: async (accountId: string): Promise<number> => {
    const scope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: false });
    if (typeof accountId !== 'string' || !accountId.trim()) throw new Error('ACCOUNT_LOOKUP_REJECTED: ACCOUNT_ID_REQUIRED');
    const account = await db.accounts.get(accountId);
    assertTrustedScopeUnchanged(scope, false);
    if (!account) return 0;
    if (account.tenantId !== scope.tenantId) throw new Error('CROSS_TENANT_ACCOUNT_FORBIDDEN: Account balance is outside the authenticated tenant.');
    if (typeof account.balance !== 'number' || !Number.isFinite(account.balance)) throw new Error('INVALID_ACCOUNT_BALANCE: Account balance is not finite.');
    return account.balance;
  },

  isDateLocked: async (date: string): Promise<boolean> => {
    const scope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: false });
    const period = await db.accountingPeriods.where('tenantId').equals(scope.tenantId)
      .and((candidate: any) => candidate.Start_Date <= date && candidate.End_Date >= date && candidate.Is_Locked === true)
      .first();
    assertTrustedScopeUnchanged(scope, false);
    return Boolean(period);
  },

  getTransactions: async (): Promise<Transaction[]> => {
    const invoices =
      await db.getTransactions();

    return invoices.map(inv => ({
      id: inv.id,
      date: inv.date,
      amount: inv.finalTotal,
      type:
        inv.type === 'SALE'
          ? 'sale'
          : 'purchase',
      customer: inv.partnerName,
      lastModified: inv.lastModified
    }));
  },

  getCashFlow: async (): Promise<CashFlow[]> => {
    return await db.getCashFlow();
  }
};
