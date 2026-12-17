// src/features/organization/components/BranchSecurityManager.tsx
import React, { useEffect, useRef, useState } from 'react';
import {
  Building2, ShieldCheck, AlertTriangle,
  CheckCircle2, Play, RefreshCw
} from 'lucide-react';
import { useAuthStore } from '../../../store/authStore';
import { TenantUserItem } from '../types';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import {
  buildEffectivePermissionsUrl,
  evaluateBranchAccessPolicy,
  parseEffectivePermissionsResponse
} from '../utils/branchSecurityPolicy';

interface TenantBranch {
  id: string;
  code: string;
  name: string;
  location?: string | null;
  isActive?: boolean;
}

interface SimulationResult {
  allowed: boolean;
  reason: string;
  statusCode: 200 | 403;
}

const EXTERNAL_BRANCH_TEST_ID = '__EXTERNAL_BRANCH_TEST__';
const ACTION_OPTIONS = [
  { value: 'sales.invoice.create', label: 'إصدار فاتورة مبيعات (sales.invoice.create)' },
  { value: 'inventory.adjust', label: 'تسوية وتعديل المخزون (inventory.adjust)' },
  { value: 'accounting.voucher.create', label: 'إنشاء سند محاسبي (accounting.voucher.create)' },
  { value: 'reports.financial.view', label: 'عرض التقارير المالية (reports.financial.view)' },
  { value: 'users.roles.manage', label: 'إدارة الأدوار والصلاحيات (users.roles.manage)' }
] as const;

function getPayloadArray(payload: any, label: string): any[] {
  if (payload?.success !== true || !Array.isArray(payload?.data)) {
    throw new Error('استجابة ' + label + ' غير صالحة من الخادم.');
  }
  return payload.data;
}

