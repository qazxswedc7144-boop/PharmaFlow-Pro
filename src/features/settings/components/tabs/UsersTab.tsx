import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Users, UserPlus, Edit3, Trash2, X, Eye, EyeOff,
  KeyRound, Wallet, Plus, Building2, BriefcaseBusiness, ShoppingCart, Package, Calculator,
  BarChart3, Archive, Settings, GitBranch, Handshake, Receipt, RefreshCw, Plug, ShieldCheck, ShieldAlert
} from 'lucide-react';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentUserSession } from '@/core/db';
import { authService } from '@features/auth/services/authService';
import { useUIStore } from '@/store/useUIStore';
import { useAuthStore } from '@/store/authStore';
import { hashLocalPassword } from '@features/auth/services/localPasswordService';
import SafeMovementReportUI, { type CashReportHeaderActions } from './SafeMovementReportUI';

export type PermissionSet = { read: boolean; add: boolean; edit: boolean; delete: boolean };
type TenantPermission = { key: string; module: string; action: string; description: string };
type PermissionBreakdownRow = TenantPermission & { grantedByRoles: string[]; override: 'ALLOW' | 'DENY' | null; effective: boolean; source: string };
type UserOverrideState = 'ALLOW' | 'DENY' | 'INHERIT';

export function isPermissionEffectivelyChecked(row: Pick<PermissionBreakdownRow, 'override' | 'grantedByRoles'>, draftOverride?: UserOverrideState): boolean {
  const override = draftOverride ?? row.override ?? 'INHERIT';
  return override === 'ALLOW' ? true : override === 'DENY' ? false : row.grantedByRoles.length > 0;
}

export function resolvePermissionOverrideForChecked(row: Pick<PermissionBreakdownRow, 'grantedByRoles'>, checked: boolean): UserOverrideState {
  const inherited = row.grantedByRoles.length > 0;
  return checked ? (inherited ? 'INHERIT' : 'ALLOW') : (inherited ? 'DENY' : 'INHERIT');
}

export function buildPermissionOverrideChanges(permissions: TenantPermission[], draftOverrides: Record<string, UserOverrideState>, initialOverrides: Record<string, UserOverrideState>): Array<{ permissionKey: string; effect: UserOverrideState }> {
  return permissions
    .filter(permission => (draftOverrides[permission.key] || 'INHERIT') !== (initialOverrides[permission.key] || 'INHERIT'))
    .map(permission => ({ permissionKey: permission.key, effect: draftOverrides[permission.key] || 'INHERIT' }));
}

const PERMISSION_MODULE_ENGLISH: Record<string, string> = {
  sales: 'sales', purchases: 'purchases', inventory: 'inventory', accounting: 'accounting',
  reports: 'reports', archive: 'archive', system: 'system', settings: 'settings', users: 'users',
  organization: 'organization', branches: 'branches', partners: 'partners', vouchers: 'vouchers',
  sync: 'sync', api: 'api'
};

const PERMISSION_MODULE_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  sales: ShoppingCart, purchases: Receipt, inventory: Package, accounting: Calculator,
  reports: BarChart3, archive: Archive, system: ShieldCheck, settings: Settings,
  users: Users, organization: Building2, branches: GitBranch, partners: Handshake,
  vouchers: Wallet, sync: RefreshCw, api: Plug
};

const PERMISSION_OPERATION_LABELS = { view: 'قراءة', create: 'إضافة', update: 'تعديل', delete: 'حذف' } as const;

function getPermissionOperation(action: string): keyof typeof PERMISSION_OPERATION_LABELS | null {
  const normalized = action.toLowerCase();
  if (/(^|[._:-])(view|read)([._:-]|$)/.test(normalized) || /^(view|read)$/.test(normalized)) return 'view';
  if (/(^|[._:-])(create|add)([._:-]|$)/.test(normalized) || /^(create|add)$/.test(normalized)) return 'create';
  if (/(^|[._:-])(update|edit)([._:-]|$)/.test(normalized) || /^(update|edit)$/.test(normalized)) return 'update';
  if (/(^|[._:-])(delete|cancel)([._:-]|$)/.test(normalized) || /^(delete|cancel)$/.test(normalized)) return 'delete';
  return null;
}
const PERMISSION_MODULE_LABELS: Record<string, string> = {
  sales: 'المبيعات', purchases: 'المشتريات', inventory: 'المخزون', accounting: 'المحاسبة',
  reports: 'التقارير', archive: 'الأرشيف', system: 'النظام', settings: 'الإعدادات', users: 'المستخدمون',
  organization: 'المؤسسة', branches: 'الفروع', partners: 'العملاء والموردون',
  vouchers: 'السندات المالية', sync: 'المزامنة', api: 'واجهات الربط'
};
export interface OrganizationBranchOption {
  id: string;
  code: string;
  name: string;
  isActive?: boolean;
  location?: string | null;
  phone?: string | null;
}

export function formatMovementLocalDate(rawDate: unknown): string {
  if (typeof rawDate === 'string') {
    const plainDate = /^([0-9]{4})[/-]([0-9]{2})[/-]([0-9]{2})$/.exec(rawDate.trim());
    if (plainDate) return plainDate[1] + '-' + plainDate[2] + '-' + plainDate[3];
  }
  const parsedDate = rawDate instanceof Date ? rawDate : new Date(rawDate as string | number);
  if (Number.isNaN(parsedDate.getTime())) return String(rawDate ?? '').slice(0, 10);
  return parsedDate.getFullYear() + '-' + String(parsedDate.getMonth() + 1).padStart(2, '0') + '-' + String(parsedDate.getDate()).padStart(2, '0');
}

export function resolveSelectedUserBranch(selectedUser: any, branches: OrganizationBranchOption[]): OrganizationBranchOption | null {
  if (!selectedUser) return null;
  return branches.find(branch => branch.id === selectedUser.branchId) || branches.find(branch => branch.name === selectedUser.branch) || null;
}

export function resolveSelectedUserCashboxName(selectedUser: any, cashboxes: Array<{ id: string; name: string }>): string | null {
  if (!selectedUser) return null;
  return cashboxes.find(cashbox => cashbox.id === selectedUser.cashboxId)?.name || (selectedUser.cashboxId === 'cashbox-main' ? 'الصندوق الرئيسي' : null);
}

const MODULES = [
  'الحسابات',
  'قبض/صرف',
  'المشتريات',
  'المبيعات',
  'الأسعار والمرتجعات',
  'الصرف/التوريد المخزني',
  'العملاء والموردون',
  'التقارير والتحليلات',
  'الفروع والتحويلات',
  'النسخ الاحتياطي'
];
export const ADD_NEW_BRANCH_OPTION = '__ADD_NEW_BRANCH__';
export const ADD_NEW_CASHBOX_OPTION = '__ADD_NEW_CASHBOX__';
export const DEFAULT_NEW_USER_ROLE = '';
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
export const shouldShowCashboxField = (_role: string): boolean => true;
export const getPasswordInputType = (isVisible: boolean): 'text' | 'password' => isVisible ? 'text' : 'password';

export function filterVisibleUsers<T extends { status?: string }>(
  list: T[],
  showInactive: boolean
): T[] {
  if (showInactive) return list;
  return list.filter((u) => u.status !== 'inactive');
}

export function mapServerRoleToLocalRole(serverRole?: string): string {
  const normalized = String(serverRole || '').trim().toUpperCase();
  if (normalized === 'TENANT_ADMIN' || normalized === 'ADMIN' || normalized === 'OWNER' || normalized === 'SUPER_ADMIN') {
    return 'مدير نظام';
  }
  if (normalized === 'CASHIER') return 'كاشير مبيعات';
  if (normalized === 'ACCOUNTANT') return 'محاسب';
  if (normalized === 'INVENTORY_MANAGER') return 'مسؤول مخزون';
  if (normalized === 'AUDITOR') return 'مراجع';
  if (normalized === 'PHARMACIST') return 'صيدلي مسؤول';
  return '';
}

export function mapLocalRoleToServerRole(localRole?: string): string {
  const map: Record<string, string> = {
    'صيدلي مسؤول': 'PHARMACIST',
    'كاشير مبيعات': 'CASHIER',
    'محاسب': 'ACCOUNTANT',
    'مسؤول مخزون': 'INVENTORY_MANAGER',
    'مراجع': 'AUDITOR',
    'مدير نظام': 'ADMIN'
  };
  return map[String(localRole || '').trim()] || 'PHARMACIST';
}

export function mapLocalRoleToSystemRoleId(localRole?: string, existingServerRole?: string): string {
  const upperExisting = String(existingServerRole || '').trim().toUpperCase();
  if (localRole === 'مدير نظام' && upperExisting === 'TENANT_ADMIN') {
    return 'sys-role-tenant-admin';
  }
  if (localRole === 'مدير نظام' && upperExisting === 'OWNER') {
    return 'sys-role-owner';
  }
  const map: Record<string, string> = {
    'صيدلي مسؤول': 'sys-role-pharmacist',
    'كاشير مبيعات': 'sys-role-cashier',
    'محاسب': 'sys-role-accountant',
    'مسؤول مخزون': 'sys-role-inventory-manager',
    'مراجع': 'sys-role-auditor',
    'مدير نظام': 'sys-role-admin'
  };
  return map[String(localRole || '').trim()] || 'sys-role-pharmacist';
}

