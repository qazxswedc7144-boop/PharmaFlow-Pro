import React, { useState, useMemo, useEffect } from 'react';
import { db } from '@/core/db';
import { useInventory, useUI } from '@/contexts/AppContext';
import { Badge } from '@/components/shared/SharedUI';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { AlertCircle, Calendar, CheckCircle2, Clock } from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { getReportBranchScope } from '../utils/reportBranchScope';
import {
  buildExpiryReportRows,
  formatExpiryDisplayDate,
  matchesExpiryDateRange,
  readReportCollection,
  type ExpiryReportRow
} from '../utils/reportCalculations';

const ExpiryItemsReport: React.FC<{ onNavigate?: (view: any) => void }> = ({ onNavigate }) => {
  const { addToast } = useUI();
  const { products } = useInventory();
  const branchScope = getReportBranchScope();
  const [searchTerm, setSearchTerm] = useState('');
  const [dateFilter, setDateFilter] = useState({ from: '', to: '', productId: '' });
  const [batches, setBatches] = useState<any[]>([]);
  const [branchInventory, setBranchInventory] = useState<any[]>([]);
  const [sourceStatus, setSourceStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [sourceError, setSourceError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loadSources = async () => {
      if (!branchScope.tenantId) {
        setSourceStatus('error');
        setSourceError('تعذر تحديد المؤسسة الحالية؛ تم إيقاف تحميل بيانات الصلاحية.');
        return;
      }
      setSourceStatus('loading');
      const [batchRead, branchStockRead] = await Promise.all([
        readReportCollection(() => db.medicineBatches.toArray()),
        readReportCollection(() => db.branchInventory.toArray())
      ]);
      if (!active) return;
      if (batchRead.status === 'error' || branchStockRead.status === 'error') {
        setSourceStatus('error');
        setSourceError('تعذر تحميل بيانات التشغيلات أو رصيد الفرع. لم يتم استخدام بيانات fallback غير مؤكدة.');
        return;
      }
      setBatches(batchRead.data);
      setBranchInventory(branchStockRead.data);
      setSourceStatus('ready');
      setSourceError(null);
    };
    void loadSources();
    return () => { active = false; };
  }, [branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const rawData = useMemo<ExpiryReportRow[]>(() => {
    if (sourceStatus !== 'ready') return [];
    return buildExpiryReportRows(products, batches, branchInventory, branchScope);
  }, [products, batches, branchInventory, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch, sourceStatus]);

  const filteredData = useMemo(() => {
    return rawData.filter(item => {
      const matchesSearch = item.name.toLowerCase().includes(searchTerm.toLowerCase());
      const matchesDate = matchesExpiryDateRange(item.expiryDate, dateFilter.from, dateFilter.to);
      const matchesProduct = !dateFilter.productId || item.productId === dateFilter.productId;
      return matchesSearch && matchesDate && matchesProduct;
    });
  }, [rawData, searchTerm, dateFilter]);

  const stats = useMemo(() => {
    return filteredData.reduce((acc, curr) => {
      if (curr.status === 'expired') acc.expired++;
      else if (curr.status === 'expiring_soon') acc.expiringSoon++;
      else acc.valid++;
      return acc;
    }, { expired: 0, expiringSoon: 0, valid: 0 });
  }, [filteredData]);

  const shareReportPDF = useReportPdfShare({
    title: "تقرير صلاحية الأصناف",
    columns: ["الصنف", "رقم التشغيلة", "الكمية المتبقية", "تاريخ الانتهاء", "الحالة"],
    rows: filteredData.map(d => [d.name, d.batchNumber || '', d.qty, formatExpiryDisplayDate(d.expiryDate), d.status === 'expired' ? 'منتهي' : d.status === 'expiring_soon' ? 'قريب' : 'ساري']),
    filename: "ExpiryReport",
    meta: {},
    scopeKey: JSON.stringify({ tenantId: branchScope.tenantId, branchId: branchScope.branchId }),
    enabled: sourceStatus === 'ready',
    addToast
  });

  return (
    <ReportPageLayout
      title="تقرير صلاحية الأصناف"
      onBack={() => onNavigate?.('reports')}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onFilterChange={(from, to, productId) => setDateFilter({ from, to, productId: productId || '' })}
      filterOptions={products.map(p => ({ label: p.Name || p.name || '', value: p.id || '' }))}
      filterLabel="تصفية حسب الصنف"
      summaryCards={[
        { label: "أصناف منتهية", value: stats.expired, icon: <AlertCircle size={16} />, color: "bg-red-50 text-red-600" },
        { label: "قريب الانتهاء", value: stats.expiringSoon, icon: <Clock size={16} />, color: "bg-orange-50 text-orange-600" },
        { label: "أصناف صالحة", value: stats.valid, icon: <CheckCircle2 size={16} />, color: "bg-emerald-50 text-emerald-600" },
        { label: "إجمالي صفوف الصلاحية", value: filteredData.length, icon: <Calendar size={16} />, color: "bg-blue-50 text-blue-600" }
      ]}
      onExportExcel={() => ExportService.exportToCSV(filteredData, "ExpiryReport")}
      onExportPDF={() => ExportService.exportToPDFFile(
        "تقرير صلاحية الأصناف",
        ["الصنف", "رقم التشغيلة", "الكمية المتبقية", "تاريخ الانتهاء", "الحالة"],
        filteredData.map(d => [d.name, d.batchNumber || '', d.qty, formatExpiryDisplayDate(d.expiryDate), d.status === 'expired' ? 'منتهي' : d.status === 'expiring_soon' ? 'قريب' : 'ساري']),
        "ExpiryReport"
      )}
      onSharePDF={shareReportPDF}
      onPrint={() => window.print()}
    >
      {sourceStatus === 'loading' && <div className="p-8 text-center text-slate-500">جارٍ تحميل بيانات التشغيلات ورصيد الفرع...</div>}
      {sourceStatus === 'error' && <div role="alert" className="mx-4 my-3 rounded-xl border border-red-200 bg-red-50 p-3 text-sm font-bold text-red-700">{sourceError || 'تعذر تحميل بيانات الصلاحية.'}</div>}
      {sourceStatus === 'ready' && (
        <div className="flex-1 flex flex-col min-w-0">
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-right zebra-table text-[11px] sm:text-xs">
            <thead className="bg-[#F8FAFA] text-slate-400 font-black text-[10px] uppercase tracking-widest border-b border-slate-100">
              <tr>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right whitespace-nowrap">الصنف / التشغيلة</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right whitespace-nowrap">الكمية المتبقية</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right whitespace-nowrap">تاريخ الانتهاء</th>
                <th className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 text-right whitespace-nowrap">حالة الصنف</th>
              </tr>
            </thead>
            {filteredData.length > 0 && (
            <tbody className="divide-y divide-slate-50">
              {filteredData.map(item => (
                <tr key={item.id} className="hover:bg-slate-50/50 transition-colors">
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 font-bold text-slate-700 min-w-[160px]">
                    <span>{item.name}</span>
                    {item.batchNumber && <span className="mr-2 inline-flex rounded-md bg-slate-100 px-2 py-1 text-[10px] font-mono text-slate-600">{item.batchNumber}</span>}
                  </td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 font-black text-[#1E4D4D] whitespace-nowrap">{item.qty} {item.unit}</td>
                  <td className={`px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 font-black whitespace-nowrap ${item.status === 'expired' ? 'text-red-500' : item.status === 'expiring_soon' ? 'text-orange-500' : 'text-slate-500'}`}>{formatExpiryDisplayDate(item.expiryDate)}</td>
                  <td className="px-2 sm:px-4 md:px-6 py-2.5 sm:py-4 whitespace-nowrap">
                    <Badge variant={item.status === 'expired' ? 'danger' : item.status === 'expiring_soon' ? 'warning' : 'success'}>
                      {item.status === 'expired' ? 'منتهي' : item.status === 'expiring_soon' ? 'قريب الانتهاء' : 'ساري'}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          )}
          </table>
        </div>
        {filteredData.length === 0 && (
          <div className="flex-1 flex items-center justify-center px-4 py-12 text-center text-slate-300 font-black italic text-[11px] sm:text-xs">
            لا توجد نتائج تطابق البحث أو الفلترة
          </div>
        )}
      </div>
      )}
    </ReportPageLayout>
  );
};

export default ExpiryItemsReport;
