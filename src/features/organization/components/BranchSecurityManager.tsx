import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Building2, CheckCircle2, Play, RefreshCw, ShieldCheck, Users, XCircle } from 'lucide-react';
import { useAuthStore } from '../../../store/authStore';
import { TenantUserItem } from '../types';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { getVerifiedBranchMembers, hasVerifiedBranchMembership } from './branchSecurity.helpers';
import {
  buildBranchPermissionEvaluationSelectionKey,
  buildBranchPermissionEvaluationUrl,
  canStartBranchPermissionEvaluation,
  isCurrentBranchPermissionEvaluation,
  getBranchPermissionEvaluationOutcomeLabel,
} from './branchSecurity.evaluation';
import type {
  BranchPermissionEvaluation,
  BranchPermissionEvaluationOutcome,
  BranchPermissionEvaluationSource,
} from './branchSecurity.evaluation';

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

interface BranchSecurityPermission {
  key: string;
  module?: string;
  action?: string;
  description?: string;
}

const outcomeStyles: Record<BranchPermissionEvaluationOutcome, string> = {
  ALLOWED: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  PERMISSION_DENIED: 'border-red-200 bg-red-50 text-red-900',
  BRANCH_MEMBERSHIP_REQUIRED: 'border-amber-200 bg-amber-50 text-amber-950',
  RESOURCE_NOT_FOUND: 'border-slate-200 bg-slate-50 text-slate-800',
};

