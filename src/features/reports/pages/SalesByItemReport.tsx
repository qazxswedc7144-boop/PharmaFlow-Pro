import React, { useState, useEffect, useMemo } from 'react';
import { db } from '@/core/db';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { useUI, useInventory } from '@/contexts/AppContext';
import { useReportContext } from '@/contexts/ReportContext';
import { Package, DollarSign, BarChart3 } from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { Sale, UnifiedInvoice } from '@/types';
import { getReportBranchScope, matchesReportBranch } from '../utils/reportBranchScope';
import { resolveInvoiceItemProductId } from '../utils/reportCalculations';
import { isInvoiceCancelled, isInvoiceDraft } from '../utils/invoiceStatus';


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

const SalesByItemReport: React.FC<{ onNavigate?: (view: any) => void }> = ({ onNavigate }) => {
  const { fromDate, toDate } = useReportContext('sales');
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [productIdFilter, setProductIdFilter] = useState("");
  const { currency, addToast } = useUI();
  const { products } = useInventory();
  const productMap = useMemo(() => new Map(products.map(product => [String(product.id), product] as const)), [products]);
  const branchScope = getReportBranchScope();

  useEffect(() => {
    const fetchData = async () => {
      try {
        const sales = (await db.getSales()).map(mapInvoiceToSale).filter(sale => matchesReportBranch(sale.branchId, branchScope));
        
        const itemMap: Record<string, any> = {};
        let grandTotalSales = 0;

        sales.forEach(sale => {
          if (isInvoiceCancelled(sale) || isInvoiceDraft(sale)) return;
          
          const saleDate = sale.date || (sale as any).timestamp;
          const matchesFrom = !fromDate || saleDate >= fromDate;
          const matchesTo = !toDate || saleDate <= toDate;

          if (matchesFrom && matchesTo) {
            sale.items.forEach(item => {
              const productId = resolveInvoiceItemProductId(item);
              const itemId = productId || `name:${item.name || 'UNKNOWN'}`;
              
              // Filter by product if selected
              if (productIdFilter && productId !== productIdFilter) return;
              const prod = productId ? productMap.get(productId) : undefined;

              if (!itemMap[itemId]) {
                itemMap[itemId] = {
                  id: itemId,
                  name: item.name || prod?.Name || 'صنف غير معروف',
                  qty: 0,
                  total: 0,
                  unit: item.unit || prod?.DefaultUnit || 'قطعة'
                };
              }
              itemMap[itemId].qty += (item.qty || 0);
              itemMap[itemId].total += (item.sum || (item.qty * item.price) || 0);
              grandTotalSales += (item.sum || (item.qty * item.price) || 0);
            });
          }
        });

        const processed = Object.values(itemMap).map((item: any) => ({
          ...item,
          avgPrice: item.qty > 0 ? item.total / item.qty : 0,
          contribution: grandTotalSales > 0 ? (item.total / grandTotalSales) * 100 : 0
        })).sort((a: any, b: any) => b.total - a.total);

        setData(processed);
      } catch (error) {
        console.error("Failed to fetch sales report data:", error);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [fromDate, toDate, productIdFilter, products, productMap, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const filteredData = useMemo(() => {
    return data.filter(item => 
      item.name.toLowerCase().includes(searchTerm.toLowerCase())
    );
  }, [data, searchTerm]);

  const totals = useMemo(() => {
     return filteredData.reduce((acc, curr) => ({
        sales: acc.sales + curr.total,
        qty: acc.qty + curr.qty
     }), { sales: 0, qty: 0 });
  }, [filteredData]);

  const shareReportPDF = useReportPdfShare({
    title: "تقرير المبيعات حسب الصنف",
    columns: ["اسم الصنف", "الكمية المباعة", "إجمالي المبيعات", "متوسط السعر", "المساهمة"],
    rows: filteredData.map(d => [d.name, d.qty, d.total, d.avgPrice.toFixed(2), d.contribution.toFixed(2) + "%"]),
    filename: "SalesByItemReport",
    meta: { currency },
    scopeKey: JSON.stringify({ tenantId: branchScope.tenantId, branchId: branchScope.branchId }),
    enabled: !loading,
    addToast
  });

  if (loading) {
    return <div className="flex items-center justify-center h-64"><div className="w-8 h-8 border-4 border-[#1E4D4D] border-t-transparent rounded-full animate-spin"></div></div>;
  }

  return (
    <ReportPageLayout
      title="المبيعات حسب الصنف"
      onBack={() => onNavigate?.('reports')}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onFilterChange={(_, __, productId) => setProductIdFilter(productId || "")}
      filterOptions={products.map(p => ({ label: p.Name || p.name || "", value: p.id || "" }))}
      filterLabel="تصفية حسب الصنف"
      summaryCards={[
        { label: "إجمالي المبيعات", value: `${totals.sales.toLocaleString()} ${currency}`, icon: <DollarSign size={16} />, color: "bg-emerald-50 text-emerald-600" },
        { label: "إجمالي الوحدات", value: totals.qty.toLocaleString(), icon: <Package size={16} />, color: "bg-blue-50 text-blue-600" },
        { label: "عدد الأصناف المباعة", value: filteredData.length, icon: <BarChart3 size={16} />, color: "bg-purple-50 text-purple-600" }
      ]}
      onExportExcel={() => ExportService.exportToCSV(filteredData, "SalesByItemReport")}
      onExportPDF={() => ExportService.exportToPDFFile(
        "تقرير المبيعات حسب الصنف",
        ["اسم الصنف", "الكمية المباعة", "إجمالي المبيعات", "متوسط السعر", "المساهمة"],
        filteredData.map(d => [d.name, d.qty, d.total, d.avgPrice.toFixed(2), d.contribution.toFixed(2) + "%"]),
        "SalesByItemReport"
      )}
      onSharePDF={shareReportPDF}
      onPrint={() => window.print()}
    >
      <div className="flex flex-col w-full min-w-0">
        {/* Active Time Filter Indicator */}
        {(fromDate || toDate) && (
          <div className="mx-1.5 my-1 px-2.5 py-1 bg-teal-50/60 border border-teal-100/60 rounded-xl flex items-center justify-center max-w-full overflow-x-auto">
            <div className="flex items-center gap-1.5 whitespace-nowrap">
              <span className="w-1.5 h-1.5 rounded-full bg-teal-500 shrink-0 animate-pulse" />
              <span
                dir="ltr"
                className="font-mono text-[10px] sm:text-[11px] font-bold bg-white border border-teal-100/60 px-2 py-0.5 rounded-lg text-[#163a3a] whitespace-nowrap"
              >
                <bdi dir="auto">{fromDate || "البداية"}</bdi>
                {" → "}
                <bdi dir="auto">{toDate || "الآن"}</bdi>
              </span>
            </div>
          </div>
        )}

        <div className="flex-1 flex flex-col min-w-0">
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-right zebra-table text-[11px] sm:text-xs">
            <thead className="bg-[#F8FAFA] text-slate-400 font-black text-[10px] uppercase tracking-widest border-b border-slate-100">
              <tr>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right font-black whitespace-nowrap">الصنف</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">الكمية المباعة</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">إجمالي المبيعات</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">متوسط السعر</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black whitespace-nowrap">نسبة المساهمة</th>
              </tr>
            </thead>
            {filteredData.length > 0 && (
            <tbody className="divide-y divide-slate-50">
              {filteredData.map((item, idx) => (
                <tr key={idx} className="hover:bg-slate-50/50 transition-colors">
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 font-bold text-slate-700 min-w-[160px]">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 bg-slate-50 rounded-lg flex items-center justify-center text-[#1E4D4D]">
                        <Package size={14} />
                      </div>
                      <span>{item.name}</span>
                    </div>
                  </td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black text-[#1E4D4D] whitespace-nowrap">
                    {item.qty.toLocaleString()} {item.unit}
                  </td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-black text-emerald-600 whitespace-nowrap">
                    {item.total.toLocaleString()} {currency}
                  </td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-bold text-slate-500 text-xs whitespace-nowrap">
                    {item.avgPrice.toLocaleString(undefined, { maximumFractionDigits: 2 })} {currency}
                  </td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center whitespace-nowrap">
                    <div className="flex items-center justify-center gap-2">
                      <div className="w-16 h-1.5 bg-slate-100 rounded-full overflow-hidden hidden sm:block">
                        <div 
                          className="h-full bg-[#10B981] rounded-full" 
                          style={{ width: `${Math.min(item.contribution, 100)}%` }} 
                        />
                      </div>
                      <span className="text-xs font-black text-slate-700 w-10">{item.contribution.toFixed(1)}%</span>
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
      </div>
    </ReportPageLayout>
  );
};

export default SalesByItemReport;
