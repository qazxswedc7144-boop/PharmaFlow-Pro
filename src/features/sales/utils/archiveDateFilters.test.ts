import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatDateEN } from '@/utils/dateFormat';
import { formatInventoryMovementTypeLabel } from '@/features/inventory/utils/formatInventoryMovementTypeLabel';
import { InventoryService } from '@/features/inventory/services/InventoryService';
import {
  DEFAULT_PHARMACY_CATEGORIES,
  buildInventoryCategoryOptions,
  matchesProductCategoryFilter,
  resolveProductCategorySelection,
  resolveProductSelectedCategoryValue
} from '@/shared/utils/productCategories';
import { resolveArchivePartnerName } from './archivePartnerDisplay';
import {
  getArchiveDateValue,
  getArchiveExportDateRange,
  getCurrentYearArchiveRange,
  isArchiveDateWithinRange,
  resolveArchiveDateRange,
  resolveArchiveCurrencyCode,
  toArchiveDateKey
} from './archiveDateFilters';

describe('archive date filters', () => {
  it('resolves currency candidates in priority order and rejects placeholders', () => {
    for (const invalid of ['', 'N/A', 'n/a', 'NA', 'NULL', 'undefined', '   ']) {
      expect(resolveArchiveCurrencyCode({ currencyCode: invalid }, 'sar')).toBe('SAR');
    }
    expect(resolveArchiveCurrencyCode({
      currencyCode: 'N/A',
      currency_code: '  usd ',
      CurrencyCode: 'SAR'
    }, 'YER')).toBe('USD');
    expect(resolveArchiveCurrencyCode({
      currencyCode: 'na',
      currency_code: 'null',
      CurrencyCode: '   ',
      currency: ' aed '
    }, 'YER')).toBe('AED');
    expect(resolveArchiveCurrencyCode({ currency: 'UNDEFINED' }, '  sAr ')).toBe('SAR');
    expect(resolveArchiveCurrencyCode({ currency: 'N/A' }, 'NULL')).toBe('YER');
  });

  it('derives PDF metadata ranges from the applied filter or the archive default year range', () => {
    expect(getArchiveExportDateRange({
      basis: 'DOCUMENT',
      granularity: 'MONTH',
      start: '2026-10',
      end: '2026-11'
    })).toEqual({ start: '2026-10-01', end: '2026-11-30' });
    expect(getArchiveExportDateRange(null, new Date(2026, 10, 21))).toEqual({
      start: '2026-01-01',
      end: '2026-11-21'
    });
  });
  it('uses the invoice date separately from the record creation date', () => {
    const invoice = {
      date: '2026-11-21',
      createdAt: '2026-11-26T08:30:00.000Z'
    };

    expect(getArchiveDateValue(invoice, 'DOCUMENT')).toBe('2026-11-21');
    expect(getArchiveDateValue(invoice, 'CREATED')).toBe('2026-11-26T08:30:00.000Z');
  });

  it('does not substitute the invoice date when the creation timestamp is absent', () => {
    expect(getArchiveDateValue({ date: '2026-11-21' }, 'CREATED')).toBeUndefined();
  });

  it('normalizes daily ranges inclusively', () => {
    expect(resolveArchiveDateRange({
      basis: 'DOCUMENT',
      granularity: 'DAY',
      start: '2026-04-05',
      end: '2026-04-19'
    })).toEqual({ start: '2026-04-05', end: '2026-04-19' });
  });

  it('expands monthly ranges to the complete first and last months', () => {
    expect(resolveArchiveDateRange({
      basis: 'DOCUMENT',
      granularity: 'MONTH',
      start: '2026-05',
      end: '2026-06'
    })).toEqual({ start: '2026-05-01', end: '2026-06-30' });
  });

  it('expands annual ranges to complete calendar years', () => {
    expect(resolveArchiveDateRange({
      basis: 'CREATED',
      granularity: 'YEAR',
      start: '2020',
      end: '2026'
    })).toEqual({ start: '2020-01-01', end: '2026-12-31' });
  });

  it('rejects reversed or incomplete ranges', () => {
    expect(resolveArchiveDateRange({
      basis: 'DOCUMENT',
      granularity: 'DAY',
      start: '2026-04-20',
      end: '2026-04-19'
    })).toBeNull();
    expect(resolveArchiveDateRange({
      basis: 'DOCUMENT',
      granularity: 'DAY',
      start: '',
      end: '2026-04-19'
    })).toBeNull();
  });

  it('includes both range boundaries and excludes dates outside the range', () => {
    const range = { start: '2026-04-05', end: '2026-04-19' };
    expect(isArchiveDateWithinRange('2026-04-05', range)).toBe(true);
    expect(isArchiveDateWithinRange('2026-04-19T23:59:59', range)).toBe(true);
    expect(isArchiveDateWithinRange('2026-04-20', range)).toBe(false);
  });

  it('uses the local current calendar year for the default archive range', () => {
    expect(getCurrentYearArchiveRange(new Date(2026, 10, 21))).toEqual({
      start: '2026-01-01',
      end: '2026-11-21'
    });
  });

  it('normalizes date strings without shifting the calendar day', () => {
    expect(toArchiveDateKey('2026/11/21')).toBe('2026-11-21');
  });
  it('formats archive-facing dates as YYYY/MM/DD without changing archive date keys', () => {
    expect(formatDateEN('2026-11-21')).toBe('2026/11/21');
    expect(toArchiveDateKey('2026-11-21')).toBe('2026-11-21');
    expect(formatDateEN('2026-02-30')).toBe('—');
  });

});

