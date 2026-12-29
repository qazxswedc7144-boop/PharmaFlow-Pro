import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { buildReconciliationItems } from '../utils/reconciliationData';
import { deleteAccountWithGuard } from './AccountManagement';
import { executeTransferCancellation } from '../../branches/utils/transferCancellationGuard';
import { matchesPartnerExactSearch, matchesPartnerId, matchesPartnerSearch, filterPartnersForSearch, resolvePartnerDisplayName, resolvePartnerId } from '../utils/partnerSearch';
import { buildJournalEntryPrintHtml, extractCanonicalAccountCode, formatJournalReference, formatJournalSourceTypeLabel, resolveJournalAccountName } from '../utils/journalDisplay';

const readSource = (relativePath: string) =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

describe('PR-05 reconciliation data safety (baseline RED)', () => {
  const source = readSource('./ReconciliationModule.tsx');

  it('does not contain demo reconciliation identifiers or hard-coded audit rows', () => {
    expect(source).not.toMatch(/AUD-10[1-3]/);
    expect(source).not.toContain('useState<AuditItem[]>([');
  });

  it('does not fabricate cash drawer or bank statement reconciliation categories', () => {
    expect(source).not.toContain('CASH_DRAWER');
    expect(source).not.toContain('BANK_STATEMENT');
  });

  it('provides real actions for non-matched rows and explicit loading/error states', () => {
    expect(source).toMatch(/onClick=\{[^}]*handleOpenDetails/);
    expect(source).toContain("item.status !== 'MATCHED'");
    expect(source).toContain('isLoading');
    expect(source).toContain('حدث خطأ');
  });
});

describe('PR-05 branch transfer cancellation guard (baseline RED)', () => {
  const source = readSource('../../branches/pages/BranchTransfers.tsx');
  const guard = readSource('../../branches/utils/transferCancellationGuard.ts');

  it('requires explicit confirmation before every supported cancellation', () => {
    expect(source).toContain('pendingCancellation');
    expect(source).toContain('تأكيد إلغاء التحويل');
    expect(source).not.toMatch(/handleUpdateStatus\(transfer\.id,\s*'CANCELLED'\)/);
  });

  it('locks the specific transfer while cancellation is in progress', () => {
    expect(source).toContain('updatingTransferId');
    expect(guard).toContain('finally');
  });

  it('shows inventory return warning only for IN_TRANSIT', () => {
    expect(source).toContain("pendingCancellation.status === 'IN_TRANSIT'");
    expect(source).toContain('إرجاع الكميات المشحونة إلى مخزون الفرع المصدر');
  });
});

describe('PR-05 reconciliation source ownership and classification', () => {
  const scope = { tenantId: 'tenant-a', branchId: 'branch-a' };
  const branches = [
    { id: 'branch-a', tenantId: 'tenant-a', name: 'A' },
    { id: 'branch-b', tenantId: 'tenant-a', name: 'B' },
    { id: 'branch-x', tenantId: 'tenant-b', name: 'X' },
  ];
  const correction = (overrides: Record<string, unknown> = {}) => ({
    id: 'case-a', tenantId: 'tenant-a', branchId: 'branch-a', caseNumber: 'CORR-1',
    productName: 'Medicine', status: 'OPEN', createdAt: '2026-12-01',
    details: { expectedQty: 10, actualQty: 8, variance: -2, diagnosticMessage: 'Count mismatch' },
    ...overrides,
  });
  const transfer = (overrides: Record<string, unknown> = {}) => ({
    id: 'transfer-a', tenantId: 'tenant-a', sourceBranchId: 'branch-a',
    targetBranchId: 'branch-b', status: 'IN_TRANSIT', createdAt: '2026-12-02',
    ...overrides,
  });

  it('fails closed for missing tenant, ownerless rows, foreign tenants, and out-of-scope branches', () => {
    expect(buildReconciliationItems({ tenantId: '', branchId: null }, {
      cases: [correction()], transfers: [transfer()], branches,
    })).toEqual([]);
    const items = buildReconciliationItems(scope, {
      cases: [
        correction(),
        correction({ id: 'ownerless', tenantId: undefined }),
        correction({ id: 'foreign', tenantId: 'tenant-b' }),
        correction({ id: 'other-branch', branchId: 'branch-b' }),
      ],
      transfers: [transfer()],
      branches,
    });
    expect(items.map(item => item.id)).toEqual(['transfer-a', 'case-a']);
  });

  it('requires both transfer branches to be owned by the trusted tenant', () => {
    const items = buildReconciliationItems(scope, {
      cases: [],
      transfers: [transfer({ id: 'foreign-target', targetBranchId: 'branch-x' })],
      branches,
    });
    expect(items).toEqual([]);
  });

  it('excludes cancelled transfers and keeps in-transit transfers pending without fabricated quantities', () => {
    const items = buildReconciliationItems(scope, {
      cases: [],
      transfers: [transfer(), transfer({ id: 'cancelled', status: 'CANCELLED' })],
      branches,
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'transfer-a', status: 'PENDING', systemValue: null, actualValue: null, difference: null,
    });
  });

  it('creates a discrepancy only when the recorded variance matches actual minus expected', () => {
    const items = buildReconciliationItems(scope, {
      cases: [
        correction(),
        correction({ id: 'forged-variance', details: { expectedQty: 10, actualQty: 8, variance: 9 } }),
      ],
      transfers: [],
      branches,
    });
    expect(items.map(item => item.id)).toEqual(['case-a']);
    expect(items[0]?.status).toBe('DISCREPANCY');
    expect(items[0]?.route).toBe('inventory-audit');
  });
});

