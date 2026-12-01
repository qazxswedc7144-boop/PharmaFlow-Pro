import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Users, Building2, ShieldCheck, Wallet, RefreshCw, AlertCircle, ArrowRight } from 'lucide-react';
import { db } from '@/core/db';
import { useAuthStore } from '@/store/authStore';
import { TenantUserItem } from '@/features/organization/types';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { fetchOrganizationUsers } from './usersTab.data';
import SafeMovementReportUI from './SafeMovementReportUI';

interface UsersTabProps {
  onNavigate?: (view: string, params?: any) => void;
}

export const UsersTab: React.FC<UsersTabProps> = ({ onNavigate }) => {
  const [activeView, setActiveView] = useState<'users' | 'cash-report'>('users');
  const [users, setUsers] = useState<TenantUserItem[]>([]);
  const [selectedUser, setSelectedUser] = useState<TenantUserItem | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [orphanedRecordsCount, setOrphanedRecordsCount] = useState(0);

  const activeTenantId = useAuthStore((state) =>
    state.isAuthenticated && state.token
      ? state.tenantId || state.user?.tenantId || state.user?.tenant_id || undefined
      : undefined,
  );

  const loadUsers = useCallback(async () => {
    if (!activeTenantId) {
      setUsers([]);
      setSelectedUser(null);
      setLoadError('لا توجد مؤسسة نشطة مرتبطة بالجلسة الحالية.');
      return;
    }
    setIsLoading(true);
    setLoadError(null);
    try {
      const serverUsers = await fetchOrganizationUsers(unifiedTransport);
      setUsers(serverUsers);
      setSelectedUser((current) => current ? serverUsers.find((user) => user.id === current.id) || null : null);
    } catch (error: any) {
      setUsers([]);
      setSelectedUser(null);
      setLoadError(error?.message || 'تعذر تحميل المستخدمين من خادم المؤسسة.');
    } finally {
      setIsLoading(false);
    }
  }, [activeTenantId]);

  useEffect(() => { void loadUsers(); }, [loadUsers]);

  useEffect(() => {
    let cancelled = false;
    if (!activeTenantId) {
      setOrphanedRecordsCount(0);
      return () => { cancelled = true; };
    }
    // Read-only aggregate audit retained; it does not create, edit, or authorize users.
    db.getOrphanedTenantRecordCount()
      .then((count) => { if (!cancelled) setOrphanedRecordsCount(count); })
      .catch((error) => console.error('[UsersTab] Failed to count orphaned tenant records:', error));
    return () => { cancelled = true; };
  }, [activeTenantId]);

  // Dexie remains a read-only source for the legacy cash-movement report only.
  // User identity and management records are loaded exclusively from the server.
  const cashMovements = useLiveQuery(async () => {
    if (!selectedUser?.id || !activeTenantId) return [];
    return db.cashFlow.where('[tenantId+userId]').equals([activeTenantId, selectedUser.id]).toArray();
  }, [activeTenantId, selectedUser?.id]) || [];

  const reportMovements = useMemo(() => {
    let runningBalance = 0;
    return [...cashMovements]
      .sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime())
      .map((item: any) => {
        const direction = (item.type === 'دخل' ? 'in' : 'out') as 'in' | 'out';
        runningBalance += direction === 'in' ? Number(item.amount) || 0 : -(Number(item.amount) || 0);
        const parsedDate = new Date(item.date);
        return {
          id: String(item.transaction_id || item.id),
          date: Number.isNaN(parsedDate.getTime()) ? String(item.date || '').slice(0, 10) : parsedDate.toISOString().slice(0, 10),
          amount: Number(item.amount) || 0,
          direction,
          note: item.notes || item.name || item.category || '—',
          balance: runningBalance,
        };
      });
  }, [cashMovements]);

  const reportBalance = reportMovements[reportMovements.length - 1]?.balance ?? 0;

  if (activeView === 'cash-report' && selectedUser) {
    return (
      <SafeMovementReportUI
        user={{ username: selectedUser.username }}
        movements={reportMovements}
        balance={reportBalance}
        onBack={() => setActiveView('users')}
      />
    );
  }

  return (
    <div className="relative min-h-[420px] space-y-4 dir-rtl pb-8 text-right font-cairo" dir="rtl">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#1E4D4D]/10 text-[#1E4D4D]"><Users className="h-5 w-5"/></div>
          <div className="min-w-0"><h3 className="text-sm font-extrabold text-slate-800">المستخدمون والصلاحيات</h3><p className="mt-1 text-xs text-slate-500">بيانات المستخدمين من خادم المؤسسة؛ إدارة الحسابات والصلاحيات مركزية في وحدة المؤسسة.</p></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-[#1E4D4D]/10 px-3 py-2 text-xs font-bold text-[#1E4D4D]">{users.length} مستخدم</span>
          <button type="button" onClick={() => void loadUsers()} disabled={isLoading} aria-label="تحديث قائمة المستخدمين" className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-slate-200 bg-slate-50 px-3 text-slate-600 disabled:opacity-50"><RefreshCw size={15} className={isLoading ? 'animate-spin' : ''}/></button>
        </div>
      </div>

      <div className="rounded-2xl border border-[#1E4D4D]/20 bg-[#1E4D4D]/5 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-2.5"><ShieldCheck size={18} className="mt-0.5 shrink-0 text-[#1E4D4D]"/><div><p className="text-xs font-black text-slate-800">إدارة المستخدمين عبر OrganizationModule</p><p className="mt-1 text-[11px] leading-5 text-slate-600">إنشاء الحسابات وتعديلها وتفعيلها وإسناد الأدوار والاستثناءات يتم من واجهات الخادم المعتمدة فقط. لا توجد كتابة محلية لبيانات المستخدمين أو صلاحياتهم من هذه الشاشة.</p></div></div>
        <button type="button" onClick={() => onNavigate?.('organization')} disabled={!onNavigate} className="min-h-[44px] shrink-0 inline-flex items-center justify-center gap-2 rounded-xl bg-[#1E4D4D] px-4 text-xs font-bold text-white disabled:opacity-50">فتح إدارة المؤسسة <ArrowRight size={14}/></button>
      </div>

      {orphanedRecordsCount > 0 && <div role="status" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900">يوجد {orphanedRecordsCount} سجل محلي قديم يتطلب مراجعة مستقلة. لم يتم إسناده أو دمجه تلقائياً مع مستخدمي الخادم.</div>}
      {loadError && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800 flex items-start gap-2"><AlertCircle size={15} className="shrink-0 mt-0.5"/>{loadError}</div>}

      {isLoading && users.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">جاري تحميل المستخدمين من الخادم...</div>
      ) : users.length === 0 && !loadError ? (
        <div className="flex min-h-[260px] flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-200 bg-white px-5 py-10 text-center">
          <Users className="mb-3 h-9 w-9 text-slate-300"/>
          <h4 className="text-sm font-extrabold text-slate-800">لا يوجد مستخدمون في المؤسسة</h4>
          <p className="mt-2 text-xs text-slate-500">يمكن إنشاء أول مستخدم من وحدة إدارة المؤسسة.</p>
          <button type="button" onClick={() => onNavigate?.('organization')} disabled={!onNavigate} className="mt-4 min-h-[44px] rounded-xl bg-[#1E4D4D] px-5 text-xs font-bold text-white disabled:opacity-50">فتح إدارة المستخدمين</button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {users.map((user) => (
            <article key={user.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3"><div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#1E4D4D]/10 text-sm font-black text-[#1E4D4D]">{user.username?.charAt(0)?.toUpperCase() || '؟'}</div><div className="min-w-0"><h4 className="truncate text-sm font-extrabold text-slate-800">{user.username}</h4><p className="mt-1 truncate text-xs text-slate-500">{user.role || 'موظف'}</p></div></div>
                <span className={`shrink-0 rounded-full px-2.5 py-1 text-[10px] font-bold ${user.isActive ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{user.isActive ? 'نشط' : 'معطل'}</span>
              </div>
              <div className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-slate-50 p-3"><span className="inline-flex min-w-0 items-center gap-2 text-xs text-slate-500"><Building2 size={14} className="shrink-0"/><span className="truncate">{user.branchName || user.branchId || 'لا يوجد فرع محدد'}</span></span><span className="text-[10px] text-slate-400">{user.overridesCount || 0} استثناء</span></div>
              <div className="mt-3 flex justify-end border-t border-slate-100 pt-3">
                <button type="button" onClick={() => { setSelectedUser(user); setActiveView('cash-report'); }} className="min-h-[44px] inline-flex items-center gap-2 rounded-xl border border-slate-200 px-3 text-xs font-bold text-slate-700 hover:bg-slate-50"><Wallet size={14}/> تقرير حركة المستخدم</button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
};

export default UsersTab;
