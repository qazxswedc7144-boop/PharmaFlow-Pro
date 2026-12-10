import React, { useEffect, useMemo, useState } from 'react';
import {
  Users, UserPlus, Edit3, Trash2, X, Eye, EyeOff,
  ArrowRight, Shield, KeyRound, Wallet, Plus, Building2, BriefcaseBusiness
} from 'lucide-react';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentUserSession } from '@/core/db';
import { authService } from '@features/auth/services/authService';
import { useUIStore } from '@/store/useUIStore';
import { useAuthStore } from '@/store/authStore';
import { hashLocalPassword } from '@features/auth/services/localPasswordService';
import SafeMovementReportUI from './SafeMovementReportUI';

type PermissionSet = { read: boolean; add: boolean; edit: boolean; delete: boolean };
const MODULES = ['الحسابات', 'قبض/صرف', 'المشتريات', 'المبيعات', 'النسخ الاحتياطي', 'الصرف/التوريد المخزني'];
export const PERMISSION_MATRIX_TITLE_CLASS = 'mb-3 border-b border-slate-100 pb-3 text-center text-sm font-extrabold text-slate-800';
export const PERMISSION_MATRIX_GRID_CLASS = 'grid grid-cols-4 gap-1.5 sm:gap-2';
export const PERMISSION_MATRIX_OPTION_CLASS = 'flex cursor-pointer items-center justify-center gap-1 sm:gap-2 rounded-xl border px-1.5 py-2 sm:p-3 text-[11px] sm:text-xs font-bold whitespace-nowrap transition';
export const PERMISSION_MATRIX_CHECKBOX_CLASS = 'h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0 cursor-pointer accent-emerald-600';

const EMPTY_PERMISSIONS = MODULES.reduce<Record<string, PermissionSet>>((all, name) => {
  all[name] = { read: false, add: false, edit: false, delete: false };
  return all;
}, {});

export const shouldShowFirstUserAddButton = (userCount: number): boolean => userCount === 0;
export const shouldShowFloatingAddButton = (userCount: number): boolean => userCount > 0;
export const shouldShowCashboxField = (role: string): boolean => role === 'كاشير مبيعات' || role === 'صيدلي مسؤول';
export const getPasswordInputType = (isVisible: boolean): 'text' | 'password' => isVisible ? 'text' : 'password';

