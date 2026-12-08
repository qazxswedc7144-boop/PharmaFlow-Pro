// src/features/organization/components/PermissionMatrix.tsx
import React, { useState, useEffect } from 'react';
import { Check, X, RefreshCw } from 'lucide-react';
import { PermissionDefinition, RoleItem } from '../types';
import { resolveCanonicalPermission } from '@/utils/permissions';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';

export const PermissionMatrix: React.FC = () => {
  const [permissions, setPermissions] = useState<PermissionDefinition[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [activeModuleFilter, setActiveModuleFilter] = useState<string>('ALL');
  const [isLoading, setIsLoading] = useState(false);
  const [matrix, setMatrix] = useState<Record<string, Record<string, boolean>>>({});
  const [isSavingRoleId, setIsSavingRoleId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const fetchMatrixData = async () => {
    setIsLoading(true);
    try {
      const response = await unifiedTransport.get<any>('/api/rbac/matrix');
      if (response?.success && response.data) {
        setPermissions(response.data.permissions || []);
        setRoles(response.data.roles || []);
        setMatrix(response.data.matrix || {});
      }
    } catch (e) {
      console.warn('[Matrix] error fetching data:', e);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchMatrixData();
  }, []);

  const modules = Array.from(new Set(permissions.map(p => p.module)));

  const filteredPermissions = activeModuleFilter === 'ALL'
    ? permissions
    : permissions.filter(p => p.module === activeModuleFilter);

  const hasPermission = (role: RoleItem, permKey: string): boolean => {
    const canonical = resolveCanonicalPermission(permKey);
    if (!canonical || canonical === '*' || canonical.startsWith('platform.') || canonical === 'system.admin_reset') return false;
    return matrix[role.name]?.[canonical] === true;
  };

  const handleTogglePermission = async (role: RoleItem, permissionKey: string) => {
    if (role.isSystemRole || isSavingRoleId) return;
    const current = Object.entries(matrix[role.name] || {})
      .filter(([, granted]) => granted)
      .map(([key]) => key);
    const next = current.includes(permissionKey)
      ? current.filter(key => key !== permissionKey)
      : [...current, permissionKey];

    setIsSavingRoleId(role.id);
    setFeedback(null);
    try {
      const response = await unifiedTransport.put<any>(`/api/rbac/matrix/${role.id}`, { permissions: next });
      if (!response?.success) throw new Error(response?.error || 'تعذر حفظ المصفوفة');
      setMatrix(previous => ({
        ...previous,
        [role.name]: Object.fromEntries(
          permissions.map(permission => [permission.key, next.includes(permission.key)])
        )
      }));
      setRoles(previous => previous.map(item =>
        item.id === role.id ? { ...item, permissions: next } : item
      ));
      setFeedback('تم حفظ صلاحيات الدور بنجاح.');
    } catch (error: any) {
      setFeedback(error?.message || 'فشل حفظ الصلاحيات؛ لم يتم اعتماد التغيير.');
      await fetchMatrixData();
    } finally {
      setIsSavingRoleId(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Header Card */}
      <div className="bg-white p-4 rounded-3xl border border-slate-100 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-black text-slate-800">مصفوفة الصلاحيات المتقدمة (Enterprise Permission Matrix)</h3>
          <p className="text-[11px] text-slate-400 font-medium">جدول مرجعي يوضح تقاطع الصلاحيات الدقيقة مع كافة أدوار المنظومة</p>
        </div>

        <button
          onClick={fetchMatrixData}
          disabled={isLoading}
          className="p-2.5 bg-slate-50 hover:bg-slate-100 text-slate-600 rounded-2xl border border-slate-200 transition-colors self-end sm:self-auto"
          title="تحديث"
        >
          <RefreshCw size={16} className={isLoading ? 'animate-spin' : ''} />
        </button>
      </div>

      {feedback && (
        <div role="status" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700">
          {feedback}
        </div>
      )}

      {/* Module filter tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1 custom-scrollbar">
        <button
          onClick={() => setActiveModuleFilter('ALL')}
          className={`px-3.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
            activeModuleFilter === 'ALL'
              ? 'bg-[#1E4D4D] text-white shadow-sm'
              : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          جميع الوحدات ({permissions.length})
        </button>
        {modules.map(mod => (
          <button
            key={mod}
            onClick={() => setActiveModuleFilter(mod)}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap uppercase transition-all ${
              activeModuleFilter === mod
                ? 'bg-[#1E4D4D] text-white shadow-sm'
                : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
            }`}
          >
            {mod}
          </button>
        ))}
      </div>

      {/* The Matrix Table Container */}
      <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">
        <div className="overflow-x-auto custom-scrollbar">
          <table className="w-full text-right border-collapse min-w-[700px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200/80 text-[11px] font-black text-slate-600">
                <th className="p-3.5 sticky right-0 bg-slate-50 z-10 w-72">
                  الصلاحية والوحدة
                </th>
                {roles.map(role => (
                  <th key={role.id} className="p-3 text-center min-w-[90px]">
                    <div className="flex flex-col items-center">
                      <span className="font-bold">{role.name}</span>
                      <span className={`text-[8px] px-1.5 py-0.2 rounded font-mono ${
                        role.isSystemRole ? 'bg-emerald-100 text-emerald-800' : 'bg-purple-100 text-purple-800'
                      }`}>
                        {role.isSystemRole ? 'نظامي' : 'مخصص'}
                      </span>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredPermissions.map(perm => (
                <tr key={perm.key} className="hover:bg-slate-50/60 transition-colors">
                  <td className="p-3.5 sticky right-0 bg-white group-hover:bg-slate-50 z-10 border-l border-slate-100">
                    <div className="font-bold text-slate-800 text-xs">{perm.description}</div>
                    <div className="flex items-center gap-1 mt-0.5">
                      <span className="text-[9px] font-mono text-slate-400">{perm.key}</span>
                      <span className="text-[8px] bg-slate-100 text-slate-600 font-bold px-1.5 rounded uppercase">
                        {perm.module}
                      </span>
                    </div>
                  </td>

                  {roles.map(role => {
                    const allowed = hasPermission(role, perm.key);
                    return (
                      <td key={role.id} className="p-3 text-center">
                        <div className="flex items-center justify-center">
                          <button
                            type="button"
                            onClick={() => handleTogglePermission(role, perm.key)}
                            disabled={role.isSystemRole || isSavingRoleId !== null}
                            aria-label={`${allowed ? 'إلغاء' : 'منح'} ${perm.key} للدور ${role.name}`}
                            title={role.isSystemRole ? 'أدوار النظام للعرض فقط' : 'اضغط لتغيير الصلاحية وحفظها'}
                            className={`w-7 h-7 rounded-lg flex items-center justify-center border transition-colors disabled:cursor-not-allowed ${allowed ? 'bg-emerald-50 text-emerald-600 border-emerald-200' : 'bg-slate-50 text-slate-300 border-transparent'} ${role.isSystemRole ? 'opacity-70' : 'hover:border-emerald-300'}`}
                          >
                            {allowed ? <Check size={13} strokeWidth={3} /> : <X size={13} />}
                          </button>
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Matrix Legend */}
      <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-100 flex flex-wrap items-center justify-between gap-3 text-[11px] font-bold text-slate-500">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-1.5">
            <div className="w-5 h-5 rounded-md bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-200">
              <Check size={11} strokeWidth={3} />
            </div>
            <span>صلاحية ممنوحة ومفعلة للدور</span>
          </div>

          <div className="flex items-center gap-1.5">
            <div className="w-5 h-5 rounded-md bg-slate-100 text-slate-400 flex items-center justify-center">
              <X size={11} />
            </div>
            <span>صلاحية غير متوفرة (محجوبة تلقائياً)</span>
          </div>
        </div>

        <div className="text-slate-400 font-medium">
          أدوار النظام للعرض فقط؛ تغييرات الأدوار المخصصة تُحفظ على الخادم وتُبطل ذاكرة الصلاحيات.
        </div>
      </div>
    </div>
  );
};

export default PermissionMatrix;
