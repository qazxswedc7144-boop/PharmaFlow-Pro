import { formatDateTimeEN } from '@/utils/dateFormat';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, ShieldCheck, Filter } from 'lucide-react';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';

type AuditEntry = {
  id: string; timestamp: string; userId?: string | null; username?: string;
  action?: string; entity?: string; entityId?: string | null; branchId?: string | null;
};
const ACTION_LABELS: Record<string, string> = { CREATE: 'إنشاء', UPDATE: 'تعديل', DELETE: 'حذف', ACCESS_DENIED: 'رفض وصول' };

export const OrganizationAuditLog: React.FC<{ tenantId: string }> = ({ tenantId }) => {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [branchFilter, setBranchFilter] = useState('');
  const [userFilter, setUserFilter] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [entityFilter, setEntityFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const loadEntries = useCallback(async () => {
    if (!tenantId) { setEntries([]); setError('سياق المؤسسة غير متوفر.'); return; }
    setLoading(true); setError('');
    try {
      const query = new URLSearchParams({ limit: '200' });
      if (branchFilter.trim()) query.set('branchId', branchFilter.trim());
      if (userFilter.trim()) query.set('userId', userFilter.trim());
      if (actionFilter) query.set('action', actionFilter);
      if (entityFilter) query.set('entity', entityFilter);
      const response = await unifiedTransport.get<any>(`/api/organization/audit-logs?${query.toString()}`);
      if (!response?.success || !Array.isArray(response.data)) throw new Error(response?.error || 'تعذر تحميل سجل التدقيق.');
      setEntries(response.data);
    } catch (cause: any) { setError(cause?.message || 'تعذر تحميل سجل التدقيق.'); }
    finally { setLoading(false); }
  }, [tenantId, branchFilter, userFilter, actionFilter, entityFilter]);

  useEffect(() => { void loadEntries(); }, [loadEntries]);
  const rows = useMemo(() => entries.map(entry => ({
    ...entry, result: entry.entity === 'AccessDenied' || entry.action === 'ACCESS_DENIED' ? 'مرفوض' : 'مسجل'
  })), [entries]);

  return (
    <section className="bg-white rounded-3xl border border-slate-200 shadow-sm p-4 sm:p-6 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2"><ShieldCheck className="text-emerald-700" size={20} /><div>
          <h2 className="font-black text-slate-800">سجل تدقيق المؤسسة</h2>
          <p className="text-xs text-slate-500">عرض فقط — مصدر البيانات هو سجل الخادم للمؤسسة الحالية.</p>
        </div></div>
        <button type="button" onClick={() => void loadEntries()} disabled={loading} className="p-2 rounded-xl bg-slate-100 text-slate-700 disabled:opacity-50" aria-label="تحديث">
          <RefreshCw size={17} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <label className="text-xs text-slate-600">معرف الفرع<input value={branchFilter} onChange={e => setBranchFilter(e.target.value)} placeholder="كل الفروع" className="mt-1 w-full rounded-xl border border-slate-200 p-2" /></label>
        <label className="text-xs text-slate-600">معرف المستخدم<input value={userFilter} onChange={e => setUserFilter(e.target.value)} placeholder="كل المستخدمين" className="mt-1 w-full rounded-xl border border-slate-200 p-2" /></label>
        <label className="text-xs text-slate-600">العملية<select value={actionFilter} onChange={e => setActionFilter(e.target.value)} className="mt-1 w-full rounded-xl border border-slate-200 p-2">
          <option value="">كل العمليات</option><option value="CREATE">إنشاء</option><option value="UPDATE">تعديل</option><option value="DELETE">حذف</option><option value="LOGIN">دخول</option><option value="LOGOUT">خروج</option><option value="SYNC">مزامنة</option>
        </select></label>
        <label className="text-xs text-slate-600">نتيجة الوصول<select value={entityFilter} onChange={e => setEntityFilter(e.target.value)} className="mt-1 w-full rounded-xl border border-slate-200 p-2">
          <option value="">الكل</option><option value="AccessDenied">رفض وصول</option>
        </select></label>
      </div>
      {error && <p role="alert" className="rounded-xl bg-rose-50 text-rose-700 p-3 text-sm">{error}</p>}
      {loading && <p className="text-sm text-slate-500">جارٍ تحميل السجل...</p>}
      {!loading && !error && rows.length === 0 && <p className="text-sm text-slate-500 py-8 text-center">لا توجد سجلات مطابقة.</p>}
      {rows.length > 0 && <div className="overflow-x-auto"><table className="w-full min-w-[760px] text-sm text-right">
        <thead><tr className="text-xs text-slate-500 border-b border-slate-200">
          <th className="p-3">المستخدم</th><th className="p-3">العملية</th><th className="p-3">القسم / الكيان</th><th className="p-3">الفرع</th><th className="p-3">الوقت</th><th className="p-3">النتيجة</th>
        </tr></thead>
        <tbody>{rows.map(entry => <tr key={entry.id} className="border-b border-slate-100">
          <td className="p-3 font-semibold">{entry.username || entry.userId || 'النظام'}</td>
          <td className="p-3">{ACTION_LABELS[entry.action || ''] || entry.action || '—'}</td>
          <td className="p-3">{entry.entity || '—'} <span className="text-xs text-slate-400">{entry.entityId || ''}</span></td>
          <td className="p-3 font-mono text-xs">{entry.branchId || '—'}</td>
          <td className="p-3 whitespace-nowrap">{entry.timestamp ? formatDateTimeEN(entry.timestamp) : '—'}</td>
          <td className="p-3"><span className={entry.result === 'مرفوض' ? 'text-rose-700' : 'text-emerald-700'}>{entry.result}</span></td>
        </tr>)}</tbody>
      </table></div>}
      <div className="flex items-center gap-2 text-[11px] text-slate-400"><Filter size={13} /> نطاق المؤسسة يحدده الخادم من جلسة المستخدم ولا يقبل tenantId من عوامل التصفية.</div>
    </section>
  );
};
export default OrganizationAuditLog;
