import React, { useEffect, useMemo, useState } from 'react';
import {
  Package, TrendingUp, User, Truck, Repeat, ShoppingCart,
  CalendarOff, Sparkles
} from 'lucide-react';
import { db } from '@/core/db';
import { useAccounting, useUI } from '@/contexts/AppContext';
import { GeminiAnalyticsService } from '@features/ai/services/GeminiAnalyticsService';
import { SafeMarkdown } from '@/components/shared/SafeMarkdown';
import { ExportService } from '@/services/data/exportService';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { getReportBranchScope, matchesReportBranch, type ReportBranchScope } from '../utils/reportBranchScope';
import {
  buildExpiryReportRows, buildFifoCostIndex, createInvoiceItemCostResolver,
  readReportCollection, resolveInvoiceItemProductId
} from '../utils/reportCalculations';
import { isInvoiceCancelled, isInvoiceDraft, isInvoicePosted } from '../utils/invoiceStatus';
import { shouldRunAutocompleteSearch } from '@/utils/autocomplete';

type SectionId = 'inventory' | 'item-profits' | 'customer-profits' | 'supplier-profits' | 'account-movements' | 'purchases' | 'expiring';
type ReportRow = Record<string, any>;
type FifoCostResolution = { cost: number; source: string; fallbackQty: number; fallbackSource?: string };

const tenantOf = (row: any) => row?.tenantId ?? row?.tenant_id ?? null;
const branchOf = (row: any) => row?.branchId ?? row?.BranchID ?? row?.branch_id ?? null;

export function scopeAdvancedReportRows<T>(rows: T[], scope: ReportBranchScope): T[] {
  if (!scope.tenantId) throw new Error('تعذر تحديد المؤسسة الحالية؛ تم إيقاف التقرير حمايةً لعزل البيانات.');
  return (rows || []).filter(row =>
    tenantOf(row as any) === scope.tenantId &&
    Boolean(branchOf(row as any)) &&
    matchesReportBranch(branchOf(row as any), scope)
  );
}

export function resolveStrictHistoricalCost(resolved: FifoCostResolution): number {
  if (resolved.source === 'PRODUCT_CURRENT_COST' || resolved.fallbackSource === 'PRODUCT_CURRENT_COST') {
    throw new Error('تعذر إثبات التكلفة التاريخية FIFO/ITEM_COST لهذا البند؛ تم إيقاف التقرير دون استخدام التكلفة الحالية.');
  }
  if (resolved.fallbackQty > 0 && resolved.source !== 'ITEM_COST' && resolved.fallbackSource !== 'ITEM_COST') {
    throw new Error('تغطية التكلفة التاريخية غير مكتملة؛ تم إيقاف التقرير.');
  }
  return resolved.cost;
}

export function requireFifoData<T>(result: { status: 'ready'; data: T[] } | { status: 'error'; error: unknown }): T[] {
  if (result.status === 'error') {
    throw new Error('تعذر قراءة سجل التكلفة التاريخية FIFO؛ تم إيقاف التقرير دون استخدام تكلفة بديلة.');
  }
  return result.data;
}

export function filterAdvancedReportRows(rows: ReportRow[], searchTerm: string): ReportRow[] {
  const query = searchTerm.trim().toLocaleLowerCase();
  if (!shouldRunAutocompleteSearch(query)) return rows;
  return rows.filter(row => Object.values(row).some(value =>
    String(value ?? '').toLocaleLowerCase().includes(query)
  ));
}

export function createAdvancedShareHandler(
  activeSection: SectionId | null,
  addToast: (message: string, type: 'info' | 'error') => void,
  share: () => void
): () => void {
  return () => {
    if (!resolveExportSection(activeSection, addToast)) return;
    share();
  };
}

export function resolveExportSection(
  activeSection: SectionId | null,
  addToast: (message: string, type: 'info' | 'error') => void
): SectionId | null {
  if (activeSection) return activeSection;
  addToast('يرجى اختيار أحد الأقسام أولاً للطباعة أو التصدير', 'info');
  return null;
}

