import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountingEngine } from './AccountingEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';
import 'fake-indexeddb/auto';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { AccountingRepository } from '@/database/repositories/AccountingRepository';

describe('AccountingEngine local SALE tax split', () => {
  beforeEach(async () => {
    TokenProvider.setSession(
      { id: 'USER-UNIT-001', tenantId: 'TENANT-UNIT-001', role: 'admin' } as any,
      'unit-test-access-token',
      { tenantId: 'TENANT-UNIT-001', branchId: 'BRANCH-UNIT-001', roles: ['admin'] }
    );
    // Clear only the active tenant's accounts after establishing its session.
    // The DB guard intentionally rejects tenant-scoped mutations without a session.
    await db.accounts.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
  });

  it('uses a tenant-qualified fallback when a core account is absent from the active tenant chart', async () => {
    await expect(AccountingEngine.getCoreAccount('INVENTORY'))
      .resolves.toBe('TENANT-UNIT-001::ACC-102');
  });

  it('does not swallow tenant account lookup failures', async () => {
    vi.spyOn(db.accounts, 'where').mockImplementationOnce(() => {
      throw new Error('indexeddb-read-failed');
    });
    await expect(AccountingEngine.getCoreAccount('INVENTORY'))
      .rejects.toThrow('indexeddb-read-failed');
  });

  it('fails closed before updating a journal line account owned by another tenant', async () => {
    const foreignAccountId = 'TENANT-FOREIGN::ACC-102';
    // Return an explicitly foreign-owned record from the transaction-scoped table mock.
    // Dexie's normal write guards intentionally stamp the active tenant on local inserts.
    const foreignAccount = {
      id: foreignAccountId, tenantId: 'TENANT-FOREIGN', code: '102',
      name: 'Foreign inventory', type: 'ASSET', balance: 75, isActive: true
    };
    const accountUpdate = vi.fn();
    const tx = {
      table: (name: string) => {
        if (name === 'journalEntries') return {
          get: vi.fn().mockResolvedValue(undefined),
          put: vi.fn().mockResolvedValue('JE-CROSS-TENANT-ACCOUNT-001')
        };
        if (name === 'accounts') return {
          get: vi.fn().mockResolvedValue(foreignAccount),
          update: accountUpdate
        };
        if (name === 'journalLines') return { add: vi.fn() };
        throw new Error(`Unexpected table: ${name}`);
      }
    };
    await expect(AccountingRepository.addEntry({
      id: 'JE-CROSS-TENANT-ACCOUNT-001',
      tenantId: 'TENANT-UNIT-001',
      branchId: 'BRANCH-UNIT-001',
      status: 'Posted',
      lines: [
        { id: 'JL-CROSS-1', accountId: foreignAccountId, debit: 20, credit: 0 },
        { id: 'JL-CROSS-2', accountId: foreignAccountId, debit: 0, credit: 20 }
      ]
    } as any, tx)).rejects.toThrow(/CROSS_TENANT_ACCOUNT_FORBIDDEN/);

    expect(accountUpdate).not.toHaveBeenCalled();
  });

  it('debits receivables for gross total and credits net revenue plus tax payable', async () => {
    const accounts: Record<string, string> = {
      CASH: 'ACC-101',
      RECEIVABLE: 'ACC-103',
      SALES_REVENUE: 'ACC-401',
      TAX_PAYABLE: 'ACC-202',
      COGS: 'ACC-501',
      INVENTORY: 'ACC-102'
    };

    vi.spyOn(AccountingEngine, 'getCoreAccount').mockImplementation(async (type: any) => accounts[type] || 'ACC-GENERIC');
    await db.accounts.put({ id: 'ACC-TAX-TENANT-UNIT-001', code: '2201', name: 'VAT Payable', type: 'LIABILITY', isActive: true, tenantId: 'TENANT-UNIT-001' } as any);
    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
      baseAmount: amount,
      rate: 1
    }));

    const entry = await AccountingEngine.generateSalesEntry({
      id: 'SALE-LOCAL-TAX-001',
      SaleID: 'SALE-LOCAL-TAX-001',
      date: '2026-11-08T12:00:00.000Z',
      paymentStatus: 'Credit',
      currencyCode: 'USD',
      totalAmount: 115,
      revenueAmount: 100,
      taxAmount: 15,
      tenantId: 'TENANT-UNIT-001',
      branchId: 'BRANCH-UNIT-001',
      items: []
    } as any, []);

    const lineAmount = (accountId: string, side: 'debit' | 'credit') =>
      entry.lines.filter(line => line.accountId === accountId)
        .reduce((sum, line) => sum + line[side], 0);

    expect(lineAmount('ACC-103', 'debit')).toBe(115);
    expect(lineAmount('ACC-401', 'credit')).toBe(100);
    expect(lineAmount('ACC-TAX-TENANT-UNIT-001', 'credit')).toBe(15);
    expect(entry.lines.reduce((sum, line) => sum + line.debit, 0)).toBe(115);
    expect(entry.lines.reduce((sum, line) => sum + line.credit, 0)).toBe(115);
  });

  it('uses cash rather than receivables for a cash sale without changing the tax split', async () => {
    const accounts: Record<string, string> = {
      CASH: 'ACC-101',
      RECEIVABLE: 'ACC-103',
      SALES_REVENUE: 'ACC-401',
      TAX_PAYABLE: 'ACC-202',
      COGS: 'ACC-501',
      INVENTORY: 'ACC-102'
    };

    vi.spyOn(AccountingEngine, 'getCoreAccount').mockImplementation(async (type: any) => accounts[type] || 'ACC-GENERIC');
    await db.accounts.put({ id: 'ACC-TAX-CASH-TENANT-UNIT-001', code: '2201', name: 'VAT Payable', type: 'LIABILITY', isActive: true, tenantId: 'TENANT-UNIT-001' } as any);
    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
      baseAmount: amount,
      rate: 1
    }));

    const entry = await AccountingEngine.generateSalesEntry({
      id: 'SALE-CASH-TAX-001',
      SaleID: 'SALE-CASH-TAX-001',
      date: '2026-11-08T12:00:00.000Z',
      paymentStatus: 'Cash',
      currencyCode: 'USD',
      totalAmount: 115,
      revenueAmount: 100,
      taxAmount: 15,
      tenantId: 'TENANT-UNIT-001',
      branchId: 'BRANCH-UNIT-001',
      items: []
    } as any, []);

    expect(entry.lines.find(line => line.accountId === 'ACC-101')?.debit).toBe(115);
    expect(entry.lines.some(line => line.accountId === 'ACC-103')).toBe(false);
    expect(entry.lines.find(line => line.accountId === 'ACC-401')?.credit).toBe(100);
    expect(entry.lines.find(line => line.accountId === 'ACC-TAX-CASH-TENANT-UNIT-001')?.credit).toBe(15);
  });
  it('fails closed when the tenant has no tax payable account, even if another tenant has one', async () => {
    const accounts: Record<string, string> = { CASH: 'ACC-101', RECEIVABLE: 'ACC-103', SALES_REVENUE: 'ACC-401', COGS: 'ACC-501', INVENTORY: 'ACC-102' };
    vi.spyOn(AccountingEngine, 'getCoreAccount').mockImplementation(async (type: any) => accounts[type] || 'ACC-GENERIC');
    // Create the foreign account while authenticated as its actual owner.
    // The Dexie creating hook correctly stamps the active tenant and must not
    // be bypassed by supplying a different tenantId in the payload.
    TokenProvider.setSession(
      { id: 'USER-OTHER-001', tenantId: 'TENANT-OTHER', role: 'admin' } as any,
      'other-tenant-test-token',
      { tenantId: 'TENANT-OTHER', branchId: 'BRANCH-OTHER-001', roles: ['admin'] }
    );
    await db.accounts.put({ id: 'ACC-TAX-OTHER-TENANT', code: '2201', name: 'VAT Payable', type: 'LIABILITY', isActive: true, tenantId: 'TENANT-OTHER' } as any);
    await expect(db.accounts.get('ACC-TAX-OTHER-TENANT')).resolves.toMatchObject({
      tenantId: 'TENANT-OTHER'
    });

    // Restore the sale tenant before invoking AccountingEngine.
    TokenProvider.setSession(
      { id: 'USER-UNIT-001', tenantId: 'TENANT-UNIT-001', role: 'admin' } as any,
      'unit-test-access-token',
      { tenantId: 'TENANT-UNIT-001', branchId: 'BRANCH-UNIT-001', roles: ['admin'] }
    );
    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({ baseAmount: amount, rate: 1 }));
    await expect(AccountingEngine.generateSalesEntry({ id: 'SALE-TAX-CROSS-TENANT-001', SaleID: 'SALE-TAX-CROSS-TENANT-001', date: '2026-11-08T12:00:00.000Z', paymentStatus: 'Credit', currencyCode: 'USD', totalAmount: 115, revenueAmount: 100, taxAmount: 15, tenantId: 'TENANT-UNIT-001', branchId: 'BRANCH-UNIT-001', items: [] } as any, [])).rejects.toThrow('No tenant-owned active tax payable liability account is configured.');
  });
});
