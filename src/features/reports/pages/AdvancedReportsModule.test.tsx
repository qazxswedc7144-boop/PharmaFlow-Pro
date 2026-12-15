import { describe, expect, it, vi } from 'vitest';
import {
  filterAdvancedReportRows,
  mapAdvancedReportExport,
  createAdvancedShareHandler,
  requireFifoData,
  resolveExportSection,
  resolveStrictHistoricalCost,
  scopeAdvancedReportRows
} from './AdvancedReportsModule';
import { buildFifoCostIndex, createInvoiceItemCostResolver, readReportCollection } from '../utils/reportCalculations';
import { isInvoiceCancelled, isInvoiceDraft, isInvoicePosted } from '../utils/invoiceStatus';
import { shouldRunAutocompleteSearch } from '@/utils/autocomplete';

const branchScope = { tenantId: 'tenant-A', branchId: 'branch-A', canViewCrossBranch: false };

describe('AdvancedReportsModule strict reporting contract', () => {
  it('uses the one-character autocomplete threshold for searchable report inputs', () => {
    expect(shouldRunAutocompleteSearch('')).toBe(false);
    expect(shouldRunAutocompleteSearch('  ')).toBe(false);
    expect(shouldRunAutocompleteSearch('X')).toBe(true);
    expect(shouldRunAutocompleteSearch('دواء')).toBe(true);
  });
  it('fails closed without tenant identity and isolates tenant and branch before search', () => {
    expect(() => scopeAdvancedReportRows([{ tenantId: 'tenant-A', branchId: 'branch-A' }], {
      tenantId: null, branchId: 'branch-A', canViewCrossBranch: false
    })).toThrow(/المؤسسة/);

    const scoped = scopeAdvancedReportRows([
      { tenantId: 'tenant-A', branchId: 'branch-A', name: 'دواء ألف' },
      { tenantId: 'tenant-B', branchId: 'branch-A', name: 'دواء ألف' },
      { tenantId: 'tenant-A', branchId: 'branch-B', name: 'دواء ألف' },
      { tenantId: 'tenant-A', name: 'فرع غير محدد' }
    ], branchScope);

    expect(scoped.map(row => row.name)).toEqual(['دواء ألف']);
    expect(filterAdvancedReportRows(scoped, 'ألف')).toHaveLength(1);
    expect(filterAdvancedReportRows(scoped, 'غير موجود')).toHaveLength(0);
  });

  it('filters report rows from the first typed character', () => {
    const rows = [
      { tenantId: 'tenant-A', branchId: 'branch-A', name: 'Xanax' },
      { tenantId: 'tenant-A', branchId: 'branch-A', name: 'Aspirin' }
    ];
    const scoped = scopeAdvancedReportRows(rows, branchScope);
    expect(filterAdvancedReportRows(scoped, 'X')).toEqual([rows[0]]);
  });

  it('allows explicitly cross-branch scope but still rejects records without branch identity', () => {
    const rows = scopeAdvancedReportRows([
      { tenantId: 'tenant-A', branchId: 'branch-A', name: 'A' },
      { tenantId: 'tenant-A', branchId: 'branch-B', name: 'B' },
      { tenantId: 'tenant-A', name: 'missing branch' },
      { tenantId: 'tenant-B', branchId: 'branch-C', name: 'foreign tenant' }
    ], { tenantId: 'tenant-A', branchId: null, canViewCrossBranch: true });
    expect(rows.map(row => row.name)).toEqual(['A', 'B']);
  });

  it('rejects FIFO read failures and PRODUCT_CURRENT_COST fallback while accepting historical FIFO or ITEM_COST', async () => {
    const failedRead = await readReportCollection(async () => { throw new Error('storage unavailable'); });
    expect(() => requireFifoData(failedRead)).toThrow(/FIFO/);

    const fifoIndex = buildFifoCostIndex([
      {
        sale_id: 'SALE-1', item_id: 'PRODUCT-1', tenant_id: 'tenant-A',
        quantity_consumed: 2, unit_cost: 5
      }
    ], 'tenant-A');
    const resolve = createInvoiceItemCostResolver(fifoIndex);

    expect(resolveStrictHistoricalCost(resolve('SALE-1', { productId: 'PRODUCT-1', qty: 2 }))).toBe(10);
    expect(resolveStrictHistoricalCost(resolve('SALE-2', { productId: 'PRODUCT-1', qty: 2, costPrice: 7 }, {
      CostPrice: 99
    }))).toBe(14);
    expect(() => resolveStrictHistoricalCost(resolve('SALE-2', { productId: 'PRODUCT-1', qty: 2 }, {
      CostPrice: 99
    }))).toThrow(/التكلفة الحالية/);
    expect(() => resolveStrictHistoricalCost(resolve('SALE-1', {
      productId: 'PRODUCT-1', qty: 3, costPrice: undefined
    }, { CostPrice: 99 }))).toThrow(/التكلفة الحالية/);
  });

  it('maps all seven report sections to matching Arabic CSV keys and PDF matrix columns', () => {
    const fixtures: Array<[any, Record<string, any>, string[]]> = [
      ['inventory', { name: 'دواء', category: 'أدوية', quantity: 4, minimum: 2, status: 'جيد' },
        ['الصنف', 'الفئة', 'الكمية المتبقية', 'حد إعادة الطلب', 'الحالة']],
      ['item-profits', { name: 'دواء', quantity: 2, revenue: 30, cost: 10, profit: 20, margin: 66.7 },
        ['الصنف', 'الكمية المباعة', 'إجمالي المبيعات', 'التكلفة التاريخية', 'الربح', 'هامش الربح']],
      ['customer-profits', { name: 'عميل', revenue: 30, cost: 10, profit: 20, transactions: 1 },
        ['العميل', 'إجمالي المبيعات', 'التكلفة التاريخية', 'صافي الربح', 'عدد العمليات']],
      ['supplier-profits', { name: 'مورد', purchases: 20, quantity: 2, profit: 10, contribution: 100 },
        ['المورد', 'إجمالي المشتريات', 'الكميات', 'صافي الربح', 'المساهمة']],
      ['account-movements', { date: '2026-12-12', sourceType: 'SALE', description: 'قيد', debit: 10, credit: 10 },
        ['التاريخ', 'نوع المصدر', 'الوصف', 'إجمالي المدين', 'إجمالي الدائن']],
      ['purchases', { name: 'دواء', quantity: 2, total: 20 },
        ['الصنف', 'الكمية المشتراة', 'إجمالي المشتريات']],
      ['expiring', { name: 'دواء', batchNumber: 'LOT-1', quantity: 2, expiryDate: '2027-01-01', daysUntil: 20, status: 'قريب الانتهاء' },
        ['الصنف', 'رقم التشغيلة', 'الكمية', 'تاريخ الانتهاء', 'الأيام المتبقية', 'الحالة']]
    ];

    for (const [section, row, expectedHeaders] of fixtures) {
      const result = mapAdvancedReportExport(section, [row]);
      expect(result.headers).toEqual(expectedHeaders);
      expect(Object.keys(result.records[0] || {})).toEqual(expectedHeaders);
      expect(result.pdfRows[0]).toHaveLength(expectedHeaders.length);
    }
  });

  it('shows the required informational toast and returns before export when no section is active', () => {
    const addToast = vi.fn();
    expect(resolveExportSection(null, addToast)).toBeNull();
    expect(addToast).toHaveBeenCalledOnce();
    expect(addToast).toHaveBeenCalledWith('يرجى اختيار أحد الأقسام أولاً للطباعة أو التصدير', 'info');
    expect(resolveExportSection('inventory', addToast)).toBe('inventory');
  });
  it('shares the mapped columns and filtered rows only after a section is selected', () => {
    const addToast = vi.fn();
    const share = vi.fn();
    const mapped = mapAdvancedReportExport('inventory', [
      { name: 'دواء', category: 'أدوية', quantity: 4, minimum: 2, status: 'جيد' }
    ]);
    const handler = createAdvancedShareHandler('inventory', addToast, () => share(mapped.headers, mapped.pdfRows));
    handler();
    expect(share).toHaveBeenCalledOnce();
    expect(share).toHaveBeenCalledWith(
      ['الصنف', 'الفئة', 'الكمية المتبقية', 'حد إعادة الطلب', 'الحالة'],
      [['دواء', 'أدوية', '4', '2', 'جيد']]
    );
    expect(addToast).not.toHaveBeenCalled();
  });

  it('does not generate or share a PDF when no advanced section is selected', () => {
    const addToast = vi.fn();
    const share = vi.fn();
    const handler = createAdvancedShareHandler(null, addToast, share);
    handler();
    expect(share).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledOnce();
    expect(addToast).toHaveBeenCalledWith('يرجى اختيار أحد الأقسام أولاً للطباعة أو التصدير', 'info');
  });

  it('treats Invoice.status=CANCELLED as authoritative over a retained POSTED documentStatus', () => {
    const cancelledSale = { status: 'CANCELLED', documentStatus: 'POSTED', InvoiceStatus: 'POSTED' };
    const cancelledPurchase = { status: 'CANCELLED', documentStatus: 'POSTED', invoiceStatus: 'POSTED' };
    const postedSale = { status: 'CONFIRMED', documentStatus: 'POSTED' };
    const draftInvoice = { status: 'DRAFT', documentStatus: 'ACTIVE' };

    expect(isInvoiceCancelled(cancelledSale)).toBe(true);
    expect(isInvoiceCancelled(cancelledPurchase)).toBe(true);
    expect(isInvoicePosted(cancelledSale)).toBe(false);
    expect(isInvoicePosted(cancelledPurchase)).toBe(false);
    expect(isInvoicePosted(postedSale)).toBe(true);
    expect(isInvoiceDraft(draftInvoice)).toBe(true);
  });

});
