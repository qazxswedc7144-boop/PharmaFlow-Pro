
import React, { useState, useEffect, useMemo } from 'react';
import { db } from '@/core/db';
import { useAccounting, useUI, useInventory } from '@/contexts/AppContext';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { User, TrendingUp, DollarSign, Wallet, Users } from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { Sale, UnifiedInvoice } from '@/types';
import { getReportBranchScope, matchesReportBranch } from '../utils/reportBranchScope';
import { buildFifoCostIndex, createInvoiceItemCostResolver, readReportCollection, resolveInvoiceItemProductId } from '../utils/reportCalculations';
import { isInvoiceCancelled, isInvoicePosted } from '../utils/invoiceStatus';


function mapInvoiceToSale(inv: UnifiedInvoice): Sale {
  return {
    ...inv,
    SaleID: inv.id,
    customerId: inv.partnerId,
    branchId: inv.branchId || (inv as any).BranchID || undefined,
    totalCost: inv.totalCost ?? 0,
    InvoiceStatus: isInvoiceCancelled(inv) ? 'CANCELLED' : inv.documentStatus,
    paidAmount: inv.paidAmount,
    items: inv.items,
    finalTotal: inv.finalTotal,
    paymentStatus: inv.paymentStatus,
    Date: inv.date
  } as unknown as Sale;
}

