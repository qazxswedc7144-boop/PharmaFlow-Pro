import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveBootAuthenticationEnabled,
  shouldUseLocalAuthenticationBypass,
  runBootAuthenticationFlow,
  registerAppLockListeners,
} from './App';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { configurationService } from '@/services/config/configurationService';
import { AUTHENTICATION_CONFIG_KEY } from '@/features/auth/hooks/useAuth';
import { CONFIG_REGISTRY } from '@/core/config/configKeys';
import { existsSync, readFileSync } from 'node:fs';
import {
  hasScrolledInnerContainer,
  isViewportPinchZoomed,
  shouldBlockPullToRefreshForTouch,
  shouldCancelPullForHorizontalGesture,
  shouldStartPullToRefresh,
} from '@/components/shared/PullToRefresh';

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


describe('ModuleBackButton restore contract', () => {
  const appSource = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
  const dashboardSource = readFileSync(new URL('../features/dashboard/pages/Dashboard.tsx', import.meta.url), 'utf8');
  const archiveSource = readFileSync(new URL('../features/sales/pages/InvoicesArchiveModule.tsx', import.meta.url), 'utf8');
  const moduleBackButtonSource = readFileSync(
    new URL('../components/shared/ModuleBackButton.tsx', import.meta.url),
    'utf8'
  );
  const moduleHeaderPath = new URL('../components/shared/ModuleHeader.tsx', import.meta.url);

  const restoredPages = [
    '../features/accounting/pages/AccountManagement.tsx',
    '../features/accounting/pages/AccountingModule.tsx',
    '../features/accounting/pages/CashboxesModule.tsx',
    '../features/accounting/pages/CustomerReceiptModule.tsx',
    '../features/accounting/pages/ExpensesModule.tsx',
    '../features/accounting/pages/ReconciliationModule.tsx',
    '../features/accounting/pages/SupplierPaymentModule.tsx',
    '../features/accounting/pages/VouchersModule.tsx',
    '../features/backup/pages/BackupCenter.tsx',
    '../features/dashboard/pages/FinancialDashboard.tsx',
    '../features/organization/pages/OrganizationModule.tsx',
    '../features/saas/pages/SaaSModule.tsx',
    '../features/branches/pages/BranchReports.tsx',
    '../features/branches/pages/BranchTransfers.tsx',
    '../features/branches/pages/BranchesList.tsx',
    '../features/inventory/pages/AdjustmentsArchiveModule.tsx',
    '../features/inventory/pages/InventoryAuditModule.tsx',
    '../features/inventory/pages/InventoryModule.tsx',
    '../features/sales/pages/InvoiceHistoryModule.tsx',
    '../features/sales/pages/InvoicesArchiveModule.tsx',
    '../features/settings/pages/HelpModule.tsx',
  ].map((path) => ({
    path,
    source: readFileSync(new URL(path, import.meta.url), 'utf8'),
  }));

  const salesInvoiceSource = readFileSync(
    new URL('../features/sales/pages/SalesModule.tsx', import.meta.url),
    'utf8'
  );
  const purchasesInvoiceSource = readFileSync(
    new URL('../features/purchases/pages/PurchasesInvoice.tsx', import.meta.url),
    'utf8'
  );

  it('defines a button-only component with light and dark variants and a compact ArrowRight icon', () => {
    expect(moduleBackButtonSource).toContain("variant?: 'light' | 'dark'");
    expect(moduleBackButtonSource).toContain("variant = 'light'");
    expect(moduleBackButtonSource).toContain("label = 'الرجوع للرئيسية'");
    expect(moduleBackButtonSource).toContain("'aria-label': ariaLabel");
    expect(moduleBackButtonSource).toContain('aria-label={ariaLabel ?? label}');
    expect(moduleBackButtonSource).toContain('<ArrowRight className="w-4 h-4" />');
    expect(moduleBackButtonSource).toContain('text-slate-600 hover:bg-slate-100');
    expect(moduleBackButtonSource).toContain('text-white hover:bg-white/10');
    expect(moduleBackButtonSource).not.toContain('bg-white rounded-2xl');
    expect(moduleBackButtonSource).not.toContain('<h1');
    expect(moduleBackButtonSource).not.toContain('<h2');
  });

  it('restores all 21 M5 pages and uses only ModuleBackButton for their back navigation', () => {
    expect(restoredPages).toHaveLength(21);
    for (const page of restoredPages) {
      expect(page.source, page.path).toContain("from '@/components/shared/ModuleBackButton'");
      expect(page.source, page.path).toContain('<ModuleBackButton');
      expect(page.source, page.path).not.toContain("from '@/components/shared/ModuleHeader'");
      expect(page.source, page.path).not.toContain('<ModuleHeader');
      expect(page.source, page.path).not.toContain("from '@/components/shared/BackButton'");
      expect(page.source, page.path).not.toContain('<BackButton');
      expect(page.source, page.path).not.toContain('absolute top-4 left-4');
    }
    expect(existsSync(moduleHeaderPath)).toBe(false);
  });

  it('keeps SalesModule and PurchasesInvoice on their original integrated ArrowRight headers', () => {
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
  });


  it('keeps the purchase invoice header to one supplier number field and one notes field', () => {
    const rowStart = purchasesInvoiceSource.indexOf('grid-cols-[0.85fr_2.65fr]');
    const rowEnd = purchasesInvoiceSource.indexOf('/* حقل مخفي لرفع الملفات */', rowStart);
    const headerRow = purchasesInvoiceSource.slice(rowStart, rowEnd);
    const numberPlaceholderIndex = headerRow.indexOf('placeholder="ادخل رقم الفاتورة"');
    const numberInputStart = headerRow.lastIndexOf('<input', numberPlaceholderIndex);
    const numberInputEnd = headerRow.indexOf('/>', numberPlaceholderIndex);
    const numberInput = headerRow.slice(numberInputStart, numberInputEnd + 2);

    expect(rowStart).toBeGreaterThanOrEqual(0);
    expect(headerRow).not.toContain('grid-cols-[0.85fr_1.15fr_1.5fr]');
    expect(headerRow.match(/type="text"/g)).toHaveLength(1);
    expect(headerRow.match(/<textarea/g)).toHaveLength(1);
    expect(numberInput).toContain('ref={invNumInputRef}');
    expect(numberInput).toContain('inputMode="numeric"');
    expect(numberInput).toContain('value={header.supplierInvoiceNumber}');
    expect(numberInput).toContain('onChange={(e) => setHeader({ ...header, supplierInvoiceNumber: e.target.value })}');
    expect(numberInput).toContain('placeholder="ادخل رقم الفاتورة"');
    expect(numberInput).not.toContain('readOnly');
    expect(headerRow).toContain('placeholder="ملاحظة"');
    expect(headerRow).toContain('pl-10');
    expect(headerRow).not.toContain('اتركه فارغاً للتوليد');
  });

  it('routes dashboard cards to scoped archives and suppresses the duplicate app header', () => {
    expect(appSource).toContain("case 'sales-archive': return <InvoicesArchiveModule");
    expect(appSource).toContain('lockedScope="SALE"');
    expect(appSource).toContain("case 'purchases-archive': return <InvoicesArchiveModule");
    expect(appSource).toContain('lockedScope="PURCHASE"');
    expect(dashboardSource).toContain("onNavigate?.('sales-archive')");
    expect(dashboardSource).toContain("onNavigate?.('purchases-archive')");
    expect(appSource).toContain("!['sales', 'purchases', 'sales-archive', 'purchases-archive'].includes(currentView) && <Header");
  });

  it('keeps legacy archive access scoped and prevents resetFilters from unlocking lockedScope', () => {
    expect(appSource).toContain('resolveLegacyInvoicesArchiveRoute(hasPermission)');
    expect(archiveSource).toContain("quickFilter === 'INVOICES'");
    expect(archiveSource).toContain("setFilterType(lockedScope || 'ALL')");
    expect(archiveSource).toContain("setDraftFilterType(lockedScope || 'ALL')");
    expect(archiveSource).toContain("value: 'INVOICES'");
    expect(archiveSource).toContain('fixed bottom-6 right-5 z-40');
  });

  it('shows the branches dashboard action only with branches.view and removes its sidebar section', () => {
    expect(dashboardSource).toContain("state.hasPermission('branches.view')");
    expect(dashboardSource).toContain('{canViewBranches && <QuickActionBtn');
    expect(dashboardSource).toContain('label="الفروع والصيدليات"');
    expect(appSource).not.toContain('قسم إدارة الفروع والإمداد');
    expect(appSource).not.toContain("onClick={() => handleNav('branches')}");
    expect(appSource).not.toContain('Building2');
  });

  it('preserves integrated invoice headers while returning to the corresponding archive', () => {
    expect(salesInvoiceSource).toContain("onNavigate?.('sales-archive')");
    expect(purchasesInvoiceSource).toContain("safeNavigate('purchases-archive')");
    expect(salesInvoiceSource).toContain('<ArrowRight size={16} />');
    expect(purchasesInvoiceSource).toContain('<ArrowRight size={16} />');
  });

  it('preserves partnerSearch and journalDisplay contracts from M5', () => {
    const vouchers = restoredPages.find(page => page.path.endsWith('/VouchersModule.tsx'))?.source || '';
    const customerReceipt = restoredPages.find(page => page.path.endsWith('/CustomerReceiptModule.tsx'))?.source || '';
    const supplierPayment = restoredPages.find(page => page.path.endsWith('/SupplierPaymentModule.tsx'))?.source || '';
    const accounting = restoredPages.find(page => page.path.endsWith('/AccountingModule.tsx'))?.source || '';

    expect(vouchers).toContain('../utils/partnerSearch');
    expect(vouchers).toContain('partnerSearch');
    expect(customerReceipt).toContain('../utils/partnerSearch');
    expect(supplierPayment).toContain('../utils/partnerSearch');
    expect(accounting).toContain('../utils/journalDisplay');
    expect(accounting).toContain('resolveJournalAccountName');
  });

  it('preserves inventory audit navigation, transfer cancellation guard, and invoice controls', () => {
    const inventoryAudit = restoredPages.find(page => page.path.endsWith('/InventoryAuditModule.tsx'))?.source || '';
    const transfers = restoredPages.find(page => page.path.endsWith('/BranchTransfers.tsx'))?.source || '';

    expect(inventoryAudit).toContain("from || 'dashboard'");
    expect(inventoryAudit).toContain("from || 'inventory'");
    expect(inventoryAudit).toContain("from === 'dashboard' ? 'العودة للرئيسية' : 'العودة للمخازن'");
    expect(transfers).toContain('executeTransferCancellation');
    expect(transfers).toContain('transferCancellationGuard');
    expect(salesInvoiceSource).toContain("setHeader({...header, isReturn: !header.isReturn})");
    expect(salesInvoiceSource).toContain('applySalesItemMutation');
    expect(salesInvoiceSource).toContain('normalizeSalesInvoiceItemForEdit');
    expect(purchasesInvoiceSource).toContain('handleSupplierSearch');
    expect(purchasesInvoiceSource).toContain('handleAIImport');
  });
  
  it('keeps locked invoice archives flat, scoped, searchable, and exportable', () => {
    const lockedSectionStart = archiveSource.indexOf('{lockedScope && (');
    const lockedSectionEnd = archiveSource.indexOf('</section>', lockedSectionStart);
    const lockedSectionSource = archiveSource.slice(lockedSectionStart, lockedSectionEnd);

    expect(archiveSource).toContain("lockedScope ? 'w-full min-h-dvh bg-white px-[2px] pb-24 animate-in fade-in'");
    expect(lockedSectionSource).toContain('<section className="space-y-0 pb-24">');
    expect(lockedSectionSource).not.toContain('space-y-4');
    expect(archiveSource).toContain('<circle cx="20" cy="20" r="18.2" fill="#FFFFFF" stroke="#DC2626" strokeWidth="1.6" />');
    expect(archiveSource).toContain('direction="ltr" aria-hidden="true" focusable="false"');
    expect(archiveSource).toContain('textAnchor="middle"');
    expect(archiveSource).toContain('<path d="M13.5 9.5h8.5l4.5 4.5v16.5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-19a2 2 0 0 1 2-2z" fill="#DC2626" />');
    expect(archiveSource).toContain('>PDF</text>');
    expect(archiveSource).not.toContain('>XLS</text>');
    expect(archiveSource).toContain('aria-label="فتح ملف PDF"');
    expect(archiveSource).toContain('title="فتح ملف PDF"');
    expect(archiveSource).toContain('onClick={handleOpenArchivePdf}');
    expect(archiveSource).toContain('className="h-9 w-9"');
    expect(archiveSource).not.toContain('FileDown');
    expect(archiveSource).toContain('className="flex h-12 w-10 shrink-0 items-center justify-center text-[#1E4D4D] hover:bg-slate-50"');
    expect(archiveSource).toContain('className="relative flex h-12 w-10 items-center justify-center text-slate-600 hover:bg-slate-50"');
    expect(archiveSource).toContain('h-12 w-full min-w-0 border-0 border-b border-slate-200 bg-white pr-1.5 pl-7 text-[10px] placeholder:text-[10px] font-bold');
    expect(archiveSource).toContain('pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-slate-400');
    expect(archiveSource).toContain('<Search size={14}');
    expect(archiveSource).toContain("placeholder={lockedScope === 'SALE' ? 'رقم الفاتورة، العميل، الصنف...' : 'رقم الفاتورة، المورد، الصنف...'}");
    expect(archiveSource).toContain('items-center gap-1 border-b border-slate-100 py-1');
    expect(archiveSource).toContain("const documentTerms = inv.entityType === 'SALE'");
    expect(archiveSource).toContain("const activeScope = lockedScope || filterType");
    expect(archiveSource).toContain('if (activeScope !== \'ALL\') list = list.filter(inv => inv.entityType === activeScope)');
    expect(archiveSource).toContain('MoreVertical');
    expect(archiveSource).toContain('activeDateFilterCount = appliedDateFilter !== null ? 1 : 0');
    expect(archiveSource).toContain('ExportService.createPDFFile');
    expect(archiveSource).toContain('ExportService.sharePDFFile');
    expect(archiveSource).toContain('ExportService.exportToPDFFile');
    expect(archiveSource).toContain('ExportService.exportToCSV(records, filename, columns)');
    expect(archiveSource).toContain("lockedScope === 'SALE' ? 'العميل' : 'المورد'");
    expect(archiveSource).toContain('border-l border-slate-100');
    expect(archiveSource).toContain('positionClass="items-center"');
    expect(archiveSource).toContain("maxWidth={lockedScope ? 'sm:max-w-sm' : 'sm:max-w-md'}");
    expect(archiveSource).toContain('fixed bottom-6 right-5 z-40');
    expect(appSource).toContain("['sales-archive', 'purchases-archive'].includes(currentView)");
    expect(appSource).toContain("'bg-white p-0 overflow-y-auto overflow-x-hidden custom-scrollbar w-full'");
  });

  it('uses all filtered invoices for direct PDF opening and keeps sharing separate', () => {
    expect(archiveSource).toContain("const pdfWindow = window.open('', '_blank');");
    expect(archiveSource).toContain('const { columns, rows, meta } = getArchiveExportPayload();');
    expect(archiveSource).toContain('const file = await ExportService.createPDFFile(title, columns, rows, filename, meta);');
    expect(archiveSource).toContain('const url = URL.createObjectURL(file);');
    expect(archiveSource).toContain('pdfWindow.opener = null;');
    expect(archiveSource).toContain('pdfWindow.location.href = url;');
    expect(archiveSource).toContain('window.setTimeout(() => URL.revokeObjectURL(url), 60000);');
    expect(archiveSource).toContain('const records = filteredInvoices.map(inv => {');
    expect(archiveSource).toContain('const currencyTotals = new Map<string, number>();');
    expect(archiveSource).toContain('return { columns, records, rows: pdfRows, footerRow, meta };');
    expect(archiveSource).toContain('const paginatedInvoices = useMemo(() => {');
    const directOpen = archiveSource.slice(archiveSource.indexOf('const handleOpenArchivePdf'), archiveSource.indexOf('const handleShareArchivePdf'));
    expect(directOpen).not.toContain('sharePDFFile');
    expect(directOpen).toContain('link.download = filename;');
    expect(directOpen).toContain('link.click();');
    expect(directOpen).toContain('link.remove();');
    expect(archiveSource).toContain('void handleShareArchivePdf();');
    expect(archiveSource).toContain('ExportService.sharePDFFile(file, title)');
    expect(directOpen).toContain('if (pdfWindow && !pdfWindow.closed) pdfWindow.close();');
  });

  it('keeps advanced-search date filters empty until changed and reset clears applied filters', () => {
    const openSearch = archiveSource.slice(archiveSource.indexOf('const openAdvancedSearch'), archiveSource.indexOf('const applyAdvancedSearch'));
    expect(openSearch).toContain("start: '', end: ''");
    expect(openSearch).toContain('appliedDateFilter ||');
    expect(archiveSource).toContain('const hasDateInput = Boolean(calendarDateFilter.start || calendarDateFilter.end);');
    expect(archiveSource).toContain('const nextDateFilter = hasDateInput ? calendarDateFilter : null;');
    expect(archiveSource).toContain('setAppliedDateFilter(nextDateFilter);');
    expect(archiveSource).toContain('setAppliedDateFilter(null);');
    expect(archiveSource).toContain('onClick={resetAdvancedSearch}');
  });

  it('sets both date inputs to LTR English while retaining native date, month, and year types', () => {
    const startValueIdx = archiveSource.indexOf('value={calendarDateFilter.start}');
    const startInput = archiveSource.slice(archiveSource.lastIndexOf('<input', startValueIdx), archiveSource.indexOf('/>', startValueIdx));
    const endValueIdx = archiveSource.indexOf('value={calendarDateFilter.end}');
    const endInput = archiveSource.slice(archiveSource.lastIndexOf('<input', endValueIdx), archiveSource.indexOf('/>', endValueIdx));
    for (const input of [startInput, endInput]) {
      expect(input).toContain('dir="ltr"');
      expect(input).toContain('lang="en"');
      expect(input).toContain('text-center');
      expect(input).toContain("calendarDateFilter.granularity === 'DAY' ? 'date' : calendarDateFilter.granularity === 'MONTH' ? 'month' : 'number'");
    }
  });

  it('scopes compact advanced-search spacing to lockedScope and preserves legacy spacing', () => {
    expect(archiveSource).toContain('lockedScope ? "max-h-[80dvh] overflow-y-auto space-y-2 py-0" : "space-y-4 py-2"');
    expect(archiveSource).toContain("lockedScope ? 'space-y-1' : 'space-y-2'");
    expect(archiveSource).toContain("lockedScope ? 'gap-1.5' : 'gap-2'");
    expect(archiveSource).toContain("lockedScope ? 'gap-1.5' : 'gap-3'");
    expect(archiveSource).toContain('{!lockedScope && <p className="text-[10px] leading-5 text-slate-400">');
    expect(archiveSource).toContain("lockedScope ? 'space-y-1 border-t border-slate-100 pt-2' : 'space-y-2 border-t border-slate-100 pt-3'");
    expect(archiveSource).toContain("lockedScope ? 'flex gap-1.5 border-t border-slate-100 pt-2' : 'flex gap-2 border-t border-slate-100 pt-3'");
    expect(archiveSource).toContain("lockedScope ? 'py-2' : 'py-3'");
  });

});


