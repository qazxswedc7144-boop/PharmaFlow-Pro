import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveBootAuthenticationEnabled,
  shouldUseLocalAuthenticationBypass,
  runBootAuthenticationFlow,
} from './App';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { configurationService } from '@/services/config/configurationService';
import { AUTHENTICATION_CONFIG_KEY } from '@/features/auth/hooks/useAuth';
import { CONFIG_REGISTRY } from '@/core/config/configKeys';
import { readFileSync } from 'node:fs';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('production boot authentication policy', () => {
  it('keeps authentication enabled when persisted configuration is false', () => {
    vi.stubEnv('PROD', true);

    expect(resolveBootAuthenticationEnabled(false)).toBe(true);
    expect(resolveBootAuthenticationEnabled({ value: false })).toBe(true);
    expect(shouldUseLocalAuthenticationBypass(resolveBootAuthenticationEnabled(false))).toBe(false);
  });

  it('does not enable the local administrator bypass or its dashboard redirect in production', () => {
    vi.stubEnv('PROD', true);

    const authEnabled = resolveBootAuthenticationEnabled({ value: false });
    const useLocalBypass = shouldUseLocalAuthenticationBypass(authEnabled);
    const shouldRedirectLoginToDashboard = useLocalBypass;

    expect(authEnabled).toBe(true);
    expect(useLocalBypass).toBe(false);
    expect(shouldRedirectLoginToDashboard).toBe(false);
  });

  it('preserves the existing local bypass policy outside production', () => {
    vi.stubEnv('PROD', false);

    expect(resolveBootAuthenticationEnabled(false)).toBe(false);
    expect(shouldUseLocalAuthenticationBypass(false)).toBe(true);
    expect(shouldUseLocalAuthenticationBypass(true)).toBe(false);
  });
});


describe('actual boot authentication flow', () => {
  it('keeps production authentication enabled and blocks local bypass when configuration returns false', async () => {
    vi.stubEnv('PROD', true);
    const mockWindow = { location: { hash: '#/login' } };
    vi.stubGlobal('window', mockWindow);
    vi.spyOn(configurationService, 'get').mockImplementation(async () => false as any);
    const setConfig = vi.spyOn(configurationService, 'set').mockResolvedValue(undefined);
    const setSession = vi.spyOn(TokenProvider, 'setSession');
    const clearBypass = vi.spyOn(TokenProvider, 'clearLocalBypassArtifacts');

    const result = await runBootAuthenticationFlow(() => false);

    expect(result).toEqual({
      authEnabled: true,
      sessionPreserved: false,
      localBypassActivated: false,
    });
    expect(clearBypass).toHaveBeenCalledOnce();
    expect(setSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: 'local-admin' }),
      'local-admin-token',
      expect.anything()
    );
    expect(setSession).not.toHaveBeenCalledWith(
      expect.anything(),
      'local-admin-token',
      expect.anything()
    );
    expect(mockWindow.location.hash).toBe('#/login');
    expect(setConfig).toHaveBeenCalledWith('pharmaflow_auth_enabled', 'true');
    expect(setConfig).not.toHaveBeenCalledWith('pharmaflow_auth_enabled', 'false');
  });

  it('retains the development local bypass when configuration returns false', async () => {
    vi.stubEnv('PROD', false);
    const mockWindow = { location: { hash: '#/login' } };
    vi.stubGlobal('window', mockWindow);
    vi.spyOn(configurationService, 'get').mockImplementation(async () => false as any);
    const setConfig = vi.spyOn(configurationService, 'set').mockResolvedValue(undefined);
    const setSession = vi.spyOn(TokenProvider, 'setSession');
    const clearBypass = vi.spyOn(TokenProvider, 'clearLocalBypassArtifacts');

    const result = await runBootAuthenticationFlow(() => false);

    expect(result.localBypassActivated).toBe(true);
    expect(setSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'local-admin' }),
      'local-admin-token',
      'local-admin-refresh-token'
    );
    expect(mockWindow.location.hash).toBe('#/dashboard');
    expect(setConfig).toHaveBeenCalledWith('pharmaflow_auth_enabled', 'false');
    expect(clearBypass).not.toHaveBeenCalled();
  });
});

describe('canonical authentication configuration key', () => {
  it('uses the registered system.auth_enabled key', () => {
    expect(AUTHENTICATION_CONFIG_KEY).toBe('system.auth_enabled');
    expect(CONFIG_REGISTRY[AUTHENTICATION_CONFIG_KEY]?.key).toBe('system.auth_enabled');
    expect(CONFIG_REGISTRY['system.authenticationEnabled']).toBeUndefined();
  });
});


