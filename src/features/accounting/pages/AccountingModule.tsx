import React, { useDeferredValue, useMemo, useState } from 'react';
import { useAccounting, useUI } from '@/contexts/AppContext';
import { useAuthStore } from '@/store/authStore';
import { AccountingEntry } from '@/types';
import { Button, Modal } from '@/components/shared/SharedUI';
import { FileText, Filter, TrendingUp, CheckCircle2, AlertTriangle, MoreVertical, Share2, BookOpen, Calendar } from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import { ModuleBackButton } from '@/components/shared/ModuleBackButton';
import {
  buildJournalEntryPrintHtml, extractCanonicalAccountCode, formatJournalReference,
  formatJournalSourceTypeLabel, normalizeJournalSourceType, resolveJournalAccountName
} from '../utils/journalDisplay';
import { buildGeneralLedgerView, GeneralLedgerAccount, GeneralLedgerEntry } from '../utils/generalLedgerView';
import { formatDateEN } from '@/utils/dateFormat';
import { ExportService, resolveReportBranchName, resolveReportPharmacyName } from '@/services/data/exportService';
import { FixedSizeList as List } from 'react-window';

interface AccountingModuleProps { onNavigate?: (view: string) => void; }
const formatAmount = (value: number) => Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
const STANDARD_SOURCE_TYPES = ['SALE', 'PURCHASE', 'SALES_RETURN', 'PURCHASE_RETURN', 'VOUCHER_RECEIPT', 'VOUCHER_PAYMENT', 'VOUCHER', 'MANUAL', 'ADJUSTMENT'];