export const BranchSecurityManager: React.FC = () => {
  const { tenantId, user: authenticatedUser } = useAuthStore();
  const [users, setUsers] = useState<TenantUserItem[]>([]);
  const [branches, setBranches] = useState<TenantBranch[]>([]);
  const [dataLoading, setDataLoading] = useState(true);
  const [dataError, setDataError] = useState<string | null>(null);
  const [loadedTenantId, setLoadedTenantId] = useState<string | null>(null);

  const [simUserId, setSimUserId] = useState('');
  const [simTargetBranchId, setSimTargetBranchId] = useState('');
  const [simAction, setSimAction] = useState<string>('sales.invoice.create');
  const [simResult, setSimResult] = useState<SimulationResult | null>(null);
  const [isSimulating, setIsSimulating] = useState(false);

  const mountedRef = useRef(false);
  const dataRequestSequenceRef = useRef(0);
  const simulationRequestSequenceRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dataRequestSequenceRef.current += 1;
      simulationRequestSequenceRef.current += 1;
    };
  }, []);

  const invalidateSimulation = () => {
    simulationRequestSequenceRef.current += 1;
    setSimResult(null);
    setIsSimulating(false);
  };

  useEffect(() => {
    const requestId = ++dataRequestSequenceRef.current;
    let cancelled = false;

    simulationRequestSequenceRef.current += 1;
    setSimResult(null);
    setIsSimulating(false);
    setDataLoading(true);
    setDataError(null);
    setLoadedTenantId(null);
    setUsers([]);
    setBranches([]);
    setSimUserId('');
    setSimTargetBranchId('');

    const isCurrentRequest = () =>
      !cancelled &&
      mountedRef.current &&
      dataRequestSequenceRef.current === requestId;

    const loadTenantData = async () => {
      if (!tenantId) {
        if (isCurrentRequest()) {
          setDataError('سياق المؤسسة غير متوفر؛ تعذر تحميل بيانات الفروع والمستخدمين.');
          setLoadedTenantId(null);
          setDataLoading(false);
        }
        return;
      }

      try {
        const [branchesPayload, usersPayload] = await Promise.all([
          unifiedTransport.get<any>('/api/organization/branches'),
          unifiedTransport.get<any>('/api/organization/users')
        ]);

        const branchRows = getPayloadArray(branchesPayload, 'الفروع');
        const userRows = getPayloadArray(usersPayload, 'المستخدمين');

        const validBranches = branchRows.filter((item: any) =>
          item &&
          typeof item.id === 'string' &&
          item.id.length > 0 &&
          typeof item.name === 'string' &&
          typeof item.code === 'string'
        ) as TenantBranch[];

        const validUsers = userRows.filter((item: any) =>
          item &&
          typeof item.id === 'string' &&
          typeof item.username === 'string' &&
          typeof item.role === 'string'
        ) as TenantUserItem[];

        if (validBranches.length !== branchRows.length || validUsers.length !== userRows.length) {
          throw new Error('تحتوي استجابة الفروع أو المستخدمين على سجلات غير مكتملة؛ تم إيقاف العرض احترازياً.');
        }

        if (!isCurrentRequest()) return;
        setBranches(validBranches);
        setUsers(validUsers);
        setSimTargetBranchId(validBranches[0]?.id || '');
        setSimUserId(validUsers[0]?.id || '');
        setLoadedTenantId(tenantId);
        setDataError(null);
      } catch (error: unknown) {
        if (!isCurrentRequest()) return;
        console.warn('[BranchSecurityManager] Failed to load tenant branches/users:', error);
        setBranches([]);
        setUsers([]);
        setSimTargetBranchId('');
        setSimUserId('');
        setDataError('تعذر تحميل بيانات الفروع أو المستخدمين من الخادم. لم يتم عرض أي بيانات بديلة. يرجى إعادة المحاولة أو مراجعة صلاحيات الاتصال.');
        setLoadedTenantId(tenantId);
      } finally {
        if (isCurrentRequest()) setDataLoading(false);
      }
    };

    void loadTenantData();

    return () => {
      cancelled = true;
      if (dataRequestSequenceRef.current === requestId) {
        dataRequestSequenceRef.current += 1;
      }
    };
  }, [tenantId]);

  const runSimulation = async () => {
    invalidateSimulation();
    const requestId = simulationRequestSequenceRef.current;
    const selectedUser = users.find((item) => item.id === simUserId);
    const selectedBranchId = simTargetBranchId;
    const selectedAction = simAction;
    const tenantSnapshot = tenantId;

    if (dataLoading || dataError || loadedTenantId !== tenantSnapshot) {
      setSimResult({
        allowed: false,
        statusCode: 403,
        reason: 'بيانات المؤسسة والفروع غير مكتملة؛ تم رفض الفحص احترازياً (Fail-Closed).'
      });
      return;
    }

    setIsSimulating(true);
    setSimResult(null);

    const isCurrentSimulation = () =>
      mountedRef.current &&
      simulationRequestSequenceRef.current === requestId &&
      tenantId === tenantSnapshot;

    const diagnosticUser = selectedUser
      ? {
          ...selectedUser,
          isActive: selectedUser.isActive === true &&
            (selectedUser as TenantUserItem & { accountIsActive?: boolean }).accountIsActive !== false
        }
      : null;

    const targetBranchIsTenantOwned = branches.some((item) => item.id === selectedBranchId);
    const url = buildEffectivePermissionsUrl(
      selectedUser?.id || '',
      selectedBranchId,
      branches
    );

    // Diagnostic GET contract: /api/rbac/users/:id/effective-permissions?branchId=...
    let effectivePermissions: string[] | null = null;
    let requestError = '';

    if (targetBranchIsTenantOwned && url && selectedUser) {
      try {
        const payload = await unifiedTransport.get<any>(url);
        effectivePermissions = parseEffectivePermissionsResponse(payload);
        if (effectivePermissions === null) {
          requestError = 'استجابة الصلاحيات الفعلية غير صالحة من الخادم.';
        }
      } catch (error: unknown) {
        requestError = error instanceof Error ? error.message : String(error || '');
      }
    }

    if (!isCurrentSimulation()) return;

    const decision = evaluateBranchAccessPolicy({
      user: diagnosticUser,
      targetBranchId: selectedBranchId,
      tenantBranches: branches,
      actionKey: selectedAction,
      effectivePermissions
    });

    if (requestError.includes('BRANCH_SCOPE_MISMATCH')) {
      setSimResult({
        allowed: false,
        statusCode: 403,
        reason: 'رفض الخادم الفحص بسبب اختلاف نطاق الفرع (BRANCH_SCOPE_MISMATCH). لم تتم إعادة استخدام صلاحيات من فرع آخر.'
      });
    } else if (requestError && effectivePermissions === null && decision.allowed === false) {
      setSimResult({
        allowed: false,
        statusCode: 403,
        reason: decision.reason + ' (' + requestError.slice(0, 180) + ')'
      });
    } else {
      setSimResult({
        allowed: decision.allowed,
        statusCode: decision.allowed ? 200 : 403,
        reason: decision.reason
      });
    }
    setIsSimulating(false);
  };

  const dataReady = !dataLoading && !dataError && loadedTenantId === tenantId;

  return (
    <div className="space-y-6">
      <div className="bg-white p-5 rounded-3xl border border-slate-100 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-emerald-700 bg-emerald-50 text-[10px] font-black px-2 py-0.5 rounded-full border border-emerald-200">
              Branch Level Access Control (BLAC)
            </span>
          </div>
          <h3 className="text-sm font-black text-slate-800">
            أمان الفروع وضوابط النطاق الجغرافي والتشغيلي
          </h3>
          <p className="text-[11px] text-slate-400 font-medium mt-0.5">
            عرض الفروع والمستخدمين المرتبطين بالمؤسسة الحالية من الخادم فقط.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs font-bold text-slate-600 bg-slate-50 px-3.5 py-2 rounded-2xl border border-slate-200/60">
          <ShieldCheck size={16} className="text-emerald-600" />
          <span>فحص نطاق المؤسسة والفرع — رفض افتراضي</span>
        </div>
      </div>

      {dataLoading && (
        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs font-bold text-slate-600" role="status">
          جارٍ تحميل الفروع والمستخدمين من الخادم...
        </div>
      )}

      {dataError && (
        <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-xs font-bold text-red-800" role="alert">
          {dataError}
        </div>
      )}

      {!dataLoading && !dataError && branches.length === 0 && (
        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs font-bold text-slate-600">
          لا توجد فروع مسجلة لهذه المؤسسة.
        </div>
      )}

      {dataReady && branches.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {branches.map((branch) => {
            const assignedUsersCount = users.filter((item) => item.branchId === branch.id).length;
            const isActive = branch.isActive !== false;
            return (
              <div key={branch.id} className="bg-white p-5 rounded-3xl border border-slate-100 shadow-sm flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="w-10 h-10 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center">
                        <Building2 size={20} />
                      </div>
                      <div>
                        <h4 className="text-xs font-black text-slate-800">{branch.name}</h4>
                        <span className="text-[10px] font-mono text-slate-400">كود: {branch.code}</span>
                      </div>
                    </div>
                    <span className={isActive
                      ? 'bg-emerald-100 text-emerald-800 text-[10px] font-black px-2 py-0.5 rounded-full'
                      : 'bg-red-100 text-red-800 text-[10px] font-black px-2 py-0.5 rounded-full'}>
                      {isActive ? 'نشط' : 'غير نشط'}
                    </span>
                  </div>

                  <div className="space-y-2 text-xs font-semibold text-slate-600 bg-slate-50 p-3 rounded-2xl border border-slate-100">
                    <div className="flex items-center justify-between">
                      <span>المستخدمون المخصصون:</span>
                      <span className="font-bold text-slate-800">{assignedUsersCount} مستخدم</span>
                    </div>
                    {branch.location && (
                      <div className="flex items-center justify-between gap-3">
                        <span>الموقع:</span>
                        <span className="font-bold text-slate-800 text-left">{branch.location}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="bg-white rounded-3xl p-6 border border-slate-100 shadow-sm">
        <div className="flex items-center gap-2.5 mb-4">
          <div className="w-8 h-8 rounded-xl bg-purple-50 text-purple-700 flex items-center justify-center">
            <Play size={16} />
          </div>
          <div>
            <h4 className="text-xs font-black text-slate-800">
              محاكي تشخيص سياسات الصلاحيات والفروع (Diagnostic Policy Simulator)
            </h4>
            <p className="text-[11px] text-amber-700 font-bold mt-1" role="note">
              أداة محاكاة وتشخيص إرشادية فقط — الخادم هو المرجع الوحيد لإنفاذ الصلاحيات وعزل الفروع.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
          <div>
            <label className="block text-[11px] font-bold text-slate-600 mb-1">اختر المستخدم</label>
            <select
              value={simUserId}
              onChange={(event) => {
                invalidateSimulation();
                setSimUserId(event.target.value);
              }}
              disabled={!dataReady || users.length === 0}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-purple-500/20"
            >
              <option value="">اختر مستخدماً</option>
              {users.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.username} ({item.role}) - {item.branchName || 'دون فرع محدد'}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-600 mb-1">الفرع المستهدف للفحص</label>
            <select
              value={simTargetBranchId}
              onChange={(event) => {
                invalidateSimulation();
                setSimTargetBranchId(event.target.value);
              }}
              disabled={!dataReady}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-purple-500/20"
            >
              <option value="">اختر فرعاً</option>
              {branches.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.code}){item.isActive === false ? ' — غير نشط' : ''}
                </option>
              ))}
              <option value="__EXTERNAL_BRANCH_TEST__">فرع خارج نطاق المؤسسة (اختبار العزل)</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-600 mb-1">الإجراء المطلوب فحصه</label>
            <select
              value={simAction}
              onChange={(event) => {
                invalidateSimulation();
                setSimAction(event.target.value);
              }}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-purple-500/20"
            >
              {ACTION_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>{item.label}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-3 border-t border-slate-100">
          <button
            type="button"
            disabled={!dataReady || !simUserId || !simTargetBranchId || isSimulating}
            onClick={() => void runSimulation()}
            className="px-6 py-2.5 bg-purple-700 hover:bg-purple-800 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-2xl text-xs font-bold shadow-md shadow-purple-950/10 flex items-center gap-2 transition-all"
          >
            {isSimulating ? <RefreshCw size={14} className="animate-spin" /> : <Play size={14} />}
            <span>تنفيذ الفحص التشخيصي</span>
          </button>

          {simResult && (
            <div
              role="status"
              aria-live="polite"
              className={'flex items-center gap-2 px-4 py-2 rounded-2xl text-xs font-bold ' + (
                simResult.allowed
                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                  : 'bg-red-50 text-red-800 border border-red-200'
              )}
            >
              {simResult.allowed ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
              <span>{simResult.reason} ({simResult.statusCode})</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default BranchSecurityManager;