describe('archive partner display resolution', () => {
  const suppliers = [{ id: 'SUP-1', tenantId: 'tenant-a', Supplier_Name: 'شركة الأدوية' }];
  const customers = [{ id: 'CUS-1', tenantId: 'tenant-a', Customer_Name: 'صيدلية النور' }];
  it('keeps real stored partner names for new invoices', () => {
    expect(resolveArchivePartnerName({ entityType: 'PURCHASE', tenantId: 'tenant-a', partnerId: 'SUP-1', partnerName: 'شركة حديثة' }, suppliers, customers)).toBe('شركة حديثة');
  });
  it('resolves legacy Supplier and Customer placeholders by same-tenant partner ID', () => {
    expect(resolveArchivePartnerName({ entityType: 'PURCHASE', tenantId: 'tenant-a', partnerId: 'SUP-1', partnerName: 'Supplier' }, suppliers, customers)).toBe('شركة الأدوية');
    expect(resolveArchivePartnerName({ entityType: 'SALE', tenantId: 'tenant-a', partnerId: 'CUS-1', partnerName: 'Customer' }, suppliers, customers)).toBe('صيدلية النور');
    expect(resolveArchivePartnerName({ entityType: 'SALE', tenantId: 'tenant-a', partnerId: 'CUS-1', partnerName: '' }, suppliers, customers)).toBe('صيدلية النور');
  });
  it('supports Customer_Name, Supplier_Name and name while rejecting foreign-tenant records', () => {
    expect(resolveArchivePartnerName({ entityType: 'SALE', tenantId: 'tenant-a', customerId: 'CUS-2', customerName: 'Customer' }, [], [{ id: 'CUS-2', tenantId: 'tenant-a', name: 'عميل بالاسم' }])).toBe('عميل بالاسم');
    expect(resolveArchivePartnerName({ entityType: 'PURCHASE', tenantId: 'tenant-a', supplierId: 'SUP-2', partnerName: 'Supplier' }, [{ id: 'SUP-2', tenantId: 'tenant-a', Supplier_Name: 'مورد قديم' }], [])).toBe('مورد قديم');
    expect(resolveArchivePartnerName({ entityType: 'PURCHASE', tenantId: 'tenant-a', supplierId: 'SUP-2', partnerName: 'Supplier' }, [{ id: 'SUP-2', tenantId: 'tenant-b', Supplier_Name: 'مورد مؤسسة أخرى' }], [])).toBe('مورد نقدي');
  });
});
describe('real partner and tenant-safe account source regressions', () => {
  const source = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');
  it('does not persist generic English Customer or Supplier partner placeholders', () => {
    const code = source('src/core/db.ts');
    expect(code).not.toContain("partnerName: 'Customer'");
    expect(code).not.toContain("partnerName: 'Supplier'");
    expect(code).toContain('transaction.storeNames');
  });
  it('resolves currency safely and passes complete PDF metadata to all archive handlers', () => {
    const code = source('src/features/sales/pages/InvoicesArchiveModule.tsx');
    expect(code).not.toContain("'N/A'");
    expect(code).toContain('resolveArchiveCurrencyCode(inv, currency)');
    expect(code).toContain('recordCount: filteredInvoices.length');
    expect(code).toContain('startDate: formatDateEN(exportDateRange.start)');
    expect(code).toContain('ExportService.createPDFFile(title, columns, rows, filename, meta)');
    expect(code).toContain('ExportService.exportToPDFFile(title, columns, rows, filename, meta)');
    expect(code.match(/const \{ columns, rows, meta \} = getArchiveExportPayload\(\);/g)?.length).toBe(3);
  });

  it('uses partner display resolution in all five archive locations', () => {
    const code = source('src/features/sales/pages/InvoicesArchiveModule.tsx');
    expect(code.match(/resolveArchivePartnerName\(inv, archiveSuppliers, archiveCustomers\)/g)?.length).toBe(5);
  });
  it('uses the account and source label helpers in AccountMovementReport', () => {
    const code = source('src/features/reports/pages/AccountMovementReport.tsx');
    expect(code).toContain('resolveJournalAccountName');
    expect(code).toContain('formatJournalSourceTypeLabel');
    expect(code).toContain('extractCanonicalAccountCode');
    expect(code).toContain('type: m.type');
    expect(code).not.toContain('exportToCSV(filteredData,');
  });
});
describe('react-window RTL direction regression', () => {
  const source = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');

  it('defaults VirtualizedTable to RTL and supports an explicit LTR override', () => {
    const code = source('src/components/shared/VirtualizedTable.tsx');
    expect(code).toContain("direction?: 'rtl' | 'ltr'");
    expect(code).toContain("direction = 'rtl'");
    expect(code).toContain('<List\n          direction={direction}');
  });

  it('defaults VirtualizedList to RTL and supports an explicit LTR override', () => {
    const code = source('src/components/shared/VirtualizedList.tsx');
    expect(code).toContain("direction?: 'rtl' | 'ltr'");
    expect(code).toContain("direction = 'rtl'");
    expect(code).toContain('<List\n        direction={direction}');
  });

  it('passes RTL to all eleven react-window List instances across the nine source files', () => {
    const paths = [
      'src/features/sales/pages/InvoicesArchiveModule.tsx',
      'src/features/accounting/pages/AccountingModule.tsx',
      'src/features/reports/pages/AccountMovementReport.tsx',
      'src/features/reports/pages/ItemMovementDetailsReport.tsx',
      'src/features/inventory/pages/InventoryModule.tsx',
      'src/features/inventory/pages/AdjustmentsArchiveModule.tsx',
      'src/features/settings/components/AuditLogModule.tsx'
    ];
    const counts = [3, 1, 1, 1, 1, 1, 1];
    paths.forEach((file, index) => {
      const tags = [...source(file).matchAll(/<List\b[^>]*>/gs)].map(match => match[0]);
      expect(tags).toHaveLength(counts[index]!);
      tags.forEach(tag => expect(tag).toContain('direction="rtl"'));
    });
    expect(source('src/components/shared/VirtualizedTable.tsx')).toMatch(/<List\b[^>]*direction=\{direction\}/s);
    expect(source('src/components/shared/VirtualizedList.tsx')).toMatch(/<List\b[^>]*direction=\{direction\}/s);
  });

  it('keeps four archive data columns separate from the five action buttons in a 92px row', () => {
    const code = source('src/features/sales/pages/InvoicesArchiveModule.tsx');
    expect(code).toContain('filteredInvoices.length * 92');
    expect(code).toContain('itemSize={92}');
    expect(code).toContain('className="flex h-full flex-col border-b');
    expect(code).toMatch(/\{formatArchiveDate\(inv\.date \|\| inv\.Date\)\}<\/div>\s*<\/div>\s*<div className="flex h-8 shrink-0 items-center justify-end gap-1">/);
    const actionStart = code.indexOf('className="flex h-8 shrink-0 items-center justify-end gap-1"');
    const actionEnd = code.indexOf('</div>', actionStart);
    const actionBar = code.slice(actionStart, actionEnd);
    expect((actionBar.match(/<button/g) || [])).toHaveLength(6);
    expect(actionBar).toContain("inv.InvoiceStatus === 'POSTED' || inv.invoiceStatus === 'POSTED' ? <button");
    expect(actionBar).toContain(': <button type="button" title="تعديل"');
  });

  it('keeps AccountingModule and AccountMovementReport explicitly RTL', () => {
    for (const file of [
      'src/features/accounting/pages/AccountingModule.tsx',
      'src/features/reports/pages/AccountMovementReport.tsx'
    ]) {
      expect(source(file)).toMatch(/<List\b[^>]*direction="rtl"/s);
    }
  });

  it('resolves the supplier balance from current accounting state before using the selected object fallback', () => {
    const code = source('src/features/purchases/hooks/usePurchases.ts');
    expect(code).toContain('const resolvedSupplier = suppliers.find(sup => sup.id === s.id || sup.Supplier_ID === s.id)');
    expect(code).toContain('const currentBalance = resolvedSupplier?.balance ?? s.balance ?? 0');
    expect(code).toContain('currentBalance.toLocaleString');
    expect(code).toContain('[showNotification, currency, suppliers]');
  });
});