describe('App shell authentication and Copilot regression contracts', () => {
  const appSource = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
  const widgetSource = readFileSync(new URL('../features/ai/copilot/CopilotWidget.tsx', import.meta.url), 'utf8');
  const drawerSource = readFileSync(new URL('../features/ai/copilot/CopilotDrawer.tsx', import.meta.url), 'utf8');

  it('closes the sidebar on logout, login success, AppLock re-authentication, and auth identity/session changes', () => {
    const logoutStart = appSource.indexOf('title="تسجيل الخروج"');
    const logoutEnd = appSource.indexOf('</button>', logoutStart);
    const logoutHandler = appSource.slice(logoutStart, logoutEnd);
    expect(logoutHandler.indexOf('setIsSidebarOpen(false)')).toBeGreaterThan(-1);
    expect(logoutHandler.indexOf('setIsSidebarOpen(false)')).toBeLessThan(logoutHandler.indexOf('signOut()'));

    const loginStart = appSource.indexOf('const handleLoginSuccess = useCallback');
    const loginEnd = appSource.indexOf('// Reset scroll on view change', loginStart);
    const loginHandler = appSource.slice(loginStart, loginEnd);
    expect(loginHandler).toContain('setIsSidebarOpen(false)');
    expect(loginHandler.indexOf('setIsSidebarOpen(false)')).toBeLessThan(loginHandler.indexOf('completeLoginNavigation'));

    const lockStart = appSource.indexOf("if (startupAction === 'reauthenticate')");
    const lockEnd = appSource.indexOf("if (startupAction === 'lock')", lockStart);
    const lockHandler = appSource.slice(lockStart, lockEnd);
    expect(lockHandler.indexOf('setIsSidebarOpen(false)')).toBeGreaterThan(-1);
    expect(lockHandler.indexOf('setIsSidebarOpen(false)')).toBeLessThan(lockHandler.indexOf('await signOut()'));

    expect(appSource).toContain('const authUserId = user?.id ?? (user as any)?.user_id ?? null;');
    expect(appSource).toContain('const hasAuthenticatedAccessToken = Boolean(accessToken);');
    expect(appSource).toContain('}, [authUserId, hasAuthenticatedAccessToken]);');
  });

  it('keeps CopilotWidget mounted while hiding only its launcher beneath the sidebar layer', () => {
    expect(appSource).toContain('<CopilotWidget hideLauncher={isSidebarOpen} />');
    expect(widgetSource).toContain('interface CopilotWidgetProps');
    expect(widgetSource).toContain('!isOpen && !hideLauncher');
    expect(widgetSource).toContain('zIndex: 40');
    expect(widgetSource).not.toContain('zIndex: 9999');
    expect(drawerSource).toContain('z-[9999]');
    expect(drawerSource).toContain('z-[10000]');
  });
});

