// src/features/organization/components/UserManagement.tsx
import React, { useState, useEffect } from 'react';
import { 
  Users, UserPlus, Search, Shield, Building2, 
  CheckCircle2, XCircle, Sliders, 
  X, Check, AlertCircle, RefreshCw, KeyRound, Clock, RotateCcw
} from 'lucide-react';
import { TenantUserItem, RoleItem, PermissionBreakdownItem } from '../types';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';

const PERMISSION_ACTION_LABELS: Record<string, string> = {
  view: 'قراءة', create: 'إضافة', edit: 'تعديل', update: 'تعديل',
  delete: 'حذف', approve: 'اعتماد', export: 'تصدير', manage: 'إدارة',
  adjust: 'تسوية', reconcile: 'مطابقة'
};
const PERMISSION_RESOURCE_LABELS: Record<string, string> = {
  invoice: 'الفواتير', refund: 'المرتجعات', pos: 'نقطة البيع', price: 'الأسعار',
  product: 'الأصناف والأدوية', batch: 'التشغيلات والصلاحية', audit: 'الجرد والتدقيق',
  transfer: 'التحويلات', journal: 'قيود اليومية', account: 'دليل الحسابات',
  periods: 'الفترات المحاسبية', voucher: 'سندات القبض والصرف', reconcile: 'التسويات البنكية',
  financial: 'القوائم المالية', balance_sheet: 'الميزانية العمومية', profit_loss: 'الأرباح والخسائر',
  trial_balance: 'ميزان المراجعة', general_ledger: 'دفتر الأستاذ', inventory: 'تقارير المخزون',
  customer: 'العملاء', supplier: 'الموردون', tax: 'الضرائب', cash_flow: 'التدفقات النقدية',
  branch: 'الفروع', aging: 'أعمار الديون', backup: 'النسخ الاحتياطي', security: 'أمن النظام',
  directory: 'الدليل المشترك', partner: 'الشركاء', pdf: 'PDF', excel: 'Excel',
  access: 'استخدام التكاملات', assign: 'إسناد الفروع', trigger: 'تشغيل المزامنة',
  keys: 'مفاتيح الربط البرمجي', roles: 'الأدوار', override: 'استثناءات الصلاحيات',
  system: 'وظائف النظام الحساسة'
};

function getPermissionOperationLabel(permission: PermissionBreakdownItem, sectionPermissions: PermissionBreakdownItem[]): string {
  const actionLabel = PERMISSION_ACTION_LABELS[permission.action] || 'صلاحية';
  const sameAction = sectionPermissions.filter(item => item.action === permission.action);
  if (sameAction.length <= 1) return actionLabel;
  const parts = permission.key.split('.');
  const actionSuffixes = new Set(['view', 'create', 'update', 'edit', 'delete', 'approve', 'export', 'manage', 'post', 'adjust', 'reconcile']);
  const resourceParts = actionSuffixes.has(parts[parts.length - 1] || '') ? parts.slice(1, -1) : parts.slice(1);
  const specialResourceKeys: Record<string, string> = {
    'sales.pos.access': 'pos', 'sales.price.override': 'price',
    'users.branch.assign': 'assign', 'sync.trigger': 'trigger', 'api.access': 'access'
  };
  const resourceKey = specialResourceKeys[permission.key] || resourceParts[resourceParts.length - 1] || '';
  const descriptionLabel = String(permission.description || '').replace(/^(عرض|استعراض|مراقبة|متابعة|تصدير|إنشاء|إضافة|تعديل|حذف|إدارة|إصدار|إجراء)\s*/, '');
  const resource = PERMISSION_RESOURCE_LABELS[resourceKey] || resourceKey.replace(/[_-]/g, ' ') || descriptionLabel;
  return resource ? `${actionLabel} · ${resource}` : actionLabel;
}

