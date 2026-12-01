// src/features/organization/pages/OrganizationModule.tsx
import React, { useState } from 'react';
import { 
  Building2, Users, KeyRound, Grid, Layers
} from 'lucide-react';
import { OrganizationDashboard } from '../components/OrganizationDashboard';
import { UserManagement } from '../components/UserManagement';
import { RoleManagement } from '../components/RoleManagement';
import { PermissionMatrix } from '../components/PermissionMatrix';
import { BranchSecurityManager } from '../components/BranchSecurityManager';
import { useAuthStore } from '../../../store/authStore';
import { can } from '../../../utils/permissions';

export const OrganizationModule: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'dashboard' | 'users' | 'roles' | 'matrix' | 'branches'>('users');
  const { tenantId, user, permissions, permissionsLoaded } = useAuthStore();

  const allTabs = [
    { id: 'dashboard', label: 'لوحة الهيكل والمؤشرات', icon: Layers },
    { id: 'users', label: 'المستخدمون والصلاحيات', icon: Users },
    { id: 'roles', label: 'الأدوار والمجموعات', icon: KeyRound },
    { id: 'matrix', label: 'مصفوفة الصلاحيات', icon: Grid },
    { id: 'branches', label: 'أمان وضوابط الفروع', icon: Building2 },
  ] as const;
  const tabs = allTabs.filter((tab) => {
    if (tab.id === 'dashboard') return can('organization.view', permissions, permissionsLoaded);
    if (tab.id === 'users') return can('users.view', permissions, permissionsLoaded);
    if (tab.id === 'roles' || tab.id === 'matrix') return can('users.roles.manage', permissions, permissionsLoaded);
    return can('branches.view', permissions, permissionsLoaded);
  });

  return (
    <div dir="rtl" className="w-full min-w-0 px-3 py-4 sm:px-6 sm:py-6 max-w-7xl mx-auto space-y-5 sm:space-y-6">
      {/* Top Header Card */}
      <div className="min-w-0 flex flex-col xl:flex-row xl:items-center justify-between gap-4 bg-white p-4 sm:p-5 rounded-3xl border border-slate-100 shadow-sm">
        <div className="min-w-0 flex items-start sm:items-center gap-3.5">
          <div className="w-12 h-12 shrink-0 rounded-2xl bg-gradient-to-br from-[#1E4D4D] to-[#2E7272] text-white flex items-center justify-center shadow-lg shadow-emerald-950/15">
            <Building2 size={24} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="min-w-0 text-base sm:text-lg font-black text-slate-800 leading-snug break-words">
                إدارة المؤسسة والصلاحيات المتقدمة (RBAC & IAM)
              </h1>
              <span className="shrink-0 bg-emerald-50 text-emerald-700 text-[10px] font-black px-2.5 py-1 rounded-full border border-emerald-200">
                Sovereign Enterprise
              </span>
            </div>
            <p className="mt-2 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1 text-[11px] sm:text-xs text-slate-400 font-medium">
              <span>معرف المؤسسة الحالي:</span>
              <span className="min-w-0 max-w-full font-mono text-slate-600 font-bold break-all [overflow-wrap:anywhere]">{tenantId || 'غير معرف'}</span>
              <span aria-hidden="true" className="px-1 text-slate-300">|</span>
              <span>المستخدم:</span>
              <span className="min-w-0 font-bold text-slate-700 break-words">{user?.username || user?.role || 'المشرف'}</span>
            </p>
          </div>
        </div>

        {/* Tab Navigation */}
        <div role="tablist" aria-label="أقسام إدارة المؤسسة" className="w-full xl:w-auto min-w-0 flex flex-wrap items-center gap-1.5 bg-slate-50 p-1.5 rounded-2xl border border-slate-200/60">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setActiveTab(tab.id as any)}
                className={`min-h-[44px] min-w-[44px] px-3 sm:px-3.5 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-2 whitespace-nowrap transition-all ${
                  isActive
                    ? 'bg-[#1E4D4D] text-white shadow-md shadow-emerald-950/10'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-white/80'
                }`}
              >
                <Icon size={15} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Main View Area */}
      <div className="min-w-0">
        {tabs.length === 0 && <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">لا توجد صلاحية لعرض وحدات إدارة المؤسسة.</div>}
        {activeTab === 'dashboard' && <OrganizationDashboard onNavigateTab={(tab) => setActiveTab(tab as any)} />}
        {activeTab === 'users' && <UserManagement />}
        {activeTab === 'roles' && <RoleManagement />}
        {activeTab === 'matrix' && <PermissionMatrix />}
        {activeTab === 'branches' && <BranchSecurityManager />}
      </div>
    </div>
  );
};

export default OrganizationModule;