describe('PR-05 transfer cancellation execution guard', () => {
  it('does not call BranchService before confirmation and blocks duplicate submissions', async () => {
    const lock = { current: null as string | null };
    let resolveUpdate!: (value: boolean) => void;
    const updateStatus = vi.fn(() => new Promise<boolean>(resolve => { resolveUpdate = resolve; }));
    const setUpdating = vi.fn();
    const onSuccess = vi.fn();

    expect(updateStatus).not.toHaveBeenCalled();
    const first = executeTransferCancellation({
      transferId: 'transfer-1', lock, setUpdatingTransferId: setUpdating, updateStatus, onSuccess,
    });
    expect(updateStatus).toHaveBeenCalledTimes(1);
    expect(lock.current).toBe('transfer-1');

    const duplicate = await executeTransferCancellation({
      transferId: 'transfer-1', lock, setUpdatingTransferId: setUpdating, updateStatus, onSuccess,
    });
    expect(duplicate).toBe(false);
    expect(updateStatus).toHaveBeenCalledTimes(1);

    resolveUpdate(true);
    await expect(first).resolves.toBe(true);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(lock.current).toBeNull();
    expect(setUpdating).toHaveBeenLastCalledWith(null);
  });

  it('keeps the modal open when the update fails and always releases the lock', async () => {
    const lock = { current: null as string | null };
    let modalOpen = true;
    const setUpdating = vi.fn();
    const result = await executeTransferCancellation({
      transferId: 'transfer-fail',
      lock,
      setUpdatingTransferId: setUpdating,
      updateStatus: vi.fn().mockResolvedValue(false),
      onSuccess: () => { modalOpen = false; },
    });
    expect(result).toBe(false);
    expect(modalOpen).toBe(true);
    expect(lock.current).toBeNull();
    expect(setUpdating).toHaveBeenLastCalledWith(null);
  });

  it('closes the modal only after a successful cancellation', async () => {
    const lock = { current: null as string | null };
    let modalOpen = true;
    await executeTransferCancellation({
      transferId: 'transfer-ok',
      lock,
      setUpdatingTransferId: vi.fn(),
      updateStatus: vi.fn().mockResolvedValue(true),
      onSuccess: () => { modalOpen = false; },
    });
    expect(modalOpen).toBe(false);
    expect(lock.current).toBeNull();
  });
});


describe('PR-15 partner search compatibility', () => {
  it('resolves legacy and canonical partner names and identifiers', () => {
    expect(resolvePartnerDisplayName({ Customer_Name: 'عميل' })).toBe('عميل');
    expect(resolvePartnerDisplayName({ supplier_name: 'مورد' })).toBe('مورد');
    expect(resolvePartnerDisplayName({ name: 'Partner' })).toBe('Partner');
    expect(resolvePartnerId({ Customer_ID: 'C-1' })).toBe('C-1');
    expect(resolvePartnerId({ Supplier_ID: 'S-1' })).toBe('S-1');
    expect(matchesPartnerId({ id: 'P-1', Customer_ID: 'C-1' }, 'C-1')).toBe(true);
  });

  it('matches from the first character across normalized name, all IDs, and phone', () => {
    const partner = { Customer_Name: 'أحمد   علي', id: 'P-1', Customer_ID: 'CUS-42', Phone: '777123456' };
    expect(matchesPartnerSearch(partner, 'أ')).toBe(true);
    expect(matchesPartnerSearch(partner, 'cus-')).toBe(true);
    expect(matchesPartnerSearch(partner, '777')).toBe(true);
    expect(matchesPartnerExactSearch(partner, 'CUS-42')).toBe(true);
    expect(matchesPartnerExactSearch(partner, 'CUS')).toBe(false);
  });

  it('shows searched zero-balance partners but defaults to positive balances when search is empty', () => {
    const partners = [{ name: 'عميل صفر', balance: 0 }, { name: 'عميل مدين', balance: 10 }];
    expect(filterPartnersForSearch(partners, '').map(p => p.name)).toEqual(['عميل مدين']);
    expect(filterPartnersForSearch(partners, 'عميل صفر').map(p => p.name)).toEqual(['عميل صفر']);
  });
});