export const UserManagement: React.FC = () => {
  const [users, setUsers] = useState<TenantUserItem[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [branches, setBranches] = useState<Array<{ id: string; name: string; code: string; isActive: boolean }>>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'INACTIVE'>('ALL');
  const [branchFilter, setBranchFilter] = useState<string>('ALL');
  const [roleFilter, setRoleFilter] = useState<string>('ALL');
  const [isLoading, setIsLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Modal states
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState('sys-role-cashier');
  const [newBranchId, setNewBranchId] = useState('');

  // Edit / Override drawer state
  const [selectedUser, setSelectedUser] = useState<TenantUserItem | null>(null);
  const [userOverrides, setUserOverrides] = useState<Record<string, 'ALLOW' | 'DENY'>>({});
  const [permissionBreakdown, setPermissionBreakdown] = useState<PermissionBreakdownItem[]>([]);
  const [permissionBreakdownLoaded, setPermissionBreakdownLoaded] = useState(false);
  const [selectedUsername, setSelectedUsername] = useState('');
  const [selectedUserActive, setSelectedUserActive] = useState(true);
  const [selectedUserRoles, setSelectedUserRoles] = useState<string[]>([]);
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [selectedBranchIds, setSelectedBranchIds] = useState<string[]>([]);

  // Password reset modal state
  const [passwordTargetUser, setPasswordTargetUser] = useState<TenantUserItem | null>(null);
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [isResettingPassword, setIsResettingPassword] = useState(false);
  const [isSavingUser, setIsSavingUser] = useState(false);

  const fetchUsersAndRoles = async () => {
    setIsLoading(true);
    try {
      const [uData, rData, bData] = await Promise.all([
        unifiedTransport.get<any>('/api/organization/users'),
        unifiedTransport.get<any>('/api/rbac/roles'),
        unifiedTransport.get<any>('/api/organization/branches')
      ]);

      if (uData && uData.data) setUsers(uData.data);
      if (rData && rData.data) setRoles(rData.data);
      if (bData && bData.data) setBranches(bData.data.filter((item: any) => item.isActive));
    } catch (err) {
      console.warn('[UserMgmt] Fetch error, using memory fallback:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchUsersAndRoles();
  }, []);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim() || newPassword.length < 6 || !newBranchId) {
      setFeedback({ type: 'error', message: 'أدخل اسم المستخدم وكلمة مرور من 6 أحرف على الأقل وحدد فرعاً واحداً.' });
      return;
    }

    try {
      const selectedRole = roles.find(role => role.id === newRole);
      if (!selectedRole) throw new Error('تعذر العثور على الدور المحدد من الخادم.');
      await unifiedTransport.post('/api/organization/users', {
        username: newUsername.trim(),
        password: newPassword,
        role: selectedRole.name,
        branchId: newBranchId,
        roleIds: [selectedRole.id]
      });

      setFeedback({ type: 'success', message: 'تم إنشاء المستخدم بنجاح وتعيين الصلاحيات الأولية.' });
      setIsCreateModalOpen(false);
      setNewUsername('');
      setNewPassword('');
      fetchUsersAndRoles();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'فشل إنشاء المستخدم' });
    }
  };

  const handleToggleActive = async (user: TenantUserItem) => {
    try {
      if (user.isActive && !window.confirm(`هل تريد تعطيل عضوية ${user.username} في هذه المؤسسة؟ لن يتم حذف الحساب العام.`)) return;
      if (user.isActive) await unifiedTransport.post(`/api/organization/users/${user.id}/deactivate`, {});
      else await unifiedTransport.put(`/api/organization/users/${user.id}/status`, { isActive: true });
      setUsers(users.map(u => u.id === user.id ? { ...u, isActive: !u.isActive } : u));
      setFeedback({ type: 'success', message: user.isActive ? `تم تعطيل عضوية ${user.username} في المؤسسة` : `تم تفعيل عضوية ${user.username} في المؤسسة` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err?.message || 'فشل تغيير حالة عضوية المستخدم' });
    }
  };

  const openUserDrawer = async (user: TenantUserItem) => {
    setSelectedUser(user);
    setSelectedUsername(user.username);
    setSelectedUserActive(user.isActive);
    const assignedNames = user.assignedRoles || [user.role];
    const assignedRoleIds = roles.filter(role => assignedNames.includes(role.name) || assignedNames.includes(role.id)).map(role => role.id);
    setSelectedUserRoles(assignedRoleIds);
    setSelectedBranchId(user.branchId || '');
    const initialBranches = Array.isArray(user.branchIds) && user.branchIds.length > 0
      ? user.branchIds
      : (user.branchId ? [user.branchId] : []);
    setSelectedBranchIds(initialBranches);
    setUserOverrides({});
    setPermissionBreakdown([]);
    setPermissionBreakdownLoaded(false);
    try {
      const branchQuery = user.branchId ? `?branchId=${encodeURIComponent(user.branchId)}` : '';
      const response = await unifiedTransport.get<any>(`/api/rbac/users/${user.id}/permission-breakdown${branchQuery}`);
      const rows: PermissionBreakdownItem[] = response?.data?.permissionBreakdown || [];
      const safeRows = rows.filter(item => !item.key.startsWith('platform.') && item.key !== 'system.admin_reset');
      const existing = Object.fromEntries(safeRows.filter(item => item.override).map(item => [item.key, item.override as 'ALLOW' | 'DENY']));
      setPermissionBreakdown(safeRows);
      setPermissionBreakdownLoaded(true);
      setUserOverrides(existing);
    } catch (e) {
      console.warn('Could not load permission breakdown:', e);
      setFeedback({ type: 'error', message: 'تعذر تحميل مصادر الصلاحيات الفعلية لهذا الموظف' });
    }
  };

  const handleDeactivateSelectedUser = async () => {
    if (!selectedUser || !selectedUser.isActive) return;
    if (!window.confirm(`تأكيد تعطيل عضوية ${selectedUser.username} في هذه المؤسسة فقط؟ لن يُحذف الحساب العام أو عضوياته في المؤسسات الأخرى.`)) return;
    setIsSavingUser(true);
    try {
      await unifiedTransport.post(`/api/organization/users/${selectedUser.id}/deactivate`, {});
      setFeedback({ type: 'success', message: `تم تعطيل عضوية ${selectedUser.username} بأمان في المؤسسة الحالية فقط.` });
      setSelectedUser(null);
      await fetchUsersAndRoles();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err?.message || 'تعذر تعطيل عضوية الموظف. تحقق من صلاحية users.delete.' });
    } finally {
      setIsSavingUser(false);
    }
  };

  const handleSaveUserOverrides = async () => {
    if (!selectedUser) return;
    setIsSavingUser(true);
    try {
      if (!selectedUsername.trim()) throw new Error('اسم المستخدم مطلوب.');
      if (!selectedBranchId) throw new Error('يجب تعيين الموظف إلى فرع واحد.');
      if (!selectedUserActive && selectedUser.isActive &&
        !window.confirm(`تأكيد تعطيل عضوية ${selectedUser.username} في هذه المؤسسة فقط؟`)) {
        setIsSavingUser(false);
        return;
      }
      const allowedKeys = new Set(permissionBreakdown.map(permission => permission.key));
      const safeOverrides = Object.fromEntries(
        Object.entries(userOverrides).filter(([key, effect]) =>
          allowedKeys.has(key) && !key.startsWith('platform.') && key !== 'system.admin_reset' &&
          (effect === 'ALLOW' || effect === 'DENY')
        )
      );
      const effectiveBranchIds = Array.from(new Set([selectedBranchId, ...selectedBranchIds].filter(Boolean)));
      const managePayload: Record<string, unknown> = {
        username: selectedUsername.trim(),
        isActive: selectedUserActive,
        roleIds: selectedUserRoles,
        branchId: selectedBranchId,
        branchIds: effectiveBranchIds
      };
      // If the breakdown failed to load, omit overrides so the server preserves existing exceptions.
      if (permissionBreakdownLoaded) managePayload.overrides = safeOverrides;
      await unifiedTransport.put(`/api/organization/users/${selectedUser.id}/manage`, managePayload);
      setFeedback({ type: 'success', message: 'تم حفظ بيانات الموظف وحالته وفرعه وأدواره واستثناءاته بنجاح.' });
      setSelectedUser(null);
      fetchUsersAndRoles();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err?.message || 'فشل حفظ التعديلات على المستخدم' });
    } finally {
      setIsSavingUser(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordTargetUser) return;
    if (resetNewPassword.length < 6) {
      setFeedback({ type: 'error', message: 'كلمة المرور يجب ألا تقل عن 6 أحرف.' });
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setFeedback({ type: 'error', message: 'كلمتا المرور غير متطابقتين.' });
      return;
    }
    setIsResettingPassword(true);
    try {
      const response = await unifiedTransport.put<any>(`/api/organization/users/${passwordTargetUser.id}/password`, {
        newPassword: resetNewPassword
      });
      if (!response?.success) throw new Error(response?.error || 'فشل تغيير كلمة المرور');
      setFeedback({ type: 'success', message: `تمت إعادة تعيين كلمة مرور (${passwordTargetUser.username}) بنجاح.` });
      setPasswordTargetUser(null);
      setResetNewPassword('');
      setResetConfirmPassword('');
    } catch (err: any) {
      setFeedback({ type: 'error', message: err?.message || 'فشل إعادة تعيين كلمة المرور' });
    } finally {
      setIsResettingPassword(false);
    }
  };

  const handleRestoreUserDefaults = async () => {
    if (!selectedUser) return;
    if (!window.confirm(`هل تريد إزالة جميع الاستثناءات الفردية واستعادة الصلاحيات الافتراضية لـ ${selectedUser.username}؟`)) return;
    setIsSavingUser(true);
    try {
      const response = await unifiedTransport.post<any>(`/api/rbac/users/${selectedUser.id}/restore-defaults`, {});
      if (!response?.success) throw new Error(response?.error || 'تعذر استعادة الصلاحيات الافتراضية');
      setUserOverrides({});
      setFeedback({ type: 'success', message: 'تمت استعادة الصلاحيات الافتراضية للمستخدم بنجاح.' });
      await openUserDrawer(selectedUser);
      await fetchUsersAndRoles();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err?.message || 'فشل استعادة الصلاحيات الافتراضية' });
    } finally {
      setIsSavingUser(false);
    }
  };

  const formatLastLogin = (val?: string | Date | null) => {
    if (!val) return 'لم يسجل دخول بعد';
    try {
      return new Date(val).toLocaleString('ar-YE', { dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return String(val);
    }
  };

  const filteredUsers = users.filter(u => {
    const q = searchQuery.trim().toLowerCase();
    const matchesSearch = !q ||
      u.username.toLowerCase().includes(q) ||
      u.role.toLowerCase().includes(q) ||
      (u.branchName && u.branchName.toLowerCase().includes(q));
    const matchesStatus = statusFilter === 'ALL' ||
      (statusFilter === 'ACTIVE' && u.isActive) ||
      (statusFilter === 'INACTIVE' && !u.isActive);
    const matchesBranch = branchFilter === 'ALL' ||
      u.branchId === branchFilter ||
      (Array.isArray(u.branchIds) && u.branchIds.includes(branchFilter));
    const matchesRole = roleFilter === 'ALL' ||
      u.role === roleFilter ||
      (Array.isArray(u.assignedRoles) && u.assignedRoles.includes(roleFilter));
    return matchesSearch && matchesStatus && matchesBranch && matchesRole;
  });
  const permissionSections = permissionBreakdown.reduce((groups, permission) => {
    const moduleLabels: Record<string, string> = {
      sales: 'المبيعات', purchases: 'المشتريات', inventory: 'المخزون', accounting: 'الحسابات',
      reports: 'التقارير', archive: 'أرشيف المستندات', settings: 'الإعدادات', users: 'إدارة المستخدمين',
      organization: 'المؤسسة', branches: 'الفروع', partners: 'العملاء والموردون والشركاء',
      sync: 'المزامنة', api: 'التكاملات البرمجية'
    };
    const section = permission.key.startsWith('accounting.voucher.') ? 'قبض/صرف' : (moduleLabels[permission.module] || permission.module);
    (groups[section] ||= []).push(permission);
    return groups;
  }, {} as Record<string, PermissionBreakdownItem[]>);
  const permissionRows = Object.entries(permissionSections).map(([sectionName, sectionPermissions]) => ({
    sectionName,
    sectionPermissions,
    rows: Array.from({ length: Math.ceil(sectionPermissions.length / 4) }, (_, index) =>
      sectionPermissions.slice(index * 4, index * 4 + 4)
    )
  }));

  return (
    <div className="space-y-4">
      {/* Alert message */}
      {feedback && (
        <div className={`p-4 rounded-2xl flex items-center justify-between text-xs font-bold ${feedback.type === 'success' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-red-50 text-red-800 border border-red-200'}`}>
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
            <span>{feedback.message}</span>
          </div>
          <button onClick={() => setFeedback(null)} className="text-slate-400 hover:text-slate-600">
            <X size={15} />
          </button>
        </div>
      )}

      {/* Top action bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-white p-4 rounded-3xl border border-slate-100 shadow-sm">
        <div className="relative flex-1">
          <Search size={16} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="بحث بالاسم أو الدور أو الفرع..."
            className="w-full pl-4 pr-10 py-2.5 bg-slate-50 border border-slate-200/80 rounded-2xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 transition-all placeholder:text-slate-400"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={fetchUsersAndRoles}
            disabled={isLoading}
            className="p-2.5 bg-slate-50 hover:bg-slate-100 text-slate-600 rounded-2xl border border-slate-200 transition-colors"
            title="تحديث"
          >
            <RefreshCw size={16} className={isLoading ? 'animate-spin' : ''} />
          </button>
          
          <button
            onClick={() => setIsCreateModalOpen(true)}
            className="flex-1 sm:flex-none px-4 py-2.5 bg-[#1E4D4D] hover:bg-[#153838] text-white rounded-2xl text-xs font-bold shadow-lg shadow-emerald-950/15 flex items-center justify-center gap-2 transition-all"
          >
            <UserPlus size={16} />
            <span>إضافة مستخدم جديد</span>
          </button>
        </div>
      </div>

      {/* Advanced Filters Bar */}
      <div className="bg-white p-3 rounded-2xl border border-slate-100 shadow-sm grid grid-cols-1 sm:grid-cols-3 gap-2">
        <select
          aria-label="تصفية حسب الحالة"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as 'ALL' | 'ACTIVE' | 'INACTIVE')}
          className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700"
        >
          <option value="ALL">جميع الحالات ({users.length})</option>
          <option value="ACTIVE">النشطون فقط ({users.filter(u => u.isActive).length})</option>
          <option value="INACTIVE">المعطلون فقط ({users.filter(u => !u.isActive).length})</option>
        </select>

        <select
          aria-label="تصفية حسب الفرع"
          value={branchFilter}
          onChange={(e) => setBranchFilter(e.target.value)}
          className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700"
        >
          <option value="ALL">جميع الفروع</option>
          {branches.map(branch => (
            <option key={branch.id} value={branch.id}>{branch.name}</option>
          ))}
        </select>

        <select
          aria-label="تصفية حسب الدور"
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700"
        >
          <option value="ALL">جميع الأدوار الوظيفية</option>
          {roles.map(role => (
            <option key={role.id} value={role.name}>{role.name}</option>
          ))}
        </select>
      </div>

      {/* Users Table / Card list */}
      <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">
        <div className="divide-y divide-slate-100">
          {filteredUsers.length === 0 ? (
            <div className="p-12 text-center text-slate-400">
              <Users size={32} className="mx-auto mb-2 opacity-40" />
              <p className="text-xs font-bold">لا يوجد مستخدمون مطابقون لبحثك</p>
            </div>
          ) : (
            filteredUsers.map((user) => (
              <div 
                key={user.id}
                className="p-4 hover:bg-slate-50/70 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="flex items-center gap-3">
                  <div className={`w-10 h-10 rounded-2xl flex items-center justify-center font-black text-sm text-white shadow-sm ${
                    user.isActive ? 'bg-gradient-to-br from-[#1E4D4D] to-[#2A6E6E]' : 'bg-slate-300'
                  }`}>
                    {user.username.charAt(0).toUpperCase()}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-xs text-slate-800">{user.username}</span>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-black ${
                        user.isActive ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/60' : 'bg-red-50 text-red-700 border border-red-200/60'
                      }`}>
                        {user.isActive ? 'نشط' : 'معطل'}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-slate-400 font-medium">
                      <span className="flex items-center gap-1 text-purple-700 bg-purple-50 px-2 py-0.5 rounded-md font-bold text-[10px]">
                        <Shield size={11} />
                        <span>{user.role}</span>
                      </span>

                      {user.branchName && (
                        <span className="flex items-center gap-1 text-slate-600 bg-slate-100 px-2 py-0.5 rounded-md text-[10px] font-bold">
                          <Building2 size={11} />
                          <span>{user.branchName}</span>
                        </span>
                      )}

                      {user.overridesCount && user.overridesCount > 0 ? (
                        <span className="text-[10px] font-bold text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded">
                          {user.overridesCount} استثناءات خاصة
                        </span>
                      ) : null}

                      {Array.isArray(user.branchIds) && user.branchIds.length > 1 ? (
                        <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded">
                          +{user.branchIds.length - 1} فروع إضافية
                        </span>
                      ) : null}

                      <span className="flex items-center gap-1 text-[10px] text-slate-400">
                        <Clock size={10} />
                        <span>آخر دخول: {formatLastLogin(user.lastLoginAt)}</span>
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  <button
                    onClick={() => openUserDrawer(user)}
                    className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-[11px] font-bold flex items-center gap-1.5 transition-colors"
                  >
                    <Sliders size={13} />
                    <span>تخصيص الصلاحيات</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setPasswordTargetUser(user);
                      setResetNewPassword('');
                      setResetConfirmPassword('');
                    }}
                    className="px-2.5 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 rounded-xl text-[11px] font-bold flex items-center gap-1 transition-colors"
                    title="إعادة تعيين كلمة المرور"
                  >
                    <KeyRound size={13} />
                    <span>كلمة المرور</span>
                  </button>

                  <button
                    onClick={() => handleToggleActive(user)}
                    className={`px-3 py-1.5 rounded-xl text-[11px] font-bold flex items-center gap-1 transition-colors ${
                      user.isActive 
                        ? 'bg-red-50 hover:bg-red-100 text-red-700' 
                        : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700'
                    }`}
                  >
                    {user.isActive ? <XCircle size={13} /> : <CheckCircle2 size={13} />}
                    <span>{user.isActive ? 'تعطيل' : 'تفعيل'}</span>
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 4. Create User Modal */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-md p-6 shadow-2xl border border-slate-100">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-black text-slate-800">إضافة مستخدم جديد للنظام</h3>
              <button onClick={() => setIsCreateModalOpen(false)} className="text-slate-400 hover:text-slate-600">
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleCreateUser} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">اسم المستخدم (Username)</label>
                <input
                  type="text"
                  required
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder="e.g. pharmacist_nour"
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">كلمة المرور الأولية (6 أحرف على الأقل)</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  autoComplete="new-password"
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الدور الوظيفي الأساسي</label>
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value)}
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                >
                  {roles.filter(role => role.isSystemRole).map(role => (
                    <option key={role.id} value={role.id}>{role.name}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الفرع المخصص</label>
                <select
                  value={newBranchId}
                  onChange={(e) => setNewBranchId(e.target.value)}
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                >
                  <option value="">اختر فرعاً واحداً</option>
                  {branches.map(branch => (
                    <option key={branch.id} value={branch.id}>{branch.name} ({branch.code})</option>
                  ))}
                </select>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsCreateModalOpen(false)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold transition-colors"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-[#1E4D4D] hover:bg-[#153838] text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-950/10 transition-colors"
                >
                  حفظ المستخدم
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 5. User Permissions Customization Drawer / Modal */}
      {selectedUser && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-2xl max-h-[85vh] flex flex-col p-6 shadow-2xl border border-slate-100">
            <div className="flex items-center justify-between pb-4 border-b border-slate-100">
              <div>
                <h3 className="text-base font-black text-slate-800">
                  تخصيص صلاحيات المستخدم: {selectedUser.username}
                </h3>
                <p className="text-[11px] text-slate-400 font-medium">
                  يمكنك فرض استثناءات خاصة (السماح بالاستثناء ALLOW أو الحجب الصارم DENY)
                </p>
              </div>
              <button onClick={() => setSelectedUser(null)} className="text-slate-400 hover:text-slate-600">
                <X size={20} />
              </button>
            </div>

            {/* Content Scrollable */}
            <div className="flex-1 overflow-y-auto py-4 space-y-4 custom-scrollbar">
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200/60 space-y-3">
                <div>
                  <label className="block text-xs font-black text-slate-700 mb-2">اسم المستخدم</label>
                  <input value={selectedUsername} onChange={(e) => setSelectedUsername(e.target.value)} className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-800" />
                  <p className="text-[10px] text-slate-400 mt-1">لا يسمح الخادم بتغيير اسم الحساب إذا كان مشتركاً بين مؤسسات متعددة.</p>
                </div>
                <div>
                  <label className="block text-xs font-black text-slate-700 mb-2">حالة عضوية الموظف</label>
                  <select value={selectedUserActive ? 'active' : 'inactive'} onChange={(e) => setSelectedUserActive(e.target.value === 'active')} className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-800">
                    <option value="active">نشط</option>
                    <option value="inactive">معطل في هذه المؤسسة</option>
                  </select>
                </div>
              </div>

              {/* Multi-branch operational scope */}
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200/60 space-y-3">
                <div>
                  <label className="block text-xs font-black text-slate-700 mb-2">الفرع الرئيسي الافتراضي للموظف</label>
                  <select
                    value={selectedBranchId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSelectedBranchId(val);
                      if (val && !selectedBranchIds.includes(val)) {
                        setSelectedBranchIds((prev) => [...prev, val]);
                      }
                    }}
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-800"
                  >
                    <option value="">اختر الفرع الرئيسي</option>
                    {branches.map(branch => (
                      <option key={branch.id} value={branch.id}>{branch.name} ({branch.code})</option>
                    ))}
                  </select>
                </div>

                {branches.length > 1 && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-[11px] font-black text-slate-600">الفروع المصرح للموظف بالوصول إليها ({selectedBranchIds.length}/{branches.length})</span>
                      <button
                        type="button"
                        onClick={() => {
                          if (selectedBranchIds.length === branches.length) {
                            setSelectedBranchIds(selectedBranchId ? [selectedBranchId] : []);
                          } else {
                            setSelectedBranchIds(branches.map(b => b.id));
                          }
                        }}
                        className="text-[10px] font-bold text-emerald-700 hover:underline"
                      >
                        {selectedBranchIds.length === branches.length ? 'الاقتصار على الفرع الرئيسي' : 'منح الوصول لجميع الفروع'}
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {branches.map(branch => {
                        const checked = selectedBranchIds.includes(branch.id) || branch.id === selectedBranchId;
                        const isPrimary = branch.id === selectedBranchId;
                        return (
                          <label
                            key={branch.id}
                            className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-bold flex items-center gap-1.5 cursor-pointer ${
                              checked ? 'bg-emerald-50 border-emerald-300 text-emerald-800' : 'bg-white border-slate-200 text-slate-600'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isPrimary}
                              onChange={(e) => {
                                if (e.target.checked) setSelectedBranchIds((prev) => Array.from(new Set([...prev, branch.id])));
                                else setSelectedBranchIds((prev) => prev.filter(id => id !== branch.id));
                              }}
                              className="w-3.5 h-3.5 accent-[#1E4D4D]"
                            />
                            <span>{branch.name}{isPrimary ? ' (رئيسي)' : ''}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Role multi-selector */}
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200/60">
                <h4 className="text-xs font-black text-slate-700 mb-2">الأدوار الممنوحة (Roles)</h4>
                <div className="flex flex-wrap gap-2">
                  {roles.map(r => {
                    const isChecked = selectedUserRoles.includes(r.id);
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => {
                          if (isChecked) {
                            setSelectedUserRoles(selectedUserRoles.filter(x => x !== r.id));
                          } else {
                            setSelectedUserRoles([...selectedUserRoles, r.id]);
                          }
                        }}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all ${
                          isChecked 
                            ? 'bg-[#1E4D4D] text-white shadow-sm' 
                            : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {isChecked ? <Check size={13} /> : null}
                        <span>{r.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                  <h4 className="text-xs font-black text-slate-700">
                    مصفوفة صلاحيات الموظف ({permissionBreakdown.filter(p => (userOverrides[p.key] === 'DENY' ? false : userOverrides[p.key] === 'ALLOW' ? true : p.effective)).length} / {permissionBreakdown.length} ممنوحة)
                  </h4>
                  <button
                    type="button"
                    disabled={isSavingUser}
                    onClick={handleRestoreUserDefaults}
                    className="px-2.5 py-1 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-bold flex items-center gap-1"
                  >
                    <RotateCcw size={11} />
                    <span>استعادة الصلاحيات الافتراضية</span>
                  </button>
                </div>
                <p className="text-[10px] text-slate-500 mb-2">يوضح المصدر الدور المانح أو استثناء ALLOW/DENY، والنتيجة الفعلية بعد تطبيق قاعدة DENY.</p>
                <div className="space-y-3 max-h-[460px] overflow-y-auto pr-1">
                  {permissionRows.map(({ sectionName, sectionPermissions, rows }) => (
                    <section key={sectionName} className="rounded-2xl border border-slate-200 bg-slate-50/70 p-2.5 space-y-2">
                      <h5 className="sticky top-0 z-10 bg-slate-100 text-center text-xs font-black text-[#1E4D4D] px-2 py-2 rounded-xl">{sectionName}</h5>
                      {rows.map((row, rowIndex) => (
                        <div key={`${sectionName}-row-${rowIndex}`} className="rounded-xl border border-slate-100 bg-white p-2 space-y-2">
                          <div className="grid grid-cols-4 gap-1">
                            {row.map(perm => (
                              <div key={perm.key} title={`${perm.description} · ${perm.key}`} className="min-w-0 text-center text-[10px] leading-tight font-black text-slate-700 break-words">
                                {getPermissionOperationLabel(perm, sectionPermissions)}
                              </div>
                            ))}
                            {Array.from({ length: 4 - row.length }, (_, index) => <div key={`empty-label-${index}`} />)}
                          </div>
                          <div className="grid grid-cols-4 gap-1 border-b border-slate-100 pb-2">
                            {row.map(perm => {
                              const currentOverride = userOverrides[perm.key];
                              const effectiveNow = currentOverride === 'DENY' ? false : currentOverride === 'ALLOW' ? true : perm.effective;
                              return (
                                <div key={perm.key} className="flex items-center justify-center min-h-8">
                                  <input
                                    type="checkbox"
                                    checked={effectiveNow}
                                    aria-label={`${perm.description}: ${effectiveNow ? 'مسموح' : 'محجوب'}`}
                                    title={perm.description}
                                    onChange={(event) => setUserOverrides(prev => ({ ...prev, [perm.key]: event.target.checked ? 'ALLOW' : 'DENY' }))}
                                    className="h-5 w-5 cursor-pointer accent-emerald-600"
                                  />
                                </div>
                              );
                            })}
                            {Array.from({ length: 4 - row.length }, (_, index) => <div key={`empty-check-${index}`} />)}
                          </div>
                          <div className="grid grid-cols-4 gap-1">
                            {row.map(perm => {
                              const currentOverride = userOverrides[perm.key];
                              const sourceText = currentOverride === 'DENY' ? 'استثناء DENY'
                                : currentOverride === 'ALLOW' ? 'استثناء ALLOW'
                                : perm.grantedByRoles.length ? `الدور: ${perm.grantedByRoles.join('، ')}` : 'لا يوجد منح من الدور';
                              const effectiveNow = currentOverride === 'DENY' ? false : currentOverride === 'ALLOW' ? true : perm.effective;
                              return (
                                <div key={perm.key} className="min-w-0 text-center space-y-1">
                                  <span className="block truncate text-[9px] text-slate-500" title={sourceText}>{sourceText}</span>
                                  <span className={`block text-[9px] font-black ${effectiveNow ? 'text-emerald-700' : 'text-slate-500'}`}>
                                    {effectiveNow ? 'مسموح' : 'محجوب'}
                                  </span>
                                  {currentOverride && (
                                    <button
                                      type="button"
                                      onClick={() => setUserOverrides(prev => { const next = { ...prev }; delete next[perm.key]; return next; })}
                                      className="text-[9px] font-bold text-amber-700 underline"
                                    >إلغاء الاستثناء</button>
                                  )}
                                </div>
                              );
                            })}
                            {Array.from({ length: 4 - row.length }, (_, index) => <div key={`empty-source-${index}`} />)}
                          </div>
                        </div>
                      ))}
                    </section>
                  ))}
                </div>
              </div>
            </div>

            {/* Drawer footer */}
            <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
              {selectedUser.isActive && (
                <button
                  type="button"
                  disabled={isSavingUser}
                  onClick={handleDeactivateSelectedUser}
                  className="px-3 py-2 bg-red-50 hover:bg-red-100 text-red-700 rounded-xl text-xs font-bold flex items-center gap-1.5 disabled:opacity-50"
                >
                  <XCircle size={14} />
                  تعطيل العضوية
                </button>
              )}
              <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSelectedUser(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold transition-colors"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={isSavingUser}
                onClick={handleSaveUserOverrides}
                className="px-6 py-2 bg-[#1E4D4D] hover:bg-[#153838] text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-950/10 flex items-center gap-2 transition-colors"
              >
                {isSavingUser ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}
                <span>حفظ التغييرات الفورية</span>
              </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* 6. Reset Password Modal */}
      {passwordTargetUser && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-md p-6 shadow-2xl border border-slate-100">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-black text-slate-800">
                إعادة تعيين كلمة المرور: {passwordTargetUser.username}
              </h3>
              <button type="button" onClick={() => setPasswordTargetUser(null)} className="text-slate-400 hover:text-slate-600">
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleResetPassword} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">كلمة المرور الجديدة (6 أحرف على الأقل)</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={resetNewPassword}
                  onChange={(e) => setResetNewPassword(e.target.value)}
                  autoComplete="new-password"
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تأكيد كلمة المرور الجديدة</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={resetConfirmPassword}
                  onChange={(e) => setResetConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800"
                />
              </div>
              <p className="text-[10px] text-slate-400">سيتم تشفير كلمة المرور الجديدة وإنهاء جلسات الدخول السابقة للمستخدم تلقائياً.</p>
              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPasswordTargetUser(null)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={isResettingPassword}
                  className="px-5 py-2 bg-[#1E4D4D] hover:bg-[#153838] text-white rounded-xl text-xs font-bold disabled:opacity-50"
                >
                  {isResettingPassword ? 'جارٍ الحفظ...' : 'تحديث كلمة المرور'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default UserManagement;