const sectionDefinitions = [
  { id: 'inventory', title: 'المخزون المتبقي', icon: <Package />, color: 'text-blue-600', bg: 'bg-blue-50' },
  { id: 'item-profits', title: 'أرباح الأصناف', icon: <TrendingUp />, color: 'text-emerald-600', bg: 'bg-emerald-50' },
  { id: 'customer-profits', title: 'الربح على مستوى العميل', icon: <User />, color: 'text-orange-600', bg: 'bg-orange-50' },
  { id: 'supplier-profits', title: 'الربح على مستوى المورد', icon: <Truck />, color: 'text-purple-600', bg: 'bg-purple-50' },
  { id: 'account-movements', title: 'حركة الحسابات', icon: <Repeat />, color: 'text-red-600', bg: 'bg-red-50' },
  { id: 'purchases', title: 'المشتريات حسب الصنف', icon: <ShoppingCart />, color: 'text-teal-600', bg: 'bg-teal-50' },
  { id: 'expiring', title: 'الأصناف حسب الانتهاء', icon: <CalendarOff />, color: 'text-amber-600', bg: 'bg-amber-50' }
] as const;

const reportColumns: Record<SectionId, string[]> = {
  inventory: ['الصنف', 'الفئة', 'الكمية المتبقية', 'حد إعادة الطلب', 'الحالة'],
  'item-profits': ['الصنف', 'الكمية المباعة', 'إجمالي المبيعات', 'التكلفة التاريخية', 'الربح', 'هامش الربح'],
  'customer-profits': ['العميل', 'إجمالي المبيعات', 'التكلفة التاريخية', 'صافي الربح', 'عدد العمليات'],
  'supplier-profits': ['المورد', 'إجمالي المشتريات', 'الكميات', 'صافي الربح', 'المساهمة'],
  'account-movements': ['التاريخ', 'نوع المصدر', 'الوصف', 'إجمالي المدين', 'إجمالي الدائن'],
  purchases: ['الصنف', 'الكمية المشتراة', 'إجمالي المشتريات'],
  expiring: ['الصنف', 'رقم التشغيلة', 'الكمية', 'تاريخ الانتهاء', 'الأيام المتبقية', 'الحالة']
};

export function mapAdvancedReportExport(section: SectionId, rows: ReportRow[]) {
  const headers = reportColumns[section];
  const records: Array<Record<string, any>> = rows.map(row => {
    switch (section) {
      case 'inventory': return { 'الصنف': row.name, 'الفئة': row.category, 'الكمية المتبقية': row.quantity, 'حد إعادة الطلب': row.minimum, 'الحالة': row.status };
      case 'item-profits': return { 'الصنف': row.name, 'الكمية المباعة': row.quantity, 'إجمالي المبيعات': row.revenue, 'التكلفة التاريخية': row.cost, 'الربح': row.profit, 'هامش الربح': row.margin };
      case 'customer-profits': return { 'العميل': row.name, 'إجمالي المبيعات': row.revenue, 'التكلفة التاريخية': row.cost, 'صافي الربح': row.profit, 'عدد العمليات': row.transactions };
      case 'supplier-profits': return { 'المورد': row.name, 'إجمالي المشتريات': row.purchases, 'الكميات': row.quantity, 'صافي الربح': row.profit, 'المساهمة': row.contribution };
      case 'account-movements': return { 'التاريخ': row.date, 'نوع المصدر': row.sourceType, 'الوصف': row.description, 'إجمالي المدين': row.debit, 'إجمالي الدائن': row.credit };
      case 'purchases': return { 'الصنف': row.name, 'الكمية المشتراة': row.quantity, 'إجمالي المشتريات': row.total };
      case 'expiring': return { 'الصنف': row.name, 'رقم التشغيلة': row.batchNumber, 'الكمية': row.quantity, 'تاريخ الانتهاء': row.expiryDate, 'الأيام المتبقية': row.daysUntil, 'الحالة': row.status };
    }
  });
  return { headers, records, pdfRows: records.map(record => headers.map(header => {
    const value = record[header];
    return typeof value === 'number' ? value.toLocaleString() : String(value ?? '—');
  })) };
}

function invoiceItems(invoice: any): any[] {
  return Array.isArray(invoice?.items) ? invoice.items : [];
}
function invoiceId(invoice: any): string {
  return String(invoice?.id || invoice?.SaleID || invoice?.sale_id || '');
}
function isPosted(invoice: any): boolean {
  return isInvoicePosted(invoice);
}
function postedSales(rows: any[], scope: ReportBranchScope): any[] {
  return scopeAdvancedReportRows(rows, scope).filter(isPosted);
}
function invoiceItemRevenue(item: any): number {
  const quantity = Number(item?.qty ?? item?.quantity ?? 0);
  return Number(item?.price || 0) * quantity;
}

