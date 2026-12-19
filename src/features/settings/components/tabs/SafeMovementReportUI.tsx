import React, { useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Search } from 'lucide-react';

type Movement = {
  id: string;
  date: string;
  amount: number;
  direction: 'in' | 'out';
  note: string;
  balance: number;
};

interface SafeMovementReportUIProps {
  user?: { name?: string; username?: string } | null;
  movements: Movement[];
  balance: number;
}


const formatAmount = (value: number) => new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
}).format(value);

export function normalizeReportDate(value: string): string | null {
  const match = /^([0-9]{4})[/-]([0-9]{2})[/-]([0-9]{2})$/.exec(String(value || '').trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12) return null;

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) return null;

  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function filterReportMovements(
  sourceMovements: Movement[],
  filters: { search: string; direction: 'all' | 'in' | 'out'; fromDate: string; toDate: string }
): Movement[] {
  const normalizedFromDate = normalizeReportDate(filters.fromDate);
  const normalizedToDate = normalizeReportDate(filters.toDate);

  return sourceMovements.filter((item) => {
    const matchesSearch = !filters.search || item.note.toLowerCase().includes(filters.search.toLowerCase()) || item.id.toLowerCase().includes(filters.search.toLowerCase());
    const matchesDirection = filters.direction === 'all' || item.direction === filters.direction;
    const movementDate = normalizeReportDate(item.date.slice(0, 10));
    const matchesFrom = !normalizedFromDate || Boolean(movementDate && movementDate >= normalizedFromDate);
    const matchesTo = !normalizedToDate || Boolean(movementDate && movementDate <= normalizedToDate);
    return matchesSearch && matchesDirection && matchesFrom && matchesTo;
  });
}