describe('inventory movement type labels', () => {
  it.each([
    ['SALE', 'مبيعات'],
    ['PURCHASE', 'مشتريات'],
    ['ADJUSTMENT', 'تسوية'],
    ['TRANSFER', 'تحويل'],
    ['RETURN', 'مرتجع']
  ])('maps %s to its Arabic display label', (type, label) => {
    expect(formatInventoryMovementTypeLabel(type)).toBe(label);
  });
  it('preserves unknown movement types and safely handles empty values', () => {
    expect(formatInventoryMovementTypeLabel('CUSTOM_MOVEMENT')).toBe('CUSTOM_MOVEMENT');
    expect(formatInventoryMovementTypeLabel('toString')).toBe('toString');
    expect(formatInventoryMovementTypeLabel('')).toBe('');
    expect(formatInventoryMovementTypeLabel(null)).toBe('');
    expect(formatInventoryMovementTypeLabel(undefined)).toBe('');
  });
});
describe('digital inventory compact layout regressions', () => {
  const inventorySource = readFileSync(resolve(process.cwd(), 'src/features/inventory/pages/InventoryModule.tsx'), 'utf8');
  it('keeps the inventory List RTL and uses the compact left-facing row action', () => {
    expect(inventorySource).toContain('<List direction="rtl"');
    expect(inventorySource).toContain('<ChevronLeft size={16}');
    expect(inventorySource).not.toContain('ChevronRight');
  });
  it('removes the square Box icon from ProductItem while retaining full product-name wrapping', () => {
    const start = inventorySource.indexOf('const ProductItem = React.memo');
    const end = inventorySource.indexOf(String.fromCharCode(10) + '});', start);
    const productItem = inventorySource.slice(start, end);
    expect(productItem).not.toContain('<Box');
    expect(productItem).toContain('line-clamp-2');
    expect(productItem).toContain('break-words');
  });
  it('keeps the native expiry date input RTL/centered without forced English LTR rendering', () => {
    const dateStart = inventorySource.indexOf('<input type="date"');
    const dateEnd = inventorySource.indexOf('/>', dateStart);
    const expiryInput = inventorySource.slice(dateStart, dateEnd + 2);
    expect(expiryInput).toContain('dir="rtl"');
    expect(expiryInput).toContain('text-center');
    expect(expiryInput).not.toContain('dir="ltr"');
    expect(expiryInput).not.toContain('lang="en"');
    expect(expiryInput).not.toContain('text-left');
    expect(expiryInput).toContain('value={editingProduct.ExpiryDate}');
  });
  it('keeps the item card title, persistent product context, and stable tab layout', () => {
    expect(inventorySource).toContain('title={(editingProduct.name?.trim() || editingProduct.Name?.trim()) ? "بطاقة الصنف" : "إضافة صنف جديد"}');
    expect(inventorySource).toContain("{editingProduct.name?.trim() || editingProduct.Name?.trim() || 'صنف جديد'}");
    expect(inventorySource).toContain('{editingProduct.stock ?? editingProduct.StockQuantity ?? 0}');
    expect(inventorySource).toContain('h-[calc(82vh-4rem)]');
    expect(inventorySource).toContain('flex-1 min-h-0 overflow-y-auto');
    expect(inventorySource).toContain('grid shrink-0 grid-cols-5');
    expect(inventorySource).not.toContain('بطاقات بيانات الأصناف');
  });
  it('keeps the details minimum-level row aligned and single-line', () => {
    expect(inventorySource).toContain('grid grid-cols-3 items-end gap-2');
    expect(inventorySource).toContain('whitespace-nowrap text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">الحد الأدنى</label>');
    expect(inventorySource).not.toContain('الحد الأدنى للطلب');
  });
  it('keeps item-card empty states and price/purchase history compact', () => {
    expect(inventorySource).not.toContain('min-h-[220px]');
    expect(inventorySource).not.toContain('min-h-[180px]');
    expect(inventorySource).toContain('grid grid-cols-2 gap-2');
    expect(inventorySource).toContain('لا يوجد سجل</p>');
    expect(inventorySource).toContain('min-h-[110px]');
  });
  it('keeps adjustment controls touch-safe and preserves the category/header contract', () => {
    const adjustmentSection = inventorySource.slice(inventorySource.indexOf("{activeTab === 'adjust' && ("));
    expect(adjustmentSection).toContain('w-full h-11 min-h-[44px]');
    expect(adjustmentSection).not.toContain('h-14');
    expect(adjustmentSection).toContain("can('inventory.adjust')");
    expect(adjustmentSection).toContain('onClick={handleAdjustment}');
    expect(inventorySource).toContain('aria-label="تصفية حسب التصنيف"');
    expect(inventorySource).toContain('aria-pressed={statusFilter === filter.id}');
  });
});