export const UsersTab: React.FC = () => {
  const [activeView, setActiveView] = useState<'users' | 'permissions' | 'cash-report'>('users');
  const [selectedUser, setSelectedUser] = useState<any>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const [editingUser, setEditingUser] = useState<any>(null);

  // Subscribe to the auth store so a tenant switch immediately re-scopes live queries.
  const activeTenantId = useAuthStore(state =>
    state.isAuthenticated && state.token
      ? state.tenantId || state.user?.tenantId || state.user?.tenant_id || undefined
      : undefined
  );

  const users = useLiveQuery(async () => {
    if (!activeTenantId) return [];
    // Query the tenant index directly; never load other tenants' staff into memory.
    return db.users.where('tenantId').equals(activeTenantId).toArray();
  }, [activeTenantId]) || [];
  const [orphanedRecordsCount, setOrphanedRecordsCount] = useState(0);
  useEffect(() => {
    let cancelled = false;
    if (!activeTenantId) {
      setOrphanedRecordsCount(0);
      return () => { cancelled = true; };
    }
    // Aggregate-only audit; legacy orphan records are never reassigned automatically.
    db.getOrphanedTenantRecordCount()
      .then(count => { if (!cancelled) setOrphanedRecordsCount(count); })
      .catch(error => console.error('[UsersTab] Failed to count orphaned tenant records:', error));
    return () => { cancelled = true; };
  }, [activeTenantId]);
  const cashboxes = useLiveQuery(async () => {
    if (!activeTenantId) return [];
    return db.cashboxes.where('tenantId').equals(activeTenantId).toArray();
  }, [activeTenantId]) || [];
  const cashMovements = useLiveQuery(async () => {
    if (!selectedUser?.id || !activeTenantId) return [];

    const [byCashbox, byUser] = await Promise.all([
      selectedUser.cashboxId
        ? db.cashFlow.where('[tenantId+cashboxId]').equals([activeTenantId, selectedUser.cashboxId]).toArray()
        : Promise.resolve([]),
      db.cashFlow.where('[tenantId+userId]').equals([activeTenantId, selectedUser.id]).toArray()
    ]);
    return Array.from(new Map([...byCashbox, ...byUser].map((movement: any) => [movement.id, movement])).values());
  }, [activeTenantId, selectedUser?.id, selectedUser?.cashboxId]) || [];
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
          balance: runningBalance
        };
      });
  }, [cashMovements]);
  const reportBalance = reportMovements[reportMovements.length - 1]?.balance ?? 0;
  const defaultCashboxId = cashboxes.find((cashbox: any) => cashbox.name === 'الصندوق الرئيسي')?.id || cashboxes[0]?.id || 'cashbox-main';

  const getAuthorizedTenantSession = (targetUser?: any) => {
    const session = getCurrentUserSession();
    const currentUser = authService.getCurrentUser();
    const role = String(currentUser?.Role || '').trim().toLowerCase();
    const isAdmin = [
      'admin', 'superadmin', 'super_admin', 'platform_owner', 'platformowner', 'administrator', 'local-admin',
      'tenant_admin', 'tenantadmin', 'tenant-admin', 'owner', 'مدير', 'مدير نظام', 'مدير النظام'
    ].includes(role);

    if (
      !authService.isSignedIn() ||
      !currentUser?.id ||
      !session.tenantId ||
      currentUser.tenantId !== session.tenantId ||
      !isAdmin
    ) {
      useUIStore.getState().addToast('غير مصرح لك بإدارة المستخدمين أو لا توجد جلسة ومؤسسة نشطة صالحة.', 'error');
      return null;
    }

    if (targetUser && (!targetUser.tenantId || targetUser.tenantId !== session.tenantId)) {
      useUIStore.getState().addToast('رفضت العملية: المستخدم لا يحمل سياق المؤسسة الحالية.', 'error');
      return null;
    }

    return session;
  };

  const [formData, setFormData] = useState({
    name: '', username: '', password: '', role: 'صيدلي مسؤول',
    branch: 'الفرع الرئيسي', status: 'active', cashboxId: 'cashbox-main'
  });
  const [modulesPermissions, setModulesPermissions] = useState<Record<string, PermissionSet>>(EMPTY_PERMISSIONS);

  useEffect(() => {
    if (selectedUser) {
      if (!activeTenantId || !selectedUser.tenantId || selectedUser.tenantId !== activeTenantId) {
        setSelectedUser(null);
        setActiveView('users');
        return;
      }

      db.userPermissions
        .where('[tenantId+userId]').equals([activeTenantId, selectedUser.id])
        .first()
        .then((perms) => {
          setModulesPermissions({ ...EMPTY_PERMISSIONS, ...(perms?.permissions || {}) });
        });
    }
  }, [selectedUser, activeTenantId]);

  const toggleAction = (moduleName: string, action: keyof PermissionSet) => {
    setModulesPermissions((prev) => {
      const current = prev[moduleName] || { read: false, add: false, edit: false, delete: false };
      return { ...prev, [moduleName]: { ...current, [action]: !current[action] } };
    });
  };

  const handleSelectUserPermissions = (user: any) => {
    if (!getAuthorizedTenantSession(user)) return;
    setSelectedUser(user);
    setActiveView('permissions');
  };

  const handleOpenAddModal = () => {
    setEditingUser(null);
    setIsPasswordVisible(false);
    setFormData({ name: '', username: '', password: '', role: 'صيدلي مسؤول', branch: 'الفرع الرئيسي', status: 'active', cashboxId: defaultCashboxId });
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (user: any, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingUser(user);
    setIsPasswordVisible(false);
    setFormData({ name: user.name || '', username: user.username || '', password: '', role: user.role || 'صيدلي مسؤول', branch: user.branch || 'الفرع الرئيسي', status: user.status || 'active', cashboxId: user.cashboxId || defaultCashboxId });
    setIsModalOpen(true);
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!getAuthorizedTenantSession(editingUser || undefined)) return;

    try {
      if (editingUser) {
        // Re-read ownership inside the write transaction to prevent stale-session races.
        await db.transaction('rw', db.users, db.cashboxes, async () => {
          const activeSession = getAuthorizedTenantSession();
          if (!activeSession) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
          const persistedUser = await db.users.get(editingUser.id);
          if (!persistedUser || persistedUser.tenantId !== activeSession.tenantId) {
            throw new Error('رفض التعديل: المستخدم لا يتبع المؤسسة النشطة.');
          }
          const requestedCashboxId = formData.cashboxId || defaultCashboxId;
          const assignedCashbox = requestedCashboxId
            ? await db.cashboxes.get(requestedCashboxId)
            : undefined;
          if (assignedCashbox && assignedCashbox.tenantId !== activeSession.tenantId) {
            throw new Error('رفض التعديل: الصندوق المحدد لا يتبع المؤسسة النشطة.');
          }

          // Persist only a salted PBKDF2 hash; never store plaintext credentials.
          await db.users.update(editingUser.id, {
            name: formData.name, role: formData.role, branch: formData.branch,
            status: formData.status, cashboxId: requestedCashboxId,
            tenantId: persistedUser.tenantId,
            ...(formData.password ? { passwordHash: await hashLocalPassword(formData.password), password: undefined } : {})
          });
        });
        useUIStore.getState().addToast('تم تحديث ملف المستخدم. لم يتم تغيير كلمة مرور الدخول.', 'success');
      } else {
        if (!formData.password || formData.password.length < 6) throw new Error('يجب إدخال كلمة مرور من 6 أحرف على الأقل.');
        const activeSession = getAuthorizedTenantSession();
        if (!activeSession) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
        const authState = useAuthStore.getState();
        const serverBranchId = authState.branchId || authState.user?.branchId || authState.user?.branch_id;
        const hasServerAuth = Boolean(authState.isAuthenticated && authState.token);
        if (hasServerAuth && (!authState.tenantId || authState.tenantId !== activeSession.tenantId || !serverBranchId)) {
          throw new Error('جلسة الخادم غير مكتملة أو لا تحتوي على فرع موثوق؛ تعذر إنشاء الحساب بأمان.');
        }
        const requestedCashboxId = shouldShowCashboxField(formData.role) ? (formData.cashboxId || defaultCashboxId) : undefined;
        const passwordHash = await hashLocalPassword(formData.password);
        const profileData = { name: formData.name, username: formData.username.trim(), role: formData.role, branch: formData.branch, status: formData.status, passwordHash };

        if (hasServerAuth) {
          const serverRoleByLocalRole: Record<string, string> = { 'صيدلي مسؤول': 'PHARMACIST', 'كاشير مبيعات': 'CASHIER', 'مدير نظام': 'ADMIN' };
          const serverRole = serverRoleByLocalRole[formData.role];
          if (!serverRole) throw new Error('الدور المحدد غير مدعوم لإنشاء حساب خادم.');
          const response = await unifiedTransport.post<any>('/api/organization/users', {
            username: formData.username.trim(), password: formData.password, role: serverRole,
            branchId: serverBranchId, isActive: formData.status === 'active'
          });
          const createdUser = response?.data?.data || response?.data || response;
          const serverUserId = createdUser?.id;
          if (!serverUserId || typeof serverUserId !== 'string') {
            window.dispatchEvent(new CustomEvent('SYNC_WAKEUP'));
            useUIStore.getState().addToast('استجاب الخادم لطلب الإنشاء دون إرجاع معرّف الحساب؛ تحقق من قائمة المستخدمين قبل إعادة المحاولة.', 'error');
          } else {
            try {
              await db.transaction('rw', db.users, db.cashboxes, async () => {
                const currentSession = getAuthorizedTenantSession();
                if (!currentSession || currentSession.tenantId !== activeSession.tenantId) throw new Error('تغير سياق المؤسسة أثناء إنشاء المستخدم.');
                if (requestedCashboxId) {
                  const assignedCashbox = await db.cashboxes.get(requestedCashboxId);
                  if (assignedCashbox && assignedCashbox.tenantId !== currentSession.tenantId) throw new Error('رفض الإضافة: الصندوق المحدد لا يتبع المؤسسة النشطة.');
                }
                await db.users.put({
                  ...profileData,
                  tenantId: currentSession.tenantId,
                  branchId: serverBranchId,
                  cashboxId: requestedCashboxId,
                  id: serverUserId,
                  createdAt: createdUser.createdAt || new Date().toISOString()
                });
              });
              useUIStore.getState().addToast('تم إنشاء حساب المستخدم على الخادم ومزامنة ملفه المحلي.', 'success');
            } catch (localError) {
              window.dispatchEvent(new CustomEvent('SYNC_WAKEUP'));
              useUIStore.getState().addToast('تم إنشاء الحساب على الخادم، لكن تعذرت كتابة النسخة المحلية؛ ستُحدّث بالمزامنة.', 'success');
            }
          }
        } else {
          await db.transaction('rw', db.users, db.cashboxes, async () => {
            const currentSession = getAuthorizedTenantSession();
            if (!currentSession || currentSession.tenantId !== activeSession.tenantId) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
            if (requestedCashboxId) {
              const assignedCashbox = await db.cashboxes.get(requestedCashboxId);
              if (assignedCashbox && assignedCashbox.tenantId !== currentSession.tenantId) throw new Error('رفض الإضافة: الصندوق المحدد لا يتبع المؤسسة النشطة.');
            }
            await db.users.add({ ...profileData, tenantId: currentSession.tenantId, cashboxId: requestedCashboxId, id: crypto.randomUUID(), createdAt: new Date().toISOString() });
          });
          useUIStore.getState().addToast('تم حفظ ملف الموظف محلياً؛ ستتم مزامنة الحساب عند توفر جلسة الخادم.', 'success');
        }
      }
      setFormData((current) => ({ ...current, password: '' }));
      setIsModalOpen(false);
    } catch (err: any) {
      useUIStore.getState().addToast(`فشل حفظ المستخدم: ${err.message}`, 'error');
    }
  };

  const handleDeleteUser = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const targetUser = users.find((user: any) => user.id === id);
    if (!targetUser || !getAuthorizedTenantSession(targetUser)) return;
    if (window.confirm('هل أنت متأكد من حذف هذا المستخدم؟')) {
      try {
        await db.transaction('rw', db.users, async () => {
          const activeSession = getAuthorizedTenantSession();
          if (!activeSession) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
          const persistedUser = await db.users.get(id);
          if (!persistedUser || persistedUser.tenantId !== activeSession.tenantId) {
            throw new Error('رفض الحذف: المستخدم لا يتبع المؤسسة النشطة.');
          }
          await db.users.delete(id);
        });
        useUIStore.getState().addToast('تم حذف المستخدم', 'success');
      } catch (err: any) {
        useUIStore.getState().addToast(`فشل حذف المستخدم: ${err.message}`, 'error');
      }
    }
  };

  const handleSavePermissions = async () => {
    if (!selectedUser) return;
    if (!getAuthorizedTenantSession(selectedUser)) return;

    try {
      await db.transaction('rw', db.users, db.userPermissions, async () => {
        const activeSession = getAuthorizedTenantSession();
        if (!activeSession) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
        const persistedUser = await db.users.get(selectedUser.id);
        if (!persistedUser || persistedUser.tenantId !== activeSession.tenantId) {
          throw new Error('رفض تعديل الصلاحيات: المستخدم لا يتبع المؤسسة النشطة.');
        }

        const existing = await db.userPermissions
          .where('[tenantId+userId]').equals([activeSession.tenantId, selectedUser.id])
          .first();

        if (existing) {
          if (existing.tenantId !== activeSession.tenantId) {
            throw new Error('رفض تعديل الصلاحيات: سجل الصلاحيات لا يتبع المؤسسة النشطة.');
          }
          await db.userPermissions.update(existing.id, { permissions: modulesPermissions });
        } else {
          await db.userPermissions.add({
            id: crypto.randomUUID(),
            userId: selectedUser.id,
            permissions: modulesPermissions,
            tenantId: activeSession.tenantId
          });
        }
      });
      useUIStore.getState().addToast('تم حفظ الصلاحيات بنجاح', 'success');
    } catch (err: any) {
      useUIStore.getState().addToast(`فشل حفظ الصلاحيات: ${err.message}`, 'error');
    }
  };

  if (activeView === 'cash-report') {
    return (
      <SafeMovementReportUI
        user={selectedUser}
        movements={reportMovements}
        balance={reportBalance}
        onBack={() => setActiveView('users')}
      />
    );
  }

  return (
    <div className="relative min-h-[420px] space-y-2.5 dir-rtl pb-24 text-right font-cairo">
      {activeView === 'users' ? (
        <>
          {orphanedRecordsCount > 0 && (() => {
            const role = (authService.getCurrentUser()?.Role || '').toLowerCase();
            return role.includes('admin') || role.includes('مدير') ? (
              <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                يوجد <strong>{orphanedRecordsCount}</strong> سجل قديم يحتاج إلى مراجعة وإسناد يدوي للمؤسسة. لم يتم إسناد هذه السجلات تلقائياً حفاظاً على عزل البيانات.
              </div>
            ) : null;
          })()}
          <div className="flex min-h-12 items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-xs">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#1E4D4D]/10 text-[#1E4D4D]"><Users className="h-4 w-4" /></div>
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-bold text-slate-600">(النظام والأمان)</span>
            <span className="mr-auto shrink-0 rounded-full bg-[#1E4D4D]/10 px-2.5 py-1 text-[11px] font-bold text-[#1E4D4D]">({users.length} مستخدم)</span>
          </div>

          {shouldShowFirstUserAddButton(users.length) ? (
            <div className="flex min-h-[340px] flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-200 bg-white px-5 py-12 text-center">
              <div className="mb-4 flex h-20 w-20 items-center justify-center rounded-3xl bg-[#1E4D4D]/10 text-[#1E4D4D]">
                <Users className="h-9 w-9" />
              </div>
              <h3 className="text-base font-extrabold text-slate-800">لا يوجد مستخدمون حتى الآن</h3>
              <p className="mt-2 max-w-xs text-sm leading-6 text-slate-500">ابدأ بإضافة أول حساب لموظفي الصيدلية، ثم خصص صلاحيات الوصول المناسبة.</p>
              <button onClick={handleOpenAddModal} className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#1E4D4D] px-5 py-3 text-sm font-bold text-white shadow-lg shadow-[#1E4D4D]/20 transition hover:bg-[#163d3d]">
                <Plus className="h-4 w-4" /> إضافة أول مستخدم
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {users.map((u: any) => (
                <article key={u.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm transition hover:border-[#1E4D4D]/30 hover:shadow-md">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#1E4D4D]/10 text-lg font-extrabold text-[#1E4D4D]">{u.name?.charAt(0) || '؟'}</div>
                      <div className="min-w-0">
                        <h4 className="truncate text-sm font-extrabold text-slate-800">{u.name || 'بدون اسم'}</h4>
                        <p className="mt-1 truncate text-xs text-slate-500" dir="ltr">@{u.username || '—'}</p>
                      </div>
                    </div>
                    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold ${u.status === 'active' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${u.status === 'active' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                      {u.status === 'active' ? 'نشط' : 'معطل'}
                    </span>
                  </div>
                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <div className="flex min-w-0 items-center gap-2 rounded-xl bg-slate-50 p-2.5">
                      <Building2 className="h-4 w-4 shrink-0 text-slate-400" />
                      <div className="min-w-0"><p className="text-[10px] text-slate-400">الفرع / المخزن</p><p className="truncate text-xs font-bold text-slate-700">{u.branch || 'غير محدد'}</p></div>
                    </div>
                    <div className="flex min-w-0 items-center gap-2 rounded-xl bg-slate-50 p-2.5">
                      <Wallet className="h-4 w-4 shrink-0 text-slate-400" />
                      <div className="min-w-0"><p className="text-[10px] text-slate-400">الصندوق المالي</p><p className="truncate text-xs font-bold text-slate-700">{cashboxes.find((cashbox: any) => cashbox.id === u.cashboxId)?.name || (u.cashboxId === 'cashbox-main' ? 'الصندوق الرئيسي' : 'غير محدد')}</p></div>
                    </div>
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-3 border-t border-slate-100 pt-3">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500"><BriefcaseBusiness className="h-3.5 w-3.5" />{u.role || 'موظف'}</span>
                    <div className="flex items-center gap-1.5">
                      <button type="button" title="تعديل بيانات المستخدم" aria-label="تعديل بيانات المستخدم" onClick={(e) => handleOpenEditModal(u, e)} className="rounded-lg p-2 text-slate-500 transition hover:bg-slate-100 hover:text-[#1E4D4D]"><Edit3 className="h-4 w-4" /></button>
                      <button type="button" title="إدارة الصلاحيات" aria-label="إدارة الصلاحيات" onClick={() => handleSelectUserPermissions(u)} className="rounded-lg p-2 text-slate-500 transition hover:bg-emerald-50 hover:text-emerald-700"><KeyRound className="h-4 w-4" /></button>
                      <button type="button" title="تقرير حركة الصندوق (عرض تجريبي)" aria-label="تقرير حركة الصندوق" onClick={() => { setSelectedUser(u); setActiveView('cash-report'); }} className="rounded-lg p-2 text-slate-500 transition hover:bg-amber-50 hover:text-amber-700"><Wallet className="h-4 w-4" /></button>
                      <button type="button" title="حذف المستخدم" aria-label="حذف المستخدم" onClick={(e) => handleDeleteUser(u.id, e)} className="rounded-lg p-2 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"><Trash2 className="h-4 w-4" /></button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
          {shouldShowFloatingAddButton(users.length) && (
            <button type="button" onClick={handleOpenAddModal} aria-label="إضافة مستخدم" title="إضافة مستخدم" className="fixed bottom-6 left-6 z-30 flex h-14 w-14 items-center justify-center rounded-full bg-[#1E4D4D] text-white shadow-xl shadow-[#1E4D4D]/30 transition hover:scale-105 hover:bg-[#163d3d] focus:outline-none focus:ring-4 focus:ring-emerald-200">
              <Plus className="h-7 w-7" />
            </button>
          )}
        </>
      ) : (
        <section className="space-y-4">
          <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[#1E4D4D] p-4 text-white shadow-sm">
            <div className="flex min-w-0 items-center gap-3">
              <Shield className="h-6 w-6 shrink-0 text-emerald-200" />
              <div className="min-w-0"><p className="text-xs text-emerald-100">مصفوفة الصلاحيات</p><h3 className="truncate text-sm font-extrabold">المستخدم: {selectedUser?.name || '—'}</h3></div>
            </div>
            <div className="flex items-center gap-2">
              <button onClick={handleSavePermissions} className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-bold text-white transition hover:bg-emerald-400">حفظ الصلاحيات</button>
              <button onClick={() => setActiveView('users')} className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-3 py-2 text-xs font-bold text-white transition hover:bg-white/20"><ArrowRight className="h-4 w-4" /> رجوع</button>
            </div>
          </header>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {MODULES.map((moduleName) => {
              const perms = modulesPermissions[moduleName] || { read: false, add: false, edit: false, delete: false };
              return (
                <div key={moduleName} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                  <h4 className={PERMISSION_MATRIX_TITLE_CLASS}>{moduleName}</h4>
                  <div className={PERMISSION_MATRIX_GRID_CLASS}>
                    {(['read', 'add', 'edit', 'delete'] as const).map((action) => (
                      <label key={action} className={`${PERMISSION_MATRIX_OPTION_CLASS} ${perms[action] ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-slate-300'}`}>
                        <span>{{ read: 'قراءة', add: 'إضافة', edit: 'تعديل', delete: 'حذف' }[action]}</span>
                        <input type="checkbox" checked={!!perms[action]} onChange={() => toggleAction(moduleName, action)} className={PERMISSION_MATRIX_CHECKBOX_CLASS} />
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center overflow-hidden bg-slate-950/60 p-0 backdrop-blur-sm sm:items-center sm:overflow-y-auto sm:p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="user-modal-title" className="flex h-[92dvh] max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border border-slate-100 bg-white shadow-2xl sm:my-auto sm:h-auto sm:max-h-[90vh] sm:rounded-3xl sm:p-6">
            <div className="flex shrink-0 items-center justify-between border-b border-slate-100 px-4 pb-3 pt-4 sm:px-0 sm:pt-0 sm:pb-4">
              <div className="flex items-center gap-3"><div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1E4D4D]/10 text-[#1E4D4D]"><UserPlus className="h-5 w-5" /></div><div><h3 id="user-modal-title" className="text-base font-extrabold text-slate-800">{editingUser ? 'تعديل بيانات المستخدم' : 'إضافة مستخدم جديد'}</h3><p className="mt-1 text-xs text-slate-500">أدخل بيانات الحساب الأساسية</p></div></div>
              <button type="button" onClick={() => setIsModalOpen(false)} aria-label="إغلاق" className="rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"><X className="h-5 w-5" /></button>
            </div>
            <form onSubmit={handleSaveUser} className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex-1 overflow-y-auto px-4 py-2.5 sm:px-0 sm:py-0">
                <div className="space-y-2.5">
                  <div><label className="mb-1 block text-xs font-bold text-slate-700">الاسم الثلاثي</label><input type="text" required placeholder="الاسم الكامل" value={formData.name} onChange={(e) => setFormData({ ...formData, name: e.target.value })} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none transition placeholder:text-slate-400 focus:border-[#1E4D4D] focus:bg-white focus:ring-4 focus:ring-[#1E4D4D]/10" /></div>
                  <div><label className="mb-1 block text-xs font-bold text-slate-700">اسم المستخدم</label><input type="text" required disabled={!!editingUser} dir="ltr" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="username" value={formData.username} onChange={(e) => setFormData({ ...formData, username: e.target.value })} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-left text-sm outline-none transition focus:border-[#1E4D4D] focus:bg-white focus:ring-4 focus:ring-[#1E4D4D]/10 disabled:opacity-50" /></div>
                  {!editingUser && (
                    <div><label className="mb-1 block text-xs font-bold text-slate-700">كلمة المرور</label><div className="relative">
                      <input type={getPasswordInputType(isPasswordVisible)} autoComplete="new-password" minLength={6} required placeholder="أدخل كلمة المرور" value={formData.password} onChange={(e) => setFormData({ ...formData, password: e.target.value })} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 pl-12 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white" />
                      <button type="button" onClick={() => setIsPasswordVisible((visible) => !visible)} aria-label={isPasswordVisible ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'} className="absolute left-2 top-1/2 -translate-y-1/2 rounded-lg p-2 text-slate-500 hover:bg-slate-100">{isPasswordVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</button>
                    </div><p className="mt-1 text-[11px] text-slate-500">6 أحرف على الأقل</p></div>
                  )}
                  <div><label className="mb-1 block text-xs font-bold text-slate-700">المسمى الوظيفي</label><select value={formData.role} onChange={(e) => setFormData({ ...formData, role: e.target.value, cashboxId: shouldShowCashboxField(e.target.value) ? (formData.cashboxId || defaultCashboxId) : '' })} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white"><option value="صيدلي مسؤول">صيدلي مسؤول</option><option value="كاشير مبيعات">كاشير مبيعات</option><option value="مدير نظام">مدير نظام</option></select></div>
                  {shouldShowCashboxField(formData.role) && (
                    <div><label className="mb-1 block text-xs font-bold text-slate-700">الصندوق المالي</label><select value={formData.cashboxId || defaultCashboxId} onChange={(e) => setFormData({ ...formData, cashboxId: e.target.value })} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white">{cashboxes.length === 0 ? <option value="cashbox-main">الصندوق الرئيسي</option> : cashboxes.filter((cashbox: any) => cashbox.isActive !== false).map((cashbox: any) => <option key={cashbox.id} value={cashbox.id}>{cashbox.name}</option>)}</select></div>
                  )}
                  <label className="flex cursor-pointer items-center justify-between rounded-xl border border-slate-200 bg-slate-50 p-2.5"><span><span className="block text-sm font-bold text-slate-700">حالة الحساب</span><span className="mt-0.5 block text-xs text-slate-500">{formData.status === 'active' ? 'الحساب نشط ويمكنه الدخول' : 'الحساب معطل'}</span></span><input type="checkbox" checked={formData.status === 'active'} onChange={(e) => setFormData({ ...formData, status: e.target.checked ? 'active' : 'inactive' })} className="h-5 w-5 accent-emerald-600" /></label>
                </div>
              </div>
              <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-slate-100 px-4 py-3 sm:flex-row sm:px-0 sm:pt-4">
                <button type="submit" className="flex-1 rounded-xl bg-[#1E4D4D] px-4 py-2.5 text-sm font-extrabold text-white transition hover:bg-[#163d3d]">حفظ البيانات</button>
                <button type="button" onClick={() => setIsModalOpen(false)} className="rounded-xl bg-slate-100 px-5 py-2.5 text-sm font-bold text-slate-600 transition hover:bg-slate-200">إلغاء</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default UsersTab;