const AccountingModule: React.FC<AccountingModuleProps> = ({ onNavigate }) => {
  const { journalEntries, accounts } = useAccounting();
  const { currency, addToast } = useUI();
  const activeBranchId = useAuthStore((state) => state.branchId);
  const branchScope = typeof activeBranchId === 'string' ? activeBranchId.trim() : '';
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearch = useDeferredValue(searchTerm);
  const [selectedEntry, setSelectedEntry] = useState<AccountingEntry | null>(null);
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [sourceType, setSourceType] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [draftFilters, setDraftFilters] = useState({ accountId: '', sourceType: '', fromDate: '', toDate: '' });
  const [dateRangeError, setDateRangeError] = useState('');
  const [printError, setPrintError] = useState('');
  const accountList = accounts as unknown as GeneralLedgerAccount[];
  const entries = journalEntries as unknown as GeneralLedgerEntry[];
  const view = useMemo(() => buildGeneralLedgerView(entries, accountList, {
    requireBranchScope: true, branchId: branchScope,
    selectedAccountId, accountId: selectedAccountId, sourceType, fromDate, toDate, searchTerm: deferredSearch
  }), [entries, accountList, branchScope, selectedAccountId, sourceType, fromDate, toDate, deferredSearch]);
  const filteredRows = view.rows;
  const activeFilterCount = [selectedAccountId, sourceType, fromDate, toDate].filter(Boolean).length;
  const branchEntries = branchScope
    ? entries.filter(entry =>
        String(entry.branchId || '').trim() === branchScope &&
        (entry.status == null || String(entry.status).trim().toUpperCase() === 'POSTED'))
    : [];
  const sourceTypes = useMemo(() => [...new Set([
    ...STANDARD_SOURCE_TYPES,
    ...branchEntries.map(entry => String(entry.sourceType || ''))
  ].map(normalizeJournalSourceType).filter(Boolean))].sort(), [entries, branchScope]);
  const selectedEntryInScope = selectedEntry && branchScope &&
    String((selectedEntry as any).branchId || '').trim() === branchScope
    ? selectedEntry
    : null;
  const selectedEntryBalance = useMemo(() => selectedEntryInScope
    ? buildGeneralLedgerView([selectedEntryInScope as unknown as GeneralLedgerEntry], accountList, {
        requireBranchScope: true, branchId: branchScope
      }).stats
    : null, [selectedEntryInScope, accountList, branchScope]);
  const currencyLabel = currency || 'YER';

  const openFilters = () => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const hasPreviousDateFilter = Boolean(fromDate || toDate);
    setDraftFilters({
      accountId: selectedAccountId,
      sourceType,
      fromDate: fromDate || (!hasPreviousDateFilter ? today : ''),
      toDate: toDate || (!hasPreviousDateFilter ? today : '')
    });
    setDateRangeError('');
    setShowFilters(true);
  };

  const applyFilters = () => {
    if (draftFilters.fromDate && draftFilters.toDate && draftFilters.fromDate > draftFilters.toDate) {
      setDateRangeError('تاريخ «من تاريخ» يجب ألا يكون بعد تاريخ «إلى تاريخ».');
      return;
    }
    setSelectedAccountId(draftFilters.accountId);
    setSourceType(draftFilters.sourceType);
    setFromDate(draftFilters.fromDate);
    setToDate(draftFilters.toDate);
    setDateRangeError('');
    setShowFilters(false);
  };

  const resetFilters = () => {
    setSelectedAccountId('');
    setSourceType('');
    setFromDate('');
    setToDate('');
    setDateRangeError('');
    setShowFilters(false);
  };

  const handlePrintSelectedEntry = () => {
    if (!selectedEntryInScope) return;
    setPrintError('');
    try {
      const printWindow = window.open('', '_blank', 'width=900,height=700');
      if (!printWindow) {
        setPrintError('تعذر فتح نافذة الطباعة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.');
        return;
      }
      printWindow.document.open();
      printWindow.document.write(buildJournalEntryPrintHtml({
        date: formatDateEN(selectedEntryInScope.date), sourceType: selectedEntryInScope.sourceType,
        sourceId: selectedEntryInScope.sourceId, description: selectedEntryInScope.description,
        lines: selectedEntryInScope.lines, accounts: accountList
      }));
      printWindow.document.close();
      printWindow.focus();
      printWindow.print();
    } catch {
      setPrintError('تعذر تجهيز نافذة الطباعة. أغلق نافذة الطباعة وأعد المحاولة.');
    }
  };
  const openEntry = (entry: AccountingEntry) => { setPrintError(''); setSelectedEntry(entry); };

  const buildLedgerPdfData = async () => {
    const columns = ['التاريخ', 'المرجع', 'نوع القيد', 'الحساب', 'كود الحساب', 'البيان', 'مدين', 'دائن', 'الرصيد / الحالة'];
    const rows = filteredRows.map(row => [formatDateEN(row.date), formatJournalReference(row.sourceType, row.sourceId) || '—', formatJournalSourceTypeLabel(row.sourceType), row.accountName, row.accountCode, row.description || '—', row.debit > 0 ? formatAmount(row.debit) : '—', row.credit > 0 ? formatAmount(row.credit) : '—', selectedAccountId ? formatAmount(row.runningBalance || 0) + ' ' + currencyLabel : (row.entryBalanced ? 'متوازن' : 'غير متوازن')]);
    const totalDebit = view.stats.rowTotalDebit;
    const totalCredit = view.stats.rowTotalCredit;
    const rowDates = filteredRows.map(row => String(row.date || '').slice(0, 10)).filter(Boolean).sort();
    const names = await Promise.all([resolveReportPharmacyName(), resolveReportBranchName()]);
    const meta = { pharmacyName: names[0], branchName: names[1], startDate: fromDate || rowDates[0] || '', endDate: toDate || rowDates[rowDates.length - 1] || '', recordCount: filteredRows.length, currency: currencyLabel, timestampLabel: 'تاريخ التصدير', footerRow: ['الإجمالي', '', '', '', '', '', formatAmount(totalDebit), formatAmount(totalCredit), ''] };
    return { columns, rows, meta };
  };

  const handleExportLedgerPdf = async () => {
    try {
      const { columns, rows, meta } = await buildLedgerPdfData();
      await ExportService.exportToPDFFile('دفتر الأستاذ العام', columns, rows, 'general-ledger.pdf', meta);
      addToast('تم فتح تقرير دفتر الأستاذ بصيغة PDF', 'success');
    } catch (error) { addToast(error instanceof Error ? 'تعذر تصدير PDF: ' + error.message : 'تعذر تصدير PDF', 'error'); }
  };

  const handleShareLedgerPdf = async () => {
    try {
      const { columns, rows, meta } = await buildLedgerPdfData();
      const file = await ExportService.createPDFFile('دفتر الأستاذ العام', columns, rows, 'general-ledger.pdf', meta);
      const result = await ExportService.sharePDFFile(file, 'دفتر الأستاذ العام');
      if (result.status === 'shared') addToast('تمت مشاركة دفتر الأستاذ بصيغة PDF', 'success');
      else if (result.status === 'downloaded') addToast('تعذرت المشاركة؛ تم تنزيل ملف PDF', 'info');
    } catch (error) { addToast(error instanceof Error ? 'تعذرت مشاركة PDF: ' + error.message : 'تعذرت مشاركة PDF', 'error'); }
  };

  const BalanceStatus = ({ balanced, difference, tone = 'dark' }: { balanced: boolean; difference: number; tone?: 'dark' | 'light' }) => (
    <div className={`inline-flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs font-bold ${balanced
      ? (tone === 'dark' ? 'border-white/20 bg-white/10 text-white' : 'border-emerald-200 bg-emerald-50 text-[#1E4D4D]')
      : 'border-amber-200 bg-amber-100 text-amber-950'}`}>
      {balanced ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
      <span>{balanced ? 'النظام المحاسبي متوازن' : `يوجد عدم توازن — الفرق ${formatAmount(Math.abs(difference))} ${currencyLabel}`}</span>
    </div>
  );

  return (
    <div className="flex min-h-full w-full flex-col space-y-1.5 px-2 py-1.5 font-cairo sm:px-4 sm:py-3" dir="rtl">
      <header className="relative z-20 w-full shrink-0 rounded-xl border border-[#1E4D4D] bg-[#1E4D4D] px-3 py-3 text-white shadow-sm sm:px-4">
        <div className="flex w-full items-center justify-between gap-2">
          {onNavigate ? <ModuleBackButton onClick={() => onNavigate('dashboard')} variant="dark" /> : <span className="h-10 w-10 shrink-0" />}
          <div className="flex min-w-0 flex-1 items-center justify-center gap-2 whitespace-nowrap">
            <BookOpen size={21} className="shrink-0 text-white" />
            <h2 className="whitespace-nowrap text-center text-base font-black leading-none tracking-tight text-white sm:text-xl">دفتر الأستاذ العام</h2>
          </div>
          <div className="relative shrink-0">
            <button type="button" aria-label="المزيد من الخيارات" aria-expanded={isMoreMenuOpen} aria-haspopup="menu" onClick={() => setIsMoreMenuOpen(current => !current)} className="relative flex h-10 w-10 items-center justify-center rounded-xl text-white transition-colors hover:bg-white/10">
              <MoreVertical size={21} className="text-white" />
              {activeFilterCount > 0 && <span className="absolute -left-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-white px-1 text-[10px] font-black text-[#1E4D4D]">{activeFilterCount}</span>}
            </button>
            {isMoreMenuOpen && <>
              <button type="button" aria-label="إغلاق القائمة" className="fixed inset-0 z-40 cursor-default" onClick={() => setIsMoreMenuOpen(false)} />
              <div role="menu" aria-label="خيارات دفتر الأستاذ" className="absolute left-0 top-full z-50 mt-2 w-52 overflow-hidden rounded-xl border border-slate-100 bg-white py-1 text-slate-700 shadow-xl">
                <button type="button" role="menuitem" onClick={() => { setIsMoreMenuOpen(false); openFilters(); }} className="flex w-full items-center gap-3 px-3 py-3 text-right text-xs font-bold text-slate-700 hover:bg-slate-50">
                  <Filter size={16} /> <span>تصفية القيود</span>
                  {activeFilterCount > 0 && <span className="mr-auto rounded-full bg-[#1E4D4D] px-2 py-0.5 text-[10px] text-white">{activeFilterCount}</span>}
                </button>
                <button type="button" role="menuitem" onClick={() => { setIsMoreMenuOpen(false); void handleShareLedgerPdf(); }} className="flex w-full items-center gap-3 px-3 py-3 text-right text-xs font-bold text-slate-700 hover:bg-slate-50"><Share2 size={16} /> مشاركة</button>
                <button type="button" role="menuitem" onClick={() => { setIsMoreMenuOpen(false); void handleExportLedgerPdf(); }} className="flex w-full items-center gap-3 px-3 py-3 text-right text-xs font-bold text-slate-700 hover:bg-slate-50">
                  <svg viewBox="0 0 40 40" className="h-6 w-6 shrink-0" direction="ltr" aria-hidden="true" focusable="false">
                    <circle cx="20" cy="20" r="18.2" fill="#FFFFFF" stroke="#DC2626" strokeWidth="1.6" />
                    <path d="M13.5 9.5h8.5l4.5 4.5v16.5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-19a2 2 0 0 1 2-2z" fill="#DC2626" />
                    <path d="M22 9.5v4.5h4.5z" fill="#FCA5A5" />
                    <rect x="11.5" y="19.5" width="17" height="7.5" rx="1.5" fill="#FFFFFF" />
                    <text x="20" y="25.2" textAnchor="middle" fill="#DC2626" fontSize="6.2" fontWeight="900" fontFamily="sans-serif">PDF</text>
                  </svg>
                  <span>تصدير</span>
                </button>
              </div>
            </>}
          </div>
        </div>
        <div className="mt-2 flex justify-center">
          <BalanceStatus balanced={view.stats.isBalanced} difference={view.stats.difference} tone="dark" />
        </div>
      </header>

      <section className="shrink-0 overflow-visible rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="px-2.5 py-1.5">
          <input className="h-10 w-full min-w-0 rounded-xl border border-slate-200 bg-white px-4 text-right text-xs font-bold text-slate-800 outline-none placeholder:text-[11px] placeholder:text-slate-400 focus:border-[#1E4D4D] focus:ring-2 focus:ring-[#1E4D4D]/10" placeholder="ابحث بالمرجع الحساب البيان..." value={searchTerm} onChange={event => setSearchTerm(event.target.value)} />
        </div>
      </section>

      <AnimatePresence>
        {showFilters && <Modal isOpen={showFilters} onClose={() => setShowFilters(false)} title="تصفية القيود" maxWidth="sm:max-w-lg" noPadding positionClass="items-center">
          <div className="space-y-2.5 px-4 pt-1.5 pb-3 font-cairo" dir="rtl">
            <label className="flex flex-col gap-1.5 text-xs font-bold text-slate-600">الحساب
              <select value={draftFilters.accountId} onChange={event => setDraftFilters(current => ({ ...current, accountId: event.target.value }))} className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-right text-sm text-slate-800">
                <option value="">جميع الحسابات</option>
                {accountList.map(account => { const id = extractCanonicalAccountCode(account.code || account.id); return id ? <option key={id} value={id}>{account.name || id} — {id}</option> : null; })}
              </select>
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-bold text-slate-600">نوع القيد
              <select value={draftFilters.sourceType} onChange={event => setDraftFilters(current => ({ ...current, sourceType: event.target.value }))} className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-right text-sm text-slate-800">
                <option value="">جميع الأنواع</option>
                {sourceTypes.map(type => <option key={type} value={type}>{formatJournalSourceTypeLabel(type)}</option>)}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex min-w-0 flex-col gap-1.5 text-xs font-bold text-slate-600">من تاريخ
                <span className="relative flex h-10 items-center justify-between rounded-xl border border-slate-200 bg-white px-2.5">
                  <span dir="ltr" className="tabular-nums text-xs font-semibold text-slate-700">{draftFilters.fromDate ? draftFilters.fromDate.replace(/-/g, '/') : 'اختر التاريخ'}</span>
                  <Calendar size={16} className="shrink-0 text-slate-400" />
                  <input type="date" dir="ltr" value={draftFilters.fromDate} onChange={event => { setDraftFilters(current => ({ ...current, fromDate: event.target.value })); setDateRangeError(''); }} className="absolute inset-0 h-full w-full cursor-pointer opacity-0" aria-label="من تاريخ" />
                </span>
              </label>
              <label className="flex min-w-0 flex-col gap-1.5 text-xs font-bold text-slate-600">إلى تاريخ
                <span className="relative flex h-10 items-center justify-between rounded-xl border border-slate-200 bg-white px-2.5">
                  <span dir="ltr" className="tabular-nums text-xs font-semibold text-slate-700">{draftFilters.toDate ? draftFilters.toDate.replace(/-/g, '/') : 'اختر التاريخ'}</span>
                  <Calendar size={16} className="shrink-0 text-slate-400" />
                  <input type="date" dir="ltr" value={draftFilters.toDate} onChange={event => { setDraftFilters(current => ({ ...current, toDate: event.target.value })); setDateRangeError(''); }} className="absolute inset-0 h-full w-full cursor-pointer opacity-0" aria-label="إلى تاريخ" />
                </span>
              </label>
            </div>
            {dateRangeError && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">{dateRangeError}</p>}
            <div className="grid grid-cols-2 gap-2 border-t border-slate-100 pt-2.5">
              <button type="button" onClick={resetFilters} className="h-10 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs font-bold text-slate-700 hover:bg-slate-100">إعادة الضبط</button>
              <button type="button" onClick={applyFilters} className="h-10 rounded-xl bg-[#1E4D4D] px-3 text-xs font-black text-white hover:bg-[#163f3f]">تطبيق</button>
            </div>
          </div>
        </Modal>}
      </AnimatePresence>
      <section className="flex min-h-[420px] flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="min-h-0 flex-1 overflow-hidden">
          {filteredRows.length ? <div className="h-full overflow-x-auto"><div className="min-w-[1080px]">
            <div className="grid h-12 grid-cols-[minmax(135px,0.9fr)_minmax(190px,1.1fr)_minmax(220px,1.3fr)_minmax(145px,0.9fr)_minmax(145px,0.9fr)_minmax(155px,0.9fr)] items-center gap-3 border-b border-[#1E4D4D] bg-[#1E4D4D] px-4 text-center text-[11px] font-black text-white">
              <div className="!bg-[#1E4D4D] !text-white !py-1.5 text-[11px] font-black">التاريخ / المرجع / النوع</div><div className="!bg-[#1E4D4D] !text-white !py-1.5 text-center text-[11px] font-black">الحساب وكوده</div><div className="!bg-[#1E4D4D] !text-white !py-1.5 text-[11px] font-black">البيان</div><div className="!bg-[#1E4D4D] !text-white !py-1.5 text-[11px] font-black">مدين</div><div className="!bg-[#1E4D4D] !text-white !py-1.5 text-[11px] font-black">دائن</div><div className="!bg-[#1E4D4D] !text-white !py-1.5 text-[11px] font-black">{selectedAccountId ? 'الرصيد التراكمي' : 'حالة القيد'}</div>
            </div>
            <List direction="rtl" height={Math.min(560, Math.max(filteredRows.length * 116, 160))} itemCount={filteredRows.length} itemSize={116} width="100%">
              {({ index, style }) => { const row = filteredRows[index]!; return <button key={row.id} type="button" style={style} onClick={() => openEntry(row.entry as unknown as AccountingEntry)} className="grid w-full grid-cols-[minmax(135px,0.9fr)_minmax(190px,1.1fr)_minmax(220px,1.3fr)_minmax(145px,0.9fr)_minmax(145px,0.9fr)_minmax(155px,0.9fr)] items-center gap-3 border-b border-slate-100 bg-white px-4 py-2 text-right transition-colors hover:bg-slate-50/70">
                <div className="flex min-w-0 flex-col items-center gap-1 text-center text-xs"><span className="font-bold text-slate-700">{formatDateEN(row.date)}</span><span dir="ltr" className="max-w-full break-all text-center font-bold text-slate-600">{formatJournalReference(row.sourceType, row.sourceId) || '—'}</span><span className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[10px] text-slate-700">{formatJournalSourceTypeLabel(row.sourceType)}</span></div>
                <div className="min-w-0 text-center"><p className="break-words text-center text-sm font-black text-[#1E4D4D]">{row.accountName}</p><p dir="ltr" className="mt-1 break-all text-center text-xs text-slate-500">{row.accountCode}</p></div>
                <p className="min-w-0 whitespace-pre-wrap break-words text-center text-sm leading-relaxed text-slate-700">{row.description || '—'}</p>
                <div className="text-center">{row.debit > 0 ? <b dir="ltr" className="break-words text-sm tabular-nums text-slate-800">{formatAmount(row.debit)} {currencyLabel}</b> : <span className="text-sm text-slate-400">—</span>}</div>
                <div className="text-center">{row.credit > 0 ? <b dir="ltr" className="break-words text-sm tabular-nums text-slate-800">{formatAmount(row.credit)} {currencyLabel}</b> : <span className="text-sm text-slate-400">—</span>}</div>
                <div className="text-center">{selectedAccountId ? <b dir="ltr" className="break-words text-sm tabular-nums text-slate-800">{formatAmount(row.runningBalance || 0)} {currencyLabel}</b> : <span className={row.entryBalanced ? 'inline-flex rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-bold text-slate-700' : 'inline-flex rounded-lg border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-bold text-amber-900'}>{row.entryBalanced ? 'متوازن' : 'غير متوازن'}</span>}</div>
              </button>; }}
            </List>
          </div></div> : <div className="flex min-h-[360px] flex-col items-center justify-center space-y-3 p-8 text-center"><div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-slate-100 bg-slate-50 text-slate-500"><FileText size={30} /></div><h3 className="text-base font-black text-[#1E4D4D]">لا توجد قيود مطابقة</h3><p className="max-w-md text-xs font-semibold text-slate-400">عدّل البحث أو الفلاتر لعرض قيود دفتر الأستاذ.</p></div>}
        </div>
        <footer className="z-10 flex shrink-0 flex-col gap-3 border-t border-slate-200/80 bg-slate-50 px-3 py-3 sm:px-6">
          <div className="flex w-full items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#1E4D4D] text-emerald-200"><TrendingUp size={18} /></div>
            <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <p className="whitespace-nowrap text-xs font-black text-slate-600">دائن / مدين</p>
              <p className="whitespace-nowrap text-xs font-black tabular-nums text-[#1E4D4D] sm:text-sm" dir="ltr">{formatAmount(view.stats.rowTotalCredit)} / {formatAmount(view.stats.rowTotalDebit)} {currencyLabel}</p>
            </div>
          </div>
          <div className="grid w-full grid-cols-3 gap-2">
            <div className="rounded-xl border border-slate-200 bg-white px-2 py-2 text-center">
              <p className="whitespace-nowrap text-[11px] font-bold leading-relaxed text-slate-500">إجمالي القيود</p>
              <p className="mt-1 text-sm font-black tabular-nums text-[#1E4D4D]">{view.stats.entryCount}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-2 py-2 text-center">
              <p className="whitespace-nowrap text-[11px] font-bold leading-relaxed text-slate-500">الصفوف</p>
              <p className="mt-1 text-sm font-black tabular-nums text-[#1E4D4D]">{filteredRows.length}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-2 py-2 text-center">
              <p className="whitespace-nowrap text-[11px] font-bold leading-relaxed text-slate-500">غير متوازن</p>
              <p className="mt-1 text-sm font-black tabular-nums text-[#1E4D4D]">{view.stats.unbalancedEntryCount}</p>
            </div>
          </div>
        </footer>
      </section>
      <AnimatePresence>{selectedEntryInScope && <Modal isOpen={!!selectedEntryInScope} onClose={() => setSelectedEntry(null)} title="تفاصيل القيد المحاسبي" noPadding>
        <div className="flex h-[80vh] flex-col font-sans" dir="rtl">
          <div className="space-y-5 overflow-y-auto p-4 sm:p-7">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4"><p className="text-[11px] font-black text-slate-400">تاريخ القيد</p><p className="text-sm font-black text-[#1E4D4D]">{formatDateEN(selectedEntryInScope.date)}</p></div>
              <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4"><p className="text-[11px] font-black text-slate-400">المرجع / نوع المصدر</p><p className="text-sm font-black text-[#1E4D4D]">{formatJournalReference(selectedEntryInScope.sourceType, selectedEntryInScope.sourceId)}</p><p className="text-xs text-slate-500">{formatJournalSourceTypeLabel(selectedEntryInScope.sourceType)}</p></div>
            </div>
            <div className="rounded-2xl border border-slate-100 bg-white p-4"><p className="mb-2 text-[11px] font-black text-slate-400">البيان المحاسبي</p><p className="break-words text-sm font-bold text-[#1E4D4D]">{selectedEntryInScope.description || '—'}</p></div>
            <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-xs font-black text-slate-500">تفاصيل الحسابات (Double Entry)</h4><BalanceStatus balanced={!!selectedEntryBalance?.isBalanced} difference={selectedEntryBalance?.difference ?? 0} tone="light" /></div>
            <div className="overflow-x-auto rounded-2xl border border-slate-200"><table className="w-full min-w-[480px] text-right text-xs">
              <thead className="bg-slate-50 text-slate-600"><tr><th className="p-3">الحساب</th><th className="p-3 text-center">مدين</th><th className="p-3 text-center">دائن</th></tr></thead>
              <tbody className="divide-y divide-slate-100">{selectedEntryInScope.lines.map((line, index) => <tr key={line.id || index}><td className="p-3"><b className="block break-words text-[#1E4D4D]">{resolveJournalAccountName(line.accountId, accountList, line.accountName)}</b><span className="break-all text-slate-500">كود: {extractCanonicalAccountCode(line.accountId)}</span></td><td className="p-3 text-center tabular-nums text-slate-800" dir="ltr">{line.debit > 0 ? formatAmount(line.debit) : '—'}</td><td className="p-3 text-center tabular-nums text-slate-800" dir="ltr">{line.credit > 0 ? formatAmount(line.credit) : '—'}</td></tr>)}</tbody>
              <tfoot className="border-t border-slate-200 bg-slate-50 font-black"><tr><td className="p-3">الإجمالي</td><td className="p-3 text-center" dir="ltr">{formatAmount(selectedEntryInScope.lines.reduce((sum, line) => sum + Number(line.debit || 0), 0))}</td><td className="p-3 text-center" dir="ltr">{formatAmount(selectedEntryInScope.lines.reduce((sum, line) => sum + Number(line.credit || 0), 0))}</td></tr></tfoot>
            </table></div>
            {printError && <p role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-900">{printError}</p>}
          </div>
          <div className="flex shrink-0 gap-3 border-t border-slate-100 bg-slate-50/50 p-4"><Button variant="neutral" className="flex-1 !rounded-xl" onClick={() => setSelectedEntry(null)}>إغلاق</Button><Button variant="primary" className="flex-1 !rounded-xl shadow-md" onClick={handlePrintSelectedEntry}>طباعة القيد</Button></div>
        </div>
      </Modal>}</AnimatePresence>
    </div>
  );
};
export default AccountingModule;