describe('Inventory unified category options and filtering', () => {
  it('includes the seven defaults in order and merges custom categories without duplicates or fabricated IDs', () => {
    const defaults = buildInventoryCategoryOptions([], []);
    expect(defaults.map(option => option.categoryName)).toEqual([...DEFAULT_PHARMACY_CATEGORIES]);
    expect(defaults.every(option => !option.categoryId && option.value.startsWith('name:'))).toBe(true);

    const options = buildInventoryCategoryOptions(
      [
        { id: 'CAT-DRUG', categoryName: ' أدوية ' },
        { categoryId: 'CAT-SUPPLIES', categoryName: '  مستلزمات   طبية ' },
        { id: 'CAT-CUSTOM', categoryName: 'أجهزة خاصة' }
      ],
      [
        { categoryName: 'أدوية' },
        { category: ' أجهزة خاصة ' },
        { Category: 'مستلزمات طبية' },
        { categoryName: 'تصنيف إضافي' }
      ]
    );

    expect(options.slice(0, 7).map(option => option.categoryName)).toEqual([...DEFAULT_PHARMACY_CATEGORIES]);
    expect(options.find(option => option.categoryName === 'أدوية')).toMatchObject({
      value: 'CAT-DRUG',
      categoryId: 'CAT-DRUG',
      label: 'أدوية'
    });
    expect(options.find(option => option.categoryName === 'مستلزمات طبية')).toMatchObject({
      value: 'CAT-SUPPLIES',
      categoryId: 'CAT-SUPPLIES'
    });
    expect(options.filter(option => option.categoryName === 'أجهزة خاصة')).toHaveLength(1);
    expect(options.map(option => option.categoryName)).toContain('تصنيف إضافي');
    expect(options.find(option => option.categoryName === 'تصنيف إضافي')?.categoryId).toBeUndefined();
  });

  it('matches legacy category names and real IDs while refusing unknown ID guesses', () => {
    expect(matchesProductCategoryFilter({ categoryName: 'أدوية' }, 'ALL')).toBe(true);
    expect(matchesProductCategoryFilter({ categoryName: 'أدوية' }, '   ')).toBe(true);
    expect(matchesProductCategoryFilter({ categoryName: '  أدوية ' }, 'أدوية')).toBe(true);
    expect(matchesProductCategoryFilter({ category: 'مستلزمات طبية' }, 'مستلزمات طبية')).toBe(true);
    expect(matchesProductCategoryFilter({ Category: 'مستحضر تجميلي' }, 'مستحضر تجميلي')).toBe(true);

    const categories = [{ id: 'CAT-DRUG', categoryName: 'أدوية' }];
    expect(matchesProductCategoryFilter({ categoryId: 'CAT-DRUG' }, 'أدوية', categories)).toBe(true);
    expect(matchesProductCategoryFilter({ categoryId: 'CAT-DRUG' }, 'CAT-DRUG', categories)).toBe(true);
    expect(matchesProductCategoryFilter({ categoryId: 'UNKNOWN-ID' }, 'أدوية', [])).toBe(false);
    expect(matchesProductCategoryFilter({ categoryId: 'UNKNOWN-ID' }, 'مستلزمات طبية', categories)).toBe(false);
  });

  it('resolves default and database selections without losing names or inventing identifiers', () => {
    const options = buildInventoryCategoryOptions(
      [{ categoryId: 'CAT-CUSTOM', categoryName: 'تصنيف مخصص' }],
      []
    );

    expect(resolveProductCategorySelection('name:أدوية', options)).toEqual({
      categoryName: 'أدوية'
    });
    expect(resolveProductCategorySelection('CAT-CUSTOM', options)).toEqual({
      categoryId: 'CAT-CUSTOM',
      categoryName: 'تصنيف مخصص'
    });
    expect(resolveProductSelectedCategoryValue({ categoryName: 'أدوية' }, options)).toBe('name:أدوية');
    expect(resolveProductSelectedCategoryValue({
      categoryId: 'CAT-CUSTOM',
      categoryName: 'تصنيف مخصص'
    }, options)).toBe('CAT-CUSTOM');
  });

  it('filters by Arabic category names with or without category records', () => {
    const products = [
      { id: '1', name: 'دواء أ', categoryName: 'أدوية' },
      { id: '2', name: 'دواء ب', categoryId: 'CAT-DRUG' },
      { id: '3', name: 'مستلزم', category: 'مستلزمات طبية' }
    ] as any[];

    const baseFilters = {
      search: '',
      categoryId: 'أدوية',
      filterBy: 'all' as const,
      sortAsc: true
    };

    expect(InventoryService.filterProducts(products as any, baseFilters).map(product => product.id)).toEqual(['1']);
    expect(InventoryService.filterProducts(products as any, {
      ...baseFilters,
      categories: [{ id: 'CAT-DRUG', categoryName: 'أدوية' }]
    }).map(product => product.id)).toEqual(['1', '2']);
    expect(InventoryService.filterProducts(products as any, {
      ...baseFilters,
      categoryId: 'CAT-DRUG'
    }).map(product => product.id)).toEqual(['2']);
  });

  it('renders the unified category dropdown and a single accessible KPI/status filter bar', () => {
    const inventorySource = readFileSync(
      resolve(process.cwd(), 'src/features/inventory/pages/InventoryModule.tsx'),
      'utf8'
    );
    expect(inventorySource).toContain('aria-label="تصفية حسب التصنيف"');
    expect(inventorySource).toContain('<option value="ALL">جميع التصنيفات</option>');
    expect(inventorySource).toContain('aria-pressed={statusFilter === filter.id}');
    expect(inventorySource).not.toContain('mt-4 sm:mt-5 grid grid-cols-2 lg:grid-cols-4');
    expect(inventorySource).not.toContain('overflow-x-auto pt-3 pb-2 no-scrollbar scroll-smooth flex-nowrap');
  });
});
