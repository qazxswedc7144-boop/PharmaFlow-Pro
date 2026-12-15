
import React, { useState, useEffect, useMemo } from 'react';
import { db } from '@/core/db';
import { useAccounting, useUI, useInventory } from '@/contexts/AppContext';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { Truck, Package, TrendingUp, ShoppingBag } from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { Purchase, Sale, UnifiedInvoice } from '@/types';
import { getReportBranchScope, matchesReportBranch } from '../utils/reportBranchScope';
import { buildFifoCostIndex, createInvoiceItemCostResolver, readReportCollection, resolveInvoiceItemProductId } from '../utils/reportCalculations';
import { isInvoiceCancelled, isInvoicePosted } from '../utils/invoiceStatus';


function mapInvoiceToSale(inv: UnifiedInvoice): Sale {
  return {
    ...inv,
    SaleID: inv.id,
    customerId: inv.partnerId,
    branchId: inv.branchId || (inv as any).BranchID || undefined,
    InvoiceStatus: isInvoiceCancelled(inv) ? 'CANCELLED' : inv.documentStatus,
    items: inv.items,
    finalTotal: inv.finalTotal,
    date: inv.date
  } as unknown as Sale;
}

function mapInvoiceToPurchase(inv: UnifiedInvoice): Purchase {
  return {
    ...inv,
    purchase_id: inv.id,
    supplierId: inv.partnerId,
    supplierName: inv.partnerName,
    invoiceStatus: isInvoiceCancelled(inv) ? 'CANCELLED' : inv.documentStatus,
    paidAmount: inv.paidAmount,
    totalAmount: inv.finalTotal,
    status: inv.financialStatus === 'Paid' ? 'PAID' : 'UNPAID',
    items: inv.items,
    finalTotal: inv.finalTotal
  } as unknown as Purchase;
}