const CustomerProfitReport: React.FC<{ onNavigate?: (view: any) => void }> = ({ onNavigate }) => {
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [fifoStatus, setFifoStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [fifoError, setFifoError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [dateFilter, setDateFilter] = useState({ from: "", to: "", customerId: "" });
  const { customers } = useAccounting();
  const { products } = useInventory();
  const { currency, addToast } = useUI();
  const branchScope = getReportBranchScope();

  useEffect(() => {
    const fetchData = async () => {
      try {
        if (!branchScope.tenantId) throw new Error('تعذر تحديد المؤسسة الحالية؛ تم إيقاف حساب تكلفة التقرير.');
        const [rawSales, fifoRead] = await Promise.all([
          db.getSales(),
          readReportCollection(() => db.fifo_consumption_log.toArray())
        ]);
        if (fifoRead.status === 'error') {
          setFifoStatus('error');
          setFifoError('تعذر تحميل سجل التكلفة التاريخية FIFO. لم يتم استخدام تكلفة المنتج الحالية كبديل.');
          return;
        }

        const fifoIndex = buildFifoCostIndex(fifoRead.data, branchScope.tenantId);
        const resolveItemCost = createInvoiceItemCostResolver(fifoIndex);
        const productMap = new Map(products.map(product => [String(product.id), product] as const));
        const customerMap = new Map<string, any>();
        customers.forEach(customer => {
          if (customer.id) customerMap.set(String(customer.id), customer);
          if (customer.Supplier_ID) customerMap.set(String(customer.Supplier_ID), customer);
        });
        const sales = rawSales.map(mapInvoiceToSale);
        const stats: Record<string, any> = {};
        let totalSystemProfit = 0;

        sales.filter(s => matchesReportBranch(s.branchId, branchScope) && isInvoicePosted(s)).forEach(sale => {
          const saleDate = sale.date;
          const matchesFrom = !dateFilter.from || saleDate >= dateFilter.from;
          const matchesTo = !dateFilter.to || saleDate <= dateFilter.to;

          if (matchesFrom && matchesTo) {
            const cId = String(sale.customerId || 'UNKNOWN');
            if (dateFilter.customerId && cId !== dateFilter.customerId) return;

            if (!stats[cId]) {
              const customer = customerMap.get(cId);
              stats[cId] = {
                id: cId,
                name: customer?.Supplier_Name || customer?.name || 'عميل غير معروف',
                totalSales: 0,
                totalCost: 0,
                netProfit: 0,
              };
            }

            stats[cId].totalSales += Number(sale.finalTotal || 0);
            const saleId = (sale as any).SaleID || (sale as any).id || (sale as any).sale_id;
            let saleCost = 0;
            sale.items.forEach((item: any) => {
              const productId = resolveInvoiceItemProductId(item);
              const product = productId ? productMap.get(productId) : undefined;
              saleCost += resolveItemCost(saleId, item, product).cost;
            });
            stats[cId].totalCost += saleCost;
          }
        });

        const processed = Object.values(stats).map((s: any) => {
          const netProfit = s.totalSales - s.totalCost;
          totalSystemProfit += netProfit;
          return { ...s, netProfit };
        });
        const final = processed.map(s => ({
          ...s,
          contribution: totalSystemProfit > 0 ? (s.netProfit / totalSystemProfit) * 100 : 0
        })).sort((a, b) => b.netProfit - a.netProfit);

        setData(final);
        setFifoStatus('ready');
      } catch (error) {
        console.error("Failed to fetch customer profit report:", error);
        setFifoStatus('error');
        setFifoError(error instanceof Error ? error.message : 'تعذر تحميل بيانات التكلفة التاريخية.');
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [customers, products, dateFilter, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const filteredData = useMemo(() => {
    return data.filter(c => c.name.toLowerCase().includes(searchTerm.toLowerCase()));
  }, [data, searchTerm]);

  const totals = useMemo(() => {
    return filteredData.reduce((acc, curr) => ({
      sales: acc.sales + curr.totalSales,
      profit: acc.profit + curr.netProfit
    }), { sales: 0, profit: 0 });
  }, [filteredData]);

  const shareReportPDF = useReportPdfShare({
    title: "تقرير أرباح العملاء",
    columns: ["العميل", "المبيعات", "التكلفة", "الربح", "المساهمة"],
    rows: filteredData.map(d => [d.name, d.totalSales, d.totalCost, d.netProfit, d.contribution.toFixed(2) + "%"]),
    filename: "CustomerProfitReport",
    meta: { currency },
    scopeKey: JSON.stringify({ tenantId: branchScope.tenantId, branchId: branchScope.branchId }),
    enabled: !loading && fifoStatus === 'ready',
    addToast
  });

  if (loading || fifoStatus === 'loading') {
    return <div className="flex items-center justify-center h-64"><div className="w-8 h-8 border-4 border-[#1E4D4D] border-t-transparent rounded-full animate-spin"></div></div>;
  }

  return (
    <ReportPageLayout
      title="تقرير أرباح العملاء"
      onBack={() => onNavigate?.('reports')}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onFilterChange={(from, to, customerId) => setDateFilter({ from, to, customerId: customerId || "" })}
      filterOptions={customers.map(c => ({ label: c.Supplier_Name || "", value: c.id || c.Supplier_ID || "" }))}
      filterLabel="تصفية حسب العميل"
      summaryCards={[
        { label: "إجمالي المبيعات", value: `${totals.sales.toLocaleString()} ${currency}`, icon: <DollarSign size={16} />, color: "bg-emerald-50 text-emerald-600" },
        { label: "صافي الأرباح", value: `${totals.profit.toLocaleString()} ${currency}`, icon: <TrendingUp size={16} />, color: "bg-blue-50 text-blue-600" },
        { label: "عدد العملاء", value: filteredData.length, icon: <Users size={16} />, color: "bg-purple-50 text-purple-600" },
        { label: "متوسط ربح العميل", value: `${(filteredData.length > 0 ? totals.profit / filteredData.length : 0).toLocaleString()} ${currency}`, icon: <Wallet size={16} />, color: "bg-orange-50 text-orange-600" }
      ]}
      onExportExcel={() => ExportService.exportToCSV(filteredData, "CustomerProfitReport")}
      onExportPDF={() => ExportService.exportToPDFFile(
        "تقرير أرباح العملاء",
        ["العميل", "المبيعات", "التكلفة", "الربح", "المساهمة"],
        filteredData.map(d => [d.name, d.totalSales, d.totalCost, d.netProfit, d.contribution.toFixed(2) + "%"]),
        "CustomerProfitReport"
      )}
      onSharePDF={shareReportPDF}
      onPrint={() => window.print()}
    >
      {fifoStatus === 'error' && <div role="alert" className="mx-4 my-3 rounded-xl border border-red-200 bg-red-50 p-3 text-sm font-bold text-red-700">{fifoError || 'تعذر تحميل سجل التكلفة التاريخية FIFO.'}</div>}
      <div className="flex-1 flex flex-col min-w-0">
        <div className="w-full overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse text-right zebra-table text-[11px] sm:text-xs">
          <thead className="bg-[#F8FAFA] text-slate-400 font-black text-[10px] uppercase tracking-widest border-b border-slate-100">
            <tr>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right font-black whitespace-nowrap">اسم العميل</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">إجمالي المبيعات</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">إجمالي التكلفة</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">صافي الربح</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">المساهمة (%)</th>
            </tr>
          </thead>
          {filteredData.length > 0 && (
            <tbody className="divide-y divide-slate-50">
            {filteredData.map((c, idx) => (
              <tr key={idx} className="hover:bg-slate-50/50 transition-colors">
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 font-bold text-slate-700 min-w-[160px]">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 bg-slate-50 rounded-lg flex items-center justify-center text-[#1E4D4D]">
                      <User size={14} />
                    </div>
                    <span>{c.name}</span>
                  </div>
                </td>
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black text-slate-700 whitespace-nowrap">
                  {c.totalSales.toLocaleString()} {currency}
                </td>
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-bold text-slate-400 text-xs whitespace-nowrap">
                  {c.totalCost.toLocaleString()} {currency}
                </td>
                <td className={`px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap ${c.netProfit >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                  {c.netProfit.toLocaleString()} {currency}
                </td>
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center whitespace-nowrap">
                  <div className="flex items-center justify-center gap-2">
                    <div className="w-16 h-1.5 bg-slate-100 rounded-full overflow-hidden hidden sm:block">
                      <div 
                        className="h-full bg-[#1E4D4D] rounded-full" 
                        style={{ width: `${Math.max(0, Math.min(c.contribution, 100))}%` }} 
                      />
                    </div>
                    <span className="text-xs font-black text-slate-700 w-10">{c.contribution.toFixed(1)}%</span>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
          )}
        </table>
      </div>
        {filteredData.length === 0 && (
          <div className="flex-1 flex items-center justify-center px-4 py-12 text-center text-slate-300 font-black italic text-[11px] sm:text-xs">
            لا توجد نتائج تطابق البحث أو الفلترة المختارة
          </div>
        )}
      </div>
    </ReportPageLayout>
  );
};

export default CustomerProfitReport;
