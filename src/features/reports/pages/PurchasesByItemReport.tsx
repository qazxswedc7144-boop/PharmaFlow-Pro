import React, { useState, useEffect, useMemo } from 'react';
import { db } from '@/core/db';
import { useUI, useInventory } from '@/contexts/AppContext';
import { useReportContext } from '@/contexts/ReportContext';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { ShoppingBag, DollarSign, Package, TrendingUp } from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { Purchase, UnifiedInvoice } from '@/types';
import { getReportBranchScope, matchesReportBranch } from '../utils/reportBranchScope';
import { isInvoiceCancelled, isInvoiceDraft } from '../utils/invoiceStatus';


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

const PurchasesByItemReport: React.FC<{ onNavigate?: (view: any) => void }> = ({ onNavigate }) => {
  const { fromDate, toDate } = useReportContext('purchases');
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [productIdFilter, setProductIdFilter] = useState("");
  const { currency, addToast } = useUI();
  const { products } = useInventory();
  const branchScope = getReportBranchScope();

  useEffect(() => {
    const fetchData = async () => {
      try {
        const purchases = (await db.getPurchases()).map(mapInvoiceToPurchase).filter(purchase => matchesReportBranch((purchase as any).branchId || (purchase as any).BranchID, branchScope));
        
        // Aggregate by item
        const itemMap: Record<string, any> = {};
        purchases.forEach(purchase => {
          if (isInvoiceCancelled(purchase) || isInvoiceDraft(purchase)) return;
          
          const matchesFrom = !fromDate || purchase.date >= fromDate;
          const matchesTo = !toDate || purchase.date <= toDate;

          if (matchesFrom && matchesTo) {
            purchase.items.forEach(item => {
              const pId = item.product_id || item.id;
              if (productIdFilter && pId !== productIdFilter) return;

              if (!itemMap[pId]) {
                itemMap[pId] = {
                  id: pId,
                  name: item.name,
                  qty: 0,
                  total: 0
                };
              }
              itemMap[pId].qty += (Number(item.qty) || 0);
              itemMap[pId].total += (Number(item.sum) || 0);
            });
          }
        });

        setData(Object.values(itemMap));
      } catch (error) {
        console.error("Failed to fetch purchases report data:", error);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [fromDate, toDate, productIdFilter, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const filteredData = useMemo(() => {
    return data.filter(d => d.name.toLowerCase().includes(searchTerm.toLowerCase()));
  }, [data, searchTerm]);

  const totals = useMemo(() => {
    return filteredData.reduce((acc, curr) => ({
      qty: acc.qty + curr.qty,
      total: acc.total + curr.total
    }), { qty: 0, total: 0 });
  }, [filteredData]);

  const shareReportPDF = useReportPdfShare({
    title: "تقرير المبيعات حسب الصنف",
    columns: ["اسم الصنف", "الكمية المشتراة", "إجمالي التكلفة"],
    rows: filteredData.map(d => [d.name, d.qty, d.total.toLocaleString()]),
    filename: "PurchasesByItemReport",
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
      title="المشتريات حسب الصنف"
      onBack={() => onNavigate?.('reports')}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onFilterChange={(_, __, productId) => setProductIdFilter(productId || "")}
      filterOptions={products.map(p => ({ label: p.Name || p.name || "", value: p.id || "" }))}
      filterLabel="تصفية حسب الصنف"
      summaryCards={[
        { label: "إجمالي المشتريات", value: `${totals.total.toLocaleString()} ${currency}`, icon: <DollarSign size={16} />, color: "bg-emerald-50 text-emerald-600" },
        { label: "إجمالي الوحدات", value: totals.qty.toLocaleString(), icon: <Package size={16} />, color: "bg-blue-50 text-blue-600" },
        { label: "عدد الأصناف", value: filteredData.length, icon: <ShoppingBag size={16} />, color: "bg-purple-50 text-purple-600" },
        { label: "متوسط قيمة الصنف", value: `${(filteredData.length > 0 ? totals.total / filteredData.length : 0).toLocaleString()} ${currency}`, icon: <TrendingUp size={16} />, color: "bg-orange-50 text-orange-600" }
      ]}
      onExportExcel={() => ExportService.exportToCSV(filteredData, "PurchasesByItemReport")}
      onExportPDF={() => ExportService.exportToPDFFile(
        "تقرير المبيعات حسب الصنف",
        ["اسم الصنف", "الكمية المشتراة", "إجمالي التكلفة"],
        filteredData.map(d => [d.name, d.qty, d.total.toLocaleString()]),
        "PurchasesByItemReport"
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

        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[480px] border-collapse text-right zebra-table text-[11px] sm:text-xs">
            <thead className="bg-[#F8FAFA] text-slate-400 font-bold text-[10px] uppercase tracking-widest border-b border-slate-100">
              <tr>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right font-bold whitespace-nowrap">اسم الصنف</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-bold whitespace-nowrap">الكمية المشتراة</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-bold whitespace-nowrap">إجمالي التكلفة</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50 text-slate-700">
              {filteredData.map((item, idx) => (
                <tr key={idx} className="hover:bg-slate-50/50 transition-colors">
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 font-bold min-w-[160px]">{item.name}</td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-bold text-[#1E4D4D] whitespace-nowrap">
                    {item.qty.toLocaleString()}
                  </td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-center font-bold text-emerald-600 whitespace-nowrap">
                    {item.total.toLocaleString()} {currency}
                  </td>
                </tr>
              ))}
              {filteredData.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-3 py-12 sm:py-16 text-center text-slate-300 font-black italic">
                    لا توجد حركات مشتريات مسجلة في هذه الفترة
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </ReportPageLayout>
  );
};

export default PurchasesByItemReport;