describe('PullToRefresh gesture regression helpers', () => {
  it('blocks multi-touch and zoomed viewports while allowing the normal 1x viewport', () => {
    expect(shouldBlockPullToRefreshForTouch(2, 1)).toBe(true);
    expect(isViewportPinchZoomed(1.02)).toBe(true);
    expect(shouldBlockPullToRefreshForTouch(1, 1.02)).toBe(true);
    expect(isViewportPinchZoomed(1.01)).toBe(false);
    expect(shouldBlockPullToRefreshForTouch(1, 1.01)).toBe(false);
    expect(shouldBlockPullToRefreshForTouch(1, null)).toBe(false);
  });

  it('cancels horizontal and diagonal gestures and permits a clear downward vertical pull only after 8px', () => {
    expect(shouldCancelPullForHorizontalGesture(12, 12)).toBe(true);
    expect(shouldCancelPullForHorizontalGesture(14, 10)).toBe(true);
    expect(shouldCancelPullForHorizontalGesture(8, 9)).toBe(false);
    expect(shouldStartPullToRefresh(0, -20)).toBe(false);
    expect(shouldStartPullToRefresh(0, 8)).toBe(false);
    expect(shouldStartPullToRefresh(8, 9)).toBe(true);
    expect(shouldStartPullToRefresh(10, 9)).toBe(false);
  });

  it('preserves inner-scroll protection and resets a cancelled touch without invoking refresh', () => {
    const container = { scrollTop: 0, parentElement: null } as unknown as HTMLElement;
    const child = { scrollTop: 6, parentElement: container } as unknown as HTMLElement;
    expect(hasScrolledInnerContainer(child, container, 0)).toBe(true);
    child.scrollTop = 0;
    expect(hasScrolledInnerContainer(child, container, 0)).toBe(false);

    const pullSource = readFileSync(new URL('../components/shared/PullToRefresh.tsx', import.meta.url), 'utf8');
    expect(pullSource).toContain('const handleTouchCancel = () => {');
    expect(pullSource).toContain("container.addEventListener('touchcancel', handleTouchCancel");
    expect(pullSource).toContain("container.removeEventListener('touchcancel', handleTouchCancel)");
    expect(pullSource).toContain('const resetPull = () => {');
    expect(pullSource).toContain('isPullingRef.current = false;');
    expect(pullSource).toContain("setPullState('idle');");
  });
});