export const BranchSecurityManager: React.FC = () => {
  const tenantId = useAuthStore((state) => state.tenantId);
  const [branches, setBranches] = useState<BranchSecurityBranch[]>([]);
  const [users, setUsers] = useState<BranchSecurityUser[]>([]);
  const [permissionOptions, setPermissionOptions] = useState<BranchSecurityPermission[]>([]);
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [selectedUserId, setSelectedUserId] = useState('');
  const [selectedPermissionKey, setSelectedPermissionKey] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [permissionLoadError, setPermissionLoadError] = useState<string | null>(null);
  const [isEvaluating, setIsEvaluating] = useState(false);
  const [evaluation, setEvaluation] = useState<BranchPermissionEvaluation | null>(null);
  const [evaluationError, setEvaluationError] = useState<string | null>(null);

  const requestGenerationRef = useRef(0);
  const currentSelectionKeyRef = useRef('');
  const evaluationInFlightRef = useRef(false);

  const selectedBranch = branches.find((branch) => branch.id === selectedBranchId) || null;
  const selectedUser = users.find((user) => user.id === selectedUserId) || null;

  const selectedBranchMembers = useMemo(
    () => getVerifiedBranchMembers(users, tenantId || '', selectedBranchId),
    [users, tenantId, selectedBranchId],
  );
  const hasMembership = !!selectedUser && !!tenantId && !!selectedBranchId &&
    hasVerifiedBranchMembership(selectedUser, tenantId, selectedBranchId);

  const invalidateEvaluation = useCallback((nextSelectionKey?: string) => {
    requestGenerationRef.current += 1;
    if (nextSelectionKey !== undefined) currentSelectionKeyRef.current = nextSelectionKey;
    evaluationInFlightRef.current = false;
    setIsEvaluating(false);
    setEvaluation(null);
    setEvaluationError(null);
  }, []);

  const fetchBranchSecurityData = useCallback(async () => {
    invalidateEvaluation();
    if (!tenantId) {
      setBranches([]);
      setUsers([]);
      setPermissionOptions([]);
      setSelectedBranchId('');
      setSelectedUserId('');
      setSelectedPermissionKey('');
      setLoadError('سياق المؤسسة غير متوفر؛ لا يمكن تحميل عضويات الفروع بأمان.');
      setPermissionLoadError(null);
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

      // Permission catalog failure must not remove the existing branch and
      // BranchUser membership view.
      try {
        const permissionResponse = await unifiedTransport.get<any>('/api/rbac/permissions');
        if (!permissionResponse?.success || !Array.isArray(permissionResponse?.data?.permissions)) {
          throw new Error('INVALID_PERMISSION_CATALOG_RESPONSE');
        }
        const options = (permissionResponse.data.permissions as BranchSecurityPermission[])
          .filter((permission) => typeof permission.key === 'string' && permission.key.length > 0);
        setPermissionOptions(options);
        setSelectedPermissionKey((current) => current && options.some((permission) => permission.key === current) ? current : '');
        setPermissionLoadError(null);
      } catch (error: any) {
        setPermissionOptions([]);
        setSelectedPermissionKey('');
        setPermissionLoadError(error?.message || 'تعذر تحميل مفاتيح الصلاحيات من الخادم.');
      }
    } catch (error: any) {
      setBranches([]);
      setUsers([]);
      setSelectedBranchId('');
      setSelectedUserId('');
      setLoadError(error?.message || 'تعذر تحميل الفروع وعضويات المستخدمين من الخادم.');
    } finally {
      setIsLoading(false);
    }
  }, [tenantId, invalidateEvaluation]);

  useEffect(() => { void fetchBranchSecurityData(); }, [fetchBranchSecurityData]);

  const currentSelectionKey = buildBranchPermissionEvaluationSelectionKey({
    userId: selectedUserId,
    branchId: selectedBranchId,
    permissionKey: selectedPermissionKey,
  });

  useEffect(() => {
    if (currentSelectionKeyRef.current !== currentSelectionKey) {
      invalidateEvaluation(currentSelectionKey);
    }
  }, [currentSelectionKey, invalidateEvaluation]);

  const evaluatePermission = useCallback(async () => {
    if (!tenantId || permissionOptions.length === 0 || !canStartBranchPermissionEvaluation({
      userId: selectedUserId,
      branchId: selectedBranchId,
      permissionKey: selectedPermissionKey,
    }, evaluationInFlightRef.current)) return;

    const requestSelectionKey = buildBranchPermissionEvaluationSelectionKey({
      userId: selectedUserId,
      branchId: selectedBranchId,
      permissionKey: selectedPermissionKey,
    });
    const requestId = ++requestGenerationRef.current;
    currentSelectionKeyRef.current = requestSelectionKey;
    evaluationInFlightRef.current = true;
    setIsEvaluating(true);
    setEvaluation(null);
    setEvaluationError(null);

    try {
      const response = await unifiedTransport.get<any>(
        buildBranchPermissionEvaluationUrl(selectedUserId, selectedBranchId, selectedPermissionKey),
      );
      if (!isCurrentBranchPermissionEvaluation(
        requestId,
        requestGenerationRef.current,
        requestSelectionKey,
        currentSelectionKeyRef.current,
      )) return;

      if (!response?.success || !response?.data || !['ALLOWED', 'PERMISSION_DENIED', 'BRANCH_MEMBERSHIP_REQUIRED', 'RESOURCE_NOT_FOUND'].includes(response.data.outcome)) {
        throw new Error(response?.error || 'INVALID_BRANCH_PERMISSION_EVALUATION_RESPONSE');
      }
      setEvaluation(response.data as BranchPermissionEvaluation);
    } catch (error: any) {
      if (!isCurrentBranchPermissionEvaluation(
        requestId,
        requestGenerationRef.current,
        requestSelectionKey,
        currentSelectionKeyRef.current,
      )) return;
      setEvaluationError(error?.message || 'تعذر تنفيذ فحص السياسة من الخادم.');
    } finally {
      if (isCurrentBranchPermissionEvaluation(
        requestId,
        requestGenerationRef.current,
        requestSelectionKey,
        currentSelectionKeyRef.current,
      )) {
        evaluationInFlightRef.current = false;
        setIsEvaluating(false);
      }
    }
  }, [tenantId, selectedUserId, selectedBranchId, selectedPermissionKey, permissionOptions.length]);

  const handleBranchSelection = (branchId: string) => {
    invalidateEvaluation(buildBranchPermissionEvaluationSelectionKey({
      userId: selectedUserId,
      branchId,
      permissionKey: selectedPermissionKey,
    }));
    setSelectedBranchId(branchId);
  };

  const handleUserSelection = (userId: string) => {
    invalidateEvaluation(buildBranchPermissionEvaluationSelectionKey({
      userId,
      branchId: selectedBranchId,
      permissionKey: selectedPermissionKey,
    }));
    setSelectedUserId(userId);
  };

  const handlePermissionSelection = (permissionKey: string) => {
    invalidateEvaluation(buildBranchPermissionEvaluationSelectionKey({
      userId: selectedUserId,
      branchId: selectedBranchId,
      permissionKey,
    }));
    setSelectedPermissionKey(permissionKey);
  };

  const permissionSourceLabel = (source: BranchPermissionEvaluationSource) => {
    const details = [source.type, source.roleName, source.scope, source.effect].filter(Boolean);
    return details.join(' · ');
  };

  return (
    <div className="space-y-6" dir="rtl">
      <div className="bg-white p-5 rounded-3xl border border-slate-100 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <span className="text-[#1E4D4D] bg-[#1E4D4D]/10 text-[10px] font-black px-2 py-1 rounded-full border border-[#1E4D4D]/20">Branch Level Access Control (BLAC)</span>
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
            <button key={branch.id} type="button" onClick={() => handleBranchSelection(branch.id)} aria-pressed={selected} className={`min-h-[112px] text-right bg-white p-5 rounded-3xl border shadow-sm flex flex-col justify-between gap-3 transition-colors ${selected ? 'border-[#1E4D4D] ring-2 ring-[#1E4D4D]/10' : 'border-slate-100 hover:border-[#1E4D4D]/40'}`}>
              <div className="flex items-center justify-between gap-3 w-full">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-10 h-10 shrink-0 rounded-2xl bg-[#1E4D4D]/10 text-[#1E4D4D] flex items-center justify-center"><Building2 size={20}/></div>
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
            <div className="w-9 h-9 shrink-0 rounded-xl bg-[#1E4D4D]/10 text-[#1E4D4D] flex items-center justify-center"><ShieldCheck size={17}/></div>
            <div className="min-w-0"><h4 className="text-xs font-black text-slate-800">التحقق من عضوية المستخدم في الفرع</h4><p className="text-[11px] text-slate-400 mt-1">المصدر هو سجلات BranchUser التي يعيدها الخادم ضمن بيانات المؤسسة، وليس قيمة branchId منفردة أو صلاحيات JWT.</p></div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-[11px] font-bold text-slate-600">المستخدم
              <select value={selectedUserId} onChange={(event) => handleUserSelection(event.target.value)} className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold text-slate-800">
                <option value="">اختر المستخدم</option>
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
            <h5 className="text-xs font-black text-slate-700 mb-2">المستخدمون ذوو العضوية الفعلية في هذا الفرع ({selectedBranchMembers.length})</h5>
            <div className="space-y-2">
              {selectedBranchMembers.map((user) => <div key={user.id} className="min-h-[44px] flex items-center justify-between gap-3 rounded-xl border border-slate-100 bg-slate-50 px-3 py-2"><span className="text-xs font-bold text-slate-700 break-all">{user.username}</span><span className="text-[10px] font-mono text-slate-500">{user.role}</span></div>)}
              {selectedBranchMembers.length === 0 && <p className="text-xs text-slate-400 py-3">لا توجد عضويات مستخدمين مؤكدة لهذا الفرع.</p>}
            </div>
          </div>

          <div className="border-t border-slate-100 pt-4 space-y-3">
            <div>
              <h5 className="text-xs font-black text-slate-800">تقييم الصلاحية التشغيلية في الفرع</h5>
              <p className="text-[11px] leading-5 text-slate-500 mt-1">يُصدر القرار من AuthorizationService بعد التحقق الخادمي من المستخدم والفرع والعضويات والأدوار واستثناءات DENY.</p>
            </div>

            {permissionLoadError && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-[11px] font-bold text-red-800">{permissionLoadError}</div>}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="block text-[11px] font-bold text-slate-600">مفتاح الصلاحية
                <select value={selectedPermissionKey} onChange={(event) => handlePermissionSelection(event.target.value)} disabled={permissionOptions.length === 0} className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold text-slate-800 disabled:opacity-50">
                  <option value="">اختر مفتاح الصلاحية</option>
                  {permissionOptions.map((permission) => <option key={permission.key} value={permission.key}>{permission.key}{permission.description ? ` — ${permission.description}` : ''}</option>)}
                </select>
              </label>
              <div className="flex flex-col justify-end">
                <button
                  type="button"
                  onClick={() => void evaluatePermission()}
                  disabled={isEvaluating || !canStartBranchPermissionEvaluation({
                    userId: selectedUserId,
                    branchId: selectedBranchId,
                    permissionKey: selectedPermissionKey,
                  }, evaluationInFlightRef.current) || permissionOptions.length === 0}
                  className="min-h-[44px] w-full rounded-xl bg-[#1E4D4D] px-4 text-xs font-black text-white inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isEvaluating ? <RefreshCw size={15} className="animate-spin"/> : <Play size={15}/>}
                  {isEvaluating ? 'جارٍ تنفيذ فحص السياسة…' : 'تنفيذ فحص السياسة'}
                </button>
              </div>
            </div>

            {evaluationError && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-bold text-red-800">فشل فحص السياسة: {evaluationError}</div>}

            {isEvaluating && <div role="status" aria-live="polite" className="rounded-xl border border-[#1E4D4D]/20 bg-[#1E4D4D]/5 p-4 text-xs font-bold text-[#1E4D4D]">يتم التحقق من السياسة الحالية في الخادم…</div>}

            {evaluation && (
              <div role="status" aria-live="polite" className={`rounded-2xl border p-4 space-y-3 ${outcomeStyles[evaluation.outcome]}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-black">{getBranchPermissionEvaluationOutcomeLabel(evaluation.outcome)}</p>
                  <span className="rounded-full bg-white/70 px-2.5 py-1 text-[10px] font-black tracking-wide">{evaluation.outcome}</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  <p className="break-all"><span className="font-bold">المستخدم:</span> {evaluation.userId}</p>
                  <p className="break-all"><span className="font-bold">الفرع:</span> {evaluation.branchId}</p>
                  <p className="break-all sm:col-span-2"><span className="font-bold">الصلاحية:</span> {evaluation.permissionKey}</p>
                  <p className="break-all"><span className="font-bold">allowed:</span> {String(evaluation.allowed)}</p>
                  <p className="break-all"><span className="font-bold">سبب القرار:</span> {evaluation.reasonCode}</p>
                  {evaluation.reason && <p className="break-words sm:col-span-2"><span className="font-bold">تفصيل الخادم:</span> {evaluation.reason}</p>}
                </div>
                <div className="border-t border-current/10 pt-2">
                  <p className="text-[11px] font-black mb-1">مصدر الصلاحية من الخادم</p>
                  {evaluation.permissionSource?.length ? (
                    <div className="space-y-1">
                      {evaluation.permissionSource.map((source: BranchPermissionEvaluationSource, index: number) => (
                        <p key={`${source.type}-${source.roleId || source.effect || index}`} className="text-[11px] break-words">{permissionSourceLabel(source)}</p>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] opacity-75">لم يُرجع الخادم مصدراً مثبتاً لمنح هذه الصلاحية.</p>
                  )}
                </div>
              </div>
            )}

            {!evaluation && !evaluationError && !isEvaluating && (
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-[11px] text-slate-500">
                اختر المستخدم ومفتاح الصلاحية، ثم اضغط «تنفيذ فحص السياسة». ستظهر هنا نتيجة الخادم فقط، ولن تُستخدم نتيجة محلية بديلة.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default BranchSecurityManager;