const SafeMovementReportUI: React.FC<SafeMovementReportUIProps> = ({ user, movements: sourceMovements, balance }) => {
  const [search, setSearch] = useState('');
  const [direction, setDirection] = useState<'all' | 'in' | 'out'>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const movements = useMemo(
    () => filterReportMovements(sourceMovements, { search, direction, fromDate, toDate }),
    [sourceMovements, search, direction, fromDate, toDate]
  );

  const currentBalance = balance;

  return (
    <section dir="rtl" className="space-y-4 pb-24 font-cairo text-right">
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          .safe-report-print, .safe-report-print * { visibility: visible !important; }
          .safe-report-print { position: absolute; inset: 0; width: 100%; padding: 16px; }
          .safe-report-no-print { display: none !important; }
        }
      `}</style>
      <div className="safe-report-no-print rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">
        تعرض هذه الشاشة الحركات المسجلة المرتبطة بالمستخدم أو الصندوق. صافي الحركات لا يمثل رصيداً افتتاحياً أو رصيداً محاسبياً معتمداً.
      </div>

      <div className="safe-report-no-print grid grid-cols-1 gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm md:grid-cols-4">
        <label className="relative md:col-span-2"><span className="mb-1.5 block text-xs font-bold text-slate-600">بحث في البيان أو المرجع</span><Search className="absolute right-3 top-9 h-4 w-4 text-slate-400" /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="اكتب كلمة للبحث..." className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2.5 pl-3 pr-9 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white" /></label>
        <label><span className="mb-1.5 block text-xs font-bold text-slate-600">نوع الحركة</span><select value={direction} onChange={(e) => setDirection(e.target.value as 'all' | 'in' | 'out')} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-[#1E4D4D]"><option value="all">كل الحركات</option><option value="in">مقبوضات</option><option value="out">مصروفات</option></select></label>
        <div className="grid grid-cols-2 gap-2">
          <label>
            <span className="mb-1.5 block text-xs font-bold text-slate-600">من تاريخ</span>
            <input type="text" dir="ltr" inputMode="numeric" placeholder="YYYY/MM/DD" aria-label="من تاريخ" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="w-full min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-2 py-2.5 text-left text-xs outline-none focus:border-[#1E4D4D]" />
          </label>
          <label>
            <span className="mb-1.5 block text-xs font-bold text-slate-600">إلى تاريخ</span>
            <input type="text" dir="ltr" inputMode="numeric" placeholder="YYYY/MM/DD" aria-label="إلى تاريخ" value={toDate} onChange={(e) => setToDate(e.target.value)} className="w-full min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-2 py-2.5 text-left text-xs outline-none focus:border-[#1E4D4D]" />
          </label>
        </div>
      </div>

      <div className="safe-report-print space-y-3">
        <div className="hidden items-center justify-between print:flex"><h1 className="text-lg font-bold">تقرير حركة الصندوق</h1><span className="text-sm">{user?.name || user?.username || ''}</span></div>
        <div className="hidden print:block text-xs text-slate-500">صافي الحركات المسجلة ضمن السجلات المرتبطة.</div>
        <div className={`hidden overflow-hidden rounded-2xl md:block print:block ${movements.length > 0 ? 'border border-slate-200 bg-white' : ''}`}>
          <table className="w-full border-collapse text-right">
            <thead className="bg-slate-50 text-xs font-bold text-slate-600"><tr><th className="p-3">التاريخ</th><th className="p-3">المبلغ</th><th className="p-3">الملاحظات / البيان</th><th className="p-3">الرصيد التراكمي</th></tr></thead>
            <tbody>{movements.map((item) => <tr key={item.id} className="border-t border-slate-100 text-xs"><td className="p-3 text-slate-600" dir="ltr">{item.date}</td><td className={`p-3 font-extrabold ${item.direction === 'in' ? 'text-emerald-700' : 'text-rose-600'}`} dir="ltr">{item.direction === 'in' ? '+' : '−'}{formatAmount(item.amount)}</td><td className="p-3 text-slate-700">{item.note}</td><td className="p-3 font-bold text-slate-800" dir="ltr">{formatAmount(item.balance)}</td></tr>)}</tbody>
          </table>
          {movements.length === 0 && <p className="p-8 text-center text-sm text-slate-400">لا توجد حركات مطابقة لخيارات التصفية</p>}
        </div>
        <div className="space-y-2 md:hidden print:hidden">{movements.map((item) => <article key={item.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"><div className="flex items-center justify-between gap-3"><span className="text-xs text-slate-500" dir="ltr">{item.date}</span><span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-bold ${item.direction === 'in' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{item.direction === 'in' ? <ArrowDownLeft className="h-3 w-3" /> : <ArrowUpRight className="h-3 w-3" />}{item.direction === 'in' ? 'داخل' : 'خارج'}</span></div><p className="mt-3 text-sm font-bold text-slate-800">{item.note}</p><div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-3"><div><p className="text-[10px] text-slate-400">المبلغ</p><p className={`mt-1 text-sm font-extrabold ${item.direction === 'in' ? 'text-emerald-700' : 'text-rose-600'}`} dir="ltr">{item.direction === 'in' ? '+' : '−'}{formatAmount(item.amount)}</p></div><div className="text-left"><p className="text-[10px] text-slate-400">الرصيد التراكمي</p><p className="mt-1 text-sm font-bold text-slate-800" dir="ltr">{formatAmount(item.balance)}</p></div></div></article>)}</div>
        {movements.length === 0 && <div className="p-8 text-center text-sm text-slate-400 md:hidden" role="status">لا توجد حركات مطابقة لخيارات التصفية</div>}
      </div>

      <footer className="safe-report-no-print fixed inset-x-0 bottom-0 z-20 border-t border-slate-200 bg-white/95 px-4 py-3 shadow-[0_-8px_24px_rgba(15,23,42,0.06)] backdrop-blur sm:static sm:rounded-2xl sm:border sm:shadow-sm">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3"><div><p className="text-xs text-slate-500">صافي الحركات المسجلة</p><p className="mt-1 text-lg font-extrabold text-[#1E4D4D]" dir="ltr">{formatAmount(currentBalance)}</p></div><span className="rounded-full bg-amber-50 px-3 py-1.5 text-[10px] font-bold text-amber-700">Live Data</span></div>
      </footer>
    </section>
  );
};

export default SafeMovementReportUI;