const AdvancedReportsModule: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const { addToast } = useUI();
  const { customers, suppliers } = useAccounting();
  const [activeSection, setActiveSection] = useState<SectionId | null>(null);
  const [data, setData] = useState<ReportRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aiAnalysis, setAiAnalysis] = useState<string | null>(null);
  const [isAiLoading, setIsAiLoading] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const branchScope = getReportBranchScope();

  const filteredData = useMemo(() => filterAdvancedReportRows(data, searchTerm), [data, searchTerm]);

  useEffect(() => {
    if (activeSection) void loadSectionData(activeSection);
  }, [activeSection, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch, customers, suppliers]);

  const loadSectionData = async (sectionId: SectionId) => {
    setLoading(true);
    setLoadError(null);
    setAiAnalysis(null);
    try {
      if (!branchScope.tenantId) throw new Error('تعذر تحديد المؤسسة الحالية؛ تم إيقاف التقرير.');
      let rows: ReportRow[] = [];

      if (sectionId === 'inventory' || sectionId === 'expiring') {
        const [products, stockRead, batchRead] = await Promise.all([
          db.getProducts(),
          readReportCollection(() => db.branchInventory.toArray()),
          sectionId === 'expiring'
            ? readReportCollection(() => db.medicineBatches.toArray())
            : Promise.resolve({ status: 'ready' as const, data: [] })
        ]);
        const stockRows = scopeAdvancedReportRows(stockRead.status === 'ready' ? stockRead.data : requireFifoData(stockRead), branchScope);
        const productsInTenant = products.filter((product: any) => tenantOf(product) === branchScope.tenantId);
        if (sectionId === 'inventory') {
          const productMap = new Map(productsInTenant.map((product: any) => [String(product.id), product]));
          const quantities = new Map<string, number>();
          stockRows.forEach((stock: any) => {
            const productId = String(stock.productId || stock.product_id || '');
            if (!productId || !productMap.has(productId)) return;
            quantities.set(productId, (quantities.get(productId) || 0) + Number(stock.stockQuantity ?? stock.quantity ?? 0));
          });
          rows = productsInTenant.map((product: any) => {
            const quantity = quantities.get(String(product.id)) || 0;
            const minimum = Number(product.minQuantity ?? product.MinQuantity ?? product.MinLevel ?? product.minimumStock ?? product.ReorderLevel ?? 0);
            return {
              name: product.Name || product.name || 'بدون اسم',
              category: product.Category || product.category || '—',
              quantity,
              minimum,
              status: quantity <= minimum ? 'منخفض' : 'جيد'
            };
          });
        } else {
          const batches = scopeAdvancedReportRows(requireFifoData(batchRead), branchScope);
          rows = buildExpiryReportRows(productsInTenant, batches, stockRows, branchScope).map(row => ({
            name: row.name,
            batchNumber: row.batchNumber || '—',
            quantity: row.qty,
            expiryDate: row.expiryDate,
            daysUntil: Math.ceil(row.daysUntil),
            status: row.status === 'expired' ? 'منتهي' : row.status === 'expiring_soon' ? 'قريب الانتهاء' : 'ساري'
          }));
        }
      } else if (sectionId === 'account-movements') {
        const entries = scopeAdvancedReportRows(await db.getJournalEntries(), branchScope);
        rows = entries
          .sort((a: any, b: any) => String(b.date || '').localeCompare(String(a.date || '')))
          .slice(0, 20)
          .map((entry: any) => ({
            date: entry.date || entry.timestamp || '—',
            sourceType: entry.sourceType || '—',
            description: entry.description || '—',
            debit: (entry.lines || []).reduce((sum: number, line: any) => sum + Number(line.debit || 0), 0),
            credit: (entry.lines || []).reduce((sum: number, line: any) => sum + Number(line.credit || 0), 0)
          }));
      } else if (sectionId === 'purchases') {
        const purchases = scopeAdvancedReportRows((await db.getPurchases()) as any[], branchScope)
          .filter(purchase => !isInvoiceCancelled(purchase) && !isInvoiceDraft(purchase));
        const totals = new Map<string, ReportRow>();
        purchases.forEach(purchase => invoiceItems(purchase).forEach(item => {
          const productId = String(item.product_id || item.productId || item.id || item.name || 'UNKNOWN');
          const current = totals.get(productId) || { name: item.name || 'صنف غير معروف', quantity: 0, total: 0 };
          current.quantity += Number(item.qty || 0);
          current.total += Number(item.sum || 0);
          totals.set(productId, current);
        }));
        rows = Array.from(totals.values());
      } else {
        const [rawSales, fifoRead, products] = await Promise.all([
          db.getSales(),
          readReportCollection(() => db.fifo_consumption_log.toArray()),
          db.getProducts()
        ]);
        const sales = postedSales(rawSales, branchScope);
        const fifoLogs = scopeAdvancedReportRows(requireFifoData(fifoRead), branchScope);
        const fifoIndex = buildFifoCostIndex(fifoLogs, branchScope.tenantId);
        const resolveCost = createInvoiceItemCostResolver(fifoIndex);
        const productMap = new Map<string, any>(products
          .filter((product: any) => tenantOf(product) === branchScope.tenantId)
          .map((product: any) => [String(product.id), product] as [string, any]));
        const customerMap = new Map<string, any>();
        customers.forEach((customer: any) => {
          const id = customer.id || customer.Customer_ID;
          if (id) customerMap.set(String(id), customer);
          if (customer.Customer_ID) customerMap.set(String(customer.Customer_ID), customer);
        });
        const supplierMap = new Map<string, any>();
        suppliers.forEach((supplier: any) => {
          const id = supplier.id || supplier.Supplier_ID;
          if (id) supplierMap.set(String(id), supplier);
          if (supplier.Supplier_ID) supplierMap.set(String(supplier.Supplier_ID), supplier);
        });

        if (sectionId === 'item-profits' || sectionId === 'customer-profits') {
          const aggregate = new Map<string, ReportRow>();
          for (const sale of sales) {
            const saleKey = invoiceId(sale);
            if (!saleKey) throw new Error('تعذر تحديد رقم فاتورة مبيعات؛ تم إيقاف حساب الربح.');
            const customerId = String(sale.partnerId || sale.customerId || 'UNKNOWN');
            let saleRevenue = 0;
            let saleCost = 0;
            for (const item of invoiceItems(sale)) {
              const quantity = Number(item.qty ?? item.quantity ?? 0);
              if (!quantity) continue;
              const productId = resolveInvoiceItemProductId(item);
              const product = productId ? productMap.get(productId) : undefined;
              const resolution = resolveCost(saleKey, item, product);
              const cost = resolveStrictHistoricalCost(resolution);
              const revenue = invoiceItemRevenue(item);
              saleRevenue += revenue;
              saleCost += cost;
              if (sectionId === 'item-profits') {
                const key = productId || 'name:' + String(item.name || 'UNKNOWN');
                const current = aggregate.get(key) || {
                  name: item.name || product?.Name || 'صنف غير معروف',
                  quantity: 0, revenue: 0, cost: 0, profit: 0, margin: 0
                };
                current.quantity += quantity;
                current.revenue += revenue;
                current.cost += cost;
                aggregate.set(key, current);
              }
            }
            if (sectionId === 'customer-profits') {
              const current = aggregate.get(customerId) || {
                name: customerMap.get(customerId)?.Supplier_Name || customerMap.get(customerId)?.name || 'عميل غير معروف',
                revenue: 0, cost: 0, profit: 0, transactions: 0
              };
              current.revenue += Number(sale.finalTotal ?? sale.final_total ?? saleRevenue);
              current.cost += saleCost;
              current.transactions += 1;
              aggregate.set(customerId, current);
            }
          }
          rows = Array.from(aggregate.values()).map(row => {
            const profit = row.revenue - row.cost;
            return { ...row, profit, margin: row.revenue ? (profit / row.revenue) * 100 : 0 };
          }).sort((a, b) => b.profit - a.profit);
        } else if (sectionId === 'supplier-profits') {
          const rawPurchases = scopeAdvancedReportRows((await db.getPurchases()) as any[], branchScope).filter(isPosted);
          const supplierStats = new Map<string, ReportRow>();
          suppliers.forEach((supplier: any) => {
            const id = String(supplier.id || supplier.Supplier_ID || 'UNKNOWN');
            supplierStats.set(id, {
              name: supplier.Supplier_Name || supplier.name || 'مورد غير معروف',
              purchases: 0, quantity: 0, profit: 0, contribution: 0
            });
          });
          rawPurchases.forEach(purchase => {
            const supplierId = String(purchase.partnerId || purchase.supplierId || '');
            const row = supplierStats.get(supplierId);
            if (!row) return;
            row.purchases += Number(purchase.finalTotal ?? purchase.totalAmount ?? 0);
            invoiceItems(purchase).forEach(item => { row.quantity += Number(item.qty || 0); });
          });
          for (const sale of sales) {
            const saleKey = invoiceId(sale);
            if (!saleKey) throw new Error('تعذر تحديد رقم فاتورة مبيعات؛ تم إيقاف حساب ربح المورد.');
            for (const item of invoiceItems(sale)) {
              const quantity = Number(item.qty ?? item.quantity ?? 0);
              if (!quantity) continue;
              const productId = resolveInvoiceItemProductId(item);
              const product = productId ? productMap.get(productId) : undefined;
              const supplierId = String(product?.supplierId || product?.Supplier_ID || '');
              if (!product || !supplierId || !supplierMap.has(supplierId) || !supplierStats.has(supplierId)) continue;
              const revenue = invoiceItemRevenue(item);
              const cost = resolveStrictHistoricalCost(resolveCost(saleKey, item, product));
              supplierStats.get(supplierId)!.profit += revenue - cost;
            }
          }
          rows = Array.from(supplierStats.values());
          const totalProfit = rows.reduce((sum, row) => sum + row.profit, 0);
          rows.forEach(row => { row.contribution = totalProfit > 0 ? (row.profit / totalProfit) * 100 : 0; });
          rows.sort((a, b) => b.profit - a.profit);
        }
      }
      setData(rows);
    } catch (error) {
      setData([]);
      const message = error instanceof Error ? error.message : 'فشل تحميل البيانات';
      setLoadError(message);
      addToast(message, 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleSectionChange = (section: SectionId) => {
    setSearchTerm('');
    setData([]);
    setLoadError(null);
    setAiAnalysis(null);
    setActiveSection(section);
  };
  const handleBack = () => {
    setSearchTerm('');
    setData([]);
    setLoadError(null);
    setAiAnalysis(null);
    setActiveSection(null);
  };

  const handleExport = async (format: 'csv' | 'pdf') => {
    const section = resolveExportSection(activeSection, addToast);
    if (!section) return;
    const { headers, records, pdfRows } = mapAdvancedReportExport(section, filteredData);
    if (format === 'csv') {
      await ExportService.exportToCSV(records, 'Advanced-' + section, headers);
    } else {
      await ExportService.exportToPDFFile(
        sectionDefinitions.find(item => item.id === section)?.title || 'التقارير المتقدمة',
        headers,
        pdfRows,
        'Advanced-' + section
      );
    }
  };

  const handleAiAnalysis = async () => {
    if (!activeSection || !filteredData.length) return;
    setIsAiLoading(true);
    try {
      const prompt = 'قم بتحليل بيانات قسم ' + sectionDefinitions.find(item => item.id === activeSection)?.title + ' واكتشف الأنماط والتناقضات.';
      setAiAnalysis(await GeminiAnalyticsService.analyzeData(prompt, filteredData.slice(0, 50)));
    } catch {
      addToast('فشل الاتصال بـ Gemini AI', 'error');
    } finally {
      setIsAiLoading(false);
    }
  };

  const columns = activeSection ? reportColumns[activeSection] : [];
  const shareMapping = activeSection ? mapAdvancedReportExport(activeSection, filteredData) : { headers: [], pdfRows: [] };
  const shareReportPDF = useReportPdfShare({
    title: activeSection ? sectionDefinitions.find(item => item.id === activeSection)?.title || 'التقارير المتقدمة' : 'التقارير المتقدمة',
    columns: shareMapping.headers,
    rows: shareMapping.pdfRows,
    filename: activeSection ? 'Advanced-' + activeSection : 'Advanced-report',
    scopeKey: JSON.stringify({ tenantId: branchScope.tenantId, branchId: branchScope.branchId, section: activeSection, searchTerm }),
    enabled: Boolean(activeSection) && !loading && !loadError,
    addToast
  });
  const handleSharePDF = createAdvancedShareHandler(activeSection, addToast, shareReportPDF);
  return (
    <ReportPageLayout
      title={activeSection ? sectionDefinitions.find(item => item.id === activeSection)?.title || 'التقارير المتقدمة' : 'مركز التقارير والتحليلات'}
      onBack={activeSection ? handleBack : onBack}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onExportExcel={() => void handleExport('csv')}
      onExportPDF={() => void handleExport('pdf')}
      onSharePDF={handleSharePDF}
    >
      <div className="p-2 sm:p-4 md:p-6 flex-1 flex flex-col">
        {!activeSection ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-5">
            {sectionDefinitions.map(section => (
              <button key={section.id} onClick={() => handleSectionChange(section.id)} className="group relative bg-white p-3.5 sm:p-5 rounded-2xl sm:rounded-[28px] border border-slate-100 hover:border-[#1E4D4D]/20 hover:shadow-xl transition-all duration-500 text-right active:scale-95 flex items-center gap-3 sm:gap-4">
                <div className={'w-11 h-11 sm:w-14 sm:h-14 ' + section.bg + ' ' + section.color + ' rounded-2xl flex items-center justify-center shrink-0 shadow-inner group-hover:scale-110 transition-transform duration-500'}>
                  {section.icon}
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-sm sm:text-base md:text-lg font-black text-[#1E4D4D] mb-1">{section.title}</h3>
                  <p className="text-[10px] text-slate-400 font-bold leading-relaxed">عرض التقارير التفصيلية والتحليلات الذكية.</p>
                </div>
                <Sparkles size={18} className="text-indigo-400 opacity-0 group-hover:opacity-100 transition-opacity absolute top-4 left-6" />
              </button>
            ))}
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-h-[16rem]">
            {loading ? <div className="flex-1 flex flex-col items-center justify-center p-12 text-slate-400 font-black">جاري تحميل البيانات...</div> :
              loadError ? <div role="alert" className="flex-1 flex flex-col items-center justify-center p-12 text-red-600 font-bold text-center">{loadError}</div> :
              filteredData.length === 0 ? <div className="flex-1 flex flex-col items-center justify-center p-12 text-slate-300 italic font-black text-center">لا توجد بيانات متاحة لهذا القسم.</div> : (
                <div className="space-y-6">
                  <div className="print:hidden flex flex-wrap justify-between items-center gap-3 bg-emerald-50 p-3 sm:p-5 rounded-2xl border border-emerald-100 shadow-inner">
                    <div>
                      <h4 className="text-sm font-black text-[#1E4D4D]">التحليلات الذكية</h4>
                      <p className="text-[10px] text-slate-400 font-bold uppercase tracking-widest mt-0.5">Gemini AI Insights Engine</p>
                    </div>
                    <button onClick={handleAiAnalysis} disabled={isAiLoading} className="px-6 py-3 bg-[#1E4D4D] text-white rounded-2xl font-black text-xs flex items-center gap-2 shadow-lg disabled:opacity-50">
                      {isAiLoading ? 'جاري التحليل...' : 'تحليل ذكي'} <Sparkles size={16} />
                    </button>
                  </div>
                  {aiAnalysis && <div className="bg-white p-3 sm:p-6 rounded-2xl border border-indigo-100 shadow-lg"><div className="prose prose-slate max-w-none text-right" dir="rtl"><SafeMarkdown>{aiAnalysis}</SafeMarkdown></div></div>}
                  <div className="w-full overflow-x-auto relative">
                    <table className="w-full min-w-[640px] border-collapse text-right text-[11px] sm:text-xs zebra-table">
                      <thead className="bg-[#F8FAFA] text-slate-400 font-black text-[10px] uppercase tracking-widest border-b border-slate-100">
                        <tr>{columns.map(column => <th key={column} className="px-2 sm:px-4 md:px-6 py-3 whitespace-nowrap">{column}</th>)}</tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50">
                        {filteredData.map((row, index) => {
                          const record = mapAdvancedReportExport(activeSection, [row]).records[0];
                          return (
                            <tr key={index} className="hover:bg-slate-50 transition-colors">
                              {columns.map(column => <td key={column} className="px-2 sm:px-4 md:px-6 py-3 font-semibold text-slate-700 whitespace-nowrap">{String(record?.[column] ?? '—')}</td>)}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
          </div>
        )}
      </div>
    </ReportPageLayout>
  );
};

export default AdvancedReportsModule;
