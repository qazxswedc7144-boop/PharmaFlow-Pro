import React, { useState, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  X, Lock, ShieldCheck, Download, Key, RefreshCw, Eye, EyeOff, 
  Copy, Check, FileText, AlertCircle, Filter, Calendar
} from 'lucide-react';
import { EncryptedAuditExportService, filterAuditLogsByDateRange, normalizeAuditChangeType } from '@/services/data/EncryptedAuditExportService';
import { FinancialAuditEntry } from '@/types';
import { authService } from '@features/auth/services/authService';

interface EncryptedAuditExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  logs: (FinancialAuditEntry | any)[];
}

export const EncryptedAuditExportModal: React.FC<EncryptedAuditExportModalProps> = ({
  isOpen,
  onClose,
  logs
}) => {
  const currentUser = authService.getCurrentUser();
  const [password, setPassword] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [reportTitle, setReportTitle] = useState<string>('تقرير تدقيق الأمان والامتثال المالي للصيدلية');
  const [logFilter, setLogFilter] = useState<'ALL' | 'ADD' | 'UPDATE' | 'DELETE'>('ALL');
  const [timeRange, setTimeRange] = useState<'TODAY' | 'WEEK' | 'MONTH' | 'ALL'>('ALL');
  const [copied, setCopied] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportSuccess, setExportSuccess] = useState<boolean>(false);
  const [exportResultInfo, setExportResultInfo] = useState<{ filename: string; passwordUsed: string; hash: string } | null>(null);

  // توليد كلمة مرور عشوائية قوية
  const handleGeneratePassword = () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
    if (!globalThis.crypto?.getRandomValues) { setErrorMessage('تعذر توليد كلمة مرور آمنة على هذا الجهاز.'); return; }
    const bytes = new Uint32Array(8);
    globalThis.crypto.getRandomValues(bytes);
    let res = 'PF#';
    for (const value of bytes) res += chars[value % chars.length];
    setPassword(res);
    setErrorMessage('');
  };

  const filteredLogs = useMemo(() => {
    const actionFiltered = logFilter === 'ALL' ? [...logs] : logs.filter(log =>
      normalizeAuditChangeType(log.Change_Type || log.action || log.status) === logFilter
    );
    return filterAuditLogsByDateRange(actionFiltered, timeRange);
  }, [logs, logFilter, timeRange]);

  const handleExport = async () => {
    if (filteredLogs.length === 0) return;
    setIsExporting(true);
    try {
      const timeRangeLabel = timeRange === 'TODAY' ? 'اليوم' : timeRange === 'WEEK' ? 'الأسبوع الحالي' : timeRange === 'MONTH' ? 'الشهر الحالي' : 'كافة السجلات';
      setErrorMessage('');
      const email = String(currentUser?.User_Email || (currentUser as any)?.email || '').trim();
      const username = String((currentUser as any)?.username || currentUser?.User_Name || (currentUser as any)?.name || '').trim();
      const exportedBy = !email || email.toLowerCase().endsWith('@local.host') ? (username || 'غير متوفر') : email;
      const result = await EncryptedAuditExportService.exportEncryptedAuditPDF({
        logs: filteredLogs,
        password: password,
        reportTitle: reportTitle,
        dateFilterRange: timeRangeLabel,
        exportedBy
      });

      setExportResultInfo({
        filename: result.filename,
        passwordUsed: result.passwordUsed,
        hash: result.securityHash
      });
      setExportSuccess(true);
    } catch (error) {
      console.error('Failed to export encrypted audit log PDF:', error);
      setErrorMessage(error instanceof Error ? error.message : 'تعذر تصدير تقرير التدقيق. حاول مرة أخرى.');
    } finally {
      setIsExporting(false);
    }
  };

  const handleCopyPassword = async () => {
    if (!password) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(password);
      setCopied(true); setErrorMessage('');
      window.setTimeout(() => setCopied(false), 2000);
    } catch { setErrorMessage('تعذر نسخ كلمة المرور. انسخها يدوياً من الحقل.'); }
  };

  const handleResetModal = () => {
    setExportSuccess(false);
    setExportResultInfo(null);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-[300] flex items-center justify-center p-2.5 sm:p-4 bg-slate-900/60 backdrop-blur-md font-cairo" dir="rtl">
        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: 10 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95, y: 10 }}
          className="bg-white dark:bg-slate-900 w-full max-w-md sm:max-w-lg max-h-[90dvh] flex flex-col rounded-2xl sm:rounded-3xl shadow-2xl border border-slate-100 dark:border-slate-800 overflow-hidden"
        >
          {/* Header */}
          <div className="bg-[#1E4D4D] text-white p-3.5 sm:p-4 gap-2.5 flex items-center justify-between relative overflow-hidden shrink-0">
            <div className="absolute top-0 left-0 w-full h-full bg-white/5 pointer-events-none" style={{ backgroundImage: 'radial-gradient(circle at 2px 2px, white 1px, transparent 0)', backgroundSize: '16px 16px' }} />
            <div className="flex items-center gap-2.5 relative z-10 min-w-0 flex-1">
              <div className="w-9 h-9 bg-emerald-500/20 text-emerald-400 rounded-xl flex items-center justify-center border border-emerald-400/30 shadow-inner shrink-0">
                <Lock size={18} />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="font-black text-[13px] sm:text-base text-white leading-tight whitespace-nowrap truncate">تصدير تقرير التدقيق المالي المشفر</h3>
                <p className="text-[10px] sm:text-xs text-emerald-200 font-bold leading-tight whitespace-nowrap truncate mt-0.5">توليد ملف PDF محمي بكلمة مرور ومعتمد للامتثال</p>
              </div>
            </div>
            <button 
              onClick={handleResetModal}
              aria-label="إغلاق"
              className="p-1.5 text-white bg-white/15 hover:bg-white/25 rounded-xl transition-all cursor-pointer relative z-10 shrink-0"
            >
              <X size={18} strokeWidth={2.5} />
            </button>
          </div>

          <div className="p-3.5 sm:p-5 space-y-3 flex-1 min-h-0 overflow-y-auto custom-scrollbar">
            {!exportSuccess ? (
              <>
                {/* 🔑 حقل كلمة المرور والتشفير */}
                <div className="bg-slate-50 dark:bg-slate-800/50 p-3 rounded-2xl border border-slate-200 dark:border-slate-700/60 space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-black text-slate-800 dark:text-slate-200 flex items-center gap-2">
                      <Key size={15} className="text-amber-500" />
                      كلمة مرور التشفير للفتح (Encryption Password)
                    </label>
                    <button
                      type="button"
                      onClick={handleGeneratePassword}
                      className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 hover:underline flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw size={12} /> كلمة مرور عشوائية
                    </button>
                  </div>

                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="أدخل كلمة مرور حماية الـ PDF..."
                      className="w-full text-sm font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-4 py-3 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-[#10B981] outline-none pl-12"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                  <p className="text-[10px] text-slate-500 dark:text-slate-400 font-bold flex items-center gap-1">
                    <ShieldCheck size={13} className="text-emerald-500" />
                    حماية ملف PDF بكلمة مرور؛ أدخل كلمة مرور غير فارغة قبل التصدير.
                  </p>
                </div>

                {/* 📝 خيارات التقرير والنطاق */}
                <div className="space-y-2.5">
                  <div>
                    <label className="text-xs font-black text-slate-700 dark:text-slate-300 mb-1.5 block">
                      عنوان التقرير الرسمي
                    </label>
                    <input
                      type="text"
                      value={reportTitle}
                      onChange={(e) => setReportTitle(e.target.value)}
                      className="w-full text-xs font-bold p-3 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-[#10B981] outline-none"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2 sm:gap-3">
                    <div>
                      <label className="text-xs font-black text-slate-700 dark:text-slate-300 mb-1.5 flex items-center gap-1.5">
                        <Filter size={13} className="text-indigo-500" /> نوع العمليات
                      </label>
                      <select
                        value={logFilter}
                        onChange={(e: any) => setLogFilter(e.target.value)}
                        className="w-full compact-filter-control text-[11px] sm:text-xs font-bold px-2 py-2 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-[#10B981] outline-none cursor-pointer"
                      >
                        <option value="ALL">كافة الحركات (All Logs)</option>
                        <option value="ADD">سجلات الإضافة فقط (Adds)</option>
                        <option value="UPDATE">سجلات التعديل فقط (Updates)</option>
                        <option value="DELETE">سجلات الحذف والحظر (Deletes)</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-xs font-black text-slate-700 dark:text-slate-300 mb-1.5 flex items-center gap-1.5">
                        <Calendar size={13} className="text-emerald-500" /> النطاق الزمني
                      </label>
                      <select
                        value={timeRange}
                        onChange={(e: any) => setTimeRange(e.target.value)}
                        className="w-full compact-filter-control text-[11px] sm:text-xs font-bold px-2 py-2 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-[#10B981] outline-none cursor-pointer"
                      >
                        <option value="ALL">كافة الأرشيف التاريخي</option>
                        <option value="TODAY">سجلات اليوم</option>
                        <option value="WEEK">سجلات آخر 7 أيام</option>
                        <option value="MONTH">سجلات آخر 30 يوماً</option>
                      </select>
                    </div>
                  </div>
                </div>

                {/* 📊 بطاقة معاينة التقرير والمصادقة */}
                <div className="bg-emerald-50/60 dark:bg-emerald-950/20 p-3 rounded-2xl border border-emerald-200/80 dark:border-emerald-900/40 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs font-black text-emerald-900 dark:text-emerald-200">
                    <span className="flex items-center gap-1.5 whitespace-nowrap text-[11px] sm:text-xs">
                      <FileText size={15} className="text-emerald-600 dark:text-emerald-400" />
                      عدد السجلات المشمولة للتصدير:
                    </span>
                    <span className="inline-flex flex-col items-center justify-center text-center leading-tight min-w-[46px] px-2.5 py-1 bg-emerald-600 text-white rounded-2xl shrink-0">
                      <span className="font-black text-xs leading-none">{filteredLogs.length}</span>
                      <span className="text-[10px] font-bold leading-tight">سجل</span>
                    </span>
                  </div>
                  <div className="flex justify-between items-center text-[11px] font-bold text-slate-600 dark:text-slate-400">
                    <span>المسؤول المصدّر للتقرير:</span>
                    <span className="text-emerald-700 dark:text-emerald-300">{(() => { const email = String(currentUser?.User_Email || currentUser?.email || '').trim(); const username = String(currentUser?.username || currentUser?.User_Name || currentUser?.name || '').trim(); return !email || email.toLowerCase().endsWith('@local.host') ? (username || 'غير متوفر') : email; })()}</span>
                  </div>
                  <div className="flex justify-between items-center text-[11px] font-bold text-slate-600 dark:text-slate-400">
                    <span>التوقيع والبصمة الرقمية:</span>
                    <span className="text-emerald-700 dark:text-emerald-300 font-mono text-[10px]">بصمة SHA-256 (64 خانة) تُحسب عند التصدير</span>
                  </div>
                </div>

                {password.trim().length === 0 && <p className="text-[11px] font-bold text-red-600">كلمة المرور مطلوبة ولا يمكن أن تكون فارغة أو مسافات فقط.</p>}
                {errorMessage && <p role="alert" className="text-[11px] font-bold text-red-600 bg-red-50 border border-red-200 rounded-xl p-2">{errorMessage}</p>}
                <div className="pt-1">
                  <button
                    onClick={handleExport}
                    disabled={isExporting || filteredLogs.length === 0 || password.trim().length === 0}
                    className="w-full bg-[#1E4D4D] hover:bg-[#163b3b] text-white py-2.5 sm:py-3 px-3 sm:px-6 rounded-2xl font-black text-[11px] sm:text-xs shadow-lg transition-all flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isExporting ? (
                      <>
                        <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        جاري معالجة وتشفير ملف PDF...
                      </>
                    ) : (
                      <>
                        <Download size={15} className="text-emerald-400 shrink-0" />
                        تصدير وتشفير تقرير PDF المالي الآن ({filteredLogs.length} سجل)
                      </>
                    )}
                  </button>
                </div>
              </>
            ) : (
              /* 🎉 Success View */
              <div className="py-6 text-center space-y-5">
                <div className="w-16 h-16 bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400 rounded-full flex items-center justify-center mx-auto shadow-inner">
                  <ShieldCheck size={36} />
                </div>

                <div className="space-y-1">
                  <h4 className="font-black text-lg text-slate-800 dark:text-slate-100">تم تصدير وتشفير التقرير بنجاح!</h4>
                  <p className="text-xs font-bold text-slate-500 dark:text-slate-400">تم تطبيق حماية ملف PDF بكلمة مرور وتنزيل الملف على جهازك.</p>
                </div>

                {/* Password Box with Copy */}
                <div className="bg-slate-50 dark:bg-slate-800/80 p-4 rounded-2xl border border-slate-200 dark:border-slate-700 max-w-md mx-auto space-y-2">
                  <span className="text-[11px] font-black text-slate-500 dark:text-slate-400 block">كلمة مرور فتح الملف المعتمدة:</span>
                  <div className="flex items-center justify-center gap-3 bg-white dark:bg-slate-900 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700">
                    <span className="font-mono text-base font-black text-emerald-600 dark:text-emerald-400 tracking-wider">
                      {exportResultInfo?.passwordUsed || password}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyPassword}
                      className="bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 p-1.5 rounded-lg text-xs font-bold hover:bg-emerald-100 flex items-center gap-1 cursor-pointer"
                    >
                      {copied ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
                      {copied ? 'تم النسخ' : 'نسخ'}
                    </button>
                  </div>
                  <p className="text-[10px] font-bold text-amber-600 dark:text-amber-400 flex items-center justify-center gap-1">
                    <AlertCircle size={12} />
                    احفظ كلمة المرور هذه لتتمكن من مشاركتها مع مراجع الحسابات أو الجهات المعنية.
                  </p>
                </div>

                <div className="text-[10px] font-mono text-slate-500 break-all" dir="ltr">
                  SHA-256 ({exportResultInfo?.hash?.length || 0}): {exportResultInfo?.hash}
                </div>
                {errorMessage && <p role="alert" className="text-[11px] font-bold text-red-600 bg-red-50 border border-red-200 rounded-xl p-2">{errorMessage}</p>}

                <button
                  onClick={handleResetModal}
                  className="bg-slate-800 hover:bg-slate-900 text-white font-black text-xs py-3 px-8 rounded-xl transition-all cursor-pointer"
                >
                  إغلاق النافذة
                </button>
              </div>
            )}
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
};
