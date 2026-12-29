import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { deleteAccountWithGuard } from './AccountManagement';

const readSource = (relativePath: string) =>
  readFileSync(new URL(relativePath, import.meta.url), 'utf8');

describe('Wave 3A mobile touch UX and account deletion guards', () => {
  it('prevents duplicate account deletion while the first request is pending', async () => {
    const inFlight = new Set<string>();
    let finishDelete!: () => void;
    const deleteRequest = new Promise<void>(resolve => { finishDelete = resolve; });
    const deleteAccount = vi.fn(() => deleteRequest);
    const reloadAccounts = vi.fn(async () => undefined);
    const onError = vi.fn();

    const first = deleteAccountWithGuard('account-1', inFlight, deleteAccount, reloadAccounts, onError);
    const second = await deleteAccountWithGuard('account-1', inFlight, deleteAccount, reloadAccounts, onError);

    expect(second).toBe(false);
    expect(deleteAccount).toHaveBeenCalledTimes(1);
    expect(reloadAccounts).not.toHaveBeenCalled();

    finishDelete();
    await expect(first).resolves.toBe(true);
    expect(reloadAccounts).toHaveBeenCalledTimes(1);
    expect(inFlight.has('account-1')).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports account deletion failures and releases the in-flight lock', async () => {
    const inFlight = new Set<string>();
    const failure = new Error('تعذر الحذف بسبب ارتباط الحساب');
    const deleteAccount = vi.fn(async () => { throw failure; });
    const reloadAccounts = vi.fn(async () => undefined);
    const onError = vi.fn();

    await expect(deleteAccountWithGuard('account-2', inFlight, deleteAccount, reloadAccounts, onError))
      .resolves.toBe(false);

    expect(onError).toHaveBeenCalledWith(failure);
    expect(reloadAccounts).not.toHaveBeenCalled();
    expect(inFlight.has('account-2')).toBe(false);
  });

  it('keeps account and adjustment actions visible on touch while preserving desktop hover', () => {
    const account = readSource('./AccountManagement.tsx');
    const adjustments = readSource('../../inventory/pages/AdjustmentsArchiveModule.tsx');
    const aging = readSource('../../reports/pages/AgingReportModule.tsx');

    expect(account).toContain('opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100');
    expect(adjustments).toContain('opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100');
    expect(aging).toContain('opacity-100 sm:opacity-0 sm:group-hover:opacity-100');
    expect(account).toContain('disabled={deletingId !== null}');
    expect(adjustments).toContain('disabled={deletingId !== null}');
  });

  it('uses the approved ledger header wording for the outflow column', () => {
    const ledger = readSource('../../inventory/components/ProductLedgerPage.tsx');
    expect(ledger).toContain("['البيان', 'التاريخ', 'الاسم', 'وارد', 'منصرف', 'رصيد'].map");
    expect(ledger).not.toContain("'صرف'");
  });
});
