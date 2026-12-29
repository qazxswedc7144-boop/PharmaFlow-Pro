// src/modules/branches/pages/BranchReports.tsx

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { BranchService } from '../services/BranchService';
import { Branch } from '@/types';
import { useUI } from '@/contexts/AppContext';
import { ExportService } from '@/services/data/exportService';
import { useReportPdfShare } from '@/features/reports/utils/reportPdfShare';
import { 
  PieChart as PieChartIcon, TrendingUp, Sparkles, AlertTriangle, 
  Package, DollarSign, Wallet2, RefreshCw, Zap, MoreVertical, FileDown, Share2, FileSpreadsheet, Check
} from 'lucide-react';
import { ModuleBackButton } from '@/components/shared/ModuleBackButton';
import { 
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell, Legend
} from 'recharts';

interface BranchReportsProps {
  onNavigate?: (view: string, params?: any) => void;
  initialTab?: string;
}

type ReportSectionFilter = 'ALL' | 'SALES_INVENTORY' | 'SMART_INSIGHTS';

const normalizeSectionFilter = (tab?: string): ReportSectionFilter => {
  if (tab === 'SMART_INSIGHTS') return 'SMART_INSIGHTS';
  if (tab === 'SALES' || tab === 'INVENTORY' || tab === 'SALES_INVENTORY') return 'SALES_INVENTORY';
  return 'ALL';
};

const resolvePredictionBranchId = (selectedId: string, loadedBranches: Branch[]): string | null => {
  if (selectedId !== 'ALL') return selectedId;
  const mainBranch = loadedBranches.find(b => b.isMain);
  return mainBranch?.id || loadedBranches[0]?.id || null;
};