export function generateBranchCode(branchName: string, existingCodes: string[] = []): string {
  const existingSet = new Set(existingCodes.map((c) => String(c || '').trim().toUpperCase()));
  const asciiLetters = branchName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 4);
  const prefix = asciiLetters || 'BR';
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${prefix}-${String(i).padStart(2, '0')}`;
    if (!existingSet.has(candidate)) return candidate;
  }
  return `BR-${Date.now().toString(36).toUpperCase().slice(-4)}`;
}

export function mergeServerUserWithLocal(
  serverUser: any,
  existingLocal: any,
  tenantId: string,
  branchNameById: Map<string, string>
) {
  const resolvedBranchId = serverUser.branchId ?? existingLocal?.branchId ?? undefined;
  const resolvedBranchName =
    serverUser.branchName ||
    (resolvedBranchId ? branchNameById.get(resolvedBranchId) : undefined) ||
    existingLocal?.branch ||
    'الفرع الرئيسي';

  return {
    ...(existingLocal || {}),
    id: serverUser.id,
    tenantId,
    username: serverUser.username || existingLocal?.username || '',
    name: existingLocal?.name || serverUser.name || serverUser.username || 'مستخدم',
    role: mapServerRoleToLocalRole(serverUser.role),
    serverRole: serverUser.role || existingLocal?.serverRole,
    branchId: resolvedBranchId,
    branch: resolvedBranchName,
    status: serverUser.isActive === false ? 'inactive' : 'active',
    cashboxId: serverUser.cashboxId || existingLocal?.cashboxId || 'cashbox-main',
    isServerUser: true,
    createdAt: existingLocal?.createdAt || serverUser.createdAt || new Date().toISOString()
  };
}

export function mapModulesPermissionsToServerOverrides(
  modulesPermissions: Record<string, PermissionSet>
): Record<string, 'ALLOW' | 'DENY'> {
  const overrides: Record<string, 'ALLOW' | 'DENY'> = {};
  const setFlag = (key: string, allowed: boolean) => {
    overrides[key] = allowed ? 'ALLOW' : 'DENY';
  };

  const accounting = modulesPermissions['الحسابات'] || { read: false, add: false, edit: false, delete: false };
  setFlag('accounting.journal.view', Boolean(accounting.read));
  setFlag('accounting.account.view', Boolean(accounting.read));
  setFlag('accounting.journal.create', Boolean(accounting.add));
  setFlag('accounting.account.manage', Boolean(accounting.edit));
  setFlag('accounting.periods.manage', Boolean(accounting.delete));

  const vouchers = modulesPermissions['قبض/صرف'] || { read: false, add: false, edit: false, delete: false };
  setFlag('accounting.voucher.view', Boolean(vouchers.read));
  setFlag('accounting.voucher.create', Boolean(vouchers.add));
  setFlag('accounting.voucher.update', Boolean(vouchers.edit));
  setFlag('accounting.voucher.delete', Boolean(vouchers.delete));

  const purchases = modulesPermissions['المشتريات'] || { read: false, add: false, edit: false, delete: false };
  setFlag('purchases.invoice.view', Boolean(purchases.read));
  setFlag('purchases.invoice.create', Boolean(purchases.add));
  setFlag('purchases.invoice.update', Boolean(purchases.edit));
  setFlag('purchases.invoice.delete', Boolean(purchases.delete));

  const sales = modulesPermissions['المبيعات'] || { read: false, add: false, edit: false, delete: false };
  setFlag('sales.invoice.view', Boolean(sales.read));
  setFlag('sales.pos.access', Boolean(sales.read || sales.add));
  setFlag('sales.invoice.create', Boolean(sales.add));
  setFlag('sales.invoice.update', Boolean(sales.edit));
  setFlag('sales.invoice.delete', Boolean(sales.delete));

  const pricing = modulesPermissions['الأسعار والمرتجعات'] || { read: false, add: false, edit: false, delete: false };
  setFlag('sales.price.override', Boolean(pricing.edit));
  setFlag('sales.refund', Boolean(pricing.delete));
  setFlag('sales.invoice.approve', Boolean(pricing.add));

  const inventory = modulesPermissions['الصرف/التوريد المخزني'] || { read: false, add: false, edit: false, delete: false };
  setFlag('inventory.product.view', Boolean(inventory.read));
  setFlag('inventory.product.create', Boolean(inventory.add));
  setFlag('inventory.adjust', Boolean(inventory.edit));
  setFlag('inventory.product.delete', Boolean(inventory.delete));

  const partners = modulesPermissions['العملاء والموردون'] || { read: false, add: false, edit: false, delete: false };
  setFlag('partners.view', Boolean(partners.read));
  setFlag('partners.customer.view', Boolean(partners.read));
  setFlag('partners.supplier.view', Boolean(partners.read));
  setFlag('partners.customer.create', Boolean(partners.add));
  setFlag('partners.supplier.create', Boolean(partners.add));
  setFlag('partners.customer.update', Boolean(partners.edit));
  setFlag('partners.supplier.update', Boolean(partners.edit));
  setFlag('partners.customer.delete', Boolean(partners.delete));
  setFlag('partners.supplier.delete', Boolean(partners.delete));

  const reports = modulesPermissions['التقارير والتحليلات'] || { read: false, add: false, edit: false, delete: false };
  setFlag('reports.view', Boolean(reports.read));
  setFlag('reports.export', Boolean(reports.add));
  setFlag('reports.export.pdf', Boolean(reports.add));
  setFlag('reports.export.excel', Boolean(reports.add));
  setFlag('reports.financial.view', Boolean(reports.edit));
  setFlag('reports.branch.view', Boolean(reports.delete));

  const branchesPerms = modulesPermissions['الفروع والتحويلات'] || { read: false, add: false, edit: false, delete: false };
  setFlag('branches.view', Boolean(branchesPerms.read));
  setFlag('branches.create', Boolean(branchesPerms.add));
  setFlag('branches.update', Boolean(branchesPerms.edit));
  setFlag('branches.transfer', Boolean(branchesPerms.delete));
  setFlag('inventory.transfer.create', Boolean(branchesPerms.add || branchesPerms.delete));
  setFlag('inventory.transfer.approve', Boolean(branchesPerms.delete));

  const backup = modulesPermissions['النسخ الاحتياطي'] || { read: false, add: false, edit: false, delete: false };
  setFlag('settings.backup.manage', Boolean(backup.read || backup.add || backup.edit || backup.delete));

  return overrides;
}

export function mapServerEffectivePermissionsToModules(
  effectiveKeys: Iterable<string>
): Record<string, PermissionSet> {
  const keySet = new Set(Array.from(effectiveKeys, (k) => String(k || '').trim()));
  const has = (...keys: string[]) => keys.some((k) => keySet.has(k));

  return {
    'الحسابات': {
      read: has('accounting.journal.view', 'accounting.account.view'),
      add: has('accounting.journal.create'),
      edit: has('accounting.account.manage'),
      delete: has('accounting.periods.manage')
    },
    'قبض/صرف': {
      read: has('accounting.voucher.view'),
      add: has('accounting.voucher.create'),
      edit: has('accounting.voucher.update'),
      delete: has('accounting.voucher.delete')
    },
    'المشتريات': {
      read: has('purchases.invoice.view'),
      add: has('purchases.invoice.create'),
      edit: has('purchases.invoice.update'),
      delete: has('purchases.invoice.delete')
    },
    'المبيعات': {
      read: has('sales.invoice.view'),
      add: has('sales.invoice.create'),
      edit: has('sales.invoice.update'),
      delete: has('sales.invoice.delete')
    },
    'الأسعار والمرتجعات': {
      read: has('sales.invoice.view', 'sales.price.override', 'sales.refund'),
      add: has('sales.invoice.approve'),
      edit: has('sales.price.override'),
      delete: has('sales.refund')
    },
    'الصرف/التوريد المخزني': {
      read: has('inventory.product.view'),
      add: has('inventory.product.create'),
      edit: has('inventory.adjust'),
      delete: has('inventory.product.delete')
    },
    'العملاء والموردون': {
      read: has('partners.view', 'partners.customer.view', 'partners.supplier.view'),
      add: has('partners.customer.create', 'partners.supplier.create'),
      edit: has('partners.customer.update', 'partners.supplier.update'),
      delete: has('partners.customer.delete', 'partners.supplier.delete')
    },
    'التقارير والتحليلات': {
      read: has('reports.view'),
      add: has('reports.export', 'reports.export.pdf', 'reports.export.excel'),
      edit: has('reports.financial.view'),
      delete: has('reports.branch.view')
    },
    'الفروع والتحويلات': {
      read: has('branches.view'),
      add: has('branches.create'),
      edit: has('branches.update'),
      delete: has('branches.transfer', 'inventory.transfer.approve')
    },
    'النسخ الاحتياطي': {
      read: has('settings.backup.manage'),
      add: has('settings.backup.manage'),
      edit: has('settings.backup.manage'),
      delete: has('settings.backup.manage')
    }
  };
}

export function resolveServerEffectivePermissionsPayload(res: any): { ok: boolean; keys: string[] } {
  const permissionKeys = Array.isArray(res?.data?.effectivePermissions)
    ? res.data.effectivePermissions
    : Array.isArray(res?.effectivePermissions)
      ? res.effectivePermissions
      : Array.isArray(res?.data)
        ? res.data
        : Array.isArray(res?.permissions)
          ? res.permissions
          : null;
  if (!permissionKeys) return { ok: false, keys: [] };
  return {
    ok: true,
    keys: permissionKeys.filter((key: unknown): key is string => typeof key === 'string')
  };
}

export function canSaveUserPermissions(state: {
  hasServerAuth: boolean;
  isServerUser: boolean;
  loading: boolean;
  error: string | null;
  loadedFromServer: boolean;
}): boolean {
  if (state.loading || Boolean(state.error)) return false;
  if (state.hasServerAuth && state.isServerUser && !state.loadedFromServer) return false;
  return true;
}

export async function savePermissionsWithFeedback(
  save: () => Promise<unknown>,
  onSuccess: () => void,
  onFailure: (error: unknown) => void
): Promise<boolean> {
  try {
    await save();
    onSuccess();
    return true;
  } catch (error) {
    onFailure(error);
    return false;
  }
}


export const USERS_TAB_LOCAL_SYNC_WARNING =
  'تم تحديث البيانات على الخادم، لكن تعذر تحديث النسخة المحلية — يرجى إعادة تحميل الصفحة.';

export async function saveServerThenLocal(
  updateServer: () => Promise<unknown>,
  updateLocal: () => Promise<unknown>,
  onLocalFailure: (error: unknown, message: string) => void
): Promise<boolean> {
  await updateServer();
  try {
    await updateLocal();
    return true;
  } catch (error) {
    onLocalFailure(error, USERS_TAB_LOCAL_SYNC_WARNING);
    return false;
  }
}


export function isEditingCurrentUser(editingUser: any, currentUserId: unknown): boolean {
  return Boolean(
    editingUser?.id &&
    currentUserId &&
    String(editingUser.id) === String(currentUserId)
  );
}

export async function updateServerManagedUser(
  transport: any,
  userId: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  return transport.put(
    `/api/organization/users/${userId}/manage`,
    payload,
    { timeoutMs: 30000, retries: 0 }
  );
}

export async function persistEditedUserLocally(
  database: any,
  userId: string,
  getSession: () => any,
  update: Record<string, unknown>,
  requestedCashboxId?: string
): Promise<void> {
  await database.transaction('rw', database.users, database.cashboxes, async () => {
    const activeSession = getSession();
    if (!activeSession) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
    const persistedUser = await database.users.get(userId);
    if (!persistedUser || persistedUser.tenantId !== activeSession.tenantId) {
      throw new Error('رفض التعديل: المستخدم لا يتبع المؤسسة النشطة.');
    }
    if (requestedCashboxId) {
      const assignedCashbox = await database.cashboxes.get(requestedCashboxId);
      if (assignedCashbox && assignedCashbox.tenantId !== activeSession.tenantId) {
        throw new Error('رفض التعديل: الصندوق المحدد لا يتبع المؤسسة النشطة.');
      }
    }
    await database.users.update(userId, {
      ...update,
      tenantId: persistedUser.tenantId
    });
  });
}

interface UsersTabProps {
  onInternalViewChange?: (isInternalView: boolean, returnToUsers: () => void, internalView?: 'permissions' | 'cash-report' | null, internalUserName?: string | null) => void;
  onCashReportActionsChange?: (actions: CashReportHeaderActions | null) => void;
}

export const UsersTab: React.FC<UsersTabProps> = ({ onInternalViewChange, onCashReportActionsChange }) => {
  const [activeView, setActiveView] = useState<'users' | 'permissions' | 'cash-report'>('users');
  const [selectedUser, setSelectedUser] = useState<any>(null);

  useLayoutEffect(() => {
    onInternalViewChange?.(
      activeView !== 'users',
      () => setActiveView('users'),
      activeView === 'users' ? null : activeView,
      activeView === 'users' ? null : (selectedUser?.name || selectedUser?.username || null),
    );
    if (activeView !== 'cash-report') onCashReportActionsChange?.(null);
  }, [activeView, selectedUser?.name, selectedUser?.username, onInternalViewChange, onCashReportActionsChange]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const [editingUser, setEditingUser] = useState<any>(null);
  const currentUserId = useAuthStore(state => state.user?.id || state.user?.user_id);
  const isEditingSelf = isEditingCurrentUser(editingUser, currentUserId);
  const [branches, setBranches] = useState<OrganizationBranchOption[]>([]);
  const [isAddingBranch, setIsAddingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [newBranchCode, setNewBranchCode] = useState('');
  const [isCreatingBranch, setIsCreatingBranch] = useState(false);
  const [isAddingCashbox, setIsAddingCashbox] = useState(false);
  const [newCashboxName, setNewCashboxName] = useState('');
  const [isCreatingCashbox, setIsCreatingCashbox] = useState(false);

  // Subscribe to the auth store so a tenant switch immediately re-scopes live queries.
  const activeTenantId = useAuthStore(state =>
    state.isAuthenticated && state.token
      ? state.tenantId || state.user?.tenantId || state.user?.tenant_id || undefined
      : undefined
  );

  const allUsers = useLiveQuery(async () => {
    if (!activeTenantId) return [];
    // Query the tenant index directly; never load other tenants' staff into memory.
    return db.users.where('tenantId').equals(activeTenantId).toArray();
  }, [activeTenantId]) || [];
  const [showInactiveUsers, setShowInactiveUsers] = useState(false);
  const users = useMemo(() => filterVisibleUsers(allUsers, showInactiveUsers), [allUsers, showInactiveUsers]);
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

  // Sync organization users and branches from the server on mount when authenticated.
  useEffect(() => {
    let cancelled = false;
    const authState = useAuthStore.getState();
    const hasServerAuth = Boolean(authState.isAuthenticated && authState.token && activeTenantId);
    if (!hasServerAuth || !activeTenantId) {
      setBranches([]);
      return () => { cancelled = true; };
    }

    (async () => {
      try {
        const [branchesRes, usersRes, cashboxesRes] = await Promise.all([
          unifiedTransport.get<any>('/api/organization/branches').catch(() => null),
          unifiedTransport.get<any>('/api/organization/users').catch(() => null),
          unifiedTransport.get<any>('/api/organization/cashboxes').catch(() => null)
        ]);
        if (cancelled) return;

        const rawCashboxes: any[] = Array.isArray(cashboxesRes?.data) ? cashboxesRes.data : [];
        if (rawCashboxes.length > 0) {
          await db.transaction('rw', db.cashboxes, async () => {
            for (const box of rawCashboxes) {
              if (!box?.id || !box?.name) continue;
              const existingBox = await db.cashboxes.get(box.id);
              await db.cashboxes.put({
                ...(existingBox || {}),
                id: box.id,
                name: box.name,
                branchId: box.branchId || existingBox?.branchId || 'MAIN',
                isActive: box.isActive !== false,
                tenantId: activeTenantId
              });
            }
          });
        }

        const rawBranches: OrganizationBranchOption[] = Array.isArray(branchesRes?.data)
          ? branchesRes.data.filter((b: any) => b && b.isActive !== false)
          : [];
        setBranches(rawBranches);

        const branchNameById = new Map<string, string>(
          rawBranches.map((b) => [b.id, b.name])
        );

        const rawUsers: any[] = Array.isArray(usersRes?.data) ? usersRes.data : [];
        if (rawUsers.length > 0) {
          await db.transaction('rw', db.users, async () => {
            const localUsers = await db.users.where('tenantId').equals(activeTenantId).toArray();
            const localById = new Map<string, any>(localUsers.map((u: any) => [u.id, u]));
            const localByUsername = new Map<string, any>(
              localUsers
                .filter((u: any) => u.username)
                .map((u: any) => [String(u.username).trim().toLowerCase(), u])
            );

            const serverIds = new Set<string>();
            for (const serverUser of rawUsers) {
              if (!serverUser?.id) continue;
              serverIds.add(serverUser.id);
              const existing =
                localById.get(serverUser.id) ||
                localByUsername.get(String(serverUser.username || '').trim().toLowerCase());
              const merged = mergeServerUserWithLocal(serverUser, existing, activeTenantId, branchNameById);
              await db.users.put(merged);
              if (existing && existing.id !== serverUser.id) {
                await db.users.delete(existing.id);
              }
            }
            for (const localUser of localUsers) {
              if (localUser.isServerUser && !serverIds.has(localUser.id)) {
                await db.users.delete(localUser.id);
              }
            }
          });
        }
      } catch (err) {
        console.warn('[UsersTab] Failed to sync organization users/branches:', err);
      }
    })();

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
        return {
          id: String(item.transaction_id || item.id),
          date: formatMovementLocalDate(item.date),
          amount: Number(item.amount) || 0,
          direction,
          note: item.notes || item.name || item.category || '—',
          balance: runningBalance
        };
      });
  }, [cashMovements]);
  const reportBalance = reportMovements[reportMovements.length - 1]?.balance ?? 0;
  const defaultCashboxId = cashboxes.find((cashbox: any) => cashbox.name === 'الصندوق الرئيسي')?.id || cashboxes[0]?.id || 'cashbox-main';
  const selectedUserBranch = resolveSelectedUserBranch(selectedUser, branches);
  const selectedUserCashboxName = resolveSelectedUserCashboxName(selectedUser, cashboxes);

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
    name: '', username: '', password: '', role: DEFAULT_NEW_USER_ROLE,
    branchId: '', branch: 'الفرع الرئيسي', status: 'active', cashboxId: 'cashbox-main'
  });
  const [modulesPermissions, setModulesPermissions] = useState<Record<string, PermissionSet>>(EMPTY_PERMISSIONS);
  const [tenantPermissions, setTenantPermissions] = useState<TenantPermission[]>([]);
  const [permissionBreakdown, setPermissionBreakdown] = useState<PermissionBreakdownRow[]>([]);
  const [draftOverrides, setDraftOverrides] = useState<Record<string, UserOverrideState>>({});
  const initialOverridesRef = useRef<Record<string, UserOverrideState>>({});
  const [permissionsLoading, setPermissionsLoading] = useState(false);
  const [permissionsLoadError, setPermissionsLoadError] = useState<string | null>(null);
  const [permissionsLoadedFromServer, setPermissionsLoadedFromServer] = useState(false);
  const [permissionsReloadNonce, setPermissionsReloadNonce] = useState(0);
  const [permissionRestrictionError, setPermissionRestrictionError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!selectedUser) {
      setPermissionsLoading(false); setPermissionsLoadError(null); setPermissionsLoadedFromServer(false);
      setTenantPermissions([]); setPermissionBreakdown([]); setDraftOverrides({}); initialOverridesRef.current = {};
      return () => { cancelled = true; };
    }
    if (!activeTenantId || !selectedUser.tenantId || selectedUser.tenantId !== activeTenantId) {
      setSelectedUser(null); setActiveView('users'); setPermissionsLoading(false); setPermissionsLoadError(null);
      setPermissionsLoadedFromServer(false); setTenantPermissions([]); setPermissionBreakdown([]); setDraftOverrides({});
      initialOverridesRef.current = {};
      return () => { cancelled = true; };
    }
    (async () => {
      const authState = useAuthStore.getState();
      const hasServerAuth = Boolean(authState.isAuthenticated && authState.token);
      const isServerUser = selectedUser.isServerUser !== false;
      if (hasServerAuth && isServerUser && selectedUser.id) {
        setPermissionsLoading(true); setPermissionsLoadError(null); setPermissionsLoadedFromServer(false);
        setTenantPermissions([]); setPermissionBreakdown([]); setDraftOverrides({}); initialOverridesRef.current = {};
        try {
          const [catalogResponse, breakdownResponse] = await Promise.all([
            unifiedTransport.get<any>('/api/rbac/permissions'),
            unifiedTransport.get<any>('/api/rbac/users/' + encodeURIComponent(selectedUser.id) + '/permission-breakdown')
          ]);
          const rawCatalog = catalogResponse?.data?.permissions;
          const rawBreakdown = breakdownResponse?.data?.permissionBreakdown;
          if (!Array.isArray(rawCatalog) || !Array.isArray(rawBreakdown)) throw new Error('تعذر تحميل كتالوج الصلاحيات أو تفصيلها من الخادم.');
          if (rawCatalog.some((item: any) => !item || typeof item.key !== 'string' ||
            typeof item.module !== 'string' || typeof item.action !== 'string' || typeof item.description !== 'string' ||
            item.key === '*' || item.key.startsWith('platform.') || item.key === 'system.admin_reset')) {
            throw new Error('رفض كتالوج الخادم لاحتوائه على صلاحية غير معتمدة أو بيانات غير مكتملة.');
          }
          const safeCatalog = rawCatalog as TenantPermission[];
          const catalogKeys = safeCatalog.map(item => item.key);
          if (new Set(catalogKeys).size !== catalogKeys.length) throw new Error('رفض كتالوج الصلاحيات لاحتوائه على مفاتيح مكررة.');
          if (rawBreakdown.length !== safeCatalog.length || rawBreakdown.some((item: any) =>
            !item || typeof item.key !== 'string' || !catalogKeys.includes(item.key) ||
            item.key === '*' || item.key.startsWith('platform.') || item.key === 'system.admin_reset' ||
            !Array.isArray(item.grantedByRoles) || item.grantedByRoles.some((role: any) => typeof role !== 'string') ||
            typeof item.effective !== 'boolean' || ![null, 'ALLOW', 'DENY'].includes(item.override) ||
            typeof item.source !== 'string')) {
            throw new Error('كتالوج الصلاحيات وتفصيل صلاحيات المستخدم غير متطابقين؛ تم إيقاف التحرير حمايةً للبيانات.');
          }
          const breakdownByKey = new Map<string, PermissionBreakdownRow>(
            rawBreakdown.map((item: any) => [item.key, item as PermissionBreakdownRow] as [string, PermissionBreakdownRow])
          );
          if (breakdownByKey.size !== safeCatalog.length || safeCatalog.some(item => !breakdownByKey.has(item.key))) {
            throw new Error('كتالوج الصلاحيات وتفصيل صلاحيات المستخدم غير متطابقين؛ تم إيقاف التحرير حمايةً للبيانات.');
          }
          const rows = safeCatalog.map(item => breakdownByKey.get(item.key)!);
          const initial = Object.fromEntries(rows.filter(item => item.override === 'ALLOW' || item.override === 'DENY')
            .map(item => [item.key, item.override as 'ALLOW' | 'DENY']));
          if (!cancelled) {
            setTenantPermissions(safeCatalog); setPermissionBreakdown(rows);
            setDraftOverrides(Object.fromEntries(rows.map(item => [item.key, item.override || 'INHERIT'])));
            initialOverridesRef.current = initial;
            setModulesPermissions(mapServerEffectivePermissionsToModules(rows.filter(item => item.effective).map(item => item.key)));
            setPermissionsLoadedFromServer(true); setPermissionsLoadError(null); setPermissionsLoading(false);
          }
        } catch (err: any) {
          console.warn('[UsersTab] Failed to load tenant permission catalog and breakdown (Fail-Closed):', err);
          if (!cancelled) {
            setTenantPermissions([]); setPermissionBreakdown([]); setDraftOverrides({}); initialOverridesRef.current = {};
            setModulesPermissions(EMPTY_PERMISSIONS); setPermissionsLoadedFromServer(false);
            setPermissionsLoadError(err?.message || 'تعذر تحميل كتالوج الصلاحيات من الخادم. تم تعطيل الحفظ.');
            setPermissionsLoading(false);
          }
        }
        return;
      }
      setTenantPermissions([]); setPermissionBreakdown([]); setDraftOverrides({}); initialOverridesRef.current = {};
      setPermissionsLoading(true); setPermissionsLoadError(null); setPermissionsLoadedFromServer(false);
      const perms = await db.userPermissions.where('[tenantId+userId]').equals([activeTenantId, selectedUser.id]).first();
      if (!cancelled) {
        setModulesPermissions({ ...EMPTY_PERMISSIONS, ...(perms?.permissions || {}) });
        setPermissionsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedUser, activeTenantId, permissionsReloadNonce]);

  const toggleAction = (moduleName: string, action: keyof PermissionSet) => {
    setModulesPermissions((prev) => {
      const current = prev[moduleName] || { read: false, add: false, edit: false, delete: false };
      return { ...prev, [moduleName]: { ...current, [action]: !current[action] } };
    });
  };

  const handleOverrideToggle = (permission: TenantPermission, row: PermissionBreakdownRow, checked: boolean) => {
    setPermissionRestrictionError(null);
    const effect = resolvePermissionOverrideForChecked(row, checked);
    setDraftOverrides(previous => ({ ...previous, [permission.key]: effect }));
  };

  const handleSelectUserPermissions = (user: any) => {
    if (!getAuthorizedTenantSession(user)) return;
    setPermissionRestrictionError(null);
    setSelectedUser(user);
    setActiveView('permissions');
  };

  const resolveDefaultBranch = () => {
    const authState = useAuthStore.getState();
    const sessionBranchId = authState.branchId || authState.user?.branchId || authState.user?.branch_id || '';
    const matched = branches.find((b) => b.id === sessionBranchId) || branches[0];
    return {
      branchId: matched?.id || sessionBranchId || '',
      branch: matched?.name || 'الفرع الرئيسي'
    };
  };

  const handleOpenAddModal = () => {
    const defBranch = resolveDefaultBranch();
    setEditingUser(null);
    setIsPasswordVisible(false);
    setIsAddingBranch(false);
    setNewBranchName('');
    setNewBranchCode('');
    setIsAddingCashbox(false);
    setNewCashboxName('');
    setFormData({
      name: '', username: '', password: '', role: DEFAULT_NEW_USER_ROLE,
      branchId: defBranch.branchId, branch: defBranch.branch,
      status: 'active', cashboxId: defaultCashboxId
    });
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (user: any, e: React.MouseEvent) => {
    e.stopPropagation();
    const defBranch = resolveDefaultBranch();
    const matchedBranch = branches.find((b) => b.id === user.branchId || b.name === user.branch);
    setEditingUser(user);
    setIsPasswordVisible(false);
    setIsAddingBranch(false);
    setNewBranchName('');
    setNewBranchCode('');
    setIsAddingCashbox(false);
    setNewCashboxName('');
    setFormData({
      name: user.name || '',
      username: user.username || '',
      password: '',
      role: user.role || DEFAULT_NEW_USER_ROLE,
      branchId: user.branchId || matchedBranch?.id || defBranch.branchId,
      branch: matchedBranch?.name || user.branch || defBranch.branch,
      status: user.status || 'active',
      cashboxId: user.cashboxId || defaultCashboxId
    });
    setIsModalOpen(true);
  };

  const handleBranchSelectChange = (value: string) => {
    if (value === ADD_NEW_BRANCH_OPTION) {
      setIsAddingBranch(true);
      return;
    }
    setIsAddingBranch(false);
    const chosen = branches.find((b) => b.id === value);
    setFormData((prev) => ({
      ...prev,
      branchId: value,
      branch: chosen?.name || prev.branch || 'الفرع الرئيسي'
    }));
  };

  const handleCreateQuickBranch = async () => {
    const cleanName = newBranchName.trim();
    if (!cleanName) {
      useUIStore.getState().addToast('يرجى إدخال اسم الفرع الجديد.', 'error');
      return;
    }
    const cleanCode = newBranchCode.trim() || generateBranchCode(cleanName, branches.map((b) => b.code));
    setIsCreatingBranch(true);
    try {
      const response = await unifiedTransport.post<any>('/api/organization/branches', {
        name: cleanName,
        code: cleanCode
      });
      const created: OrganizationBranchOption = response?.data?.data || response?.data || response;
      if (!created?.id) throw new Error(response?.error || 'تعذر إنشاء الفرع الجديد.');
      setBranches((prev) => [...prev, created]);
      setFormData((prev) => ({ ...prev, branchId: created.id, branch: created.name }));
      setIsAddingBranch(false);
      setNewBranchName('');
      setNewBranchCode('');
      useUIStore.getState().addToast(`تم إنشاء الفرع "${created.name}" واختياره بنجاح.`, 'success');
    } catch (err: any) {
      useUIStore.getState().addToast(err?.message || 'فشل إنشاء الفرع الجديد.', 'error');
    } finally {
      setIsCreatingBranch(false);
    }
  };


  const handleCashboxSelectChange = (value: string) => {
    if (value === ADD_NEW_CASHBOX_OPTION) {
      setIsAddingCashbox(true);
      return;
    }
    setIsAddingCashbox(false);
    setFormData((prev) => ({ ...prev, cashboxId: value }));
  };

  const handleCreateQuickCashbox = async () => {
    const cleanName = newCashboxName.trim();
    if (!cleanName) {
      useUIStore.getState().addToast('يرجى إدخال اسم الصندوق الجديد.', 'error');
      return;
    }
    const activeSession = getAuthorizedTenantSession();
    if (!activeSession) return;
    setIsCreatingCashbox(true);
    try {
      const authState = useAuthStore.getState();
      const hasServerAuth = Boolean(authState.isAuthenticated && authState.token);
      let createdId = `cashbox-${crypto.randomUUID()}`;
      let createdName = cleanName;
      const targetBranchId = formData.branchId || activeSession.branchId || 'MAIN';

      if (hasServerAuth) {
        const response = await unifiedTransport.post<any>('/api/organization/cashboxes', {
          name: cleanName,
          branchId: targetBranchId
        });
        const created = response?.data?.data || response?.data || response;
        if (!created?.id) throw new Error(response?.error || 'تعذر إنشاء الصندوق الجديد.');
        createdId = created.id;
        createdName = created.name || cleanName;
      }

      const cashAccount = await db.accounts.where('code').equals('101').first().catch(() => undefined);
      await db.cashboxes.put({
        id: createdId,
        name: createdName,
        ...(cashAccount?.id ? { accountId: cashAccount.id } : {}),
        branchId: targetBranchId,
        isActive: true,
        openingBalance: 0,
        tenantId: activeSession.tenantId
      });

      setFormData((prev) => ({ ...prev, cashboxId: createdId }));
      setIsAddingCashbox(false);
      setNewCashboxName('');
      useUIStore.getState().addToast(`تم إنشاء الصندوق "${createdName}" واختياره بنجاح.`, 'success');
    } catch (err: any) {
      useUIStore.getState().addToast(err?.message || 'فشل إنشاء الصندوق الجديد.', 'error');
    } finally {
      setIsCreatingCashbox(false);
    }
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const authorizedSession = getAuthorizedTenantSession(editingUser || undefined);
    if (!authorizedSession) return;

    try {
      if (!formData.role.trim()) {
        throw new Error('يرجى اختيار المسمى الوظيفي للمستخدم.');
      }
      const authState = useAuthStore.getState();
      const hasServerAuth = Boolean(authState.isAuthenticated && authState.token);
      const sessionBranchId = authState.branchId || authState.user?.branchId || authState.user?.branch_id;
      const chosenBranch = branches.find((b) => b.id === formData.branchId);
      const resolvedBranchId = formData.branchId || editingUser?.branchId || sessionBranchId || '';
      const resolvedBranchName = chosenBranch?.name || formData.branch || 'الفرع الرئيسي';

      if (editingUser) {
        const trimmedUsername = formData.username.trim();
        if (!trimmedUsername) throw new Error('اسم المستخدم مطلوب.');
        const usernameChanged = trimmedUsername !== String(editingUser.username || '').trim();
        const canUpdateOnServer = hasServerAuth && Boolean(resolvedBranchId);
        if (usernameChanged) {
          let localDuplicate: any = null;
          try {
            localDuplicate = await db.users
              .where('tenantId')
              .equals(authorizedSession.tenantId)
              .filter((user: any) =>
                user.id !== editingUser.id &&
                String(user.username || '').trim().toLowerCase() === trimmedUsername.toLowerCase()
              )
              .first();
          } catch (lookupError) {
            if (!canUpdateOnServer) throw lookupError;
            console.warn('[UsersTab] Local username duplicate check unavailable; server remains authoritative:', lookupError);
          }
          if (localDuplicate) {
            if (canUpdateOnServer) {
              useUIStore.getState().addToast(
                'يوجد اسم مستخدم مطابق في النسخة المحلية؛ سيحسم الخادم صلاحية التغيير.',
                'warning'
              );
            } else {
              throw new Error('اسم المستخدم مستخدم بالفعل في النسخة المحلية.');
            }
          }
        }
        const trimmedPassword = formData.password.trim();
        if (trimmedPassword && trimmedPassword.length < 6) {
          throw new Error('كلمة المرور الجديدة يجب ألا تقل عن 6 أحرف.');
        }
        // Web Crypto must finish before Dexie opens its transaction.
        const updatedPasswordHash = trimmedPassword
          ? await hashLocalPassword(formData.password)
          : undefined;
        const requestedCashboxId = shouldShowCashboxField(formData.role)
          ? (formData.cashboxId || defaultCashboxId)
          : editingUser.cashboxId;

        const updateServer = async () => {
          if (canUpdateOnServer) {
            const roleId = mapLocalRoleToSystemRoleId(formData.role, editingUser.serverRole);
            await updateServerManagedUser(unifiedTransport, editingUser.id, {
              username: trimmedUsername,
              isActive: formData.status === 'active',
              roleIds: [roleId],
              branchId: resolvedBranchId,
              cashboxId: formData.cashboxId || defaultCashboxId
            });
            if (trimmedPassword) {
              await unifiedTransport.put<any>(`/api/organization/users/${editingUser.id}/password`, {
                newPassword: formData.password
              });
            }
          }
        };

        const updateLocal = () => persistEditedUserLocally(
          db,
          editingUser.id,
          () => getAuthorizedTenantSession(),
          {
            name: formData.name,
            username: trimmedUsername,
            role: formData.role,
            branchId: resolvedBranchId || editingUser.branchId,
            branch: resolvedBranchName,
            status: formData.status,
            cashboxId: requestedCashboxId,
            ...(updatedPasswordHash ? { passwordHash: updatedPasswordHash, password: undefined } : {})
          },
          requestedCashboxId
        );

        if (hasServerAuth && resolvedBranchId) {
          const localSaved = await saveServerThenLocal(
            updateServer,
            updateLocal,
            (_error, message) => {
              window.dispatchEvent(new CustomEvent('SYNC_WAKEUP'));
              useUIStore.getState().addToast(message, 'warning');
            }
          );
          if (!localSaved) {
            setFormData((current) => ({ ...current, password: '' }));
            setIsModalOpen(false);
            return;
          }
        } else {
          await updateServer();
          await updateLocal();
        }
        useUIStore.getState().addToast(
          trimmedPassword
            ? 'تم تحديث بيانات المستخدم وكلمة المرور بنجاح.'
            : 'تم تحديث بيانات المستخدم بنجاح.',
          'success'
        );
      } else {
        if (!formData.password || formData.password.length < 6) throw new Error('يجب إدخال كلمة مرور من 6 أحرف على الأقل.');
        const activeSession = getAuthorizedTenantSession();
        if (!activeSession) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
        if (hasServerAuth && (!authState.tenantId || authState.tenantId !== activeSession.tenantId || !resolvedBranchId)) {
          throw new Error('جلسة الخادم غير مكتملة أو لم يتم اختيار فرع صالح؛ تعذر إنشاء الحساب بأمان.');
        }
        const requestedCashboxId = shouldShowCashboxField(formData.role) ? (formData.cashboxId || defaultCashboxId) : undefined;
        const passwordHash = await hashLocalPassword(formData.password);
        const profileData = {
          name: formData.name,
          username: formData.username.trim(),
          role: formData.role,
          branchId: resolvedBranchId || undefined,
          branch: resolvedBranchName,
          status: formData.status,
          passwordHash
        };

        if (hasServerAuth) {
          const serverRole = mapLocalRoleToServerRole(formData.role);
          const response = await unifiedTransport.post<any>('/api/organization/users', {
            username: formData.username.trim(),
            password: formData.password,
            role: serverRole,
            branchId: resolvedBranchId,
            cashboxId: requestedCashboxId || defaultCashboxId,
            isActive: formData.status === 'active'
          }, { timeoutMs: 30000, retries: 0 });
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
                  branchId: resolvedBranchId,
                  branch: resolvedBranchName,
                  cashboxId: requestedCashboxId,
                  isServerUser: true,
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
      const rawMessage = String(err?.message || '');
      const isTimeoutOrPrismaError = err?.code === 'NETWORK_TIMEOUT' || /timed out|Invalid prisma/i.test(rawMessage);
      const status = Number(err?.response?.status ?? err?.status ?? err?.statusCode);
      const serverMessage = err?.response?.data?.message || err?.response?.data?.error;
      const message = status === 409
        ? String(serverMessage || rawMessage || 'اسم المستخدم مستخدم بالفعل أو لا يمكن تغيير حساب مشترك بين مؤسسات متعددة.')
        : isTimeoutOrPrismaError
          ? 'استغرق الخادم وقتاً أطول من المتوقع. يرجى تحديث القائمة والتحقق قبل إعادة المحاولة.'
          : (rawMessage || 'تعذر حفظ المستخدم حالياً.');
      useUIStore.getState().addToast(
        status === 409 ? message : `فشل حفظ المستخدم: ${message}`,
        'error'
      );
    }
  };

  const handleDeleteUser = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const targetUser = allUsers.find((user: any) => user.id === id);
    if (!targetUser || !getAuthorizedTenantSession(targetUser)) return;
    if (window.confirm('هل أنت متأكد من تعطيل/حذف هذا المستخدم؟')) {
      try {
        const authState = useAuthStore.getState();
        const hasServerAuth = Boolean(authState.isAuthenticated && authState.token);

        if (hasServerAuth && targetUser.isServerUser !== false) {
          await unifiedTransport.post<any>(`/api/organization/users/${encodeURIComponent(id)}/deactivate`, {});
        }

        await db.transaction('rw', db.users, async () => {
          const activeSession = getAuthorizedTenantSession();
          if (!activeSession) throw new Error('انتهت جلسة الإدارة أو تغير سياق المؤسسة.');
          const persistedUser = await db.users.get(id);
          if (!persistedUser || persistedUser.tenantId !== activeSession.tenantId) {
            throw new Error('رفض الحذف: المستخدم لا يتبع المؤسسة النشطة.');
          }
          if (hasServerAuth && persistedUser.isServerUser !== false) {
            await db.users.update(id, { status: 'inactive' });
          } else {
            await db.users.delete(id);
          }
        });
        useUIStore.getState().addToast(
          hasServerAuth ? 'تم تعطيل حساب المستخدم وإزالته من القائمة النشطة بنجاح.' : 'تم حذف المستخدم',
          'success'
        );
      } catch (err: any) {
        const rawErr = String(err?.message || '');
        const friendlyMsg = rawErr.includes('LAST_ACTIVE_ADMIN_PROTECTED')
          ? 'لا يمكن تعطيل آخر مدير نظام نشط في المؤسسة.'
          : rawErr || 'تعذر تنفيذ العملية على الخادم.';
        useUIStore.getState().addToast(`فشل تعطيل/حذف المستخدم: ${friendlyMsg}`, 'error');
      }
    }
  };

  const handleReactivateUser = async (user: any) => {
    if (!user?.id || !getAuthorizedTenantSession(user)) return;
    if (String(user.id) === String(currentUserId || '')) {
      useUIStore.getState().addToast('لا يمكن إعادة تفعيل عضوية الحساب ذاتياً.', 'error');
      return;
    }
    try {
      const response = await unifiedTransport.put<any>(
        '/api/organization/users/' + encodeURIComponent(user.id) + '/status',
        { isActive: true },
        { timeoutMs: 30000, retries: 0 }
      );
      if (response?.success === false) throw new Error(response?.error || 'تعذر إعادة تفعيل العضوية.');
      try {
        await db.users.update(user.id, { status: 'active' });
      } catch (localError) {
        useUIStore.getState().addToast(USERS_TAB_LOCAL_SYNC_WARNING, 'warning');
        return;
      }
      useUIStore.getState().addToast('تمت إعادة تفعيل عضوية المستخدم في المؤسسة الحالية.', 'success');
    } catch (error: any) {
      useUIStore.getState().addToast('فشلت إعادة التفعيل: ' + (error?.message || 'خطأ غير معروف'), 'error');
    }
  };

  const authSnapshot = useAuthStore.getState();
  const isServerAuthoritativePermissions = Boolean(
    authSnapshot.isAuthenticated && authSnapshot.token && selectedUser?.isServerUser !== false
  );
  const canSavePermissionsNow = canSaveUserPermissions({
    hasServerAuth: Boolean(authSnapshot.isAuthenticated && authSnapshot.token),
    isServerUser: selectedUser?.isServerUser !== false,
    loading: permissionsLoading,
    error: permissionsLoadError,
    loadedFromServer: permissionsLoadedFromServer
  });

  const handleSavePermissions = async () => {
    if (!selectedUser) return;
    if (!getAuthorizedTenantSession(selectedUser)) return;

    const authState = useAuthStore.getState();
    const hasServerAuth = Boolean(authState.isAuthenticated && authState.token);
    const isServerUser = selectedUser.isServerUser !== false;
    if (!canSaveUserPermissions({
      hasServerAuth,
      isServerUser,
      loading: permissionsLoading,
      error: permissionsLoadError,
      loadedFromServer: permissionsLoadedFromServer
    })) {
      useUIStore.getState().addToast(
        permissionsLoadError || 'لا يمكن حفظ الصلاحيات قبل اكتمال تحميلها بنجاح من الخادم.',
        'error'
      );
      return;
    }

    const addSaveFailureToast = (error: unknown) => {
      const failure = error as any;
      const message = failure?.response?.data?.message || failure?.response?.data?.error || failure?.message || String(error);
      const status = failure?.status || failure?.statusCode || failure?.response?.status;
      if (status === 403 || /\b403\b|forbidden|مقيد|مقيدة|غير مصرح/i.test(String(message))) {
        setPermissionRestrictionError(String(message) || 'هذه الصلاحية مقيدة لدور المستخدم الحالي');
      }
      useUIStore.getState().addToast(`فشل حفظ الصلاحيات: ${message}`, 'error');
    };

    try {
      // Server authorization derives branch scope from trusted membership data.
      if (hasServerAuth && isServerUser) {
        const changes = buildPermissionOverrideChanges(tenantPermissions, draftOverrides, initialOverridesRef.current);
        if (changes.length === 0) {
          useUIStore.getState().addToast('لا توجد تغييرات جديدة لحفظها.', 'info');
          return;
        }
        await savePermissionsWithFeedback(
          () => unifiedTransport.post<any>(
            '/api/rbac/users/' + encodeURIComponent(selectedUser.id) + '/overrides/batch',
            { changes }
          ),
          () => {
            useUIStore.getState().addToast('تم حفظ استثناءات الصلاحيات المحددة بنجاح.', 'success');
            setActiveView('users');
          },
          addSaveFailureToast
        );
        return;
      }

      await savePermissionsWithFeedback(
        () => db.transaction('rw', db.users, db.userPermissions, async () => {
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
        }),
        () => {
          useUIStore.getState().addToast('تم حفظ الصلاحيات محلياً بنجاح.', 'success');
          setActiveView('users');
        },
        addSaveFailureToast
      );
    } catch (err: unknown) {
      addSaveFailureToast(err);
    }
  };

  if (activeView === 'cash-report') {
    return (
      <SafeMovementReportUI
        user={selectedUser}
        movements={reportMovements}
        balance={reportBalance}
        branch={selectedUserBranch}
        cashboxName={selectedUserCashboxName}
        onActionsChange={onCashReportActionsChange}
      />
    );
  }

  return (
    <div className={`relative min-h-[420px] space-y-2.5 dir-rtl ${activeView === 'permissions' ? 'pb-0' : 'pb-24'} text-right font-cairo`}>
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
          <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700">
            <input type="checkbox" checked={showInactiveUsers}
              onChange={(event) => setShowInactiveUsers(event.target.checked)}
              className="h-4 w-4 accent-emerald-700" />
            إظهار المستخدمين غير النشطين
          </label>
          {shouldShowFirstUserAddButton(allUsers.length) ? (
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
          ) : users.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-600">
              لا توجد حسابات نشطة ظاهرة حالياً. فعّل خيار إظهار المستخدمين غير النشطين لمراجعة العضويات وإعادة تفعيلها.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {users.map((u: any, index: number) => (
                <article key={u.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm transition hover:border-[#1E4D4D]/30 hover:shadow-md">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#1E4D4D]/10 text-lg font-extrabold text-[#1E4D4D]">{u.name?.charAt(0) || '؟'}</div>
                      <div className="min-w-0">
                        <h4 className="truncate text-sm font-extrabold text-slate-800">{u.name || 'بدون اسم'}</h4>
                        <p className="mt-1 truncate text-xs text-slate-500" dir="ltr">@{u.username || '—'}</p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-slate-100 px-2 text-[11px] font-extrabold text-slate-600">{index}</span>
                      <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold ${u.status === 'active' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${u.status === 'active' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                      {u.status === 'active' ? 'نشط' : 'غير نشط'}
                    </span>
                    </div>
                  </div>
                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <div className="flex min-w-0 items-center gap-2 rounded-xl bg-slate-50 p-2.5">
                      <Building2 className="h-4 w-4 shrink-0 text-slate-400" />
                      <div className="min-w-0"><p className="text-[10px] text-slate-400">الفرع / المخزن</p><p className="truncate text-xs font-bold text-slate-700">{branches.find((b) => b.id === u.branchId)?.name || u.branch || 'غير محدد'}</p></div>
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
                      {u.status === 'inactive' && (
                        <button type="button" title="إعادة تفعيل العضوية" aria-label="إعادة تفعيل العضوية"
                          onClick={() => handleReactivateUser(u)}
                          className="rounded-lg p-2 text-emerald-700 transition hover:bg-emerald-50">
                          <Users className="h-4 w-4" />
                        </button>
                      )}
                      <button type="button" title="تقرير حركة الصندوق" aria-label="تقرير حركة الصندوق" onClick={() => { setSelectedUser(u); setActiveView('cash-report'); }} className="rounded-lg p-2 text-slate-500 transition hover:bg-amber-50 hover:text-amber-700"><Wallet className="h-4 w-4" /></button>
                      <button type="button" title="حذف المستخدم" aria-label="حذف المستخدم" onClick={(e) => handleDeleteUser(u.id, e)} className="rounded-lg p-2 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"><Trash2 className="h-4 w-4" /></button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
          {shouldShowFloatingAddButton(allUsers.length) && (
            <button type="button" onClick={handleOpenAddModal} aria-label="إضافة مستخدم" title="إضافة مستخدم" className="fixed bottom-6 left-6 z-30 flex h-14 w-14 items-center justify-center rounded-full bg-[#1E4D4D] text-white shadow-xl shadow-[#1E4D4D]/30 transition hover:scale-105 hover:bg-[#163d3d] focus:outline-none focus:ring-4 focus:ring-emerald-200">
              <Plus className="h-7 w-7" />
            </button>
          )}
        </>
      ) : (
        <section className="relative space-y-2 pb-[calc(65px+env(safe-area-inset-bottom,0px))]">
          {permissionsLoading && (
            <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center">
              <div role="status" className="rounded-full border border-slate-200 bg-white/95 px-4 py-2 text-xs font-semibold text-slate-700 shadow-md">
                جاري تحميل الصلاحيات الفعلية من الخادم...
              </div>
            </div>
          )}
          {permissionRestrictionError && (
            <div role="alert" className="flex items-start gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-700">
                <ShieldAlert className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <h4 className="font-extrabold">لا توجد صلاحية</h4>
                <p className="mt-1 text-xs leading-5">{permissionRestrictionError || 'هذه الصلاحية مقيدة لدور المستخدم الحالي'}</p>
              </div>
            </div>
          )}
          {permissionsLoadError && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900">
              <span>{permissionsLoadError}</span>
              <button
                type="button"
                onClick={() => setPermissionsReloadNonce((n) => n + 1)}
                className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-rose-700"
              >
                إعادة المحاولة
              </button>
            </div>
          )}
          {isServerAuthoritativePermissions ? (
            <div className="space-y-4">
              {Array.from(new Set(tenantPermissions.map(permission => permission.module))).map(moduleName => {
                const modulePermissions = tenantPermissions.filter(permission => permission.module === moduleName);
                const primaryByOperation = (['view', 'create', 'update', 'delete'] as const)
                  .map(operation => ({ operation, permission: modulePermissions.find(permission => getPermissionOperation(permission.action) === operation) }))
                  .filter(item => Boolean(item.permission));
                const primaryKeys = new Set(primaryByOperation.map(item => item.permission!.key));
                const additionalPermissions = modulePermissions.filter(permission => !primaryKeys.has(permission.key));
                const ModuleIcon = PERMISSION_MODULE_ICONS[moduleName] || ShieldCheck;
                return (
                  <section key={moduleName} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                    <header className="mb-4 flex items-center gap-3 border-b border-slate-100 pb-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">
                        <ModuleIcon className="h-5 w-5" />
                      </span>
                      <h4 className="text-sm font-extrabold text-slate-800">
                        {PERMISSION_MODULE_LABELS[moduleName] || moduleName}
                        <span className="mr-2 text-xs font-semibold text-slate-400" dir="ltr">
                          {PERMISSION_MODULE_ENGLISH[moduleName] || moduleName}
                        </span>
                      </h4>
                    </header>
                    {primaryByOperation.length > 0 && (
                      <div className="grid grid-cols-4 gap-1.5">
                        {primaryByOperation.map(({ operation, permission }) => {
                        const currentPermission = permission!;
                        const row = permissionBreakdown.find(item => item.key === currentPermission.key)!;
                        const checked = isPermissionEffectivelyChecked(row, draftOverrides[currentPermission.key]);
                        return (
                          <label key={currentPermission.key} className="flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-slate-200 bg-slate-50 px-1.5 py-2.5 text-[11px] font-bold text-slate-700 transition hover:border-emerald-300 hover:bg-emerald-50 sm:gap-2 sm:px-2 sm:text-xs">
                            <input type="checkbox" aria-label={PERMISSION_OPERATION_LABELS[operation]} checked={checked}
                              disabled={permissionsLoading || Boolean(permissionsLoadError) || !permissionsLoadedFromServer}
                              onChange={event => handleOverrideToggle(currentPermission, row, event.target.checked)}
                              className="h-4 w-4 shrink-0 cursor-pointer accent-emerald-600" />
                            <span>{PERMISSION_OPERATION_LABELS[operation]}</span>
                          </label>
                        );
                        })}
                      </div>
                    )}
                    {additionalPermissions.length > 0 && (
                      <div className="mt-3 grid grid-cols-1 gap-2 border-t border-slate-100 pt-3 sm:grid-cols-2">
                        {additionalPermissions.map(permission => {
                          const row = permissionBreakdown.find(item => item.key === permission.key)!;
                          const checked = isPermissionEffectivelyChecked(row, draftOverrides[permission.key]);
                          return (
                            <label key={permission.key} className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-xs font-semibold text-slate-700 transition hover:bg-emerald-50">
                              <input type="checkbox" aria-label={permission.description} checked={checked}
                                disabled={permissionsLoading || Boolean(permissionsLoadError) || !permissionsLoadedFromServer}
                                onChange={event => handleOverrideToggle(permission, row, event.target.checked)}
                                className="h-4 w-4 shrink-0 cursor-pointer accent-emerald-600" />
                              <span>{permission.description}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {MODULES.map((moduleName) => {
                const perms = modulesPermissions[moduleName] || { read: false, add: false, edit: false, delete: false };
                return (
                  <div key={moduleName} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                    <h4 className={PERMISSION_MATRIX_TITLE_CLASS}>{moduleName}</h4>
                    <div className={PERMISSION_MATRIX_GRID_CLASS}>
                      {(['read', 'add', 'edit', 'delete'] as const).map((action) => (
                        <label key={action} className={PERMISSION_MATRIX_OPTION_CLASS}>
                          <span>{{ read: 'قراءة', add: 'إضافة', edit: 'تعديل', delete: 'حذف' }[action]}</span>
                          <input type="checkbox" disabled={permissionsLoading || Boolean(permissionsLoadError)}
                            checked={!!perms[action]} onChange={() => toggleAction(moduleName, action)}
                            className={PERMISSION_MATRIX_CHECKBOX_CLASS} />
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <div
            className="pointer-events-none fixed inset-x-0 z-50 mx-auto flex w-full justify-end px-4"
            dir="rtl"
            style={{
              position: 'fixed',
              bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))',
              left: '0px',
              right: '0px',
              maxWidth: 'min(calc(100vw - 32px), 480px)',
            }}
          >
            <button
              type="button"
              onClick={handleSavePermissions}
              disabled={!canSavePermissionsNow}
              aria-label="حفظ الصلاحيات"
              className="pointer-events-auto rounded-2xl border border-emerald-300/30 bg-[#1E4D4D] px-5 py-3 text-sm font-extrabold text-white shadow-xl shadow-emerald-950/25 transition hover:bg-[#163d3d] focus:outline-none focus:ring-4 focus:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-50"
            >
              حفظ الصلاحيات
            </button>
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
                  <div><label className="mb-1 block text-xs font-bold text-slate-700">اسم المستخدم</label><input type="text" required disabled={isEditingSelf} title={isEditingSelf ? "لا يمكن تغيير اسم المستخدم للحساب الشخصي." : undefined} dir="ltr" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="username" value={formData.username} onChange={(e) => setFormData({ ...formData, username: e.target.value })} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-left text-sm outline-none transition focus:border-[#1E4D4D] focus:bg-white focus:ring-4 focus:ring-[#1E4D4D]/10 disabled:opacity-50" />{isEditingSelf && <p className="mt-1 text-[11px] text-amber-700">لا يمكن تغيير اسم المستخدم للحساب الشخصي.</p>}</div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-slate-700">
                      {editingUser ? 'كلمة المرور الجديدة (اختياري)' : 'كلمة المرور'}
                    </label>
                    <div className="relative">
                      <input
                        type={getPasswordInputType(isPasswordVisible)}
                        autoComplete="new-password"
                        minLength={6}
                        required={!editingUser}
                        placeholder={editingUser ? 'اتركه فارغاً للإبقاء على كلمة المرور الحالية' : 'أدخل كلمة المرور'}
                        value={formData.password}
                        onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 pl-12 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white"
                      />
                      <button type="button" onClick={() => setIsPasswordVisible((visible) => !visible)} aria-label={isPasswordVisible ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'} className="absolute left-2 top-1/2 -translate-y-1/2 rounded-lg p-2 text-slate-500 hover:bg-slate-100">{isPasswordVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</button>
                    </div>
                    <p className="mt-1 text-[11px] text-slate-500">6 أحرف على الأقل</p>
                  </div>

                  {/* Branch Selector + Quick Add Branch (Muhaseb Soft style: single branch per employee) */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="user-branch-select" className="block text-xs font-bold text-slate-700">الفرع</label>
                      <button
                        type="button"
                        onClick={() => setIsAddingBranch((open) => !open)}
                        className="text-[11px] font-extrabold text-[#1E4D4D] hover:underline"
                      >
                        {isAddingBranch ? 'إغلاق إضافة فرع' : '++ إضافة فرع جديد'}
                      </button>
                    </div>
                    <select
                      id="user-branch-select"
                      value={isAddingBranch ? ADD_NEW_BRANCH_OPTION : formData.branchId}
                      onChange={(e) => handleBranchSelectChange(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white"
                    >
                      {branches.length === 0 ? (
                        <option value={formData.branchId || ''}>{formData.branch || 'الفرع الرئيسي'}</option>
                      ) : (
                        branches.map((branch) => (
                          <option key={branch.id} value={branch.id}>
                            {branch.name} ({branch.code})
                          </option>
                        ))
                      )}
                      <option value={ADD_NEW_BRANCH_OPTION}>++ إضافة فرع جديد</option>
                    </select>

                    {isAddingBranch && (
                      <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 space-y-2">
                        <p className="text-xs font-extrabold text-[#1E4D4D]">إنشاء فرع جديد وربطه بالمستخدم</p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="text"
                            placeholder="اسم الفرع الجديد (مثلاً: فرع الزبيري)"
                            value={newBranchName}
                            onChange={(e) => setNewBranchName(e.target.value)}
                            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold outline-none focus:border-[#1E4D4D]"
                          />
                          <input
                            type="text"
                            dir="ltr"
                            placeholder="الرمز (تلقائي إن تُرك فارغاً)"
                            value={newBranchCode}
                            onChange={(e) => setNewBranchCode(e.target.value)}
                            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-xs font-bold outline-none focus:border-[#1E4D4D]"
                          />
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => { setIsAddingBranch(false); setNewBranchName(''); setNewBranchCode(''); }}
                            className="rounded-lg bg-white px-3 py-1.5 text-xs font-bold text-slate-600 border border-slate-200 hover:bg-slate-50"
                          >
                            إلغاء
                          </button>
                          <button
                            type="button"
                            disabled={isCreatingBranch}
                            onClick={handleCreateQuickBranch}
                            className="rounded-lg bg-[#1E4D4D] px-3.5 py-1.5 text-xs font-extrabold text-white hover:bg-[#163d3d] disabled:opacity-50"
                          >
                            {isCreatingBranch ? 'جارٍ الإنشاء...' : 'حفظ الفرع'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <div><label htmlFor="user-role-select" className="mb-1 block text-xs font-bold text-slate-700">المسمى الوظيفي</label><select id="user-role-select" required value={formData.role} onChange={(e) => setFormData({ ...formData, role: e.target.value, cashboxId: shouldShowCashboxField(e.target.value) ? (formData.cashboxId || defaultCashboxId) : '' })} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white"><option value="" disabled>اختر المسمى الوظيفي...</option><option value="صيدلي مسؤول">صيدلي مسؤول</option><option value="كاشير مبيعات">كاشير مبيعات</option><option value="محاسب">محاسب</option><option value="مسؤول مخزون">مسؤول مخزون</option><option value="مراجع">مراجع</option><option value="مدير نظام">مدير نظام</option></select></div>
                  {shouldShowCashboxField(formData.role) && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor="user-cashbox-select" className="block text-xs font-bold text-slate-700">الصندوق المالي</label>
                        <button
                          type="button"
                          onClick={() => setIsAddingCashbox((open) => !open)}
                          className="text-[11px] font-extrabold text-[#1E4D4D] hover:underline"
                        >
                          {isAddingCashbox ? 'إغلاق إضافة صندوق' : '++ إضافة صندوق جديد'}
                        </button>
                      </div>
                      <select
                        id="user-cashbox-select"
                        value={isAddingCashbox ? ADD_NEW_CASHBOX_OPTION : (formData.cashboxId || defaultCashboxId)}
                        onChange={(e) => handleCashboxSelectChange(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-[#1E4D4D] focus:bg-white"
                      >
                        {cashboxes.length === 0 ? (
                          <option value="cashbox-main">الصندوق الرئيسي</option>
                        ) : (
                          cashboxes.filter((cashbox: any) => cashbox.isActive !== false).map((cashbox: any) => (
                            <option key={cashbox.id} value={cashbox.id}>{cashbox.name}</option>
                          ))
                        )}
                        <option value={ADD_NEW_CASHBOX_OPTION}>++ إضافة صندوق جديد</option>
                      </select>

                      {isAddingCashbox && (
                        <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 space-y-2">
                          <p className="text-xs font-extrabold text-[#1E4D4D]">إنشاء صندوق مالي جديد وربطه بالمستخدم</p>
                          <input
                            type="text"
                            placeholder="اسم الصندوق الجديد (مثلاً: صندوق الكاشير المسائي)"
                            value={newCashboxName}
                            onChange={(e) => setNewCashboxName(e.target.value)}
                            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold outline-none focus:border-[#1E4D4D]"
                          />
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => { setIsAddingCashbox(false); setNewCashboxName(''); }}
                              className="rounded-lg bg-white px-3 py-1.5 text-xs font-bold text-slate-600 border border-slate-200 hover:bg-slate-50"
                            >
                              إلغاء
                            </button>
                            <button
                              type="button"
                              disabled={isCreatingCashbox}
                              onClick={handleCreateQuickCashbox}
                              className="rounded-lg bg-[#1E4D4D] px-3.5 py-1.5 text-xs font-extrabold text-white hover:bg-[#163d3d] disabled:opacity-50"
                            >
                              {isCreatingCashbox ? 'جارٍ الإنشاء...' : 'حفظ الصندوق'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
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