const SupplierProfitReport: React.FC<{ onNavigate?: (view: any) => void }> = ({ onNavigate }) => {
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [fifoStatus, setFifoStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [fifoError, setFifoError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [dateFilter, setDateFilter] = useState({ from: "", to: "", supplierId: "" });
  const { suppliers } = useAccounting();
  const { products } = useInventory();
  const { currency, addToast } = useUI();
  const branchScope = getReportBranchScope();

  useEffect(() => {
    const fetchData = async () => {
      try {
        if (!branchScope.tenantId) throw new Error('تعذر تحديد المؤسسة الحالية؛ تم إيقاف حساب تكلفة التقرير.');
        const [rawPurchases, rawSales, fifoRead] = await Promise.all([
          db.getPurchases(),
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
        const supplierMap = new Map<string, any>();
        suppliers.forEach(supplier => {
          if (supplier.id) supplierMap.set(String(supplier.id), supplier);
          if (supplier.Supplier_ID) supplierMap.set(String(supplier.Supplier_ID), supplier);
        });
        const purchases = rawPurchases.map(mapInvoiceToPurchase).filter(p => matchesReportBranch((p as any).branchId || (p as any).BranchID, branchScope));
        const sales = rawSales.map(mapInvoiceToSale).filter(s => matchesReportBranch(s.branchId, branchScope));

        const stats: Record<string, any> = {};
        let totalSystemProfit = 0;
        suppliers.forEach(s => {
          const sId = String(s.id || s.Supplier_ID || 'UNKNOWN');
          if (dateFilter.supplierId && sId !== dateFilter.supplierId) return;
          stats[sId] = {
            id: sId,
            name: s.Supplier_Name || s.name || 'مورد غير معروف',
            totalPurchases: 0,
            totalQty: 0,
            netProfit: 0
          };
        });

        purchases.filter(isInvoicePosted).forEach(purchase => {
          const pDate = purchase.date || (purchase as any).timestamp;
          const matchesFrom = !dateFilter.from || pDate >= dateFilter.from;
          const matchesTo = !dateFilter.to || pDate <= dateFilter.to;
          if (matchesFrom && matchesTo) {
            const supplierId = String(purchase.partnerId || purchase.supplierId || '');
            if (stats[supplierId]) {
              stats[supplierId].totalPurchases += Number(purchase.totalAmount || 0);
              purchase.items.forEach((item: any) => {
                stats[supplierId].totalQty += Number(item.qty || 0);
              });
            }
          }
        });

        sales.filter(isInvoicePosted).forEach(sale => {
          const sDate = sale.date || (sale as any).timestamp;
          const matchesFrom = !dateFilter.from || sDate >= dateFilter.from;
          const matchesTo = !dateFilter.to || sDate <= dateFilter.to;
          if (matchesFrom && matchesTo) {
            const saleId = (sale as any).SaleID || (sale as any).id || (sale as any).sale_id;
            sale.items.forEach(item => {
              const productId = resolveInvoiceItemProductId(item);
              const product = productId ? productMap.get(productId) : undefined;
              const supplierId = String(product?.supplierId || (product as any)?.Supplier_ID || '');
              if (!product || !supplierId || !stats[supplierId] || !supplierMap.has(supplierId)) return;
              const qty = Number(item.qty || 0);
              const revenue = Number(item.price || 0) * qty;
              const cost = resolveItemCost(saleId, item, product).cost;
              const profit = revenue - cost;
              stats[supplierId].netProfit += profit;
              totalSystemProfit += profit;
            });
          }
        });

        const final = Object.values(stats).map((s: any) => ({
          ...s,
          contribution: totalSystemProfit > 0 ? (s.netProfit / totalSystemProfit) * 100 : 0
        })).sort((a, b) => b.netProfit - a.netProfit);
        setData(final);
        setFifoStatus('ready');
      } catch (error) {
        console.error("Failed to fetch supplier profit report:", error);
        setFifoStatus('error');
        setFifoError(error instanceof Error ? error.message : 'تعذر تحميل بيانات التكلفة التاريخية.');
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [suppliers, products, dateFilter, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const filteredData = useMemo(() => {
    return data.filter(s => s.name.toLowerCase().includes(searchTerm.toLowerCase()));
  }, [data, searchTerm]);

  const totals = useMemo(() => {
    return filteredData.reduce((acc, curr) => ({
      purchases: acc.purchases + curr.totalPurchases,
      profit: acc.profit + curr.netProfit,
      qty: acc.qty + curr.totalQty
    }), { purchases: 0, profit: 0, qty: 0 });
  }, [filteredData]);

  const shareReportPDF = useReportPdfShare({
    title: "تقرير أرباح الموردين",
    columns: ["المورد", "الكميات", "المشتريات", "الأرباح", "المساهمة"],
    rows: filteredData.map(d => [d.name, d.totalQty, d.totalPurchases, d.netProfit, d.contribution.toFixed(2) + "%"]),
    filename: "SupplierProfitReport",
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
      title="تقرير أرباح الموردين"
      onBack={() => onNavigate?.('reports')}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onFilterChange={(from, to, supplierId) => setDateFilter({ from, to, supplierId: supplierId || "" })}
      filterOptions={suppliers.map(s => ({ label: s.Supplier_Name || "", value: s.id || s.Supplier_ID || "" }))}
      filterLabel="تصفية حسب المورد"
      summaryCards={[
        { label: "إجمالي المشتريات", value: `${totals.purchases.toLocaleString()} ${currency}`, icon: <ShoppingBag size={16} />, color: "bg-emerald-50 text-emerald-600" },
        { label: "صافي الأرباح الربحية", value: `${totals.profit.toLocaleString()} ${currency}`, icon: <TrendingUp size={16} />, color: "bg-blue-50 text-blue-600" },
        { label: "إجمالي الكميات", value: totals.qty.toLocaleString(), icon: <Package size={16} />, color: "bg-orange-50 text-orange-600" },
        { label: "عدد الموردين", value: filteredData.length, icon: <Truck size={16} />, color: "bg-purple-50 text-purple-600" }
      ]}
      onExportExcel={() => ExportService.exportToCSV(filteredData, "SupplierProfitReport")}
      onExportPDF={() => ExportService.exportToPDFFile(
        "تقرير أرباح الموردين",
        ["المورد", "الكميات", "المشتريات", "الأرباح", "المساهمة"],
        filteredData.map(d => [d.name, d.totalQty, d.totalPurchases, d.netProfit, d.contribution.toFixed(2) + "%"]),
        "SupplierProfitReport"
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
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right font-black whitespace-nowrap">اسم المورد</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">إجمالي الكميات</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">إجمالي المشتريات</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">صافي الربح</th>
              <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">المساهمة (%)</th>
            </tr>
          </thead>
          {filteredData.length > 0 && (
            <tbody className="divide-y divide-slate-50">
            {filteredData.map((s, idx) => (
              <tr key={idx} className="hover:bg-slate-50/50 transition-colors">
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 font-bold text-slate-700 min-w-[160px]">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 bg-slate-50 rounded-lg flex items-center justify-center text-[#1E4D4D]">
                      <Truck size={14} />
                    </div>
                    <span>{s.name}</span>
                  </div>
                </td>
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black text-slate-700 whitespace-nowrap">
                  {s.totalQty.toLocaleString()} وحدة
                </td>
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-bold text-slate-400 text-xs whitespace-nowrap">
                  {s.totalPurchases.toLocaleString()} {currency}
                </td>
                <td className={`px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap ${s.netProfit >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                  {s.netProfit.toLocaleString()} {currency}
                </td>
                <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center whitespace-nowrap">
                  <div className="flex items-center justify-center gap-2">
                    <div className="w-16 h-1.5 bg-slate-100 rounded-full overflow-hidden hidden sm:block">
                      <div 
                        className="h-full bg-[#1E4D4D] rounded-full" 
                        style={{ width: `${Math.max(0, Math.min(s.contribution, 100))}%` }} 
                      />
                    </div>
                    <span className="text-xs font-black text-slate-700 w-10">{s.contribution.toFixed(1)}%</span>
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

export default SupplierProfitReport;