export const BranchReports: React.FC<BranchReportsProps> = ({ onNavigate, initialTab = 'ALL' }) => {
  const { addToast, currency } = useUI();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [selectedBranchId, setSelectedBranchId] = useState<string>("ALL");
  const [activeSection, setActiveSection] = useState<ReportSectionFilter>(() => normalizeSectionFilter(initialTab));
  const [isLoading, setIsLoading] = useState(true);
  const [showDropdown, setShowDropdown] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (initialTab) {
      setActiveSection(normalizeSectionFilter(initialTab));
    }
  }, [initialTab]);

  useEffect(() => {
    if (!showDropdown) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setShowDropdown(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [showDropdown]);

  // Scoped metrics and AI predictions
  const [reportMetrics, setReportMetrics] = useState({
    inventoryValue: 0,
    totalSales: 0,
    totalProfit: 0,
    lowStockCount: 0,
    itemsProcessed: 0
  });

  const [aiPredictions, setAiPredictions] = useState<{
    lowStockPredictions: any[];
    demandForecasts: any[];
    autoReorders: any[];
  }>({
    lowStockPredictions: [],
    demandForecasts: [],
    autoReorders: []
  });

  const loadBranches = async (): Promise<Branch[]> => {
    try {
      const data = await BranchService.getBranches();
      setBranches(data);
      return data;
    } catch {
      addToast("خطأ أثناء جلب قائمة الفروع", "error");
      return [];
    }
  };

  const calculateReportData = async (availableBranches?: Branch[]) => {
    setIsLoading(true);
    try {
      const metrics = await BranchService.getBranchScopedReports(selectedBranchId);
      setReportMetrics(metrics);

      const branchList = availableBranches ?? branches;
      const targetBranchId = resolvePredictionBranchId(selectedBranchId, branchList);
      if (targetBranchId) {
        const predictions = await BranchService.generateAIInventoryPredictions(targetBranchId);
        setAiPredictions(predictions);
      } else {
        setAiPredictions({
          lowStockPredictions: [],
          demandForecasts: [],
          autoReorders: []
        });
      }
    } catch {
      addToast("فشل تجميع مستند التقارير للفروع", "error");
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    (async () => {
      const loaded = await loadBranches();
      if (active) {
        await calculateReportData(loaded);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (branches.length > 0 || selectedBranchId !== 'ALL') {
      calculateReportData(branches);
    }
  }, [selectedBranchId]);

  // Export & PDF share payload matching the Reports module contract
  const selectedBranchLabel = useMemo(() => {
    if (selectedBranchId === 'ALL') return 'كل الفروع (تقرير مجمع)';
    return branches.find(b => b.id === selectedBranchId)?.name || selectedBranchId;
  }, [selectedBranchId, branches]);

  const exportHeaders = useMemo(() => ['البند / المؤشر', 'القيمة', 'التفاصيل'], []);

  const exportRecordRows = useMemo(() => {
    const baseRows = [
      {
        'البند / المؤشر': 'نطاق التقرير',
        'القيمة': selectedBranchLabel,
        'التفاصيل': 'تقارير وتحليلات الفروع'
      },
      {
        'البند / المؤشر': 'قيمة بضاعة المخازن',
        'القيمة': `${reportMetrics.inventoryValue.toLocaleString()} ${currency}`,
        'التفاصيل': 'بناءً على رصيد المستودع المعتمد'
      },
      {
        'البند / المؤشر': 'إجمالي المبيعات',
        'القيمة': `${reportMetrics.totalSales.toLocaleString()} ${currency}`,
        'التفاصيل': 'صافي الفواتير المرحلة بعد المرتجعات'
      },
      {
        'البند / المؤشر': 'الأرباح',
        'القيمة': 'غير متاح',
        'التفاصيل': 'يتطلب تكلفة FIFO فعلية'
      },
      {
        'البند / المؤشر': 'أصناف تحت حد إعادة الطلب',
        'القيمة': `${reportMetrics.lowStockCount} دواء`,
        'التفاصيل': `عدد الأصناف المعالجة: ${reportMetrics.itemsProcessed}`
      }
    ];

    const reorderRows = aiPredictions.autoReorders.map(reorder => ({
      'البند / المؤشر': `إعادة تموين: ${reorder.productName}`,
      'القيمة': `${reorder.suggestedReorderQuantity} عبوة`,
      'التفاصيل': `المخزون الحالي: ${reorder.currentStock} | التكلفة التقديرية: ${reorder.estimatedCost.toLocaleString()} ${currency}`
    }));

    return [...baseRows, ...reorderRows];
  }, [selectedBranchLabel, reportMetrics, currency, aiPredictions.autoReorders]);

  const exportMatrixRows = useMemo(
    () => exportRecordRows.map(row => exportHeaders.map(header => row[header as keyof typeof row])),
    [exportRecordRows, exportHeaders]
  );

  const reportTitle = `تقارير وتحليلات الفروع - ${selectedBranchLabel}`;
  const reportFilename = `تقارير_الفروع_${selectedBranchId === 'ALL' ? 'مجمع' : selectedBranchId}`;

  const handleExportCSV = () => {
    void ExportService.exportToCSV(exportRecordRows, reportFilename, exportHeaders);
  };

  const handleExportPDF = () => {
    void ExportService.exportToPDFFile(
      reportTitle,
      exportHeaders,
      exportMatrixRows,
      reportFilename,
      { currency }
    );
  };

  const shareReportPDF = useReportPdfShare({
    title: reportTitle,
    columns: exportHeaders,
    rows: exportMatrixRows,
    filename: reportFilename,
    meta: { currency },
    scopeKey: JSON.stringify({ selectedBranchId, activeSection, metrics: reportMetrics }),
    enabled: !isLoading,
    addToast
  });

  // These historical and per-branch series are not connected to verified source data yet.
  const chartSalesData: Array<{ name: string; 'المبيعات': number; 'الأرباح': number }> = [];
  const pieData: Array<{ name: string; value: number }> = [];

  const COLORS = ['#0B4B45', '#10B981', '#3B82F6', '#F59E0B'];

  const showKpis = activeSection === 'ALL' || activeSection === 'SALES_INVENTORY';
  const showSalesChart = activeSection === 'ALL' || activeSection === 'SALES_INVENTORY';
  const showInventoryChart = activeSection === 'ALL' || activeSection === 'SALES_INVENTORY';
  const showCharts = showSalesChart || showInventoryChart;
  const showAiHub = activeSection === 'ALL' || activeSection === 'SMART_INSIGHTS';

  return (
    <div className="px-[1px] pt-[1px] space-y-3 w-full" dir="rtl">
      {/* Compact Emerald Header Banner matching PharmaFlow Pro visual identity */}
      <div className="bg-gradient-to-br from-[#0c312d] via-[#0f3834] to-[#08221f] rounded-[22px] p-3.5 sm:p-4 text-white shadow-lg relative z-30 w-full">
        <div className="absolute inset-0 overflow-hidden rounded-[22px] pointer-events-none">
          <div className="absolute left-0 top-0 w-40 h-40 bg-emerald-500/5 rounded-full blur-3xl" />
          <div className="absolute right-0 bottom-0 w-40 h-40 bg-teal-500/5 rounded-full blur-2xl" />
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5 mb-3 relative z-10 min-w-0">
          {onNavigate && (
            <ModuleBackButton onClick={() => onNavigate('dashboard')} variant="dark" />
          )}
          <div className="w-9 h-9 sm:w-10 sm:h-10 bg-emerald-500/20 border border-emerald-500/30 rounded-xl flex items-center justify-center text-emerald-300 shrink-0 shadow-inner">
            <PieChartIcon size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-base sm:text-xl font-bold text-white tracking-tight leading-tight truncate">
              تقارير وتحليلات الفروع
            </h1>
            <p className="text-[10px] sm:text-xs text-emerald-200/90 font-medium mt-0.5 whitespace-nowrap truncate">
              تقارير إحصائية، تقييم المخازن، وتنبيهات إعادة الطلب
            </p>
          </div>
        </div>

        {/* Single-row compact controls on mobile: select (right) -> refresh -> three-dots (far left in RTL) */}
        <div className="flex items-center gap-2 w-full md:w-auto flex-nowrap relative z-20">
          <label htmlFor="branch-report-scope" className="hidden sm:inline text-xs font-bold text-emerald-200/90 shrink-0">نطاق التقرير:</label>
          <select
            id="branch-report-scope"
            aria-label="نطاق التقرير"
            value={selectedBranchId}
            onChange={(e) => setSelectedBranchId(e.target.value)}
            className="flex-1 min-w-0 md:flex-initial md:min-w-[210px] px-3 py-2 bg-emerald-900/50 border border-emerald-700/60 text-white font-bold rounded-xl focus:outline-none focus:ring-1 focus:ring-emerald-400 text-xs"
          >
            <option value="ALL" className="bg-[#0f3834] text-white">كل الفروع (تقرير مجمع)</option>
            {branches.map(b => (
              <option key={b.id} value={b.id} className="bg-[#0f3834] text-white">{b.name}</option>
            ))}
          </select>
          <button 
            type="button"
            onClick={() => calculateReportData(branches)}
            title="تحديث البيانات"
            aria-label="تحديث البيانات"
            className="p-2 shrink-0 bg-emerald-900/40 hover:bg-emerald-900/60 text-white rounded-xl border border-emerald-700/50 transition-all cursor-pointer"
          >
            <RefreshCw size={15} className={isLoading ? "animate-spin" : ""} />
          </button>

          {/* Three Dots Menu Button (anchored left in RTL single row so left-0 expands inward to the right) */}
          <div className="relative shrink-0" ref={dropdownRef}>
            <button
              type="button"
              onClick={() => setShowDropdown(prev => !prev)}
              aria-expanded={showDropdown}
              aria-haspopup="menu"
              className="p-2 bg-emerald-900/40 hover:bg-emerald-900/60 text-white rounded-xl transition-all cursor-pointer border border-emerald-700/50 flex items-center justify-center"
              title="المزيد من الخيارات"
              aria-label="المزيد من الخيارات"
            >
              <MoreVertical size={16} />
            </button>

            {showDropdown && (
              <div
                role="menu"
                className="absolute left-0 top-full mt-2 w-52 max-w-[calc(100vw-2rem)] bg-white rounded-3xl shadow-2xl border border-slate-100 p-2 z-50"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    handleExportCSV();
                    setShowDropdown(false);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-xs font-black text-slate-600 hover:bg-slate-50 hover:text-emerald-600 transition-all"
                >
                  <FileSpreadsheet size={16} className="shrink-0" />
                  <span>تصدير Excel (CSV)</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    handleExportPDF();
                    setShowDropdown(false);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-xs font-black text-slate-600 hover:bg-slate-50 hover:text-red-600 transition-all"
                >
                  <FileDown size={16} className="shrink-0" />
                  <span>تصدير PDF</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    shareReportPDF();
                    setShowDropdown(false);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-xs font-black text-slate-600 hover:bg-slate-50 hover:text-[#1E4D4D] transition-all"
                >
                  <Share2 size={16} className="shrink-0" />
                  <span>مشاركة كملف PDF</span>
                </button>

                <div className="my-1.5 border-t border-slate-100 pt-1.5">
                  <div className="px-3.5 py-1 text-[10px] font-bold text-slate-400">عرض الأقسام</div>
                  {(
                    [
                      { id: 'ALL', label: 'عرض الكل' },
                      { id: 'SALES_INVENTORY', label: 'المبيعات والمخزون' },
                      { id: 'SMART_INSIGHTS', label: 'التنبيهات الذكية' }
                    ] as const
                  ).map(option => (
                    <button
                      key={option.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={activeSection === option.id}
                      onClick={() => {
                        setActiveSection(option.id);
                        setShowDropdown(false);
                      }}
                      className={`w-full flex items-center justify-between gap-2 px-3.5 py-2 rounded-2xl text-xs font-black transition-all ${
                        activeSection === option.id
                          ? 'bg-emerald-50/70 text-[#0B4B45]'
                          : 'text-slate-600 hover:bg-slate-50 hover:text-[#0B4B45]'
                      }`}
                    >
                      <span>{option.label}</span>
                      {activeSection === option.id && (
                        <Check size={14} className="text-emerald-600 shrink-0" />
                      )}
                    </button>
                  ))}
                  {onNavigate && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowDropdown(false);
                        onNavigate('consolidation');
                      }}
                      className="w-full flex items-center justify-between gap-2 px-3.5 py-2 rounded-2xl text-xs font-black text-slate-600 hover:bg-slate-50 hover:text-[#0B4B45] transition-all"
                    >
                      <span>مقارنة الفروع</span>
                      <Zap size={13} className="text-emerald-600 shrink-0" />
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center p-12">
          <div className="w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin"></div>
        </div>
      ) : (
        <div className="space-y-4 sm:space-y-6 relative z-0">
          {/* Metrics summary cards: 2x2 grid on mobile, 4 columns on desktop */}
          {showKpis && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-5">
              <div className="bg-white p-4 sm:p-5 rounded-[22px] border border-slate-100 shadow-sm flex flex-col sm:flex-row items-start sm:items-center gap-2.5 sm:gap-4">
                <div className="w-10 h-10 sm:w-12 sm:h-12 shrink-0 rounded-xl bg-orange-50 text-orange-600 flex items-center justify-center font-bold shadow-inner">
                  <Package size={20} />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] font-black text-slate-500 block leading-snug">قيمة بضاعة المخازن</span>
                  <span className="text-sm sm:text-lg font-black text-slate-800 mt-0.5 block truncate">{reportMetrics.inventoryValue.toLocaleString()} {currency}</span>
                </div>
              </div>

              <div className="bg-white p-4 sm:p-5 rounded-[22px] border border-slate-100 shadow-sm flex flex-col sm:flex-row items-start sm:items-center gap-2.5 sm:gap-4">
                <div className="w-10 h-10 sm:w-12 sm:h-12 shrink-0 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold shadow-inner">
                  <DollarSign size={20} />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] font-black text-slate-500 block leading-snug">إجمالي المبيعات</span>
                  <span className="text-sm sm:text-lg font-black text-slate-800 mt-0.5 block truncate">{reportMetrics.totalSales.toLocaleString()} {currency}</span>
                </div>
              </div>

              <div className="bg-white p-4 sm:p-5 rounded-[22px] border border-slate-100 shadow-sm flex flex-col sm:flex-row items-start sm:items-center gap-2.5 sm:gap-4">
                <div className="w-10 h-10 sm:w-12 sm:h-12 shrink-0 rounded-xl bg-teal-50 text-[#0B4B45] flex items-center justify-center font-bold shadow-inner">
                  <Wallet2 size={20} />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] font-black text-slate-500 block leading-snug">الأرباح (يتطلب FIFO فعلي)</span>
                  <span className="text-sm sm:text-lg font-black text-slate-800 mt-0.5 block">غير متاح</span>
                </div>
              </div>

              <div className="bg-white p-4 sm:p-5 rounded-[22px] border border-slate-100 shadow-sm flex flex-col sm:flex-row items-start sm:items-center gap-2.5 sm:gap-4">
                <div className={`w-10 h-10 sm:w-12 sm:h-12 shrink-0 rounded-xl flex items-center justify-center font-bold shadow-inner ${reportMetrics.lowStockCount > 0 ? "bg-rose-50 text-rose-600" : "bg-slate-50 text-slate-500"}`}>
                  <AlertTriangle size={20} />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] font-black text-slate-500 block leading-snug">أصناف تحت حد إعادة الطلب</span>
                  <span className="text-sm sm:text-lg font-black text-slate-800 mt-0.5 block">{reportMetrics.lowStockCount} دواء</span>
                </div>
              </div>
            </div>
          )}

          {/* Graphical Analytics section */}
          {showCharts && (
            <div className={`grid grid-cols-1 ${showSalesChart && showInventoryChart ? 'lg:grid-cols-3' : ''} gap-4 sm:gap-6`}>
              {showSalesChart && (
                <div className={`bg-white rounded-[28px] p-4 sm:p-6 border border-slate-100 shadow-md ${showInventoryChart ? 'lg:col-span-2' : ''} space-y-3`}>
                  <h3 className="text-sm font-black text-slate-800 flex items-center gap-2">
                    <TrendingUp size={16} className="text-emerald-500" />
                    <span>المبيعات والأرباح الشهرية حسب الفرع</span>
                  </h3>
                  
                  {chartSalesData.length === 0 ? (
                    <div className="h-28 sm:h-36 flex items-center justify-center text-center text-xs font-semibold text-slate-500 bg-slate-50 rounded-2xl px-4">
                      السجل التاريخي الشهري للمبيعات والأرباح غير متصل بمصدر بيانات موثوق حالياً.
                    </div>
                  ) : (
                    <div className="h-64">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={chartSalesData}>
                          <CartesianGrid strokeDasharray="3 3" vertical={false} />
                          <XAxis dataKey="name" stroke="#94a3b8" fontSize={11} tickLine={false} />
                          <YAxis stroke="#94a3b8" fontSize={11} tickLine={false} />
                          <Tooltip cursor={{ fill: '#f8fafc' }} />
                          <Legend verticalAlign="top" height={36} iconType="circle" />
                          <Bar dataKey="المبيعات" fill="#0B4B45" radius={[4, 4, 0, 0]} />
                          <Bar dataKey="الأرباح" fill="#10B981" radius={[4, 4, 0, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </div>
              )}

              {showInventoryChart && (
                <div className="bg-white rounded-[28px] p-4 sm:p-6 border border-slate-100 shadow-md space-y-3">
                  <h3 className="text-sm font-black text-slate-800 flex items-center gap-2">
                    <PieChartIcon size={16} className="text-[#0B4B45]" />
                    <span>حصة توزيع المخزون المالي</span>
                  </h3>

                  {pieData.length === 0 ? (
                    <div className="h-28 sm:h-36 flex items-center justify-center text-center text-xs font-semibold text-slate-500 bg-slate-50 rounded-2xl px-4">
                      تفصيل توزيع المخزون حسب الفرع غير متاح حالياً؛ لم تُربط بيانات موثوقة لهذا العرض بعد.
                    </div>
                  ) : (
                    <div className="h-56 relative">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie
                            data={pieData}
                            cx="50%"
                            cy="50%"
                            innerRadius={50}
                            outerRadius={80}
                            paddingAngle={5}
                            dataKey="value"
                          >
                            {pieData.map((_, index) => (
                              <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                            ))}
                          </Pie>
                          <Tooltip formatter={(value: any) => `${(value || 0).toLocaleString()} ${currency}`} />
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                  )}

                  {/* Per-branch inventory values remain hidden until a verified breakdown is available. */}
                </div>
              )}
            </div>
          )}

          {/* AI Decision Hub - Forecast modules (high-contrast dark card) */}
          {showAiHub && (
            <div className="bg-slate-900 text-white rounded-[28px] p-5 sm:p-7 space-y-5 shadow-xl relative overflow-hidden">
              <div className="absolute right-0 top-0 w-80 h-80 bg-white/[0.03] rounded-full pointer-events-none -mr-20 -mt-20" />
              <div className="absolute left-0 bottom-0 w-48 h-48 bg-emerald-500/[0.04] rounded-full pointer-events-none -ml-10 -mb-10" />

              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 border-b border-white/10 pb-4 relative z-10">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 sm:p-3 bg-emerald-500/15 text-emerald-300 rounded-2xl">
                    <Sparkles size={20} />
                  </div>
                  <div>
                    <h3 className="text-base font-black text-white">مركز التنبؤات والذكاء الاصطناعي للمخزون</h3>
                    <p className="text-xs text-slate-300 font-bold mt-1">تحديد فترات التوريد المثالية، وتقديم اقتراحات لإعادة تعبئة الفروع بناءً على مبيعاتها الحالية</p>
                  </div>
                </div>

                <div className="text-xs font-black bg-emerald-500/15 text-emerald-300 px-3 py-1.5 rounded-lg flex items-center gap-1.5 shrink-0">
                  <Zap size={12} fill="currentColor" />
                  <span>مؤشرات المخزون الحالية</span>
                </div>
              </div>

              {/* predictions details */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6 relative z-10">
                {/* Product Out predictions */}
                <div className="space-y-3">
                  <h4 className="text-xs font-black text-emerald-300 flex items-center gap-1.5">
                    <AlertTriangle size={14} />
                    <span>تنبؤ بنفاذ المخزون الدوائي (أيام الأمان المتبقية)</span>
                  </h4>

                  {aiPredictions.lowStockPredictions.length === 0 ? (
                    <p className="text-xs text-slate-200 font-bold bg-white/10 p-3.5 rounded-2xl text-center">لا توجد مخاطر نفاذ فورية بالصيدلية المحددة.</p>
                  ) : (
                    <div className="space-y-3">
                      {aiPredictions.lowStockPredictions.slice(0, 3).map(pred => (
                        <div key={pred.productId} className="bg-white/10 p-4 rounded-2xl border border-white/10 flex justify-between items-center gap-4 text-xs">
                          <div>
                            <span className="font-black block text-sm text-white">{pred.productName}</span>
                            <span className="text-slate-300 block mt-1">مستوى المخازن الحالي: {pred.stockQuantity} عبوة</span>
                          </div>
                          <div className="text-right">
                            <span className="bg-rose-500/20 text-rose-300 px-3 py-1 rounded-full text-[10px] font-black">{pred.recommendation}</span>
                            <span className="text-emerald-300 font-black block mt-1.5">نفاذ تقديري خلال: {pred.daysToStockout} أيام</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Demand Forecasting predictions */}
                <div className="space-y-3">
                  <h4 className="text-xs font-black text-emerald-300 flex items-center gap-1.5">
                    <TrendingUp size={14} />
                    <span>الطلب الشهري المتوقع بناءً على مبيعات الفروع</span>
                  </h4>

                  {aiPredictions.demandForecasts.length === 0 ? (
                    <p className="text-xs text-slate-200 font-bold bg-white/10 p-3.5 rounded-2xl text-center">لا تتوفر سلسلة مبيعات تاريخية موثوقة لحساب الطلب المتوقع حالياً.</p>
                  ) : (
                    <div className="space-y-3">
                      {aiPredictions.demandForecasts.slice(0, 3).map(forecast => (
                        <div key={forecast.productId} className="bg-white/10 p-4 rounded-2xl border border-white/10 flex justify-between items-center gap-4 text-xs">
                          <div>
                            <span className="font-black block text-sm text-white">{forecast.productName}</span>
                            <span className="text-slate-300 block mt-1">المبيعات الأسبوعية التقريبية: {forecast.weeklyAverageDemand} عبوة</span>
                          </div>
                          <div className="text-right">
                            <span className="text-emerald-300 font-black block">مستهدف الطلب الشهري: {forecast.projectedMonthlyDemand}</span>
                            <span className="text-slate-300 block text-[10px] mt-1">نسبة الدقة المتوقعة: {Math.floor(forecast.confidenceLevel * 100)}%</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Auto reorders Suggestion list */}
              <div className="pt-4 border-t border-white/10 relative z-10">
                <h4 className="text-xs font-black text-emerald-300 mb-3 flex items-center gap-1.5">
                  <Sparkles size={14} />
                  <span>جدول إعادة التموين التلقائي المقترح من محرك التنبؤ للفرع:</span>
                </h4>

                {aiPredictions.autoReorders.length === 0 ? (
                  <p className="text-xs text-slate-200 font-bold bg-white/10 p-3.5 rounded-2xl text-center">لا توجد مقترحات إعادة ملء حالياً. مستويات المخزون بالدائرة الخضراء.</p>
                ) : (
                  <div className="overflow-x-auto bg-white/5 rounded-2xl border border-white/10">
                    <table className="w-full text-right text-xs">
                      <thead>
                        <tr className="bg-white/10 text-slate-200 font-black">
                          <th className="p-3">اسم الصنف الدوائي</th>
                          <th className="p-3 text-center">المخزون الحالي</th>
                          <th className="p-3 text-center">الكمية المقترحة للشراء</th>
                          <th className="p-3 text-center">التكلفة التقديرية للشراء</th>
                          <th className="p-3 text-center">مستوى الأولوية</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/10 font-semibold text-slate-200">
                        {aiPredictions.autoReorders.slice(0, 4).map(reorder => (
                          <tr key={reorder.productId}>
                            <td className="p-3 font-black text-white">{reorder.productName}</td>
                            <td className="p-3 text-center">{reorder.currentStock}</td>
                            <td className="p-3 text-center text-emerald-300 font-black">{reorder.suggestedReorderQuantity} عبوة</td>
                            <td className="p-3 text-center">{reorder.estimatedCost.toLocaleString()} {currency}</td>
                            <td className="p-3 text-center">
                              <span className={`px-2 py-0.5 rounded text-[9px] font-black ${reorder.priority === 'HIGH' ? "bg-rose-500/20 text-rose-300" : "bg-amber-500/20 text-amber-300"}`}>
                                {reorder.priority === 'HIGH' ? 'قصوى' : 'متوسطة'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
