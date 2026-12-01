import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Building2, CheckCircle2, RefreshCw, ShieldCheck, Users, XCircle } from 'lucide-react';
import { useAuthStore } from '../../../store/authStore';
import { TenantUserItem } from '../types';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { getVerifiedBranchMembers, hasVerifiedBranchMembership } from './branchSecurity.helpers';

interface BranchSecurityBranch {
  id: string;
  name: string;
  isActive: boolean;
}

interface BranchMembershipRecord {
  tenantId: string;
  branchId: string;
  branch?: { id: string; name: string } | null;
}

interface BranchSecurityUser extends TenantUserItem {
  branchUsers?: BranchMembershipRecord[];
}

export const BranchSecurityManager: React.FC = () => {
  const tenantId = useAuthStore((state) => state.tenantId);
  const [branches, setBranches] = useState<BranchSecurityBranch[]>([]);
  const [users, setUsers] = useState<BranchSecurityUser[]>([]);
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [selectedUserId, setSelectedUserId] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchBranchSecurityData = useCallback(async () => {
    if (!tenantId) {
      setBranches([]);
      setUsers([]);
      setLoadError('سياق المؤسسة غير متوفر؛ لا يمكن تحميل عضويات الفروع بأمان.');
      return;
    }
    setIsLoading(true);
    setLoadError(null);
    try {
      const [branchResponse, userResponse] = await Promise.all([
        unifiedTransport.get<any>('/api/organization/branches'),
        unifiedTransport.get<any>('/api/organization/users'),
      ]);
      if (!Array.isArray(branchResponse?.data) || !Array.isArray(userResponse?.data)) {
        throw new Error('INVALID_BRANCH_SECURITY_RESPONSE');
      }
      const activeBranches = (branchResponse.data as BranchSecurityBranch[]).filter((branch) => branch.isActive === true);
      const tenantUsers = userResponse.data as BranchSecurityUser[];
      setBranches(activeBranches);
      setUsers(tenantUsers);
      setSelectedBranchId((current) => current && activeBranches.some((branch) => branch.id === current) ? current : (activeBranches[0]?.id || ''));
      setSelectedUserId((current) => current && tenantUsers.some((user) => user.id === current) ? current : (tenantUsers[0]?.id || ''));
    } catch (error: any) {
      setBranches([]);
      setUsers([]);
      setLoadError(error?.message || 'تعذر تحميل الفروع وعضويات المستخدمين من الخادم.');
    } finally {
      setIsLoading(false);
    }
  }, [tenantId]);

  useEffect(() => { void fetchBranchSecurityData(); }, [fetchBranchSecurityData]);

  const selectedBranch = branches.find((branch) => branch.id === selectedBranchId) || null;
  const selectedUser = users.find((user) => user.id === selectedUserId) || null;
  const branchMembers = useMemo(
    () => getVerifiedBranchMembers(users, tenantId || '', selectedBranchId),
    [users, tenantId, selectedBranchId],
  );
  const hasMembership = !!selectedUser && !!tenantId && !!selectedBranchId &&
    hasVerifiedBranchMembership(selectedUser, tenantId, selectedBranchId);

  return (
    <div className="space-y-6" dir="rtl">
      <div className="bg-white p-5 rounded-3xl border border-slate-100 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <span className="text-emerald-700 bg-emerald-50 text-[10px] font-black px-2 py-1 rounded-full border border-emerald-200">Branch Level Access Control (BLAC)</span>
          </div>
          <h3 className="text-sm font-black text-slate-800">أمان الفروع وضوابط النطاق الجغرافي والتشغيلي</h3>
          <p className="text-[11px] text-slate-400 font-medium mt-1">عرض الفروع النشطة والتحقق من عضوية BranchUser المسجلة فعلياً في قاعدة البيانات.</p>
        </div>
        <button type="button" onClick={() => void fetchBranchSecurityData()} disabled={isLoading} aria-label="تحديث بيانات الفروع والعضويات" className="min-h-[44px] min-w-[44px] px-4 rounded-2xl border border-slate-200 bg-slate-50 text-slate-700 text-xs font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50">
          <RefreshCw size={15} className={isLoading ? 'animate-spin' : ''} /> تحديث البيانات
        </button>
      </div>

      {loadError && <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-4 text-xs font-bold text-red-800">{loadError}</div>}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {branches.map((branch) => {
          const memberCount = getVerifiedBranchMembers(users, tenantId || '', branch.id).length;
          const selected = selectedBranchId === branch.id;
          return (
            <button key={branch.id} type="button" onClick={() => setSelectedBranchId(branch.id)} aria-pressed={selected} className={`min-h-[112px] text-right bg-white p-5 rounded-3xl border shadow-sm flex flex-col justify-between gap-3 transition-colors ${selected ? 'border-emerald-400 ring-2 ring-emerald-100' : 'border-slate-100 hover:border-emerald-200'}`}>
              <div className="flex items-center justify-between gap-3 w-full">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-10 h-10 shrink-0 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center"><Building2 size={20}/></div>
                  <div className="min-w-0"><span className="block text-xs font-black text-slate-800 break-words">{branch.name}</span><span className="block text-[10px] font-mono text-slate-400 break-all">{branch.id}</span></div>
                </div>
                <span className="shrink-0 bg-emerald-100 text-emerald-800 text-[10px] font-black px-2 py-1 rounded-full">نشط</span>
              </div>
              <div className="flex items-center justify-between w-full text-xs font-semibold text-slate-600 bg-slate-50 p-3 rounded-2xl border border-slate-100">
                <span className="inline-flex items-center gap-1.5"><Users size={14}/> عضويات فعلية</span>
                <span className="font-black text-slate-800 tabular-nums">{memberCount}</span>
              </div>
            </button>
          );
        })}
        {!isLoading && !loadError && branches.length === 0 && <div className="md:col-span-2 rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">لا توجد فروع نشطة متاحة في المؤسسة.</div>}
      </div>

      {selectedBranch && (
        <div className="bg-white rounded-3xl p-5 sm:p-6 border border-slate-100 shadow-sm space-y-4">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 shrink-0 rounded-xl bg-purple-50 text-purple-700 flex items-center justify-center"><ShieldCheck size={17}/></div>
            <div className="min-w-0"><h4 className="text-xs font-black text-slate-800">التحقق من عضوية المستخدم في الفرع</h4><p className="text-[11px] text-slate-400 mt-1">المصدر هو سجلات BranchUser التي يعيدها الخادم ضمن بيانات المؤسسة، وليس قيمة branchId منفردة أو صلاحيات JWT.</p></div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-[11px] font-bold text-slate-600">المستخدم
              <select value={selectedUserId} onChange={(event) => setSelectedUserId(event.target.value)} className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold text-slate-800">
                {users.map((user) => <option key={user.id} value={user.id}>{user.username} ({user.role})</option>)}
              </select>
            </label>
            <div className="flex flex-col justify-end">
              <span className="text-[11px] font-bold text-slate-600 mb-1.5">الفرع المحدد</span>
              <div className="min-h-[44px] px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold text-slate-800 flex items-center">{selectedBranch.name}</div>
            </div>
          </div>

          {selectedUser && (
            <div role="status" className={`rounded-2xl border p-4 flex items-start gap-3 ${hasMembership ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-red-200 bg-red-50 text-red-900'}`}>
              {hasMembership ? <CheckCircle2 size={18} className="shrink-0 mt-0.5"/> : <XCircle size={18} className="shrink-0 mt-0.5"/>}
              <div><p className="text-xs font-black">{hasMembership ? 'عضوية الفرع مؤكدة من الخادم' : 'لا توجد عضوية مؤكدة لهذا المستخدم في الفرع المحدد'}</p><p className="mt-1 text-[11px] leading-5">{hasMembership ? 'يوجد سجل BranchUser يطابق المستخدم والمؤسسة والفرع المحدد.' : 'لم يتم العثور على سجل BranchUser مطابق؛ لا يُسمح باعتبار المستخدم عضواً اعتماداً على branchId أو الدور فقط.'}</p></div>
            </div>
          )}

          <div className="border-t border-slate-100 pt-4">
            <h5 className="text-xs font-black text-slate-700 mb-2">المستخدمون ذوو العضوية الفعلية في هذا الفرع ({branchMembers.length})</h5>
            <div className="space-y-2">
              {branchMembers.map((user) => <div key={user.id} className="min-h-[44px] flex items-center justify-between gap-3 rounded-xl border border-slate-100 bg-slate-50 px-3 py-2"><span className="text-xs font-bold text-slate-700 break-all">{user.username}</span><span className="text-[10px] font-mono text-slate-500">{user.role}</span></div>)}
              {branchMembers.length === 0 && <p className="text-xs text-slate-400 py-3">لا توجد عضويات مستخدمين مؤكدة لهذا الفرع.</p>}
            </div>
          </div>
        </div>
      )}

      <div role="note" className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-amber-900 flex items-start gap-2.5">
        <AlertTriangle size={17} className="shrink-0 mt-0.5"/>
        <div><p className="text-xs font-black">تقييم الصلاحية التشغيلية داخل الفرع متوقف مؤقتاً</p><p className="text-[11px] leading-5 mt-1">واجهة /api/rbac/users/:id/effective-permissions الحالية لا تقبل branchId ولا تحسب الأدوار المقيّدة بالفرع المستهدف. لذلك لا يصدر هذا القسم قرار سماح/رفض لأي عملية اعتماداً على صلاحيات المؤسسة العامة. يلزم دعم خلفي موثوق لتقييم الصلاحيات ضمن فرع محدد قبل إعادة تفعيل المحاكي.</p></div>
      </div>
    </div>
  );
};

export default BranchSecurityManager;