describe('PartnersModule mobile UI regression contract', () => {
  const partnersSource = readFileSync(
    new URL('../features/partners/pages/PartnersModule.tsx', import.meta.url),
    'utf8'
  );

  it('places the dashboard back button first in the RTL unified header row', () => {
    const headerStart = partnersSource.indexOf('className="bg-white rounded-2xl p-3 shadow-2xs border border-slate-100"');
    const backButton = partnersSource.indexOf('aria-label="الرجوع للرئيسية"', headerStart);
    const iconBadge = partnersSource.indexOf('w-8 h-8 bg-[#064e46]', headerStart);

    expect(headerStart).toBeGreaterThanOrEqual(0);
    expect(backButton).toBeGreaterThan(headerStart);
    expect(iconBadge).toBeGreaterThan(backButton);
    expect(partnersSource.slice(headerStart, iconBadge)).toContain('className="flex items-center gap-2 min-w-0"');
    expect(partnersSource).not.toContain('absolute top-4 left-4');
    expect(partnersSource).toContain('className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-xl shrink-0 transition-colors active:scale-95"');
  });

  it('keeps the partners list and empty state in a flat full-width container', () => {
    expect(partnersSource).toContain('className="w-full bg-transparent border-0 rounded-none shadow-none"');
    expect(partnersSource).toContain('border-b border-slate-200/70 last:border-b-0 bg-white/80');
    expect(partnersSource).toContain('className="w-full flex flex-col items-center justify-center text-center px-6 py-14 bg-transparent"');
    expect(partnersSource).not.toContain('bg-white rounded-2xl border border-slate-100 shadow-sm overflow-hidden');
  });

  it('uses the correct Arabic plural search placeholders for all partner tabs', () => {
    expect(partnersSource).toContain("case 'CUSTOMERS': return 'البحث في قائمة العملاء...';");
    expect(partnersSource).toContain("case 'SUPPLIERS': return 'البحث في قائمة الموردين...';");
    expect(partnersSource).toContain("case 'PARTNERS': return 'البحث في قائمة الشركاء...';");
    expect(partnersSource).toContain("case 'ALL': return 'البحث في دليل جهات الاتصال...';");
    expect(partnersSource).toContain('placeholder={getSearchPlaceholder()}');
    expect(partnersSource).not.toContain('البحث في قائمة ${getPartnerLabel()}ين...');
  });
});


describe('Wave 1 shared ModuleHeader UI contract', () => {
  const moduleHeaderSource = readFileSync(
    new URL('../components/shared/ModuleHeader.tsx', import.meta.url),
    'utf8'
  );

  const waveOnePages = [
    '../features/backup/pages/BackupCenter.tsx',
    '../features/organization/pages/OrganizationModule.tsx',
    '../features/dashboard/pages/FinancialDashboard.tsx',
    '../features/saas/pages/SaaSModule.tsx',
    '../features/accounting/pages/AccountingModule.tsx',
    '../features/accounting/pages/AccountManagement.tsx',
    '../features/accounting/pages/CashboxesModule.tsx',
    '../features/accounting/pages/VouchersModule.tsx',
    '../features/accounting/pages/ExpensesModule.tsx',
    '../features/accounting/pages/CustomerReceiptModule.tsx',
    '../features/accounting/pages/SupplierPaymentModule.tsx',
    '../features/accounting/pages/ReconciliationModule.tsx',
  ].map((path) => ({
    path,
    source: readFileSync(new URL(path, import.meta.url), 'utf8'),
  }));

  it('implements the unified RTL Reports Center header and right-side back-button contract', () => {
    expect(moduleHeaderSource).toContain('dir="rtl"');
    expect(moduleHeaderSource).toContain('bg-white rounded-2xl p-3 shadow-2xs border border-slate-100');
    expect(moduleHeaderSource).toContain('flex items-center justify-between gap-2');
    expect(moduleHeaderSource).toContain('flex items-center gap-2 min-w-0');
    expect(moduleHeaderSource).toContain("aria-label={backLabel || 'الرجوع للرئيسية'}");
    expect(moduleHeaderSource).toContain('onClick={onBack}');
    expect(moduleHeaderSource).toContain('<ArrowRight className="w-4 h-4" />');
    expect(moduleHeaderSource).toContain('w-8 h-8 bg-[#064e46] text-white');
    expect(moduleHeaderSource.indexOf('onClick={onBack}')).toBeLessThan(
      moduleHeaderSource.indexOf('w-8 h-8 bg-[#064e46] text-white')
    );
    expect(moduleHeaderSource).toContain('text-sm font-bold text-slate-900 leading-relaxed truncate');
    expect(moduleHeaderSource).toContain('flex items-center gap-2 shrink-0');
  });

  it('imports and renders ModuleHeader in all 12 Wave 1 pages without legacy absolute back buttons', () => {
    expect(waveOnePages).toHaveLength(12);
    for (const page of waveOnePages) {
      expect(page.source, page.path).toContain("from '@/components/shared/ModuleHeader'");
      expect(page.source, page.path).toContain('<ModuleHeader');
      expect(page.source, page.path).not.toContain('absolute top-4 left-4');
      expect(page.source, page.path).not.toContain('BackButton');
    }
  });

  it('keeps PR-15 partner search contracts in voucher and customer/supplier payment pages', () => {
    const vouchers = waveOnePages.find(page => page.path.endsWith('/VouchersModule.tsx'))?.source || '';
    const customerReceipt = waveOnePages.find(page => page.path.endsWith('/CustomerReceiptModule.tsx'))?.source || '';
    const supplierPayment = waveOnePages.find(page => page.path.endsWith('/SupplierPaymentModule.tsx'))?.source || '';
    expect(vouchers).toContain("../utils/partnerSearch");
    expect(vouchers).toContain('partnerSearch');
    expect(customerReceipt).toContain("../utils/partnerSearch");
    expect(supplierPayment).toContain("../utils/partnerSearch");
  });
});