describe('app lock listener cleanup', () => {
  it('removes the exact registered visibility, focus, and blur callbacks and clears the interval', () => {
    const checkLock = vi.fn().mockResolvedValue(undefined);
    const handleBlur = vi.fn();
    const handleVisibilityChange = vi.fn();
    const mockWindow = new EventTarget();
    const mockDocument = new EventTarget();
    vi.stubGlobal('window', mockWindow);
    vi.stubGlobal('document', mockDocument);

    const intervalHandle = 123 as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(intervalHandle);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const documentAddSpy = vi.spyOn(mockDocument, 'addEventListener');
    const documentRemoveSpy = vi.spyOn(mockDocument, 'removeEventListener');
    const windowAddSpy = vi.spyOn(mockWindow, 'addEventListener');
    const windowRemoveSpy = vi.spyOn(mockWindow, 'removeEventListener');

    const cleanup = registerAppLockListeners({
      checkLock,
      handleBlur,
      handleVisibilityChange,
    });

    const registeredFocus = windowAddSpy.mock.calls.find(([type]) => type === 'focus')?.[1];
    const registeredBlur = windowAddSpy.mock.calls.find(([type]) => type === 'blur')?.[1];

    expect(setIntervalSpy).toHaveBeenCalledOnce();
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30000);
    expect(documentAddSpy).toHaveBeenCalledWith('visibilitychange', handleVisibilityChange);
    expect(registeredFocus).toEqual(expect.any(Function));
    expect(registeredBlur).toBe(handleBlur);

    cleanup();

    expect(documentRemoveSpy).toHaveBeenCalledWith('visibilitychange', handleVisibilityChange);
    expect(windowRemoveSpy).toHaveBeenCalledWith('focus', registeredFocus);
    expect(windowRemoveSpy).toHaveBeenCalledWith('blur', registeredBlur);
    expect(clearIntervalSpy).toHaveBeenCalledWith(intervalHandle);
  });

  it('does not retain old listeners or duplicate lock callbacks across register-cleanup-register cycles', async () => {
    const checkLock = vi.fn().mockResolvedValue(undefined);
    const handleBlur = vi.fn();
    const handleVisibilityChange = vi.fn();
    const mockWindow = new EventTarget();
    const mockDocument = new EventTarget();
    vi.stubGlobal('window', mockWindow);
    vi.stubGlobal('document', mockDocument);

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
      .mockReturnValueOnce(101 as unknown as ReturnType<typeof setInterval>)
      .mockReturnValueOnce(102 as unknown as ReturnType<typeof setInterval>);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const firstCleanup = registerAppLockListeners({
      checkLock,
      handleBlur,
      handleVisibilityChange,
    });
    firstCleanup();

    const secondCleanup = registerAppLockListeners({
      checkLock,
      handleBlur,
      handleVisibilityChange,
    });

    mockWindow.dispatchEvent(new Event('focus'));
    mockWindow.dispatchEvent(new Event('blur'));
    mockDocument.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();

    expect(checkLock).toHaveBeenCalledOnce();
    expect(handleBlur).toHaveBeenCalledOnce();
    expect(handleVisibilityChange).toHaveBeenCalledOnce();
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledWith(101);

    secondCleanup();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(clearIntervalSpy).toHaveBeenLastCalledWith(102);
  });
});