describe('PR-15 journal display and printable voucher', () => {
  it('strips tenant prefixes and resolves chart account names from canonical codes', () => {
    expect(extractCanonicalAccountCode('11111111-1111::ACC-102')).toBe('ACC-102');
    expect(resolveJournalAccountName('11111111-1111::ACC-102', [{ code: 'ACC-102', name: 'الصندوق' }])).toBe('الصندوق');
  });

  it('isolates identical canonical account codes by tenant prefix', () => {
    const accounts = [
      { id: 'ACC-201', code: '201', name: 'موردون المؤسسة أ', tenantId: 'tenantA' },
      { id: 'ACC-201', code: '201', name: 'موردون المؤسسة ب', tenantId: 'tenantB' }
    ];
    expect(resolveJournalAccountName('tenantA::ACC-201', accounts, 'حساب محلي')).toBe('موردون المؤسسة أ');
    expect(resolveJournalAccountName('tenantB::ACC-201', accounts, 'حساب محلي')).toBe('موردون المؤسسة ب');
    expect(resolveJournalAccountName('tenantC::ACC-201', accounts, 'اسم حساب أجنبي')).toBe('حساب غير معروف');
  });
  it('localizes all supported source types in Arabic', () => {
    const labels: Record<string, string> = {
      SALE:'مبيعات', PURCHASE:'مشتريات', RETURN_SALE:'مرتجع مبيعات', SALES_RETURN:'مرتجع مبيعات',
      RETURN_PURCHASE:'مرتجع مشتريات', PURCHASE_RETURN:'مرتجع مشتريات', PAYMENT:'سند صرف',
      VOUCHER_PAYMENT:'سند صرف', RECEIPT:'سند قبض', VOUCHER_RECEIPT:'سند قبض', MANUAL:'قيد يدوي',
      MANUAL_JOURNAL:'قيد يدوي', ADJUSTMENT:'تسوية مخزون', INVENTORY_ADJUSTMENT:'تسوية مخزون',
      REVERSAL:'قيد عكسي', CANCELLATION:'قيد عكسي', AUTO_REVERSAL:'قيد عكسي', RETURN:'مرتجع مبيعات'
    };
    Object.entries(labels).forEach(([type, label]) => expect(formatJournalSourceTypeLabel(type)).toBe(label));
  });
  it('removes duplicated source type prefixes', () => {
    expect(formatJournalReference('PURCHASE', 'PUR-PURCHASE-20261215-001')).toBe('PURCHASE #20261215-001');
    expect(formatJournalReference('SALE', 'SALE-SALE-20261215-001')).toBe('SALE #20261215-001');
  });

  it('preserves existing SALE and PURCHASE reference expectations', () => {
    expect(formatJournalReference('PURCHASE', 'PUR-PURCHASE-20261215-001')).toBe('PURCHASE #20261215-001');
    expect(formatJournalReference('SALE', 'SALE-SALE-20261215-001')).toBe('SALE #20261215-001');
  });
  it('builds a standalone RTL A4 voucher with all debit and credit columns and no raw tenant IDs', () => {
    const html = buildJournalEntryPrintHtml({
      date: '2026-12-15', sourceType: 'SALE', sourceId: 'SALE-SALE-001', description: 'فاتورة مبيعات',
      lines: [{ accountId: 'TENANT::ACC-102', accountName: 'الصندوق', debit: 100, credit: 0 }]
    });
    expect(html).toContain('@page');
    expect(html).toContain('A4');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('الحساب');
    expect(html).toContain('مدين');
    expect(html).toContain('دائن');
    expect(html).toContain('الإجمالي (غير متوازن)');
    expect(html).not.toContain('TENANT::ACC-102');
    expect(html).not.toContain('SALE-SALE-001');
  });
});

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

