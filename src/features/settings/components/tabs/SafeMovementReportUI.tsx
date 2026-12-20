import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Search } from 'lucide-react';
import { ExportService, type ReportPdfMeta } from '@/services/data/exportService';
import { useUIStore } from '@/store/useUIStore';

type Movement = { id: string; date: string; amount: number; direction: 'in' | 'out'; note: string; balance: number };

export interface CashReportHeaderActions {
  onExportCSV: () => void;
  onExportPDF: () => void;
  onSharePDF: () => void;
  onMenuOpen?: () => void;
  onPrint: () => void;
  onOpenAdvancedSearch: () => void;
}

interface SafeMovementReportUIProps {
  user?: { id?: string; name?: string; username?: string; role?: string } | null;
  branch?: { name?: string | null; location?: string | null; phone?: string | null } | null;
  cashboxName?: string | null;
  movements: Movement[];
  balance: number;
  onActionsChange?: (actions: CashReportHeaderActions | null) => void;
}

const REPORT_TITLE = 'تقرير حركة الصندوق';

export function buildCashReportFilename(user?: { name?: string | null; username?: string | null } | null): string {
  const rawUser = user?.name?.trim() || user?.username?.trim() || '';
  const safeUser = rawUser.replace(/\s+/g, '_').replace(/[\\/:*?"<>|]+/g, '').replace(/^_+|_+$/g, '');
  return safeUser ? `تقرير_حركة_الصندوق_${safeUser}` : 'تقرير_حركة_الصندوق';
}
export const REPORT_COLUMNS = ['التاريخ', 'نوع الحركة', 'المبلغ', 'البيان / المرجع', 'الرصيد التراكمي'];

type ReportPdfPreparationInput = {
  title: string;
  columns: string[];
  rows: any[][];
  filename: string;
  meta: ReportPdfMeta;
};

type ReportPdfPreparationController = ReturnType<typeof createReportPdfPreparationController>;

export function createReportPdfPreparationController() {
  let cache: { snapshotKey: string; promise: Promise<File> | null; file: File | null } = {
    snapshotKey: '', promise: null, file: null
  };

  return {
    prepare(snapshotKey: string, input: ReportPdfPreparationInput): Promise<File> {
      if (cache.snapshotKey !== snapshotKey) cache = { snapshotKey, promise: null, file: null };
      if (cache.file) return Promise.resolve(cache.file);
      if (cache.promise) return cache.promise;

      let pending: Promise<File>;
      pending = ExportService.createPDFFile(input.title, input.columns, input.rows, input.filename, input.meta)
        .then((file) => {
          if (cache.snapshotKey === snapshotKey && cache.promise === pending) {
            cache.file = file;
            cache.promise = null;
          }
          return file;
        })
        .catch((error) => {
          if (cache.snapshotKey === snapshotKey && cache.promise === pending) cache.promise = null;
          throw error;
        });
      cache.promise = pending;
      return pending;
    },
    getCachedFile(snapshotKey: string): File | null {
      return cache.snapshotKey === snapshotKey ? cache.file : null;
    },
    invalidate(snapshotKey?: string) {
      cache = { snapshotKey: snapshotKey || '', promise: null, file: null };
    }
  };
}

export async function shareReportPdfWithController(
  controller: ReportPdfPreparationController,
  snapshotKey: string,
  input: ReportPdfPreparationInput,
  addToast: (message: string, type: 'success' | 'error') => void
): Promise<void> {
  try {
    const cachedFile = controller.getCachedFile(snapshotKey);
    const file = cachedFile || await controller.prepare(snapshotKey, input);
    const result = await ExportService.sharePDFFile(file, REPORT_TITLE);
    if (result.status === 'shared') addToast('تمت مشاركة التقرير بصيغة PDF بنجاح', 'success');
    else if (result.status === 'downloaded') addToast('تم تنزيل ملف PDF للمشاركة', 'success');
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'AbortError') return;
    const message = error instanceof Error ? error.message : 'خطأ غير معروف';
    addToast('تعذرت مشاركة ملف PDF: ' + message, 'error');
  }
}
const formatAmount = (value: number) => new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

export function normalizeReportDate(value: string): string | null {
  const match = /^([0-9]{4})[/-]([0-9]{2})[/-]([0-9]{2})$/.exec(String(value || '').trim());
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12) return null;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const daysInSelectedMonth = daysInMonth[month - 1];
  if (daysInSelectedMonth === undefined || day < 1 || day > daysInSelectedMonth) return null;
  return match[1] + '-' + match[2] + '-' + match[3];
}

