// src/features/organization/components/UserManagement.tsx
import React, { useState, useEffect } from 'react';
import { 
  Users, UserPlus, Search, Shield, Building2, 
  CheckCircle2, XCircle, Sliders, 
  X, Check, AlertCircle, RefreshCw
} from 'lucide-react';
import { TenantUserItem, RoleItem, PermissionDefinition } from '../types';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { useAuthStore } from '@/store/authStore';

export const UserManagement: React.FC = () => {
  const [users, setUsers] = useState<TenantUserItem[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [permissions, setPermissions] = useState<PermissionDefinition[]>([]);
  const [branches, setBranches] = useState<Array<{ id: string; name: string; isActive: boolean }>>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [permissionSearch, setPermissionSearch] = useState('');
  const canCreateUsers = useAuthStore((state) => state.hasPermission('users.create'));
  const canUpdateUsers = useAuthStore((state) => state.hasPermission('users.update'));
  const canManageRoles = useAuthStore((state) => state.hasPermission('users.roles.manage'));
  const canOverridePermissions = useAuthStore((state) => state.hasPermission('users.permissions.override'));
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Modal states
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState('CASHIER');
  const [newBranchId, setNewBranchId] = useState('');

  // Edit / Override drawer state
  const [selectedUser, setSelectedUser] = useState<TenantUserItem | null>(null);
  const [userOverrides, setUserOverrides] = useState<Record<string, 'ALLOW' | 'DENY'>>({});
  const [selectedUserRoles, setSelectedUserRoles] = useState<string[]>([]);
  const [isSavingUser, setIsSavingUser] = useState(false);
  const [overridesLoading, setOverridesLoading] = useState(false);
  const [overridesLoadError, setOverridesLoadError] = useState<string | null>(null);

  const fetchUsersAndRoles = async () => {
    setIsLoading(true);
    try {
      setBranchesLoading(true);
      setBranchesError(null);
      const [uData, rData, pData, bData] = await Promise.all([
        unifiedTransport.get<any>('/api/organization/users'),
        canManageRoles ? unifiedTransport.get<any>('/api/rbac/roles') : Promise.resolve({ data: [] }),
        unifiedTransport.get<any>('/api/rbac/permissions'),
        unifiedTransport.get<any>('/api/organization/branches')
      ]);

      if (uData && uData.data) setUsers(uData.data);
      if (rData && rData.data) setRoles(rData.data.filter((role: RoleItem) => !role.isSystemRole && !!role.tenantId));
      if (pData && pData.data?.permissions) setPermissions(pData.data.permissions);
      if (bData && Array.isArray(bData.data)) setBranches(bData.data.filter((branch: any) => branch.isActive === true));
    } catch (err: any) {
      console.warn('[UserMgmt] Fetch error:', err);
      setBranchesError(err?.message || 'تعذر تحميل الفروع من الخادم');
      setFeedback({ type: 'error', message: 'تعذر تحميل بيانات المستخدمين أو الفروع من الخادم.' });
    } finally {
      setBranchesLoading(false);
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchUsersAndRoles();
  }, []);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim() || newPassword.length < 8 || !newBranchId || !branches.some((branch) => branch.id === newBranchId)) {
      setFeedback({ type: 'error', message: 'أدخل اسم مستخدم وكلمة مرور من 8 أحرف على الأقل واختر فرعاً نشطاً من القائمة.' });
      return;
    }

    try {
      await unifiedTransport.post('/api/organization/users', {
        username: newUsername.trim(),
        password: newPassword,
        role: newRole,
        branchId: newBranchId,
        roleIds: []
      });

      setFeedback({ type: 'success', message: 'تم إنشاء المستخدم بنجاح وتعيين الصلاحيات الأولية.' });
      setIsCreateModalOpen(false);
      setNewUsername('');
      setNewPassword('');
      setNewRole('CASHIER');
      setNewBranchId('');
      fetchUsersAndRoles();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'فشل إنشاء المستخدم' });
    }
  };

  const handleToggleActive = async (user: TenantUserItem) => {
    try {
      await unifiedTransport.put(`/api/organization/users/${user.id}/status`, { isActive: !user.isActive });
      setUsers(users.map(u => u.id === user.id ? { ...u, isActive: !u.isActive } : u));
      setFeedback({ 
        type: 'success', 
        message: !user.isActive ? `تم تفعيل حساب ${user.username}` : `تم تعطيل حساب ${user.username} وإلغاء جلساته النشطة`
      });
    } catch {
      setFeedback({ type: 'error', message: 'فشل تغيير حالة تفعيل المستخدم' });
    }
  };

  const openUserDrawer = async (user: TenantUserItem) => {
    setSelectedUser(user);
    setSelectedUserRoles(user.assignedRoles || []);
    setUserOverrides({});
    setOverridesLoadError(null);
    setOverridesLoading(true);

    try {
      const response: any = await unifiedTransport.get(`/api/rbac/users/${user.id}/overrides`);
      if (!response?.success || !Array.isArray(response.data)) throw new Error('تعذر قراءة الاستثناءات المحفوظة');
      const loaded: Record<string, 'ALLOW' | 'DENY'> = {};
      response.data.forEach((item: any) => {
        if (item?.permissionKey && (item.effect === 'ALLOW' || item.effect === 'DENY')) loaded[item.permissionKey] = item.effect;
      });
      setUserOverrides(loaded);
    } catch (error: any) {
      setOverridesLoadError(error?.message || 'تعذر تحميل الاستثناءات من PostgreSQL');
    } finally {
      setOverridesLoading(false);
    }
  };

  const handleSaveUserOverrides = async () => {
    if (!selectedUser || overridesLoading || overridesLoadError) return;
    setIsSavingUser(true);
    let rolesSaved = false;
    try {
      if (canManageRoles) {
        await unifiedTransport.post(`/api/organization/users/${selectedUser.id}/roles`, {
          roleIds: selectedUserRoles,
          branchId: selectedUser.branchId || null,
        });
        rolesSaved = true;
      }
      if (canOverridePermissions) {
        const overrides = Object.entries(userOverrides).map(([permissionKey, effect]) => ({ permissionKey, effect }));
        await unifiedTransport.put(`/api/rbac/users/${selectedUser.id}/overrides`, { overrides });
      }
      setFeedback({ type: 'success', message: 'تم حفظ التغييرات المسموح بها بنجاح.' });
      setSelectedUser(null);
      void fetchUsersAndRoles();
    } catch (error: any) {
      setFeedback({
        type: 'error',
        message: rolesSaved
          ? 'تم حفظ الأدوار، لكن فشل حفظ الاستثناءات. بقي المحرر مفتوحاً؛ راجع الخطأ وأعد المحاولة.'
          : (error?.message || 'فشل حفظ التعديلات. لم يتم إغلاق المحرر.'),
      });
    } finally {
      setIsSavingUser(false);
    }
  };

  const filteredUsers = users.filter(u =>
    u.username.toLowerCase().includes(searchQuery.toLowerCase()) ||
    u.role.toLowerCase().includes(searchQuery.toLowerCase()) ||
    (u.branchName && u.branchName.toLowerCase().includes(searchQuery.toLowerCase()))
  );
  const matchesPermissionSearch = (permission: PermissionDefinition) =>
    [permission.key, permission.description, permission.module].some((value) => String(value || '').toLowerCase().includes(permissionSearch.toLowerCase()));
  const assignablePermissions = permissions.filter((permission) =>
    permission.key !== '*' && !permission.key.startsWith('platform.') && permission.key !== 'system.admin_reset'
  );
  const protectedPermissions = permissions.filter((permission) =>
    permission.key === '*' || permission.key.startsWith('platform.') || permission.key === 'system.admin_reset'
  ).filter(matchesPermissionSearch);
  const filteredPermissionGroups = assignablePermissions
    .filter(matchesPermissionSearch)
    .reduce<Record<string, PermissionDefinition[]>>((groups, permission) => {
      const module = permission.module || 'general';
      (groups[module] ||= []).push(permission);
      return groups;
    }, {});

  return (
    <div className="space-y-4">
      {/* Alert message */}
      {feedback && (
        <div className={`p-4 rounded-2xl flex items-center justify-between text-xs font-bold ${feedback.type === 'success' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-red-50 text-red-800 border border-red-200'}`}>
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
            <span>{feedback.message}</span>
          </div>
          <button onClick={() => setFeedback(null)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-slate-400 hover:text-slate-600">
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
            className="w-full min-h-[44px] pl-4 pr-10 py-2.5 bg-slate-50 border border-slate-200/80 rounded-2xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 transition-all placeholder:text-slate-400"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={fetchUsersAndRoles}
            disabled={isLoading}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center bg-slate-50 hover:bg-slate-100 text-slate-600 rounded-2xl border border-slate-200 transition-colors"
            title="تحديث"
          >
            <RefreshCw size={16} className={isLoading ? 'animate-spin' : ''} />
          </button>
          
          {canCreateUsers && <button
            onClick={() => setIsCreateModalOpen(true)}
            className="flex-1 sm:flex-none min-h-[44px] px-4 py-2.5 bg-[#1E4D4D] hover:bg-[#153838] text-white rounded-2xl text-xs font-bold shadow-lg shadow-emerald-950/15 flex items-center justify-center gap-2 transition-all"
          >
            <UserPlus size={16} />
            <span>إضافة مستخدم جديد</span>
          </button>}
        </div>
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
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  <button
                    onClick={() => openUserDrawer(user)}
                    className="min-h-[44px] px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-[11px] font-bold flex items-center gap-1.5 transition-colors"
                  >
                    <Sliders size={13} />
                    <span>تخصيص الصلاحيات</span>
                  </button>

                  {canUpdateUsers && <button
                    onClick={() => handleToggleActive(user)}
                    className={`min-h-[44px] px-3 py-2 rounded-xl text-[11px] font-bold flex items-center gap-1 transition-colors ${
                      user.isActive 
                        ? 'bg-red-50 hover:bg-red-100 text-red-700' 
                        : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700'
                    }`}
                  >
                    {user.isActive ? <XCircle size={13} /> : <CheckCircle2 size={13} />}
                    <span>{user.isActive ? 'تعطيل' : 'تفعيل'}</span>
                  </button>}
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
              <button onClick={() => setIsCreateModalOpen(false)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-slate-400 hover:text-slate-600">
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
                  className="w-full min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">كلمة المرور</label>
                <input type="password" required minLength={8} autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="8 أحرف على الأقل" className="w-full min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20" />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الدور الوظيفي الأساسي</label>
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value)}
                  className="w-full min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                >
                  <option value="CASHIER">كاشير ونقطة بيع (CASHIER)</option>
                  <option value="PHARMACIST">صيدلي مسؤول (PHARMACIST)</option>
                  <option value="INVENTORY_MANAGER">أمين مستودع (INVENTORY_MANAGER)</option>
                  <option value="ACCOUNTANT">محاسب مالي (ACCOUNTANT)</option>
                  <option value="AUDITOR">مدقق حسابات ومراجع (AUDITOR)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الفرع المخصص</label>
                <select
                  value={newBranchId}
                  onChange={(e) => setNewBranchId(e.target.value)}
                  required
                  disabled={branchesLoading || branches.length === 0}
                  className="w-full min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                >
                  <option value="">{branchesLoading ? 'جاري تحميل الفروع...' : 'اختر فرعاً نشطاً'}</option>
                  {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                </select>
                {branchesError && <p className="mt-2 text-xs text-red-600" role="alert">{branchesError}</p>}
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsCreateModalOpen(false)}
                  className="min-h-[44px] px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold transition-colors"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="min-h-[44px] px-5 py-2 bg-[#1E4D4D] hover:bg-[#153838] text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-950/10 transition-colors"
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
          <div className="bg-white rounded-3xl w-full max-w-2xl max-h-[90dvh] flex flex-col p-4 sm:p-6 shadow-2xl border border-slate-100 overflow-x-hidden">
            <div className="flex items-center justify-between pb-4 border-b border-slate-100">
              <div>
                <h3 className="text-base font-black text-slate-800">
                  تخصيص صلاحيات المستخدم: {selectedUser.username}
                </h3>
                <p className="text-[11px] text-slate-400 font-medium">
                  يمكنك فرض استثناءات خاصة (السماح بالاستثناء ALLOW أو الحجب الصارم DENY)
                </p>
              </div>
              <button onClick={() => setSelectedUser(null)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-slate-400 hover:text-slate-600">
                <X size={20} />
              </button>
            </div>

            {/* Content Scrollable */}
            <div className="flex-1 overflow-y-auto py-4 space-y-4 custom-scrollbar">
              {/* Role multi-selector */}
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200/60">
                <h4 className="text-xs font-black text-slate-700 mb-2">الأدوار الممنوحة (Roles)</h4>
                <div className="flex flex-wrap gap-2">
                  {canManageRoles && roles.map(r => {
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
                        className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all ${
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

              {/* Permission overrides list */}
              <div>
                <h4 className="text-xs font-black text-slate-700 mb-2">
                  استثناءات الصلاحيات الفردية (Granular Overrides)
                </h4>
                <input value={permissionSearch} onChange={(event) => setPermissionSearch(event.target.value)} placeholder="ابحث باسم الصلاحية أو المفتاح أو الوحدة..." className="w-full min-h-[44px] mb-3 px-3 py-2 rounded-xl border border-slate-200 text-xs" />
                {overridesLoading && <p className="text-xs text-slate-500 py-3">جاري تحميل الاستثناءات المحفوظة...</p>}
                {overridesLoadError && <p className="text-xs text-red-600 py-3" role="alert">{overridesLoadError}</p>}
                <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                  {Object.entries(filteredPermissionGroups).map(([module, modulePermissions]) => (
                    <section key={module} className="space-y-1.5">
                      <h5 className="sticky top-0 bg-slate-50 px-2 py-1 rounded-lg text-[11px] font-black text-[#1E4D4D]">{module}</h5>
                      {modulePermissions.map((perm) => {
                    const currentOverride = userOverrides[perm.key];
                    return (
                      <div 
                        key={perm.key}
                        className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 p-2.5 bg-white hover:bg-slate-50 rounded-xl border border-slate-100 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="font-bold text-slate-700 block break-words">{perm.description}</span>
                          <span className="font-mono text-[10px] text-slate-400 break-all">{perm.key}</span>
                        </div>

                        <div className="w-full sm:w-auto flex items-center gap-1 flex-wrap justify-start sm:justify-end">
                          <button
                            type="button"
                            disabled={!canOverridePermissions || overridesLoading || !!overridesLoadError}
                            onClick={() => {
                              setUserOverrides(prev => {
                                const next = { ...prev };
                                if (next[perm.key] === 'ALLOW') delete next[perm.key];
                                else next[perm.key] = 'ALLOW';
                                return next;
                              });
                            }}
                            className={`min-h-[44px] px-2.5 py-2 rounded-lg text-[10px] font-black transition-all ${
                              currentOverride === 'ALLOW' 
                                ? 'bg-emerald-600 text-white' 
                                : 'bg-slate-100 hover:bg-emerald-50 text-slate-600 hover:text-emerald-700'
                            }`}
                          >
                            سماح (ALLOW)
                          </button>

                          <button
                            type="button"
                            disabled={!canOverridePermissions || overridesLoading || !!overridesLoadError}
                            onClick={() => setUserOverrides((prev) => { const next = { ...prev }; delete next[perm.key]; return next; })}
                            className={`min-h-[44px] px-2.5 py-2 rounded-lg text-[10px] font-black transition-all ${!currentOverride ? 'bg-[#1E4D4D] text-white' : 'bg-slate-100 text-slate-600'}`}
                          >
                            موروث (INHERIT)
                          </button>
                          <button
                            type="button"
                            disabled={!canOverridePermissions || overridesLoading || !!overridesLoadError}
                            onClick={() => {
                              setUserOverrides(prev => {
                                const next = { ...prev };
                                if (next[perm.key] === 'DENY') delete next[perm.key];
                                else next[perm.key] = 'DENY';
                                return next;
                              });
                            }}
                            className={`min-h-[44px] px-2.5 py-2 rounded-lg text-[10px] font-black transition-all ${
                              currentOverride === 'DENY' ? 'bg-red-600 text-white' : 'bg-slate-100 hover:bg-red-50 text-slate-600 hover:text-red-700'
                            }`}
                          >
                            حجب (DENY)
                          </button>
                        </div>
                      </div>
                      );
                      })}
                    </section>
                  ))}
                  {protectedPermissions.length > 0 && (
                    <section className="space-y-1.5">
                      <h5 className="sticky top-0 bg-amber-50 px-2 py-1 rounded-lg text-[11px] font-black text-amber-800">
                        مفاتيح محمية — للعرض فقط وغير قابلة للإسناد
                      </h5>
                      {protectedPermissions.map((perm) => (
                        <div key={perm.key} className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 p-2.5 bg-amber-50/50 rounded-xl border border-amber-100 text-xs">
                          <div className="min-w-0">
                            <span className="font-bold text-slate-700 block break-words">{perm.description}</span>
                            <span className="font-mono text-[10px] text-slate-500 break-all">{perm.key}</span>
                          </div>
                          <span className="text-[10px] font-bold text-amber-800">محمي</span>
                        </div>
                      ))}
                    </section>
                  )}
                </div>
              </div>
            </div>

            {/* Drawer footer */}
            <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSelectedUser(null)}
                className="min-h-[44px] px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold transition-colors"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={isSavingUser || overridesLoading || !!overridesLoadError || (!canManageRoles && !canOverridePermissions)}
                onClick={handleSaveUserOverrides}
                className="min-h-[44px] px-6 py-2 bg-[#1E4D4D] hover:bg-[#153838] text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-950/10 flex items-center gap-2 transition-colors"
              >
                {isSavingUser ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}
                <span>حفظ التغييرات الفورية</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default UserManagement;
