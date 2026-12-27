import React, { useDeferredValue, useMemo, useState } from 'react';
import { useAccounting, useUI } from '@/contexts/AppContext';
import { AccountingEntry } from '@/types';
import { Button, Modal } from '@/components/shared/SharedUI';
import { FileText, Filter, Layers, TrendingUp, CheckCircle2, AlertTriangle } from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import { ModuleBackButton } from '@/components/shared/ModuleBackButton';
import {
  buildJournalEntryPrintHtml, extractCanonicalAccountCode, formatJournalReference,
  formatJournalSourceTypeLabel, resolveJournalAccountName
} from '../utils/journalDisplay';
import { buildGeneralLedgerView, GeneralLedgerAccount, GeneralLedgerEntry, GeneralLedgerRow } from '../utils/generalLedgerView';
import { formatDateEN } from '@/utils/dateFormat';

interface AccountingModuleProps { onNavigate?: (view: string) => void; }
const formatAmount = (value: number) => Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });

const AccountingModule: React.FC<AccountingModuleProps> = ({ onNavigate }) => {
  const { journalEntries, accounts } = useAccounting();
  const { currency } = useUI();
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearch = useDeferredValue(searchTerm);
  const [selectedEntry, setSelectedEntry] = useState<AccountingEntry | null>(null);
  const [showFullArchive, setShowFullArchive] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [sourceType, setSourceType] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [printError, setPrintError] = useState('');
  const accountList = accounts as unknown as GeneralLedgerAccount[];
  const entries = journalEntries as unknown as GeneralLedgerEntry[];
  const view = useMemo(() => buildGeneralLedgerView(entries, accountList, {
    selectedAccountId, accountId: selectedAccountId, sourceType, fromDate, toDate, searchTerm: deferredSearch
  }), [entries, accountList, selectedAccountId, sourceType, fromDate, toDate, deferredSearch]);
  const filteredRows = useMemo(
    () => showFullArchive || deferredSearch.trim() || selectedAccountId || sourceType || fromDate || toDate
      ? view.rows : view.rows.slice(0, 500),
    [view.rows, showFullArchive, deferredSearch, selectedAccountId, sourceType, fromDate, toDate]
  );
  const activeFilterCount = [selectedAccountId, sourceType, fromDate, toDate].filter(Boolean).length;
  const sourceTypes = [...new Set(entries.map(entry => String(entry.sourceType || '').toUpperCase()).filter(Boolean))].sort();
  const currencyLabel = currency || 'YER';

  const handlePrintSelectedEntry = () => {
    if (!selectedEntry) return;
    setPrintError('');
    try {
      const printWindow = window.open('', '_blank', 'width=900,height=700');
      if (!printWindow) {
        setPrintError('تعذر فتح نافذة الطباعة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.');
        return;
      }
      printWindow.document.open();
      printWindow.document.write(buildJournalEntryPrintHtml({
        date: formatDateEN(selectedEntry.date), sourceType: selectedEntry.sourceType,
        sourceId: selectedEntry.sourceId, description: selectedEntry.description,
        lines: selectedEntry.lines, accounts: accountList
      }));
      printWindow.document.close();
      printWindow.focus();
      printWindow.print();
    } catch {
      setPrintError('تعذر تجهيز نافذة الطباعة. أغلق نافذة الطباعة وأعد المحاولة.');
    }
  };
  const openEntry = (entry: AccountingEntry) => { setPrintError(''); setSelectedEntry(entry); };

  const BalanceStatus = ({ balanced, difference }: { balanced: boolean; difference: number }) => (
    <div className={`inline-flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs font-bold ${balanced
      ? 'border-slate-200 bg-slate-50 text-slate-700' : 'border-amber-300 bg-amber-50 text-amber-900'}`}>
      {balanced ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
      <span>{balanced ? 'النظام المحاسبي متوازن' : `يوجد عدم توازن — الفرق ${formatAmount(Math.abs(difference))} ${currencyLabel}`}</span>
    </div>
  );

  const RowContent = ({ row }: { row: GeneralLedgerRow }) => (
    <>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-bold text-slate-700">{formatDateEN(row.date)}</span>
        <span className="font-bold text-slate-600">{formatJournalReference(row.sourceType, row.sourceId) || '—'}</span>
        <span className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-slate-700">{formatJournalSourceTypeLabel(row.sourceType)}</span>
      </div>
      <div className="min-w-0">
        <p className="break-words text-sm font-black text-[#1E4D4D]">{row.accountName}</p>
        <p className="mt-1 break-all text-xs text-slate-500">كود الحساب: {row.accountCode}</p>
      </div>
      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-700">{row.description || '—'}</p>
      <div className="flex flex-wrap items-center gap-2">
        {row.debit > 0 && <span className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-bold text-slate-800"><span>مدين</span><b dir="ltr" className="tabular-nums">{formatAmount(row.debit)} {currencyLabel}</b></span>}
        {row.credit > 0 && <span className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-bold text-slate-800"><span>دائن</span><b dir="ltr" className="tabular-nums">{formatAmount(row.credit)} {currencyLabel}</b></span>}
        {row.debit === 0 && row.credit === 0 && <span className="text-sm text-slate-500">—</span>}
      </div>
    </>
  );

  return (
    <div className="flex min-h-full w-full flex-col space-y-4 px-2 py-2 font-cairo sm:px-4 sm:py-4" dir="rtl">
      <header className="w-full shrink-0 overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm">
        <div className="flex flex-col gap-3 border-b border-slate-100 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            {onNavigate && <ModuleBackButton onClick={() => onNavigate('dashboard')} />}
            <div className="min-w-0"><h2 className="text-xl font-black text-[#1E4D4D] sm:text-2xl">دفتر الأستاذ العام</h2><p className="mt-0.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">General Ledger & Journal Entries</p></div>
          </div>
          <BalanceStatus balanced={view.stats.isBalanced} difference={view.stats.difference} />
        </div>
        <div className="flex flex-col gap-3 bg-slate-50/50 px-4 py-3.5 md:flex-row md:items-center md:px-6">
          <input className="h-11 w-full min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-4 text-right text-xs font-bold text-slate-800 outline-none placeholder:text-slate-400 focus:border-[#1E4D4D] focus:ring-2 focus:ring-[#1E4D4D]/10"
            placeholder="ابحث بالمرجع أو الحساب أو نوع القيد أو البيان..." value={searchTerm} onChange={event => setSearchTerm(event.target.value)} />
          <div className="flex w-full flex-wrap items-center justify-end gap-2 md:w-auto">
            <button type="button" onClick={() => setShowFullArchive(value => !value)} className={`flex h-11 items-center gap-2 rounded-xl border px-4 text-xs font-bold ${showFullArchive ? 'border-[#1E4D4D] bg-[#1E4D4D] text-white' : 'border-slate-200 bg-white text-slate-600'}`}><Layers size={14} />{showFullArchive ? 'الأرشيف الكامل' : 'عرض المعاملات الأخيرة'}</button>
            <button type="button" onClick={() => setShowFilters(value => !value)} aria-expanded={showFilters} className="relative flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600" title="تصفية">
              <Filter size={16} />{activeFilterCount > 0 && <span className="absolute -left-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-[#1E4D4D] px-1 text-[10px] font-black text-white">{activeFilterCount}</span>}
            </button>
          </div>
        </div>
        {showFilters && <div className="grid grid-cols-1 gap-3 border-t border-slate-100 bg-white px-4 py-4 sm:grid-cols-2 md:grid-cols-4 md:px-6">
          <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">الحساب
            <select value={selectedAccountId} onChange={event => setSelectedAccountId(event.target.value)} className="h-10 rounded-lg border border-slate-200 bg-white px-2 text-right">
              <option value="">جميع الحسابات</option>
              {accountList.map(account => { const id = extractCanonicalAccountCode(account.code || account.id); return id ? <option key={id} value={id}>{account.name || id} — {id}</option> : null; })}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">نوع القيد
            <select value={sourceType} onChange={event => setSourceType(event.target.value)} className="h-10 rounded-lg border border-slate-200 bg-white px-2 text-right">
              <option value="">جميع الأنواع</option>{sourceTypes.map(type => <option key={type} value={type}>{formatJournalSourceTypeLabel(type)}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">من تاريخ
            <input type="date" value={fromDate} onChange={event => setFromDate(event.target.value)} className="h-10 rounded-lg border border-slate-200 bg-white px-2" />
          </label>
          <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">إلى تاريخ
            <input type="date" value={toDate} onChange={event => setToDate(event.target.value)} className="h-10 rounded-lg border border-slate-200 bg-white px-2" />
          </label>
          <div className="flex items-end sm:col-span-2 md:col-span-4"><button type="button" onClick={() => { setSelectedAccountId(''); setSourceType(''); setFromDate(''); setToDate(''); setSearchTerm(''); }} className="h-10 rounded-lg border border-slate-200 bg-slate-50 px-4 text-xs font-bold text-slate-700">إعادة ضبط الفلاتر</button></div>
        </div>}
      </header>

      <section className="flex min-h-[420px] flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm">
        <div className="hidden h-12 shrink-0 grid-cols-[minmax(125px,0.9fr)_minmax(150px,1fr)_minmax(170px,1.3fr)_minmax(170px,1fr)_minmax(150px,0.8fr)] items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 text-[11px] font-black text-slate-500 md:grid">
          <div>التاريخ / المرجع / النوع</div><div>الحساب وكوده</div><div>البيان</div><div>المبالغ</div><div>{selectedAccountId ? 'الرصيد التراكمي' : 'حالة القيد'}</div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {filteredRows.length ? <div className="divide-y divide-slate-100">
            {filteredRows.map(row => <button key={row.id} type="button" onClick={() => openEntry(row.entry as AccountingEntry)} className="block w-full bg-white p-4 text-right transition-colors hover:bg-slate-50/70">
              <div className="space-y-3 md:hidden"><RowContent row={row} />
                <div className="border-t border-slate-100 pt-2">{selectedAccountId ? <div className="flex justify-between text-sm"><span className="font-semibold text-slate-500">الرصيد التراكمي</span><b dir="ltr" className="tabular-nums">{formatAmount(row.runningBalance || 0)} {currencyLabel}</b></div> : <span className={`rounded-lg border px-2 py-1 text-xs font-bold ${row.entryBalanced ? 'border-slate-200 bg-slate-50 text-slate-700' : 'border-amber-300 bg-amber-50 text-amber-900'}`}>{row.entryBalanced ? 'متوازن' : 'غير متوازن'}</span>}</div>
              </div>
              <div className="hidden md:grid md:grid-cols-[minmax(125px,0.9fr)_minmax(150px,1fr)_minmax(170px,1.3fr)_minmax(170px,1fr)_minmax(150px,0.8fr)] md:items-center md:gap-3">
                <RowContent row={row} />
                <div>{selectedAccountId ? <b dir="ltr" className="tabular-nums text-sm text-slate-800">{formatAmount(row.runningBalance || 0)} {currencyLabel}</b> : <span className={`rounded-lg border px-2 py-1 text-xs font-bold ${row.entryBalanced ? 'border-slate-200 bg-slate-50 text-slate-700' : 'border-amber-300 bg-amber-50 text-amber-900'}`}>{row.entryBalanced ? 'متوازن' : 'غير متوازن'}</span>}</div>
              </div>
            </button>)}
          </div> : <div className="flex min-h-[360px] flex-col items-center justify-center space-y-3 p-8 text-center"><div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-slate-100 bg-slate-50 text-slate-500"><FileText size={30} /></div><h3 className="text-base font-black text-[#1E4D4D]">لا توجد قيود مطابقة</h3><p className="max-w-md text-xs font-semibold text-slate-400">عدّل البحث أو الفلاتر لعرض قيود دفتر الأستاذ.</p></div>}
        </div>
        <footer className="z-10 flex shrink-0 flex-col justify-between gap-4 border-t border-slate-200/80 bg-slate-50 px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:px-6">
          <div className="flex items-center gap-3"><div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#1E4D4D] text-emerald-200"><TrendingUp size={18} /></div><div><p className="text-[10px] font-black text-slate-400">إجمالي المدين / الدائن للقيود المطابقة</p><p className="text-sm font-black text-[#1E4D4D]" dir="ltr">{formatAmount(view.stats.totalDebit)} / {formatAmount(view.stats.totalCredit)} {currencyLabel}</p></div></div>
          <div className="flex flex-wrap items-center gap-3 text-xs font-bold text-slate-600"><span>إجمالي القيود: <b className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[#1E4D4D]">{view.stats.entryCount}</b></span><span>الصفوف المعروضة: <b className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[#1E4D4D]">{filteredRows.length}</b></span><span>غير متوازن: <b className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[#1E4D4D]">{view.stats.unbalancedEntryCount}</b></span></div>
        </footer>
      </section>

      <AnimatePresence>{selectedEntry && <Modal isOpen={!!selectedEntry} onClose={() => setSelectedEntry(null)} title="تفاصيل القيد المحاسبي" noPadding>
        <div className="flex h-[80vh] flex-col font-sans" dir="rtl">
          <div className="space-y-5 overflow-y-auto p-4 sm:p-7">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4"><p className="text-[11px] font-black text-slate-400">تاريخ القيد</p><p className="text-sm font-black text-[#1E4D4D]">{formatDateEN(selectedEntry.date)}</p></div>
              <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4"><p className="text-[11px] font-black text-slate-400">المرجع / نوع المصدر</p><p className="text-sm font-black text-[#1E4D4D]">{formatJournalReference(selectedEntry.sourceType, selectedEntry.sourceId)}</p><p className="text-xs text-slate-500">{formatJournalSourceTypeLabel(selectedEntry.sourceType)}</p></div>
            </div>
            <div className="rounded-2xl border border-slate-100 bg-white p-4"><p className="mb-2 text-[11px] font-black text-slate-400">البيان المحاسبي</p><p className="break-words text-sm font-bold text-[#1E4D4D]">{selectedEntry.description || '—'}</p></div>
            <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-xs font-black text-slate-500">تفاصيل الحسابات (Double Entry)</h4><BalanceStatus balanced={buildGeneralLedgerView([selectedEntry as unknown as GeneralLedgerEntry], accountList).stats.isBalanced} difference={buildGeneralLedgerView([selectedEntry as unknown as GeneralLedgerEntry], accountList).stats.difference} /></div>
            <div className="overflow-x-auto rounded-2xl border border-slate-200"><table className="w-full min-w-[480px] text-right text-xs">
              <thead className="bg-slate-50 text-slate-600"><tr><th className="p-3">الحساب</th><th className="p-3 text-center">مدين</th><th className="p-3 text-center">دائن</th></tr></thead>
              <tbody className="divide-y divide-slate-100">{selectedEntry.lines.map((line, index) => <tr key={line.id || index}><td className="p-3"><b className="block break-words text-[#1E4D4D]">{resolveJournalAccountName(line.accountId, accountList, line.accountName)}</b><span className="break-all text-slate-500">كود: {extractCanonicalAccountCode(line.accountId)}</span></td><td className="p-3 text-center tabular-nums text-slate-800" dir="ltr">{line.debit > 0 ? formatAmount(line.debit) : '—'}</td><td className="p-3 text-center tabular-nums text-slate-800" dir="ltr">{line.credit > 0 ? formatAmount(line.credit) : '—'}</td></tr>)}</tbody>
              <tfoot className="border-t border-slate-200 bg-slate-50 font-black"><tr><td className="p-3">الإجمالي</td><td className="p-3 text-center" dir="ltr">{formatAmount(selectedEntry.lines.reduce((sum, line) => sum + Number(line.debit || 0), 0))}</td><td className="p-3 text-center" dir="ltr">{formatAmount(selectedEntry.lines.reduce((sum, line) => sum + Number(line.credit || 0), 0))}</td></tr></tfoot>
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