export function formatReportDateDisplay(value: string): string {
  const normalized = normalizeReportDate(value);
  return normalized ? normalized.replace(/-/g, '/') : 'YYYY/MM/DD';
}

export function filterReportMovements(sourceMovements: Movement[], filters: {
  search: string; direction: 'all' | 'in' | 'out'; fromDate: string; toDate: string
}): Movement[] {
  const from = normalizeReportDate(filters.fromDate);
  const to = normalizeReportDate(filters.toDate);
  const query = filters.search.trim().toLowerCase();
  return sourceMovements.filter((item) => {
    const matchesSearch = !query || item.note.toLowerCase().includes(query) || item.id.toLowerCase().includes(query);
    const matchesDirection = filters.direction === 'all' || item.direction === filters.direction;
    const movementDate = normalizeReportDate(item.date.slice(0, 10));
    const matchesFrom = !from || Boolean(movementDate && movementDate >= from);
    const matchesTo = !to || Boolean(movementDate && movementDate <= to);
    return matchesSearch && matchesDirection && matchesFrom && matchesTo;
  });
}

export const ReportDatePickerField: React.FC<{
  id: string; label: string; value: string; onChange: (value: string) => void
}> = ({ id, label, value, onChange }) => (
  <label htmlFor={id} className="block min-w-0">
    <span className="mb-1.5 block text-xs font-bold text-slate-600">{label}</span>
    <span className="relative block h-12">
      <span dir="ltr" className="pointer-events-none absolute inset-0 flex items-center rounded-xl border border-slate-200 bg-slate-50 px-3 text-left text-sm font-bold tracking-wide text-[#1E4D4D]">
        {formatReportDateDisplay(value)}
      </span>
      <input id={id} type="date" lang="en-US" dir="ltr" aria-label={label}
        value={normalizeReportDate(value) || ''} onChange={(event) => onChange(event.target.value)}
        className="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0" />
    </span>
  </label>
);

export function getClearedReportFilters(): { fromDate: string; toDate: string; direction: 'all' } {
  return { fromDate: '', toDate: '', direction: 'all' };
}

