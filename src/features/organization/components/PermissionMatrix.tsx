// src/features/organization/components/PermissionMatrix.tsx
import React, { useState, useEffect, useMemo } from 'react';
import {
  Check, X, RefreshCw, ChevronDown, ChevronLeft,
  Copy, RotateCcw, Save, GitCompare, CheckSquare, Square, Layers
} from 'lucide-react';
import { PermissionDefinition, RoleItem } from '../types';
import { resolveCanonicalPermission } from '@/utils/permissions';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';

interface SectionNode {
  id: string;
  label: string;
  permissions: PermissionDefinition[];
}

const SECTION_LABELS: Record<string, string> = {
  organization: 'لوحة التحكم والمؤسسة',
  sales: 'المبيعات ونقطة البيع',
  purchases: 'المشتريات',
  inventory: 'الأصناف والمخزون',
  branches: 'الفروع والتحويلات',
  partners: 'العملاء والموردون والشركاء',
  accounting: 'الحسابات والقيود',
  vouchers: 'الصندوق وسندات القبض والصرف',
  reports: 'التقارير والأرشيف',
  users: 'المستخدمون والأدوار',
  settings: 'الإعدادات والأمان',
  sync: 'المزامنة والتكاملات'
};

const ACTION_BADGE_LABELS: Record<string, string> = {
  view: 'عرض',
  create: 'إضافة',
  edit: 'تعديل',
  update: 'تعديل',
  delete: 'حذف',
  print: 'طباعة',
  export: 'تصدير/طباعة',
  approve: 'اعتماد',
  cancel: 'إلغاء',
  manage: 'إدارة',
  post: 'ترحيل',
  adjust: 'تسوية',
  reconcile: 'مطابقة'
};

function resolveSectionId(perm: PermissionDefinition): string {
  if (perm.key.startsWith('accounting.voucher.')) return 'vouchers';
  if (perm.module === 'archive') return 'reports';
  if (perm.module === 'api') return 'sync';
  return SECTION_LABELS[perm.module] ? perm.module : 'settings';
}

