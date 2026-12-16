import { formatDateEN, formatDateTimeEN } from '@/utils/dateFormat';

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useUI } from '@/contexts/AppContext';
import { accountingService, PartnerAging } from '@features/accounting/services/accountingService';
import { Card } from '@/components/shared/SharedUI';
import { useSafeNavigation } from '@/utils/navigation';
import { 
  ArrowRight, Search, Share2, MoreVertical, FileSpreadsheet, FileDown,
  BarChart3, Clock,
  Printer, AlertCircle, CheckCircle2,
  TrendingDown, TrendingUp
} from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { motion, AnimatePresence } from 'motion/react';
import { getReportBranchScope } from '../utils/reportBranchScope';

const AgingReportModule: React.FC<{ onNavigate?: (v: any) => void }> = ({ onNavigate }) => {
  const { currency, version, addToast } = useUI();
  const { goDashboard } = useSafeNavigation();
  const [activeTab, setActiveTab] = useState<'CUSTOMER' | 'SUPPLIER'>('CUSTOMER');
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<PartnerAging[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const branchScope = getReportBranchScope();

  useEffect(() => {
    const handleOutsideMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setIsMenuOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutsideMouseDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideMouseDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, []);

  const handleBack = useCallback(() => {
    if (onNavigate) {
      onNavigate('reports');
    } else {
      goDashboard();
    }
  }, [onNavigate, goDashboard]);

  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      e.preventDefault();
      handleBack();
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [handleBack]);

  useEffect(() => {
    const loadAging = async () => {
      setLoading(true);
      try {
        const report = await accountingService.getAgingReport(activeTab, branchScope.branchId);
        setData(report);
      } finally {
        setLoading(false);
      }
    };
    loadAging();
  }, [activeTab, version, branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const filteredData = useMemo(() => {
    if (!searchTerm.trim()) return data;
    const term = searchTerm.toLowerCase();
    return data.filter(d => d.partnerName.toLowerCase().includes(term) || d.partnerId.toLowerCase().includes(term));
  }, [data, searchTerm]);

  const totals = useMemo(() => {
    const t = { current: 0, o30: 0, o60: 0, o90: 0, grand: 0 };
    data.forEach(d => {
      t.current += d.buckets.current;
      t.o30 += d.buckets.overdue30;
      t.o60 += d.buckets.overdue60;
      t.o90 += d.buckets.overdue90;
      t.grand += d.buckets.total;
    });
    return t;
  }, [data]);

  const exportHeaders = [
    'الاسم',
    '0-30 يوم',
    '31-60 يوم',
    '61-90 يوم',
    '+90 يوم',
    'الإجمالي',
    'تاريخ أقدم فاتورة'
  ];

  const getExportRows = () => filteredData.map(d => ({
    'الاسم': d.partnerName,
    '0-30 يوم': d.buckets.current,
    '31-60 يوم': d.buckets.overdue30,
    '61-90 يوم': d.buckets.overdue60,
    '+90 يوم': d.buckets.overdue90,
    'الإجمالي': d.buckets.total,
    'تاريخ أقدم فاتورة': d.oldestInvoiceDate ? formatDateEN(d.oldestInvoiceDate) : '-'
  }));

  const getReportFileName = () => `تقرير_تعمير_${activeTab === 'CUSTOMER' ? 'العملاء' : 'الموردين'}`;

  const handleExport = () => {
    void ExportService.exportToCSV(getExportRows(), getReportFileName(), exportHeaders);
  };

  const handlePrint = () => {
    const rows = getExportRows().map(row => exportHeaders.map(header => row[header]));
    void ExportService.exportToPDFFile(
      `تقرير تعمير الذمم - ${activeTab === 'CUSTOMER' ? 'العملاء' : 'الموردين'}`,
      exportHeaders,
      rows,
      getReportFileName()
    );
  };

  const shareReportPDF = useReportPdfShare({
    title: `تقرير تعمير الذمم - ${activeTab === 'CUSTOMER' ? 'العملاء' : 'الموردين'}`,
    columns: exportHeaders,
    rows: getExportRows().map(row => exportHeaders.map(header => row[header])),
    filename: getReportFileName(),
    meta: { currency },
    scopeKey: JSON.stringify({ tenantId: branchScope.tenantId, branchId: branchScope.branchId, activeTab, searchTerm, version }),
    enabled: !loading,
    addToast
  });

  const getRiskStatus = (buckets: any) => {
    if (buckets.overdue90 > 0) return { label: 'حرج جداً', color: 'text-red-600', bg: 'bg-red-50', dot: 'bg-red-600' };
    if (buckets.overdue60 > 0 || buckets.overdue30 > 0) return { label: 'تحذير', color: 'text-amber-600', bg: 'bg-amber-50', dot: 'bg-amber-600' };
    return { label: 'آمن', color: 'text-emerald-600', bg: 'bg-emerald-50', dot: 'bg-emerald-600' };
  };

  const criticalPercentage = totals.grand > 0 ? ((totals.o90 + totals.o60) / totals.grand) * 100 : 0;
  const healthyPercentage = totals.grand > 0 ? (totals.current / totals.grand) * 100 : 0;
  const warningPercentage = 100 - criticalPercentage - healthyPercentage;

  return (
    <div className="flex flex-col min-h-full bg-[#F8FAFA] font-sans" dir="rtl">
      <header className="sticky top-0 z-[100] bg-white/90 backdrop-blur-xl border-b border-slate-100 px-2 sm:px-4 h-16 sm:h-20 flex items-center justify-between shadow-sm print:hidden">
        <div className="flex items-center gap-2 sm:gap-4 min-w-0">
          <button type="button" aria-label="رجوع" title="العودة لمركز التقارير" onClick={handleBack} className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-xl shrink-0 transition-colors active:scale-95"><ArrowRight className="w-4 h-4" /></button>
          <h1 className="text-sm sm:text-lg font-black text-[#1E4D4D] truncate">تقرير تعمير الذمم (Aging)</h1>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <motion.button type="button" whileTap={{ scale: 0.95 }} onClick={handlePrint} className="flex items-center gap-2 px-3 py-2 bg-[#1E4D4D] text-white rounded-xl text-xs font-bold shadow-sm hover:bg-[#153737] transition-all cursor-pointer" title="طباعة التقرير" aria-label="طباعة التقرير" id="print-report-header-btn"><Printer size={16} /><span className="hidden sm:inline">طباعة التقرير</span></motion.button>
          <div className="relative z-[150]" ref={menuRef}>
            <motion.button type="button" whileTap={{ scale: 0.95 }} onClick={() => setIsMenuOpen(open => !open)} className="w-10 h-10 bg-white shadow-sm border border-slate-100 flex items-center justify-center rounded-xl text-slate-500 hover:text-[#1E4D4D] transition-all" aria-label="المزيد من الخيارات" aria-expanded={isMenuOpen}><MoreVertical size={20} /></motion.button>
            <AnimatePresence>
              {isMenuOpen && <motion.div initial={{ opacity: 0, scale: 0.9, y: -10 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.9, y: -10 }} className="absolute left-0 mt-2 w-56 bg-white rounded-3xl shadow-2xl border border-slate-100 p-2 z-[200]">
                <button type="button" onClick={() => { handleExport(); setIsMenuOpen(false); }} className="w-full flex items-center gap-3 px-4 py-3 rounded-2xl text-xs font-black text-slate-600 hover:bg-slate-50 hover:text-emerald-600 transition-all"><FileSpreadsheet size={16} /><span>تصدير Excel (CSV)</span></button>
                <button type="button" onClick={() => { handlePrint(); setIsMenuOpen(false); }} className="w-full flex items-center gap-3 px-4 py-3 rounded-2xl text-xs font-black text-slate-600 hover:bg-slate-50 hover:text-red-600 transition-all"><FileDown size={16} /><span>تصدير PDF</span></button>
                <button type="button" onClick={() => { void shareReportPDF(); setIsMenuOpen(false); }} className="w-full flex items-center gap-3 px-4 py-3 rounded-2xl text-xs font-black text-slate-600 hover:bg-slate-50 hover:text-[#1E4D4D] transition-all"><Share2 size={16} /><span>مشاركة كملف PDF</span></button>
              </motion.div>}
            </AnimatePresence>
          </div>
        </div>
      </header>

      <div className="flex-1 px-1 sm:px-4 py-3 sm:py-5 space-y-4 sm:space-y-6 w-full">
        {/* Tabs */}
        <div className="flex bg-white p-1 rounded-xl w-fit border border-slate-100 shadow-sm mx-auto">
           <button 
             onClick={() => setActiveTab('CUSTOMER')} 
             className={`px-6 py-2 rounded-lg text-[10px] font-black transition-all ${activeTab === 'CUSTOMER' ? 'bg-[#1E4D4D] text-white shadow-md' : 'text-slate-400 hover:text-[#1E4D4D]'}`}
           >
             ذمم العملاء (عليه)
           </button>
           <button 
             onClick={() => setActiveTab('SUPPLIER')} 
             className={`px-6 py-2 rounded-lg text-[10px] font-black transition-all ${activeTab === 'SUPPLIER' ? 'bg-[#1E4D4D] text-white shadow-md' : 'text-slate-400 hover:text-[#1E4D4D]'}`}
           >
             ذمم الموردين (له)
           </button>
        </div>

         {/* Search Bar */}
         <div className="relative group w-full">
           <input type="text" placeholder="بحث باسم الشريك..." className="w-full h-12 bg-white border border-slate-100 rounded-full pr-12 pl-6 text-[11px] font-bold text-[#1E4D4D] shadow-sm outline-none focus:ring-2 focus:ring-[#1E4D4D]/10 transition-all" value={searchTerm} onChange={e => setSearchTerm(e.target.value)} />
           <Search size={16} className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-300 group-focus-within:text-[#1E4D4D] transition-colors" />
         </div>

        {/* Summary Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-4">
           <motion.div 
             initial={{ opacity: 0, y: 20 }}
             animate={{ opacity: 1, y: 0 }}
             className="min-w-0 h-full flex flex-col justify-between p-3 sm:p-5 bg-gradient-to-br from-emerald-50 to-white rounded-2xl border border-emerald-100 shadow-sm relative overflow-hidden group"
           >
              <div className="absolute top-0 left-0 w-1 h-full bg-emerald-500"></div>
              <p className="text-[10px] font-black text-emerald-600 uppercase tracking-widest mb-2 flex items-center gap-1.5">
                <CheckCircle2 size={12} /> 0-30 يوم (حالي)
              </p>
              <h3 className="text-base sm:text-2xl font-black text-[#1E4D4D] break-words flex flex-wrap items-baseline gap-1">{totals.current.toLocaleString()} <span className="text-xs opacity-40 font-normal">{currency}</span></h3>
              <div className="mt-2 flex items-center gap-1 text-[9px] font-bold text-emerald-500">
                <TrendingDown size={10} /> مديونية حديثة
              </div>
           </motion.div>

           <motion.div 
             initial={{ opacity: 0, y: 20 }}
             animate={{ opacity: 1, y: 0 }}
             transition={{ delay: 0.1 }}
             className="min-w-0 h-full flex flex-col justify-between p-3 sm:p-5 bg-gradient-to-br from-amber-50 to-white rounded-2xl border border-amber-100 shadow-sm relative overflow-hidden group"
           >
              <div className="absolute top-0 left-0 w-1 h-full bg-amber-500"></div>
              <p className="text-[10px] font-black text-amber-600 uppercase tracking-widest mb-2 flex items-center gap-1.5">
                <Clock size={12} /> 31-90 يوم (تحذير)
              </p>
              <h3 className="text-base sm:text-2xl font-black text-[#1E4D4D] break-words flex flex-wrap items-baseline gap-1">{(totals.o30 + totals.o60).toLocaleString()} <span className="text-xs opacity-40 font-normal">{currency}</span></h3>
              <div className="mt-2 flex items-center gap-1 text-[9px] font-bold text-amber-500">
                <AlertCircle size={10} /> تتطلب متابعة
              </div>
           </motion.div>

           <motion.div 
             initial={{ opacity: 0, y: 20 }}
             animate={{ opacity: 1, y: 0 }}
             transition={{ delay: 0.2 }}
             className="min-w-0 h-full flex flex-col justify-between p-3 sm:p-5 bg-gradient-to-br from-red-50 to-white rounded-2xl border border-red-100 shadow-sm relative overflow-hidden group"
           >
              <div className="absolute top-0 left-0 w-1 h-full bg-red-600"></div>
              <p className="text-[10px] font-black text-red-600 uppercase tracking-widest mb-2 flex items-center gap-1.5">
                <AlertCircle size={12} /> +90 يوم (خطر)
              </p>
              <h3 className="text-base sm:text-2xl font-black text-[#1E4D4D] break-words flex flex-wrap items-baseline gap-1">{totals.o90.toLocaleString()} <span className="text-xs opacity-40 font-normal">{currency}</span></h3>
              <div className="mt-2 flex items-center gap-1 text-[9px] font-bold text-red-500">
                <TrendingUp size={10} /> مديونية حرجة
              </div>
           </motion.div>

           <motion.div 
             initial={{ opacity: 0, y: 20 }}
             animate={{ opacity: 1, y: 0 }}
             transition={{ delay: 0.3 }}
             className="min-w-0 h-full flex flex-col justify-between p-3 sm:p-5 bg-[#1E4D4D] rounded-2xl shadow-xl relative overflow-hidden group"
           >
              <div className="absolute top-0 right-0 p-4 opacity-10 group-hover:scale-110 transition-transform">
                <BarChart3 size={64} />
              </div>
              <p className="text-[10px] font-black text-white/60 uppercase tracking-widest mb-2">إجمالي الذمم المستحقة</p>
              <h3 className="text-base sm:text-2xl font-black text-white break-words flex flex-wrap items-baseline gap-1">{totals.grand.toLocaleString()} <span className="text-xs opacity-40 font-normal">{currency}</span></h3>
              <div className="mt-2 flex items-center gap-1 text-[9px] font-bold text-white/40">
                إجمالي المبالغ غير المحصلة
              </div>
           </motion.div>
        </div>
{/* Data Table */}
        <Card noPadding className="shadow-xl overflow-hidden !rounded-2xl border-slate-100">
          {loading ? (
            <div className="py-32 flex flex-col items-center justify-center space-y-4">
               <div className="w-10 h-10 border-4 border-[#1E4D4D] border-t-transparent rounded-full animate-spin"></div>
               <p className="text-xs font-black text-slate-400">جاري تحليل السجلات المالية...</p>
            </div>
          ) : filteredData.length === 0 ? (
            <div className="py-32 text-center text-slate-300 italic font-black text-sm">لا توجد ذمم مستحقة حالياً</div>
          ) : (
            <div className="w-full overflow-x-auto custom-scrollbar">
               <table className="w-full min-w-[640px] border-collapse text-right text-[11px]">
                  <thead className="bg-slate-50/50 text-slate-400 font-black border-b border-slate-100 uppercase">
                     <tr>
                        <th className="px-6 py-4 whitespace-nowrap">الشريك</th>
                        <th className="px-6 py-4 text-center whitespace-nowrap">أقدم فاتورة</th>
                        <th className="px-6 py-4 text-center whitespace-nowrap">إجمالي الدين</th>
                        <th className="px-6 py-4 text-center whitespace-nowrap">الحالة</th>
                        <th className="px-6 py-4 text-left whitespace-nowrap">التفاصيل</th>
                     </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                     {filteredData.map(d => {
                       const risk = getRiskStatus(d.buckets);
                       return (
                        <tr key={d.partnerId} className="hover:bg-slate-50/50 transition-all group">
                           <td className="px-6 py-4 min-w-[180px]">
                              <div className="flex items-center gap-3">
                                <div className={`w-8 h-8 rounded-lg ${risk.bg} ${risk.color} flex items-center justify-center font-black text-xs`}>
                                  {d.partnerName.charAt(0)}
                                </div>
                                <div>
                                  <p className="font-black text-[#1E4D4D]">{d.partnerName}</p>
                                  <span className="text-[9px] font-bold text-slate-300 uppercase tracking-tighter">ID: {d.partnerId.split('-')[0]}</span>
                                </div>
                              </div>
                           </td>
                           <td className="px-6 py-4 text-center font-bold text-slate-500 whitespace-nowrap">
                             {d.oldestInvoiceDate ? formatDateEN(d.oldestInvoiceDate) : '-'}
                           </td>
                           <td className="px-6 py-4 text-center font-black text-[#1E4D4D] whitespace-nowrap">
                             {d.buckets.total.toLocaleString()} <span className="text-[9px] opacity-30 font-normal">{currency}</span>
                           </td>
                           <td className="px-6 py-4 text-center whitespace-nowrap">
                              <span className={`px-3 py-1 rounded-full text-[9px] font-black inline-flex items-center gap-1.5 ${risk.bg} ${risk.color}`}>
                                <div className={`w-1.5 h-1.5 rounded-full ${risk.dot}`}></div>
                                {risk.label}
                              </span>
                           </td>
                           <td className="px-6 py-4 text-left whitespace-nowrap">
                             <div className="flex items-center justify-end gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                               <div className="flex flex-col items-end">
                                 <span className="text-[8px] text-slate-400 font-bold">+90: {d.buckets.overdue90.toLocaleString()}</span>
                                 <span className="text-[8px] text-slate-400 font-bold">0-30: {d.buckets.current.toLocaleString()}</span>
                               </div>
                             </div>
                           </td>
                        </tr>
                       );
                     })}
                  </tbody>
               </table>
            </div>
          )}
        </Card>
      </div>

      {/* Footer Legend & Progress */}
      <div className="mt-auto bg-white border-t border-slate-100 p-4 space-y-4">
        <div className="max-w-4xl mx-auto space-y-3">
          {/* Progress Bar */}
          <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden flex">
            <div 
              className="h-full bg-emerald-500 transition-all duration-1000" 
              style={{ width: `${healthyPercentage}%` }}
              title={`Healthy: ${healthyPercentage.toFixed(1)}%`}
            ></div>
            <div 
              className="h-full bg-amber-500 transition-all duration-1000" 
              style={{ width: `${warningPercentage}%` }}
              title={`Warning: ${warningPercentage.toFixed(1)}%`}
            ></div>
            <div 
              className="h-full bg-red-600 transition-all duration-1000" 
              style={{ width: `${criticalPercentage}%` }}
              title={`Critical: ${criticalPercentage.toFixed(1)}%`}
            ></div>
          </div>

          {/* Legend */}
          <div className="flex flex-wrap justify-center gap-6 items-center">
             <div className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full bg-emerald-500"></div>
                <span className="text-[10px] font-black text-slate-400">ديون حديثة (Financial Safety)</span>
             </div>
             <div className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full bg-amber-500"></div>
                <span className="text-[10px] font-black text-slate-400">ديون قيد المتابعة (Warning)</span>
             </div>
             <div className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full bg-red-600 animate-pulse"></div>
                <span className="text-[10px] font-black text-slate-400">ديون حرجة (Immediate Action)</span>
             </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AgingReportModule;