const SafeMovementReportUI: React.FC<SafeMovementReportUIProps> = ({ user, branch, cashboxName, movements: sourceMovements, balance, onActionsChange }) => {
  const [search, setSearch] = useState('');
  const [direction, setDirection] = useState<'all' | 'in' | 'out'>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [draftFromDate, setDraftFromDate] = useState('');
  const [draftToDate, setDraftToDate] = useState('');
  const [draftDirection, setDraftDirection] = useState<'all' | 'in' | 'out'>('all');
  const [isAdvancedSearchOpen, setIsAdvancedSearchOpen] = useState(false);

  const movements = useMemo(
    () => filterReportMovements(sourceMovements, { search, direction, fromDate, toDate }),
    [sourceMovements, search, direction, fromDate, toDate]
  );
  const exportRows = useMemo(() => movements.map((item) => [
    item.date, item.direction === 'in' ? 'مقبوضات' : 'مصروفات',
    (item.direction === 'in' ? '+' : '−') + formatAmount(item.amount), item.note, formatAmount(item.balance)
  ]), [movements]);

  const reportFilename = buildCashReportFilename(user);
  const reportMeta = useMemo(() => ({
    startDate: fromDate || undefined,
    endDate: toDate || undefined,
    recordCount: movements.length,
    branchName: branch?.name || undefined,
    branchAddress: branch?.location || undefined,
    branchPhone: branch?.phone || undefined,
    userName: user?.name || user?.username || undefined,
    userRole: user?.role || undefined,
    cashboxName: cashboxName || undefined
  }), [fromDate, toDate, movements.length, branch?.name, branch?.location, branch?.phone, user?.name, user?.username, user?.role, cashboxName]);

  const pdfInput = useMemo(() => ({
    title: REPORT_TITLE, columns: REPORT_COLUMNS, rows: exportRows, filename: reportFilename, meta: reportMeta
  }), [exportRows, reportFilename, reportMeta]);
  const reportSnapshotKey = useMemo(
    () => JSON.stringify({ filename: reportFilename, rows: exportRows, meta: reportMeta }),
    [reportFilename, exportRows, reportMeta]
  );
  const pdfControllerRef = useRef<ReportPdfPreparationController | null>(null);
  if (!pdfControllerRef.current) pdfControllerRef.current = createReportPdfPreparationController();

  useEffect(() => {
    pdfControllerRef.current?.invalidate(reportSnapshotKey);
  }, [reportSnapshotKey]);
  useEffect(() => () => pdfControllerRef.current?.invalidate(), []);

  const prepareReportPdf = useCallback(
    () => pdfControllerRef.current!.prepare(reportSnapshotKey, pdfInput),
    [reportSnapshotKey, pdfInput]
  );
  const handleMenuOpen = useCallback(() => {
    void prepareReportPdf().catch(() => undefined);
  }, [prepareReportPdf]);
  const handleSharePDF = useCallback(() => {
    void shareReportPdfWithController(
      pdfControllerRef.current!, reportSnapshotKey, pdfInput,
      (message, type) => useUIStore.getState().addToast(message, type)
    );
  }, [reportSnapshotKey, pdfInput]);

  const openAdvancedSearch = useCallback(() => {
    setDraftFromDate(fromDate);
    setDraftToDate(toDate);
    setDraftDirection(direction);
    setIsAdvancedSearchOpen(true);
  }, [fromDate, toDate, direction]);

  const handleExportCSV = useCallback(() => {
    const rows = movements.map((item) => ({
      'التاريخ': item.date,
      'نوع الحركة': item.direction === 'in' ? 'مقبوضات' : 'مصروفات',
      'المبلغ': (item.direction === 'in' ? '+' : '−') + formatAmount(item.amount),
      'البيان / المرجع': item.note,
      'الرصيد التراكمي': formatAmount(item.balance)
    }));
    void ExportService.exportToCSV(rows, buildCashReportFilename(user), REPORT_COLUMNS).catch((error) => {
      useUIStore.getState().addToast(error instanceof Error ? 'تعذر تصدير CSV: ' + error.message : 'تعذر تصدير CSV.', 'error');
    });
  }, [movements, user]);

  const handleExportPDF = useCallback(() => {
    void ExportService.downloadPDFFile(REPORT_TITLE, REPORT_COLUMNS, exportRows, reportFilename, reportMeta).catch((error) => {
      useUIStore.getState().addToast(error instanceof Error ? 'تعذر تصدير PDF: ' + error.message : 'تعذر تصدير PDF.', 'error');
    });
  }, [exportRows, reportFilename, reportMeta.startDate, reportMeta.endDate, reportMeta.recordCount, reportMeta.branchName, reportMeta.branchAddress, reportMeta.branchPhone, reportMeta.userName, reportMeta.userRole, reportMeta.cashboxName]);

  const handlePrint = useCallback(() => {
    void ExportService.printReportDocument(REPORT_TITLE, REPORT_COLUMNS, exportRows, reportFilename, reportMeta).catch((error) => {
      useUIStore.getState().addToast(error instanceof Error ? 'تعذرت طباعة التقرير: ' + error.message : 'تعذرت طباعة التقرير.', 'error');
    });
  }, [exportRows, reportFilename, reportMeta.startDate, reportMeta.endDate, reportMeta.recordCount, reportMeta.branchName, reportMeta.branchAddress, reportMeta.branchPhone, reportMeta.userName, reportMeta.userRole, reportMeta.cashboxName]);
  const actions = useMemo<CashReportHeaderActions>(() => ({
    onExportCSV: handleExportCSV, onExportPDF: handleExportPDF, onSharePDF: handleSharePDF,
    onMenuOpen: handleMenuOpen, onPrint: handlePrint, onOpenAdvancedSearch: openAdvancedSearch
  }), [handleExportCSV, handleExportPDF, handleSharePDF, handleMenuOpen, handlePrint, openAdvancedSearch]);

  useEffect(() => {
    onActionsChange?.(actions);
    return () => onActionsChange?.(null);
  }, [actions, onActionsChange]);

  const applyDateRange = () => {
    const from = draftFromDate ? normalizeReportDate(draftFromDate) : '';
    const to = draftToDate ? normalizeReportDate(draftToDate) : '';
    if ((draftFromDate && !from) || (draftToDate && !to)) {
      useUIStore.getState().addToast('يرجى اختيار تاريخ صحيح للفترة.', 'error'); return;
    }
    if (from && to && from > to) {
      useUIStore.getState().addToast('تاريخ البداية يجب ألا يتجاوز تاريخ النهاية.', 'error'); return;
    }
    setFromDate(from || '');
    setToDate(to || '');
    setDirection(draftDirection);
    setIsAdvancedSearchOpen(false);
  };

  const clearAdvancedFilters = () => {
    const cleared = getClearedReportFilters();
    setDraftFromDate(cleared.fromDate);
    setDraftToDate(cleared.toDate);
    setDraftDirection(cleared.direction);
    setFromDate(cleared.fromDate);
    setToDate(cleared.toDate);
    setDirection(cleared.direction);
  };

  const periodLabel = fromDate || toDate
    ? 'من ' + formatReportDateDisplay(fromDate) + ' إلى ' + formatReportDateDisplay(toDate)
    : '';

  return (
    <section dir="rtl" className="space-y-3 pb-24 font-cairo text-right">
      <style>{'@media print { body * { visibility: hidden !important; } .safe-report-print, .safe-report-print * { visibility: visible !important; } .safe-report-print { position: absolute; inset: 0; width: 100%; padding: 16px; } .safe-report-no-print { display: none !important; } }'}</style>
      <div className="safe-report-no-print rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">
        تعرض هذه الشاشة الحركات المسجلة المرتبطة بالمستخدم أو الصندوق. صافي الحركات لا يمثل رصيداً افتتاحياً أو رصيداً محاسبياً معتمداً.
      </div>

      <div className="safe-report-no-print rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
        <label className="relative block min-w-0">
          <span className="mb-1 block text-xs font-bold text-slate-600">بحث في البيان أو المرجع</span>
          <Search className="absolute right-3 top-9 h-4 w-4 text-slate-400" />
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="اكتب كلمة للبحث..."
            className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2.5 pl-3 pr-9 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white" />
        </label>
      </div>

      <div className="safe-report-print space-y-3">
        <div className="hidden items-center justify-between print:flex">
          <div><h1 className="text-lg font-bold">{REPORT_TITLE}</h1>{periodLabel && <p className="mt-1 text-xs text-slate-500" dir="ltr">{periodLabel}</p>}</div>
          <span className="text-sm">{user?.name || user?.username || ''}</span>
        </div>
        <div className="hidden overflow-hidden rounded-2xl border border-slate-200 bg-white md:block print:block">
          <table className="w-full border-collapse text-right">
            <thead className="bg-slate-50 text-xs font-bold text-slate-600"><tr>
              {REPORT_COLUMNS.map((column) => <th key={column} className="p-3">{column}</th>)}
            </tr></thead>
            <tbody>{movements.map((item) => <tr key={item.id} className="border-t border-slate-100 text-xs">
              <td className="p-3 text-slate-600" dir="ltr">{item.date}</td>
              <td className="p-3 text-slate-600">{item.direction === 'in' ? 'مقبوضات' : 'مصروفات'}</td>
              <td className={'p-3 font-extrabold ' + (item.direction === 'in' ? 'text-emerald-700' : 'text-rose-600')} dir="ltr">{item.direction === 'in' ? '+' : '−'}{formatAmount(item.amount)}</td>
              <td className="p-3 text-slate-700">{item.note}</td><td className="p-3 font-bold text-slate-800" dir="ltr">{formatAmount(item.balance)}</td>
            </tr>)}</tbody>
          </table>
          {movements.length === 0 && <p className="p-8 text-center text-sm text-slate-400">لا توجد حركات مطابقة لخيارات التصفية</p>}
        </div>
        <div className="space-y-2 md:hidden print:hidden">
          {movements.map((item) => <article key={item.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between gap-3"><span className="text-xs text-slate-500" dir="ltr">{item.date}</span>
              <span className={'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-bold ' + (item.direction === 'in' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700')}>
                {item.direction === 'in' ? <ArrowDownLeft className="h-3 w-3" /> : <ArrowUpRight className="h-3 w-3" />}{item.direction === 'in' ? 'داخل' : 'خارج'}
              </span></div>
            <p className="mt-3 text-sm font-bold text-slate-800">{item.note}</p>
            <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-3">
              <div><p className="text-[10px] text-slate-400">المبلغ</p><p className={'mt-1 text-sm font-extrabold ' + (item.direction === 'in' ? 'text-emerald-700' : 'text-rose-600')} dir="ltr">{item.direction === 'in' ? '+' : '−'}{formatAmount(item.amount)}</p></div>
              <div className="text-left"><p className="text-[10px] text-slate-400">الرصيد التراكمي</p><p className="mt-1 text-sm font-bold text-slate-800" dir="ltr">{formatAmount(item.balance)}</p></div>
            </div>
          </article>)}
          {movements.length === 0 && <div className="p-8 text-center text-sm text-slate-400" role="status">لا توجد حركات مطابقة لخيارات التصفية</div>}
        </div>
      </div>

      <footer className="safe-report-no-print fixed inset-x-0 bottom-0 z-20 border-t border-slate-200 bg-white/95 px-4 py-3 shadow-[0_-8px_24px_rgba(15,23,42,0.06)] backdrop-blur sm:static sm:rounded-2xl sm:border sm:shadow-sm">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
          <div><p className="text-xs text-slate-500">صافي الحركات المسجلة</p><p className="mt-1 text-lg font-extrabold text-[#1E4D4D]" dir="ltr">{formatAmount(balance)}</p></div>
          <span className="rounded-full bg-amber-50 px-3 py-1.5 text-[10px] font-bold text-amber-700">Live Data</span>
        </div>
      </footer>

      {isAdvancedSearchOpen && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="cash-report-advanced-title">
          <button type="button" aria-label="إغلاق البحث المتقدم" onClick={() => setIsAdvancedSearchOpen(false)} className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm" />
          <div className="relative z-[210] flex w-full max-w-sm flex-col gap-5 overflow-hidden rounded-[28px] border border-slate-100 bg-white p-5 text-right shadow-2xl" dir="rtl">
            <div className="border-b border-slate-100 pb-3">
              <h2 id="cash-report-advanced-title" className="text-sm font-black text-[#1E4D4D]">البحث والفلترة المتقدمة</h2>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <ReportDatePickerField id="cash-report-from-date" label="من تاريخ" value={draftFromDate} onChange={setDraftFromDate} />
              <ReportDatePickerField id="cash-report-to-date" label="إلى تاريخ" value={draftToDate} onChange={setDraftToDate} />
            </div>
            <label className="block min-w-0">
              <span className="mb-1.5 block text-xs font-bold text-slate-600">نوع الحركة</span>
              <select aria-label="نوع الحركة" value={draftDirection} onChange={(event) => setDraftDirection(event.target.value as 'all' | 'in' | 'out')}
                className="h-12 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm outline-none focus:border-[#1E4D4D]">
                <option value="all">كل الحركات</option><option value="in">مقبوضات</option><option value="out">مصروفات</option>
              </select>
            </label>
            <div className="flex gap-2">
              <button type="button" onClick={applyDateRange} className="h-11 flex-1 rounded-xl bg-[#1E4D4D] text-xs font-black text-white">تطبيق الفلاتر</button>
              <button type="button" onClick={clearAdvancedFilters} className="h-11 rounded-xl border border-slate-200 px-4 text-xs font-bold text-slate-600">مسح</button>
              <button type="button" onClick={() => setIsAdvancedSearchOpen(false)} className="h-11 rounded-xl bg-slate-100 px-4 text-xs font-bold text-slate-600">إلغاء</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default SafeMovementReportUI;