describe('Wave 2 shared ModuleHeader UI contract', () => {
  const salesInvoiceSource = readFileSync(
    new URL('../features/sales/pages/SalesModule.tsx', import.meta.url),
    'utf8'
  );
  const purchasesInvoiceSource = readFileSync(
    new URL('../features/purchases/pages/PurchasesInvoice.tsx', import.meta.url),
    'utf8'
  );

  const waveTwoPages = [
    '../features/inventory/pages/InventoryModule.tsx',
    '../features/inventory/pages/InventoryAuditModule.tsx',
    '../features/inventory/pages/AdjustmentsArchiveModule.tsx',
    '../features/sales/pages/InvoicesArchiveModule.tsx',
    '../features/sales/pages/InvoiceHistoryModule.tsx',
    '../features/branches/pages/BranchesList.tsx',
    '../features/branches/pages/BranchTransfers.tsx',
    '../features/branches/pages/BranchReports.tsx',
    '../features/settings/pages/HelpModule.tsx',
  ].map((path) => ({
    path,
    source: readFileSync(new URL(path, import.meta.url), 'utf8'),
  }));

  it('imports and renders the shared ModuleHeader in all 9 non-invoice Wave 2 pages', () => {
    expect(waveTwoPages).toHaveLength(9);
    for (const page of waveTwoPages) {
      expect(page.source, page.path).toContain("from '@/components/shared/ModuleHeader'");
      expect(page.source, page.path).toContain('<ModuleHeader');
      expect(page.source, page.path).not.toContain('BackButton');
      expect(page.source, page.path).not.toMatch(/className=["'][^"']*absolute[^"']*left-4[^"']*["'][^>]*>\s*<(?:ArrowRight|ChevronRight)/s);
      expect(page.source, page.path).not.toContain('absolute top-4 left-4');
    }
  });

  it('preserves navigation, sales/purchase controls, and transfer cancellation guard contracts', () => {
    const inventoryAudit = waveTwoPages.find(page => page.path.endsWith('/InventoryAuditModule.tsx'))?.source || '';
    const transfers = waveTwoPages.find(page => page.path.endsWith('/BranchTransfers.tsx'))?.source || '';

    expect(inventoryAudit).toContain("from === 'dashboard' ? 'dashboard' : 'inventory'");
    expect(salesInvoiceSource).toContain("setHeader({...header, isReturn: !header.isReturn})");
    expect(salesInvoiceSource).toContain('applySalesItemMutation');
    expect(salesInvoiceSource).toContain('normalizeSalesInvoiceItemForEdit');
    expect(purchasesInvoiceSource).toContain('handleSupplierSearch');
    expect(purchasesInvoiceSource).toContain('handleAIImport');
    expect(transfers).toContain('executeTransferCancellation');
    expect(transfers).toContain('transferCancellationGuard');
  });

  it('keeps compact ArrowRight invoice headers and excludes ModuleHeader from both invoice pages', () => {
    for (const [path, source] of [
      ['SalesModule.tsx', salesInvoiceSource],
      ['PurchasesInvoice.tsx', purchasesInvoiceSource],
    ] as const) {
      expect(source, path).not.toContain("from '@/components/shared/ModuleHeader'");
      expect(source, path).not.toContain('<ModuleHeader');
      expect(source, path).toContain('ArrowRight');
      expect(source, path).toContain('<ArrowRight size={16} />');
      expect(source, path).toContain('header.isReturn');
    }

    expect(salesInvoiceSource).toContain('applySalesItemMutation');
    expect(salesInvoiceSource).toContain('normalizeSalesInvoiceItemForEdit');
    expect(purchasesInvoiceSource).toContain('handleSupplierSearch');
    expect(purchasesInvoiceSource).toContain('handleAIImport');
  });
});
