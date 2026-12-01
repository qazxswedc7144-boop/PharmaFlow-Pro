import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Check, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import { PermissionDefinition, RoleItem } from '../types';
import { resolveCanonicalPermission, can } from '@/utils/permissions';
import { useAuthStore } from '@/store/authStore';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { saveRolePermissions } from './permissionMatrix.service';

const isTenantAssignable = (key: string) => key !== '*' && !key.startsWith('platform.') && key !== 'system.admin_reset';

export const PermissionMatrix: React.FC = () => {
  const actorPermissions = useAuthStore((state) => state.permissions);
  const permissionsLoaded = useAuthStore((state) => state.permissionsLoaded);
  const canManageRoles = can('users.roles.manage', actorPermissions, permissionsLoaded);
  const [permissions, setPermissions] = useState<PermissionDefinition[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string[]>>({});
  const [activeModuleFilter, setActiveModuleFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMobileRoleId, setActiveMobileRoleId] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [savingRoleId, setSavingRoleId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const fetchMatrixData = useCallback(async () => {
    if (!canManageRoles) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const [pResponse, rResponse] = await Promise.all([
        unifiedTransport.get<any>('/api/rbac/permissions'),
        unifiedTransport.get<any>('/api/rbac/roles'),
      ]);
      if (!Array.isArray(pResponse?.data?.permissions) || !Array.isArray(rResponse?.data)) throw new Error('INVALID_PERMISSION_MATRIX_RESPONSE');
      const assignable = (pResponse.data.permissions as PermissionDefinition[]).filter((p) => isTenantAssignable(p.key));
      const serverRoles = rResponse.data as RoleItem[];
      setPermissions(assignable);
      setRoles(serverRoles);
      setDrafts(Object.fromEntries(serverRoles.map((role) => [role.id, (role.permissions || []).filter(isTenantAssignable)])));
      setActiveMobileRoleId((current) => current && serverRoles.some((role) => role.id === current) ? current : (serverRoles.find((role) => !role.isSystemRole)?.id || serverRoles[0]?.id || ''));
    } catch (error: any) {
      setLoadError(error?.message || 'تعذر تحميل مصفوفة الصلاحيات من الخادم.');
    } finally {
      setIsLoading(false);
    }
  }, [canManageRoles]);

  useEffect(() => { void fetchMatrixData(); }, [fetchMatrixData]);

  const modules = useMemo(() => Array.from(new Set(permissions.map((p) => p.module))).sort(), [permissions]);
  const filteredPermissions = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    return permissions.filter((p) => (activeModuleFilter === 'ALL' || p.module === activeModuleFilter) &&
      (!query || [p.key, p.description, p.module, p.action].some((value) => String(value || '').toLocaleLowerCase().includes(query))));
  }, [permissions, activeModuleFilter, searchQuery]);

  const hasPermission = (role: RoleItem, key: string) => {
    if (role.isSystemRole && role.permissions.includes('*')) return true;
    const selected = drafts[role.id] ?? role.permissions ?? [];
    const canonical = resolveCanonicalPermission(key);
    return selected.some((item) => item === '*' || resolveCanonicalPermission(item) === canonical);
  };
  const hasUnmappedPermissions = (role: RoleItem) => (drafts[role.id] ?? []).some((key) => !permissions.some((p) => p.key === key));

  const togglePermission = (role: RoleItem, key: string, checked: boolean) => {
    if (role.isSystemRole || !isTenantAssignable(key)) return;
    setDrafts((current) => {
      const selected = current[role.id] ?? role.permissions ?? [];
      return { ...current, [role.id]: checked ? Array.from(new Set([...selected, key])) : selected.filter((item) => resolveCanonicalPermission(item) !== resolveCanonicalPermission(key)) };
    });
  };

  const saveRole = async (role: RoleItem) => {
    if (role.isSystemRole || savingRoleId || hasUnmappedPermissions(role)) return;
    setSavingRoleId(role.id);
    setFeedback(null);
    try {
      const selected = drafts[role.id] ?? [];
      await saveRolePermissions(role, selected, permissions.map((p) => p.key), unifiedTransport);
      setRoles((current) => current.map((item) => item.id === role.id ? { ...item, permissions: selected } : item));
      setFeedback({ type: 'success', message: `تم حفظ صلاحيات الدور «${role.name}» بنجاح.` });
    } catch (error: any) {
      setFeedback({ type: 'error', message: error?.message || 'فشل حفظ الصلاحيات. بقيت التعديلات غير المحفوظة كما هي.' });
    } finally {
      setSavingRoleId(null);
    }
  };

  if (!canManageRoles) return <div role="alert" className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm font-bold text-amber-900">لا تملك الصلاحية اللازمة لعرض مصفوفة الصلاحيات.</div>;
  const mobileRole = roles.find((role) => role.id === activeMobileRoleId) || null;

  return <div className="space-y-4" dir="rtl">
    <div className="bg-white p-4 rounded-3xl border border-slate-100 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="min-w-0"><h3 className="text-sm font-black text-slate-800">مصفوفة الصلاحيات المتقدمة (Enterprise Permission Matrix)</h3><p className="text-[11px] text-slate-400 font-medium">تعديل صلاحيات الأدوار المخصصة وحفظها مباشرة على الخادم</p></div>
      <button type="button" onClick={() => void fetchMatrixData()} disabled={isLoading || !!savingRoleId} title="تحديث" aria-label="تحديث مصفوفة الصلاحيات" className="min-h-[44px] min-w-[44px] px-3 bg-slate-50 text-slate-600 rounded-2xl border border-slate-200 inline-flex items-center justify-center gap-2"><RefreshCw size={16} className={isLoading ? 'animate-spin' : ''}/><span className="sm:hidden text-xs font-bold">تحديث</span></button>
    </div>
    {feedback && <div role={feedback.type === 'error' ? 'alert' : 'status'} className={`p-3 rounded-2xl text-xs font-bold flex items-start gap-2 ${feedback.type === 'success' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-red-50 text-red-800 border border-red-200'}`}>{feedback.type === 'success' ? <Check size={16}/> : <AlertCircle size={16}/>}<span className="flex-1">{feedback.message}</span><button type="button" onClick={() => setFeedback(null)} className="min-h-[44px] min-w-[44px] -m-2 inline-flex items-center justify-center" aria-label="إغلاق الرسالة"><X size={15}/></button></div>}
    {loadError && <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"><p className="font-bold">تعذر تحميل بيانات المصفوفة</p><p className="mt-1 text-xs">{loadError}</p><button type="button" onClick={() => void fetchMatrixData()} className="mt-3 min-h-[44px] rounded-xl bg-white border border-red-200 px-4 text-xs font-bold">إعادة المحاولة</button></div>}
    <div className="bg-white rounded-3xl border border-slate-100 shadow-sm p-3 sm:p-4 space-y-3">
      <label className="relative block"><Search size={16} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400"/><input type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="ابحث باسم الصلاحية أو المفتاح أو الوحدة..." aria-label="البحث في الصلاحيات" className="w-full min-h-[44px] pr-10 pl-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold"/></label>
      <div className="flex items-center gap-2 overflow-x-auto pb-1 custom-scrollbar" aria-label="تصنيف الصلاحيات حسب الوحدة">
        <button type="button" onClick={() => setActiveModuleFilter('ALL')} aria-pressed={activeModuleFilter === 'ALL'} className={`min-h-[44px] px-3.5 rounded-xl text-xs font-bold whitespace-nowrap ${activeModuleFilter === 'ALL' ? 'bg-[#1E4D4D] text-white' : 'bg-white text-slate-600 border border-slate-200'}`}>جميع الوحدات ({permissions.length})</button>
        {modules.map((m) => <button key={m} type="button" onClick={() => setActiveModuleFilter(m)} aria-pressed={activeModuleFilter === m} className={`min-h-[44px] px-3.5 rounded-xl text-xs font-bold whitespace-nowrap uppercase ${activeModuleFilter === m ? 'bg-[#1E4D4D] text-white' : 'bg-white text-slate-600 border border-slate-200'}`}>{m}</button>)}
      </div>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-50 border border-slate-100 p-3 text-[11px] font-bold text-slate-500"><span className="inline-flex items-center gap-1.5"><ShieldCheck size={15} className="text-emerald-600"/> الأدوار النظامية محمية للعرض فقط</span><span>{filteredPermissions.length} من {permissions.length} صلاحية قابلة للإسناد</span></div>

    <div className="hidden md:block bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden"><div className="overflow-x-auto custom-scrollbar"><table className="w-full text-right border-collapse min-w-[760px]">
      <thead><tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-black text-slate-600"><th scope="col" className="p-3.5 sticky right-0 bg-slate-50 z-10 min-w-[240px]">الصلاحية والوحدة</th>
        {roles.map((role) => <th scope="col" key={role.id} className="p-3 text-center min-w-[150px]"><div className="flex flex-col items-center gap-2"><span className="font-bold">{role.name}</span><span className={`text-[9px] px-2 py-1 rounded font-mono ${role.isSystemRole ? 'bg-emerald-100 text-emerald-800' : 'bg-purple-100 text-purple-800'}`}>{role.isSystemRole ? 'نظامي محمي' : 'مخصص'}</span>
          {role.isSystemRole ? <span className="text-[10px] text-slate-400">للعرض فقط</span> : <button type="button" onClick={() => void saveRole(role)} disabled={savingRoleId !== null || hasUnmappedPermissions(role)} title={hasUnmappedPermissions(role) ? 'مفاتيح غير معروفة؛ لن يتم الحفظ لتجنب فقدانها.' : undefined} className="min-h-[44px] px-3 rounded-xl bg-[#1E4D4D] text-white text-[11px] font-bold disabled:opacity-50">{savingRoleId === role.id ? 'جارٍ الحفظ...' : hasUnmappedPermissions(role) ? 'مفاتيح غير معروفة' : 'حفظ الدور'}</button>}</div></th>)}
      </tr></thead><tbody className="divide-y divide-slate-100 text-xs">
        {filteredPermissions.map((p) => <tr key={p.key} className="hover:bg-slate-50/60"><th scope="row" className="p-3.5 text-right sticky right-0 bg-white z-10 border-l border-slate-100"><span className="block font-bold text-slate-800">{p.description}</span><span className="block mt-1 text-[10px] font-mono text-slate-400 break-all">{p.key}</span><span className="inline-block mt-1 text-[9px] bg-slate-100 text-slate-600 font-bold px-1.5 rounded uppercase">{p.module}</span></th>
          {roles.map((role) => <td key={role.id} className="p-2 text-center">{role.isSystemRole ? <span className="inline-flex w-8 h-8 items-center justify-center rounded-lg bg-slate-50 text-slate-400" aria-label={hasPermission(role,p.key) ? 'ممنوحة ضمن دور نظامي محمي' : 'غير ممنوحة'}>{hasPermission(role,p.key) ? <Check size={15}/> : <X size={14}/>}</span> : <label className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center cursor-pointer"><input type="checkbox" checked={hasPermission(role,p.key)} disabled={savingRoleId !== null} onChange={(e) => togglePermission(role,p.key,e.target.checked)} className="h-5 w-5 accent-emerald-700" aria-label={`${p.key} — ${role.name}`}/></label>}</td>)}
        </tr>)}
        {filteredPermissions.length === 0 && <tr><td colSpan={roles.length+1} className="p-8 text-center text-slate-400">لا توجد صلاحيات مطابقة للبحث.</td></tr>}
      </tbody></table></div></div>

    <div className="md:hidden space-y-3"><label className="block text-xs font-bold text-slate-700">الدور<select value={activeMobileRoleId} onChange={(e) => setActiveMobileRoleId(e.target.value)} className="mt-2 w-full min-h-[44px] rounded-xl border border-slate-200 bg-white px-3 text-sm">{roles.map((r) => <option key={r.id} value={r.id}>{r.name}{r.isSystemRole ? ' — محمي' : ''}</option>)}</select></label>
      {mobileRole && <div className="rounded-2xl border border-slate-100 bg-white p-3 space-y-3"><div className="flex items-center justify-between gap-2"><span className="text-xs font-black text-slate-800">{mobileRole.name}</span>
        {mobileRole.isSystemRole ? <span className="text-[10px] font-bold text-slate-400">دور نظامي — للعرض فقط</span> : <button type="button" onClick={() => void saveRole(mobileRole)} disabled={savingRoleId !== null || hasUnmappedPermissions(mobileRole)} title={hasUnmappedPermissions(mobileRole) ? 'مفاتيح غير معروفة؛ لن يتم الحفظ لتجنب فقدانها.' : undefined} className="min-h-[44px] px-4 rounded-xl bg-[#1E4D4D] text-white text-xs font-bold disabled:opacity-50">{savingRoleId === mobileRole.id ? 'جارٍ الحفظ...' : hasUnmappedPermissions(mobileRole) ? 'مفاتيح غير معروفة' : 'حفظ الصلاحيات'}</button>}</div>
        {filteredPermissions.map((p) => <label key={p.key} className="flex items-center justify-between gap-3 min-h-[52px] border-t border-slate-100 py-2"><span className="min-w-0"><span className="block text-xs font-bold text-slate-700">{p.description}</span><span className="block text-[10px] font-mono text-slate-400 break-all">{p.key}</span></span><input type="checkbox" checked={hasPermission(mobileRole,p.key)} disabled={mobileRole.isSystemRole || savingRoleId !== null} onChange={(e) => togglePermission(mobileRole,p.key,e.target.checked)} className="h-5 w-5 shrink-0 accent-emerald-700" aria-label={`${p.key} — ${mobileRole.name}`}/></label>)}
        {filteredPermissions.length === 0 && <p className="py-5 text-center text-xs text-slate-400">لا توجد صلاحيات مطابقة للبحث.</p>}
      </div>}
    </div>
    <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-100 flex flex-wrap items-center gap-3 text-[11px] font-bold text-slate-500"><span className="inline-flex items-center gap-1.5"><Check size={14} className="text-emerald-600"/> صلاحية ممنوحة</span><span className="inline-flex items-center gap-1.5"><X size={14} className="text-slate-400"/> صلاحية غير ممنوحة</span><span className="font-medium text-slate-400">يتم التحقق من التعديلات وحفظها عبر واجهة RBAC الخلفية.</span></div>
  </div>;
};
export default PermissionMatrix;