export const PermissionMatrix: React.FC = () => {
  const [permissions, setPermissions] = useState<PermissionDefinition[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [activeView, setActiveView] = useState<'tree' | 'compare' | 'table'>('tree');
  const [activeModuleFilter, setActiveModuleFilter] = useState<string>('ALL');
  const [isLoading, setIsLoading] = useState(false);
  const [matrix, setMatrix] = useState<Record<string, Record<string, boolean>>>({});
  const [isSavingRoleId, setIsSavingRoleId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Tree Editor state (adapted from hierarchical screen-permission tree)
  const [selectedRoleId, setSelectedRoleId] = useState<string>('');
  const [draftPermissions, setDraftPermissions] = useState<Set<string>>(new Set());
  const [isDirty, setIsDirty] = useState(false);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const [copySourceRoleId, setCopySourceRoleId] = useState<string>('');
  const [restoreTemplate, setRestoreTemplate] = useState<string>('');

  // Compare two roles state
  const [compareRoleAId, setCompareRoleAId] = useState<string>('');
  const [compareRoleBId, setCompareRoleBId] = useState<string>('');

  const fetchMatrixData = async () => {
    setIsLoading(true);
    try {
      const response = await unifiedTransport.get<any>('/api/rbac/matrix');
      if (response?.success && response.data) {
        const loadedPerms: PermissionDefinition[] = response.data.permissions || [];
        const loadedRoles: RoleItem[] = response.data.roles || [];
        const loadedMatrix: Record<string, Record<string, boolean>> = response.data.matrix || {};
        setPermissions(loadedPerms);
        setRoles(loadedRoles);
        setMatrix(loadedMatrix);

        // Initialize expanded sections
        const initialExpanded: Record<string, boolean> = {};
        for (const p of loadedPerms) {
          initialExpanded[resolveSectionId(p)] = true;
        }
        setExpandedSections((prev) => (Object.keys(prev).length ? prev : initialExpanded));

        // Select first custom role (or first role) if none selected
        if (!selectedRoleId && loadedRoles.length > 0) {
          const defaultRole = loadedRoles.find((r) => !r.isSystemRole) ?? loadedRoles[0];
          if (defaultRole) {
            setSelectedRoleId(defaultRole.id);
            const granted = Object.entries(loadedMatrix[defaultRole.name] || {})
              .filter(([, v]) => v === true)
              .map(([k]) => k);
            setDraftPermissions(new Set(granted));
            setIsDirty(false);
          }
        } else if (selectedRoleId) {
          const currentRole = loadedRoles.find((r) => r.id === selectedRoleId);
          if (currentRole) {
            const granted = Object.entries(loadedMatrix[currentRole.name] || {})
              .filter(([, v]) => v === true)
              .map(([k]) => k);
            setDraftPermissions(new Set(granted));
            setIsDirty(false);
          }
        }

        if (!compareRoleAId && loadedRoles.length >= 2) {
          const firstRole = loadedRoles[0];
          const secondRole = loadedRoles[1];
          if (firstRole && secondRole) {
            setCompareRoleAId(firstRole.id);
            setCompareRoleBId(secondRole.id);
          }
        }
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

  const selectedRole = useMemo(
    () => roles.find((r) => r.id === selectedRoleId) || null,
    [roles, selectedRoleId]
  );

  const handleSelectRole = (roleId: string) => {
    setSelectedRoleId(roleId);
    const target = roles.find((r) => r.id === roleId);
    if (target) {
      const granted = Object.entries(matrix[target.name] || {})
        .filter(([, v]) => v === true)
        .map(([k]) => k);
      setDraftPermissions(new Set(granted));
    } else {
      setDraftPermissions(new Set());
    }
    setIsDirty(false);
    setFeedback(null);
  };

  const sectionTree: SectionNode[] = useMemo(() => {
    const map = new Map<string, PermissionDefinition[]>();
    for (const perm of permissions) {
      if (perm.key.startsWith('platform.') || perm.key === 'system.admin_reset') continue;
      const secId = resolveSectionId(perm);
      const list = map.get(secId) || [];
      list.push(perm);
      map.set(secId, list);
    }
    return Object.keys(SECTION_LABELS)
      .filter((id) => map.has(id))
      .map((id) => ({
        id,
        label: SECTION_LABELS[id] ?? id,
        permissions: map.get(id) || []
      }));
  }, [permissions]);

  const allTenantKeys = useMemo(
    () => sectionTree.flatMap((sec) => sec.permissions.map((p) => p.key)),
    [sectionTree]
  );

  const toggleDraftPermission = (key: string) => {
    if (!selectedRole || selectedRole.isSystemRole) return;
    setDraftPermissions((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setIsDirty(true);
  };

  const setSectionPermissions = (section: SectionNode, grant: boolean) => {
    if (!selectedRole || selectedRole.isSystemRole) return;
    setDraftPermissions((prev) => {
      const next = new Set(prev);
      for (const perm of section.permissions) {
        if (grant) next.add(perm.key);
        else next.delete(perm.key);
      }
      return next;
    });
    setIsDirty(true);
  };

  const setAllSystemPermissions = (grant: boolean) => {
    if (!selectedRole || selectedRole.isSystemRole) return;
    setDraftPermissions(grant ? new Set(allTenantKeys) : new Set());
    setIsDirty(true);
  };

  const handleSaveTreeChanges = async () => {
    if (!selectedRole || selectedRole.isSystemRole || isSavingRoleId) return;
    const nextList = Array.from(draftPermissions);
    setIsSavingRoleId(selectedRole.id);
    setFeedback(null);
    try {
      const response = await unifiedTransport.put<any>(`/api/rbac/matrix/${selectedRole.id}`, {
        permissions: nextList
      });
      if (!response?.success) throw new Error(response?.error || 'تعذر حفظ المصفوفة');
      setMatrix((prev) => ({
        ...prev,
        [selectedRole.name]: Object.fromEntries(
          permissions.map((p) => [p.key, draftPermissions.has(p.key)])
        )
      }));
      setRoles((prev) =>
        prev.map((r) => (r.id === selectedRole.id ? { ...r, permissions: nextList } : r))
      );
      setIsDirty(false);
      setFeedback({ type: 'success', text: `تم حفظ صلاحيات الدور (${selectedRole.name}) بنجاح.` });
    } catch (error: any) {
      setFeedback({ type: 'error', text: error?.message || 'فشل حفظ الصلاحيات.' });
    } finally {
      setIsSavingRoleId(null);
    }
  };

  const handleCopyFromRole = async () => {
    if (!selectedRole || selectedRole.isSystemRole || !copySourceRoleId) return;
    setIsSavingRoleId(selectedRole.id);
    setFeedback(null);
    try {
      const response = await unifiedTransport.post<any>(`/api/rbac/roles/${selectedRole.id}/copy-from`, {
        sourceRoleId: copySourceRoleId
      });
      if (!response?.success) throw new Error(response?.error || 'فشل نسخ الصلاحيات');
      setFeedback({ type: 'success', text: response.message || 'تم نسخ الصلاحيات بنجاح.' });
      setCopySourceRoleId('');
      await fetchMatrixData();
    } catch (error: any) {
      setFeedback({ type: 'error', text: error?.message || 'تعذر نسخ الصلاحيات من الدور المصدر.' });
    } finally {
      setIsSavingRoleId(null);
    }
  };

  const handleRestoreDefaults = async () => {
    if (!selectedRole || selectedRole.isSystemRole) return;
    if (!window.confirm(`هل تريد استعادة الصلاحيات الافتراضية للدور (${selectedRole.name})؟`)) return;
    setIsSavingRoleId(selectedRole.id);
    setFeedback(null);
    try {
      const response = await unifiedTransport.post<any>(`/api/rbac/roles/${selectedRole.id}/restore-defaults`, {
        templateRoleName: restoreTemplate || undefined
      });
      if (!response?.success) throw new Error(response?.error || 'فشلت استعادة الصلاحيات الافتراضية');
      setFeedback({ type: 'success', text: response.message || 'تمت استعادة الصلاحيات الافتراضية بنجاح.' });
      await fetchMatrixData();
    } catch (error: any) {
      setFeedback({ type: 'error', text: error?.message || 'تعذر استعادة الصلاحيات الافتراضية.' });
    } finally {
      setIsSavingRoleId(null);
    }
  };

  // Legacy quick-toggle handler for table view
  const modules = Array.from(new Set(permissions.map((p) => p.module)));
  const filteredPermissions = activeModuleFilter === 'ALL'
    ? permissions
    : permissions.filter((p) => p.module === activeModuleFilter);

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
      ? current.filter((key) => key !== permissionKey)
      : [...current, permissionKey];

    setIsSavingRoleId(role.id);
    setFeedback(null);
    try {
      const response = await unifiedTransport.put<any>(`/api/rbac/matrix/${role.id}`, { permissions: next });
      if (!response?.success) throw new Error(response?.error || 'تعذر حفظ المصفوفة');
      setMatrix((previous) => ({
        ...previous,
        [role.name]: Object.fromEntries(
          permissions.map((permission) => [permission.key, next.includes(permission.key)])
        )
      }));
      setRoles((previous) =>
        previous.map((item) => (item.id === role.id ? { ...item, permissions: next } : item))
      );
      if (role.id === selectedRoleId) {
        setDraftPermissions(new Set(next));
        setIsDirty(false);
      }
      setFeedback({ type: 'success', text: 'تم حفظ صلاحيات الدور بنجاح.' });
    } catch (error: any) {
      setFeedback({ type: 'error', text: error?.message || 'فشل حفظ الصلاحيات؛ لم يتم اعتماد التغيير.' });
      await fetchMatrixData();
    } finally {
      setIsSavingRoleId(null);
    }
  };

  // Role comparison computed diff
  const comparison = useMemo(() => {
    const roleA = roles.find((r) => r.id === compareRoleAId);
    const roleB = roles.find((r) => r.id === compareRoleBId);
    if (!roleA || !roleB) return null;
    const inBoth: PermissionDefinition[] = [];
    const onlyInA: PermissionDefinition[] = [];
    const onlyInB: PermissionDefinition[] = [];
    for (const perm of permissions) {
      if (perm.key.startsWith('platform.') || perm.key === 'system.admin_reset') continue;
      const hasA = matrix[roleA.name]?.[perm.key] === true;
      const hasB = matrix[roleB.name]?.[perm.key] === true;
      if (hasA && hasB) inBoth.push(perm);
      else if (hasA) onlyInA.push(perm);
      else if (hasB) onlyInB.push(perm);
    }
    return { roleA, roleB, inBoth, onlyInA, onlyInB };
  }, [roles, compareRoleAId, compareRoleBId, permissions, matrix]);

  const setAllExpanded = (expanded: boolean) => {
    const next: Record<string, boolean> = {};
    for (const sec of sectionTree) next[sec.id] = expanded;
    setExpandedSections(next);
  };

  return (
    <div className="space-y-4">
      {/* Top Header Card */}
      <div className="bg-white p-4 rounded-3xl border border-slate-100 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-black text-slate-800">مصفوفة الصلاحيات الشجرية والمتقدمة</h3>
          <p className="text-[11px] text-slate-400 font-medium">
            توزيع الصلاحيات المستقلة على أقسام النظام بنظام الشجرة القابلة للفتح والإغلاق ومقارنة الأدوار
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex bg-slate-100 p-1 rounded-2xl text-[11px] font-bold">
            <button
              type="button"
              onClick={() => setActiveView('tree')}
              className={`px-3 py-1.5 rounded-xl flex items-center gap-1.5 transition-all ${
                activeView === 'tree' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'text-slate-600'
              }`}
            >
              <Layers size={13} />
              <span>الشجرة والتوزيع</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveView('compare')}
              className={`px-3 py-1.5 rounded-xl flex items-center gap-1.5 transition-all ${
                activeView === 'compare' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'text-slate-600'
              }`}
            >
              <GitCompare size={13} />
              <span>مقارنة دورين</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveView('table')}
              className={`px-3 py-1.5 rounded-xl transition-all ${
                activeView === 'table' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'text-slate-600'
              }`}
            >
              الجدول الشامل
            </button>
          </div>

          <button
            type="button"
            onClick={fetchMatrixData}
            disabled={isLoading}
            className="p-2.5 bg-slate-50 hover:bg-slate-100 text-slate-600 rounded-2xl border border-slate-200 transition-colors"
            title="تحديث"
          >
            <RefreshCw size={16} className={isLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          className={`rounded-2xl border px-4 py-2.5 text-xs font-bold flex items-center justify-between ${
            feedback.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-red-200 bg-red-50 text-red-800'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} className="opacity-60 hover:opacity-100">
            <X size={14} />
          </button>
        </div>
      )}

      {/* VIEW 1: Collapsible Hierarchical Permission Tree */}
      {activeView === 'tree' && (
        <div className="space-y-4">
          {/* Role Toolbar + Bulk Controls */}
          <div className="bg-white p-4 rounded-3xl border border-slate-100 shadow-sm space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] font-black text-slate-600 mb-1">اختر الدور لتوزيع صلاحياته</label>
                <select
                  value={selectedRoleId}
                  onChange={(e) => handleSelectRole(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800"
                >
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.isSystemRole ? 'دور نظامي - للعرض فقط' : 'دور مخصص'})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-black text-slate-600 mb-1">نسخ صلاحيات من دور آخر</label>
                <div className="flex gap-1.5">
                  <select
                    value={copySourceRoleId}
                    onChange={(e) => setCopySourceRoleId(e.target.value)}
                    disabled={!selectedRole || selectedRole.isSystemRole}
                    className="flex-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 disabled:opacity-50"
                  >
                    <option value="">اختر الدور المصدر...</option>
                    {roles
                      .filter((r) => r.id !== selectedRoleId)
                      .map((r) => (
                        <option key={r.id} value={r.id}>{r.name}</option>
                      ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleCopyFromRole}
                    disabled={!selectedRole || selectedRole.isSystemRole || !copySourceRoleId || isSavingRoleId !== null}
                    className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold flex items-center gap-1 disabled:opacity-40"
                    title="نسخ الصلاحيات"
                  >
                    <Copy size={13} />
                    <span>نسخ</span>
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-black text-slate-600 mb-1">استعادة الصلاحيات الافتراضية</label>
                <div className="flex gap-1.5">
                  <select
                    value={restoreTemplate}
                    onChange={(e) => setRestoreTemplate(e.target.value)}
                    disabled={!selectedRole || selectedRole.isSystemRole}
                    className="flex-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 disabled:opacity-50"
                  >
                    <option value="">تفريغ جميع الصلاحيات</option>
                    <option value="CASHIER">قالب كاشير (CASHIER)</option>
                    <option value="PHARMACIST">قالب صيدلي (PHARMACIST)</option>
                    <option value="ACCOUNTANT">قالب محاسب (ACCOUNTANT)</option>
                    <option value="INVENTORY_MANAGER">قالب مدير مخزون</option>
                    <option value="AUDITOR">قالب مراجع (قراءة فقط)</option>
                  </select>
                  <button
                    type="button"
                    onClick={handleRestoreDefaults}
                    disabled={!selectedRole || selectedRole.isSystemRole || isSavingRoleId !== null}
                    className="px-3 py-2 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-xl text-xs font-bold flex items-center gap-1 disabled:opacity-40"
                  >
                    <RotateCcw size={13} />
                    <span>استعادة</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Summary & Global Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="px-3 py-1 rounded-full bg-emerald-50 text-emerald-800 font-black border border-emerald-200">
                  ملخص الصلاحيات الممنوحة: {draftPermissions.size} / {allTenantKeys.length}
                </span>
                <button
                  type="button"
                  onClick={() => setAllExpanded(true)}
                  className="px-2.5 py-1 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold"
                >
                  فتح جميع الأقسام
                </button>
                <button
                  type="button"
                  onClick={() => setAllExpanded(false)}
                  className="px-2.5 py-1 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold"
                >
                  إغلاق الكل
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {selectedRole && !selectedRole.isSystemRole && (
                  <>
                    <button
                      type="button"
                      onClick={() => setAllSystemPermissions(true)}
                      className="px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[11px] font-bold flex items-center gap-1"
                    >
                      <CheckSquare size={13} />
                      <span>تحديد جميع صلاحيات النظام</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setAllSystemPermissions(false)}
                      className="px-3 py-1.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 text-[11px] font-bold flex items-center gap-1"
                    >
                      <Square size={13} />
                      <span>إلغاء جميع الصلاحيات</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveTreeChanges}
                      disabled={!isDirty || isSavingRoleId !== null}
                      className="px-4 py-1.5 rounded-xl bg-[#1E4D4D] hover:bg-[#153838] text-white text-xs font-bold flex items-center gap-1.5 shadow-sm disabled:opacity-40"
                    >
                      <Save size={14} />
                      <span>{isSavingRoleId ? 'جارٍ الحفظ...' : 'حفظ التعديلات'}</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Collapsible Section Tree */}
          <div className="space-y-2.5">
            {sectionTree.map((section) => {
              const isOpen = expandedSections[section.id] !== false;
              const grantedCount = section.permissions.filter((p) => draftPermissions.has(p.key)).length;
              const totalCount = section.permissions.length;
              return (
                <div
                  key={section.id}
                  className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-slate-50/80 border-b border-slate-100">
                    <button
                      type="button"
                      onClick={() => setExpandedSections((prev) => ({ ...prev, [section.id]: !isOpen }))}
                      className="flex items-center gap-2 text-right font-black text-xs text-slate-800"
                    >
                      {isOpen ? <ChevronDown size={16} className="text-[#1E4D4D]" /> : <ChevronLeft size={16} className="text-slate-400" />}
                      <span>{section.label}</span>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white border border-slate-200 text-slate-600">
                        {grantedCount} / {totalCount}
                      </span>
                    </button>

                    {selectedRole && !selectedRole.isSystemRole && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSectionPermissions(section, true)}
                          className="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-[10px] font-bold"
                        >
                          تحديد الكل
                        </button>
                        <button
                          type="button"
                          onClick={() => setSectionPermissions(section, false)}
                          className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-[10px] font-bold"
                        >
                          إلغاء الكل
                        </button>
                      </div>
                    )}
                  </div>

                  {isOpen && (
                    <div className="p-3.5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                      {section.permissions.map((perm) => {
                        const checked = draftPermissions.has(perm.key);
                        const readOnly = !selectedRole || selectedRole.isSystemRole;
                        return (
                          <label
                            key={perm.key}
                            className={`flex items-start gap-2.5 p-2.5 rounded-2xl border transition-colors ${
                              readOnly ? 'cursor-default opacity-80' : 'cursor-pointer'
                            } ${
                              checked
                                ? 'bg-emerald-50/70 border-emerald-200'
                                : 'bg-slate-50/50 border-slate-200/70 hover:bg-slate-50'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={readOnly}
                              onChange={() => toggleDraftPermission(perm.key)}
                              className="mt-0.5 w-4 h-4 accent-[#1E4D4D] rounded"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-[11px] font-bold text-slate-800 leading-snug">
                                  {perm.description}
                                </span>
                                <span className="shrink-0 text-[9px] font-black px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600">
                                  {ACTION_BADGE_LABELS[perm.action] || perm.action}
                                </span>
                              </div>
                              <div className="text-[9px] font-mono text-slate-400 mt-0.5 truncate">
                                {perm.key}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* VIEW 2: Compare Two Roles */}
      {activeView === 'compare' && (
        <div className="space-y-4">
          <div className="bg-white p-4 rounded-3xl border border-slate-100 shadow-sm grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-black text-slate-700 mb-1">الدور الأول (أ)</label>
              <select
                value={compareRoleAId}
                onChange={(e) => setCompareRoleAId(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800"
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-black text-slate-700 mb-1">الدور الثاني (ب)</label>
              <select
                value={compareRoleBId}
                onChange={(e) => setCompareRoleBId(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800"
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </div>
          </div>

          {comparison && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="bg-white rounded-3xl p-4 border border-emerald-200/70 shadow-sm">
                <h4 className="text-xs font-black text-emerald-800 mb-2">
                  صلاحيات مشتركة ({comparison.inBoth.length})
                </h4>
                <div className="space-y-1.5 max-h-96 overflow-y-auto custom-scrollbar">
                  {comparison.inBoth.map((p) => (
                    <div key={p.key} className="p-2 rounded-xl bg-emerald-50/60 text-[11px] font-bold text-slate-700">
                      <div>{p.description}</div>
                      <div className="text-[9px] font-mono text-slate-400">{p.key}</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="bg-white rounded-3xl p-4 border border-blue-200/70 shadow-sm">
                <h4 className="text-xs font-black text-blue-800 mb-2">
                  حصرية للدور {comparison.roleA.name} ({comparison.onlyInA.length})
                </h4>
                <div className="space-y-1.5 max-h-96 overflow-y-auto custom-scrollbar">
                  {comparison.onlyInA.length === 0 ? (
                    <p className="text-[11px] text-slate-400">لا توجد صلاحيات حصرية.</p>
                  ) : comparison.onlyInA.map((p) => (
                    <div key={p.key} className="p-2 rounded-xl bg-blue-50/60 text-[11px] font-bold text-slate-700">
                      <div>{p.description}</div>
                      <div className="text-[9px] font-mono text-slate-400">{p.key}</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="bg-white rounded-3xl p-4 border border-purple-200/70 shadow-sm">
                <h4 className="text-xs font-black text-purple-800 mb-2">
                  حصرية للدور {comparison.roleB.name} ({comparison.onlyInB.length})
                </h4>
                <div className="space-y-1.5 max-h-96 overflow-y-auto custom-scrollbar">
                  {comparison.onlyInB.length === 0 ? (
                    <p className="text-[11px] text-slate-400">لا توجد صلاحيات حصرية.</p>
                  ) : comparison.onlyInB.map((p) => (
                    <div key={p.key} className="p-2 rounded-xl bg-purple-50/60 text-[11px] font-bold text-slate-700">
                      <div>{p.description}</div>
                      <div className="text-[9px] font-mono text-slate-400">{p.key}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* VIEW 3: Full Matrix Table (preserved) */}
      {activeView === 'table' && (
        <>
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 custom-scrollbar">
            <button
              type="button"
              onClick={() => setActiveModuleFilter('ALL')}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                activeModuleFilter === 'ALL'
                  ? 'bg-[#1E4D4D] text-white shadow-sm'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              جميع الوحدات ({permissions.length})
            </button>
            {modules.map((mod) => (
              <button
                type="button"
                key={mod}
                onClick={() => setActiveModuleFilter(mod)}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap uppercase transition-all ${
                  activeModuleFilter === mod
                    ? 'bg-[#1E4D4D] text-white shadow-sm'
                    : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
                }`}
              >
                {SECTION_LABELS[mod] || mod}
              </button>
            ))}
          </div>

          <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">
            <div className="overflow-x-auto custom-scrollbar">
              <table className="w-full text-right border-collapse min-w-[700px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200/80 text-[11px] font-black text-slate-600">
                    <th className="p-3.5 sticky right-0 bg-slate-50 z-10 w-72">الصلاحية والوحدة</th>
                    {roles.map((role) => (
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
                  {filteredPermissions.map((perm) => (
                    <tr key={perm.key} className="hover:bg-slate-50/60 transition-colors">
                      <td className="p-3.5 sticky right-0 bg-white group-hover:bg-slate-50 z-10 border-l border-slate-100">
                        <div className="font-bold text-slate-800 text-xs">{perm.description}</div>
                        <div className="flex items-center gap-1 mt-0.5">
                          <span className="text-[9px] font-mono text-slate-400">{perm.key}</span>
                          <span className="text-[8px] bg-slate-100 text-slate-600 font-bold px-1.5 rounded">
                            {SECTION_LABELS[perm.module] || perm.module}
                          </span>
                        </div>
                      </td>

                      {roles.map((role) => {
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
        </>
      )}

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
          كل صلاحية مستقلة تماماً ولا تمنح أي صلاحية أخرى تلقائياً؛ التغييرات تُحفظ على الخادم وتُبطل ذاكرة الصلاحيات فوراً.
        </div>
      </div>
    </div>
  );
};

export default PermissionMatrix;
