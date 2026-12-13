import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountingEngine } from './AccountingEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';
import 'fake-indexeddb/auto';
import { db, ensureCoreTenantAccounts } from '@/core/db';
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

  it('fails closed when a core account is absent instead of returning a non-existent account id', async () => {
    await expect(AccountingEngine.getCoreAccount('INVENTORY'))
      .rejects.toThrow(/Tenant core account is missing/);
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


describe('core tenant account initialization safety', () => {
  const tenantId = 'TENANT-CORE-INIT-001';

  beforeEach(async () => {
    TokenProvider.setSession(
      { id: 'USER-CORE-INIT-001', tenantId, role: 'admin' } as any,
      'core-init-access-token',
      { tenantId, branchId: 'BRANCH-CORE-INIT-001', roles: ['admin'] }
    );
    await db.accounts.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
  });

  it('adds only missing template accounts and never changes an existing account record', async () => {
    const existing = {
      id: 'CUSTOM-CASH-001',
      code: '101',
      name: 'Cash account configured by tenant',
      type: 'ASSET',
      balance: 1575,
      balance_type: 'DEBIT',
      tenantId,
      isActive: true,
      customMarker: 'preserve-me'
    };
    await db.accounts.add(existing as any);

    await ensureCoreTenantAccounts(db, tenantId);
    await ensureCoreTenantAccounts(db, tenantId);

    await expect(db.accounts.get(existing.id)).resolves.toEqual(existing);
    const tenantAccounts = await db.accounts.where('tenantId').equals(tenantId).toArray();
    expect(tenantAccounts).toHaveLength(9);
    expect(tenantAccounts.filter(account => account.code === '101')).toHaveLength(1);
  });

  it('fails closed when the tenant account read fails instead of seeding an empty chart', async () => {
    const failingTx = {
      table: (name: string) => {
        if (name !== 'accounts') throw new Error(`Unexpected table: ${name}`);
        return {
          where: () => { throw new Error('core-account-read-failed'); },
          add: vi.fn()
        };
      }
    };

    await expect((ensureCoreTenantAccounts as any)(db, tenantId, failingTx))
      .rejects.toThrow('core-account-read-failed');
    await expect(db.accounts.where('tenantId').equals(tenantId).count()).resolves.toBe(0);
  });

  it('rejects a core account whose existing tenant-owned record has the wrong accounting type', async () => {
    await db.accounts.add({
      id: `${tenantId}::ACC-102`,
      code: '102',
      name: 'Incorrectly classified inventory',
      type: 'EXPENSE',
      balance: 0,
      tenantId,
      isActive: true
    } as any);

    await expect(AccountingEngine.getCoreAccount('INVENTORY'))
      .rejects.toThrow(/CORE_ACCOUNT_TYPE_MISMATCH/);
  });

  it('resolves core accounts through the supplied transaction account table', async () => {
    const account = {
      id: `${tenantId}::ACC-102`, code: '102', type: 'ASSET',
      balance: 0, tenantId, isActive: true
    };
    const tx = {
      table: (name: string) => {
        if (name !== 'accounts') throw new Error(`Unexpected table: ${name}`);
        return {
          where: (field: string) => ({
            equals: (value: string) => ({
              toArray: async () => field === 'tenantId' && value === tenantId ? [account] : []
            })
          })
        };
      }
    };

    const globalRead = vi.spyOn(db.accounts, 'where');
    await expect((AccountingEngine.getCoreAccount as any)('INVENTORY', tx))
      .resolves.toBe(account.id);
    expect(globalRead).not.toHaveBeenCalled();
  });
});


describe('invoice posting with initialized core tenant accounts', () => {
  const tenantId = 'TENANT-CORE-POST-001';

  beforeEach(async () => {
    TokenProvider.setSession(
      { id: 'USER-CORE-POST-001', tenantId, role: 'admin' } as any,
      'core-post-access-token',
      { tenantId, branchId: 'BRANCH-CORE-POST-001', roles: ['admin'] }
    );
    await db.accounts.clear();
    await db.journalEntries.clear();
    await db.journalLines.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
  });

  it('posts purchase and sales invoices using tenant-seeded accounts inside the same transaction', async () => {
    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
      baseAmount: amount,
      rate: 1
    }));

    const sale = {
      id: 'CORE-INIT-SALE-001', type: 'SALE', tenantId, branchId: 'BRANCH-CORE-INIT-001',
      SaleID: 'CORE-INIT-SALE-001', date: '2026-12-13T10:00:00.000Z',
      paymentStatus: 'Credit', currencyCode: 'YER', totalAmount: 100,
      revenueAmount: 100, taxAmount: 0, items: []
    } as any;
    const purchase = {
      id: 'CORE-INIT-PURCHASE-001', type: 'PURCHASE', tenantId, branchId: 'BRANCH-CORE-INIT-001',
      invoiceId: 'CORE-INIT-PURCHASE-001', date: '2026-12-13T10:00:00.000Z',
      status: 'CREDIT', currencyCode: 'YER', totalAmount: 75, items: []
    } as any;

    await db.transaction('rw', db.accounts, db.journalEntries, db.journalLines, async (tx) => {
      await AccountingEngine.postInvoice(sale, { totalCost: 0 }, tx);
      await AccountingEngine.postInvoice(purchase, undefined, tx);
    });

    const accounts = await db.accounts.where('tenantId').equals(tenantId).toArray();
    const entries = await db.journalEntries.where('tenantId').equals(tenantId).toArray();
    const lines = await db.journalLines.where('tenantId').equals(tenantId).toArray();
    expect(accounts).toHaveLength(9);
    expect(entries).toHaveLength(2);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(entries.every(entry => entry.tenantId === tenantId)).toBe(true);
    expect(lines.every(line => line.accountId.includes(tenantId))).toBe(true);
  });

  it('does not resolve or seed core accounts from another tenant', async () => {
    const otherTenant = 'TENANT-CORE-INIT-OTHER';
    TokenProvider.setSession(
      { id: 'USER-CORE-INIT-OTHER', tenantId: otherTenant, role: 'admin' } as any,
      'core-init-other-token',
      { tenantId: otherTenant, branchId: 'BRANCH-CORE-INIT-OTHER', roles: ['admin'] }
    );
    await ensureCoreTenantAccounts(db, otherTenant);
    const otherTenantAccountCount = await db.accounts.where('tenantId').equals(otherTenant).count();

    TokenProvider.setSession(
      { id: 'USER-UNIT-001', tenantId, role: 'admin' } as any,
      'unit-test-access-token',
      { tenantId, branchId: 'BRANCH-CORE-INIT-001', roles: ['admin'] }
    );
    await ensureCoreTenantAccounts(db, tenantId);

    const resolved = await AccountingEngine.getCoreAccount('INVENTORY');
    expect(resolved).toBe(`${tenantId}::ACC-102`);
    expect(resolved).not.toContain(otherTenant);
    expect(await db.accounts.where('tenantId').equals(tenantId).count()).toBe(9);
    expect(otherTenantAccountCount).toBe(9);
  });

});
