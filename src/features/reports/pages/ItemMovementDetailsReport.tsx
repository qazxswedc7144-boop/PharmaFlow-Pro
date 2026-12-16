
import React, { useState, useEffect, useMemo } from 'react';
import { db } from '@/core/db';
import { useInventory, useUI } from '@/contexts/AppContext';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { Badge } from '@/components/shared/SharedUI';
import { ArrowLeftRight, ArrowUpRight, ArrowDownLeft, RotateCcw, BarChart3 } from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { Sale, Purchase, UnifiedInvoice } from '@/types';
import { FixedSizeList as List } from 'react-window';
import { getReportBranchScope, matchesReportBranch } from '../utils/reportBranchScope';
import { calculateRunningBalances, resolveInvoiceItemProductId } from '../utils/reportCalculations';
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

const ItemMovementDetailsReport: React.FC<{ onNavigate?: (view: any) => void }> = ({ onNavigate }) => {
  const { addToast } = useUI();
  const [movements, setMovements] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [dateFilter, setDateFilter] = useState({ from: "", to: "", productId: "" });
  const { products } = useInventory();
  const productMap = useMemo(() => new Map(products.map(product => [String(product.id), product] as const)), [products]);
  const branchScope = getReportBranchScope();

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [rawSales, rawPurchases] = await Promise.all([
          db.getSales(),
          db.getPurchases()
        ]);
        const sales = rawSales.map(mapInvoiceToSale).filter(sale => matchesReportBranch(sale.branchId, branchScope));
        const purchases = rawPurchases.map(mapInvoiceToPurchase).filter(purchase => matchesReportBranch((purchase as any).branchId || (purchase as any).BranchID, branchScope));

        const allMovements: any[] = [];

        // Map Sales
        sales.filter(isInvoicePosted).forEach(sale => {
          sale.items.forEach(item => {
            const pId = resolveInvoiceItemProductId(item);
            const prod = pId ? productMap.get(pId) : undefined;
            allMovements.push({
              productId: pId,
              date: sale.date || (sale as any).timestamp,
              type: (sale as any).isReturn ? 'مرتجع مبيعات' : 'بيع',
              typeName: (sale as any).isReturn ? 'RETURN_SALE' : 'SALE',
              itemName: item.name || prod?.Name || 'صنف غير معروف',
              qty: (sale as any).isReturn ? (item.qty || 0) : -(item.qty || 0),
              ref: sale.SaleID,
              unit: item.unit || prod?.DefaultUnit || 'قطعة'
            });
          });
        });

        // Map Purchases
        purchases.filter(isInvoicePosted).forEach(purchase => {
          purchase.items.forEach(item => {
            const pId = resolveInvoiceItemProductId(item);
            const prod = pId ? productMap.get(pId) : undefined;
            const isReturn = (purchase as any).isReturn || (purchase as any).invoiceType === 'مرتجع';
            allMovements.push({
              productId: pId,
              date: purchase.date || (purchase as any).timestamp,
              type: isReturn ? 'مرتجع مشتريات' : 'شراء',
              typeName: isReturn ? 'RETURN_PURCHASE' : 'PURCHASE',
              itemName: item.name || prod?.Name || 'صنف غير معروف',
              qty: isReturn ? -(item.qty || 0) : (item.qty || 0),
              ref: purchase.invoiceId,
              unit: item.unit || prod?.DefaultUnit || 'قطعة'
            });
          });
        });

        // Sort by date to calculate running balance
        allMovements.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

        // Calculate running balance per item
        const finalMovements = calculateRunningBalances(allMovements);

        setMovements(finalMovements.reverse());
      } catch (error) {
        console.error("Failed to fetch item movements:", error);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [products, productMap, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const filteredData = useMemo(() => {
    return movements.filter(m => {
      const matchesSearch = m.itemName.toLowerCase().includes(searchTerm.toLowerCase()) || 
                            m.ref.toLowerCase().includes(searchTerm.toLowerCase());
      const matchesFrom = !dateFilter.from || m.date >= dateFilter.from;
      const matchesTo = !dateFilter.to || m.date <= dateFilter.to;
      const matchesProduct = !dateFilter.productId || m.productId === dateFilter.productId;
      return matchesSearch && matchesFrom && matchesTo && matchesProduct;
    });
  }, [movements, searchTerm, dateFilter]);

  const getTypeIcon = (type: string) => {
    switch(type) {
      case 'SALE': return <ArrowUpRight size={14} className="text-red-500" />;
      case 'PURCHASE': return <ArrowDownLeft size={14} className="text-emerald-500" />;
      case 'RETURN_SALE': return <RotateCcw size={14} className="text-blue-500" />;
      case 'RETURN_PURCHASE': return <RotateCcw size={14} className="text-orange-500" />;
      default: return <ArrowLeftRight size={14} />;
    }
  };

  const getTypeBadge = (m: any) => {
    const variant = m.typeName === 'PURCHASE' ? 'success' : 
                    m.typeName === 'SALE' ? 'danger' : 
                    m.typeName === 'RETURN_SALE' ? 'info' : 'warning';
    return <Badge variant={variant as any}>{m.type}</Badge>;
  };

  const totals = useMemo(() => {
    return filteredData.reduce((acc, curr) => {
      if (curr.qty > 0) acc.in += curr.qty;
      else acc.out += Math.abs(curr.qty);
      return acc;
    }, { in: 0, out: 0 });
  }, [filteredData]);

  const shareReportPDF = useReportPdfShare({
    title: "حركة الأصناف التفصيلية",
    columns: ["التاريخ", "الحركة", "الصنف", "الكمية", "الرصيد", "المرجع"],
    rows: filteredData.map(d => [d.date, d.type, d.itemName, d.qty, d.balance, d.ref]),
    filename: "ItemMovements",
    meta: {},
    scopeKey: JSON.stringify({ tenantId: branchScope.tenantId, branchId: branchScope.branchId }),
    enabled: !loading,
    addToast
  });

  if (loading) {
    return <div className="flex items-center justify-center h-64"><div className="w-8 h-8 border-4 border-[#1E4D4D] border-t-transparent rounded-full animate-spin"></div></div>;
  }

  return (
    <ReportPageLayout
      title="حركة الأصناف التفصيلية"
      onBack={() => onNavigate?.('reports')}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onFilterChange={(from, to, productId) => setDateFilter({ from, to, productId: productId || "" })}
      filterOptions={products.map(p => ({ label: p.Name || p.name || "", value: p.id || "" }))}
      filterLabel="تصفية حسب الصنف"
      summaryCards={[
        { label: "إجمالي الداخل", value: totals.in, icon: <ArrowDownLeft size={16} />, color: "bg-emerald-50 text-emerald-600" },
        { label: "إجمالي الخارج", value: totals.out, icon: <ArrowUpRight size={16} />, color: "bg-red-50 text-red-600" },
        { label: "صافي الحركة", value: totals.in - totals.out, icon: <ArrowLeftRight size={16} />, color: "bg-blue-50 text-blue-600" },
        { label: "عدد الحركات", value: filteredData.length, icon: <BarChart3 size={16} />, color: "bg-purple-50 text-purple-600" }
      ]}
      onExportExcel={() => ExportService.exportToCSV(filteredData, "ItemMovements")}
      onExportPDF={() => ExportService.exportToPDFFile(
        "حركة الأصناف التفصيلية",
        ["التاريخ", "الحركة", "الصنف", "الكمية", "الرصيد", "المرجع"],
        filteredData.map(d => [d.date, d.type, d.itemName, d.qty, d.balance, d.ref]),
        "ItemMovements"
      )}
      onSharePDF={shareReportPDF}
      onPrint={() => window.print()}
    >
      <div className="flex-1 flex flex-col min-w-0 bg-white overflow-hidden">
              <table className="hidden print:table w-full border-collapse text-[9px]" dir="rtl">
        <thead><tr>
          {["التاريخ", "الحركة", "الصنف", "الكمية", "الرصيد", "المرجع"].map(header => <th key={header} className="border border-slate-400 bg-slate-100 p-1 text-right">{header}</th>)}
        </tr></thead>
        <tbody>{filteredData.map((m, index) => (
          <tr key={m.id || `${m.ref}-${index}`} className="break-inside-avoid">
            <td className="border border-slate-300 p-1">{new Date(m.date).toLocaleDateString("ar-EG")}</td>
            <td className="border border-slate-300 p-1">{m.type}</td>
            <td className="border border-slate-300 p-1">{m.itemName}</td>
            <td className="border border-slate-300 p-1">{m.qty} {m.unit}</td>
            <td className="border border-slate-300 p-1">{m.balance} {m.unit}</td>
            <td className="border border-slate-300 p-1">{m.ref}</td>
          </tr>
        ))}</tbody>
      </table>
        <div className="w-full overflow-x-auto print:hidden">
          <div className="min-w-[680px]">
        <div className="bg-[#F8FAFA] text-slate-400 font-black text-[10px] uppercase tracking-widest border-b border-slate-100 flex px-2 sm:px-4 md:px-6 py-3 sm:py-4 text-[11px] sm:text-xs print:hidden whitespace-nowrap">
          <div className="w-2/12 min-w-0 text-right whitespace-nowrap">التاريخ</div>
          <div className="w-2/12 min-w-0 text-right whitespace-nowrap">نوع الحركة</div>
          <div className="w-3/12 min-w-0 text-right whitespace-nowrap">الصنف</div>
          <div className="w-2/12 min-w-0 text-center whitespace-nowrap">الكمية</div>
          <div className="w-2/12 min-w-0 text-center whitespace-nowrap">الرصيد بعد الحركة</div>
          <div className="w-1/12 min-w-0 text-right whitespace-nowrap">المرجع</div>
        </div>


                {filteredData.length === 0 ? (
          <div className="flex-1 flex items-center justify-center px-4 py-12 text-[11px] sm:text-xs text-center text-slate-300 font-black italic">
            لا توجد نتائج تطابق البحث أو الفلترة المختارة
          </div>
        ) : (
          <List direction="rtl"
            height={Math.min(500, Math.max(200, filteredData.length * 60))}
            itemCount={filteredData.length}
            itemSize={60}
            width="100%"
            className="custom-scrollbar divide-y divide-slate-50 print:hidden"
          >
            {({ index, style }) => {
              const m = filteredData[index];
              if (!m) return null;

              return (
                <div
                  style={style}
                  key={index}
                  className="flex items-center text-right text-[11px] sm:text-xs px-2 sm:px-4 md:px-6 py-3 hover:bg-slate-50/80 transition-colors border-b border-slate-50"
                >
                  <div className="w-2/12 min-w-0 font-bold text-slate-500 whitespace-nowrap">
                    {new Date(m.date).toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' })}
                  </div>
                  <div className="w-2/12 min-w-0">
                    <div className="flex items-center gap-2">
                      {getTypeIcon(m.typeName)}
                      {getTypeBadge(m)}
                    </div>
                  </div>
                  <div className="w-3/12 min-w-0 font-bold text-slate-700 truncate">
                    {m.itemName}
                  </div>
                  <div className={`w-2/12 min-w-0 text-center font-black whitespace-nowrap ${m.qty > 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                    {m.qty > 0 ? `+${m.qty}` : m.qty} {m.unit}
                  </div>
                  <div className="w-2/12 min-w-0 text-center font-black text-[#1E4D4D] whitespace-nowrap">
                    {m.balance} {m.unit}
                  </div>
                  <div className="w-1/12 min-w-0 text-slate-400 font-mono text-[10px] truncate">
                    {m.ref}
                  </div>
                </div>
              );
            }}
          </List>
        )}
          </div>
        </div>
      </div>
    </ReportPageLayout>
  );
};

export default ItemMovementDetailsReport;
