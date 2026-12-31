import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }));

import { useLiveQuery } from 'dexie-react-hooks';
import {
  ADD_NEW_BRANCH_OPTION,
  ADD_NEW_CASHBOX_OPTION,
  formatMovementLocalDate,
  resolveSelectedUserBranch,
  resolveSelectedUserCashboxName,
  canSaveUserPermissions,
  resolveServerEffectivePermissionsPayload,
  DEFAULT_NEW_USER_ROLE,
  filterVisibleUsers,
  generateBranchCode,
  getPasswordInputType,
  mapLocalRoleToServerRole,
  mapLocalRoleToSystemRoleId,
  mapModulesPermissionsToServerOverrides,
  mapServerEffectivePermissionsToModules,
  mapServerRoleToLocalRole,
  mergeServerUserWithLocal,
  shouldShowCashboxField,
  shouldShowFirstUserAddButton,
  shouldShowFloatingAddButton,
  savePermissionsWithFeedback,
  isPermissionEffectivelyChecked,
  resolvePermissionOverrideForChecked,
  buildPermissionOverrideChanges,
  UsersTab,
  PERMISSION_MATRIX_TITLE_CLASS,
  PERMISSION_MATRIX_GRID_CLASS,
  PERMISSION_MATRIX_OPTION_CLASS,
  PERMISSION_MATRIX_CHECKBOX_CLASS
} from './UsersTab';
import { resolveSettingsHeaderContent, shouldShowCashReportActions } from '../navigation/SettingsHeader';

const mockedUseLiveQuery = useLiveQuery as unknown as ReturnType<typeof vi.fn>;

function renderUsers(users: any[]) {
  mockedUseLiveQuery.mockReturnValueOnce(users).mockReturnValueOnce([]).mockReturnValueOnce([]);
  return renderToStaticMarkup(<UsersTab />);
}

describe('UsersTab mobile UX', () => {
  beforeEach(() => mockedUseLiveQuery.mockReset());

  it('renders the centered first-user action and hides the floating action for an empty list', () => {
    const markup = renderUsers([]);
    expect(markup).toContain('إضافة أول مستخدم');
    expect(markup).not.toContain('aria-label="إضافة مستخدم"');
    expect(shouldShowFirstUserAddButton(0)).toBe(true);
    expect(shouldShowFloatingAddButton(0)).toBe(false);
  });

  it('renders the floating action and hides the centered action when users exist', () => {
    const markup = renderUsers([{ id: 'user-1', name: 'موظف تجريبي', username: 'staff', status: 'active', branch: 'الفرع الرئيسي', role: 'كاشير مبيعات' }]);
    expect(markup).toContain('aria-label="إضافة مستخدم"');
    expect(markup).not.toContain('إضافة أول مستخدم');
    expect(shouldShowFirstUserAddButton(1)).toBe(false);
    expect(shouldShowFloatingAddButton(1)).toBe(true);
  });

  it('renders module permission cards with one-row operation checkboxes and no per-permission dropdown', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const start = componentSource.indexOf('{isServerAuthoritativePermissions ? (');
    const end = componentSource.indexOf('          ) : (\n            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">', start);
    const cards = componentSource.slice(start, end);
    expect(cards).toContain('rounded-2xl border border-slate-200 bg-white');
    expect(cards).toContain('grid grid-cols-4 gap-1.5');
    expect(cards).toContain('PERMISSION_OPERATION_LABELS');
    for (const label of ['قراءة', 'إضافة', 'تعديل', 'حذف']) expect(componentSource).toContain(label);
    expect(cards).toContain('permission.description');
    expect(cards).not.toContain('<select');
    expect(cards).not.toContain('permission.key}</code>');
    expect(cards).not.toContain('وراثة من الدور');
    expect(cards).not.toContain('المصدر:');
    expect(componentSource).toContain('pb-[calc(65px+env(safe-area-inset-bottom,0px))]');
    expect(PERMISSION_MATRIX_TITLE_CLASS).toContain('text-center');
    expect(PERMISSION_MATRIX_GRID_CLASS).toContain('grid-cols-4');
    expect(PERMISSION_MATRIX_OPTION_CLASS).toContain('justify-center');
    expect(PERMISSION_MATRIX_CHECKBOX_CLASS).toContain('h-3.5 w-3.5');
  });

  it('maps checked state and checkbox changes to ALLOW, DENY, and INHERIT correctly', () => {
    const inherited = { override: null, grantedByRoles: ['CASHIER'] } as any;
    const notInherited = { override: null, grantedByRoles: [] } as any;
    expect(isPermissionEffectivelyChecked(inherited, 'INHERIT')).toBe(true);
    expect(isPermissionEffectivelyChecked(inherited, 'DENY')).toBe(false);
    expect(isPermissionEffectivelyChecked(inherited, 'ALLOW')).toBe(true);
    expect(isPermissionEffectivelyChecked(notInherited, 'INHERIT')).toBe(false);
    expect(resolvePermissionOverrideForChecked(inherited, true)).toBe('INHERIT');
    expect(resolvePermissionOverrideForChecked(inherited, false)).toBe('DENY');
    expect(resolvePermissionOverrideForChecked(notInherited, true)).toBe('ALLOW');
    expect(resolvePermissionOverrideForChecked(notInherited, false)).toBe('INHERIT');
  });

  it('sends only changed permission keys to the existing batch endpoint', () => {
    const permissions = [
      { key: 'sales.invoice.view', module: 'sales', action: 'view', description: 'عرض المبيعات' },
      { key: 'sales.invoice.create', module: 'sales', action: 'create', description: 'إضافة فاتورة' },
      { key: 'sales.refund', module: 'sales', action: 'refund', description: 'مرتجع مبيعات' }
    ];
    expect(buildPermissionOverrideChanges(permissions, {
      'sales.invoice.view': 'ALLOW', 'sales.invoice.create': 'DENY', 'sales.refund': 'ALLOW'
    }, {
      'sales.invoice.view': 'ALLOW', 'sales.invoice.create': 'INHERIT', 'sales.refund': 'INHERIT'
    })).toEqual([
      { permissionKey: 'sales.invoice.create', effect: 'DENY' },
      { permissionKey: 'sales.refund', effect: 'ALLOW' }
    ]);
    const source = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(source).toContain("'/api/rbac/permissions'");
    expect(source).toContain("'/api/rbac/users/' + encodeURIComponent(selectedUser.id) + '/permission-breakdown'");
    expect(source).toContain("'/api/rbac/users/' + encodeURIComponent(selectedUser.id) + '/overrides/batch'");
  });

  it('shows the no-permission alert after a permission restriction response', () => {
    const source = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(source).toContain('لا توجد صلاحية');
    expect(source).toContain('هذه الصلاحية مقيدة لدور المستخدم الحالي');
    expect(source).toContain('status === 403');
    expect(source).toContain('ShieldAlert');
  });

  it('switches password input between masked and visible modes', () => {
    expect(getPasswordInputType(false)).toBe('password');
    expect(getPasswordInputType(true)).toBe('text');
  });

  it('shows the cashbox selector only for cashbox-related roles', () => {
    expect(shouldShowCashboxField('كاشير مبيعات')).toBe(true);
    expect(shouldShowCashboxField('صيدلي مسؤول')).toBe(true);
    expect(shouldShowCashboxField('مدير نظام')).toBe(true);
    expect(shouldShowCashboxField('محاسب')).toBe(true);
  });

  it('includes branch selector and inline quick-add branch option in modal', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('id="user-branch-select"');
    expect(componentSource).toContain('++ إضافة فرع جديد');
    expect(componentSource).toContain('/api/organization/branches');
    expect(componentSource).toContain('/api/organization/users/${userId}/manage');
    expect(componentSource).toContain('/api/organization/users/${editingUser.id}/password');
    expect(ADD_NEW_BRANCH_OPTION).toBe('__ADD_NEW_BRANCH__');
  });

  it('generates unique branch codes automatically when omitted', () => {
    const first = generateBranchCode('فرع الزبيري', []);
    expect(first).toBe('BR-01');
    const second = generateBranchCode('فرع الزبيري', ['BR-01', 'BR-02']);
    expect(second).toBe('BR-03');
    const ascii = generateBranchCode('Sanaa Main', ['SANA-01']);
    expect(ascii).toBe('SANA-02');
  });

  it('merges server users including admin while preserving local cashboxId and custom name', () => {
    const branchMap = new Map([['br-1', 'الفرع الرئيسي'], ['br-2', 'فرع الزبيري']]);
    const mergedAdmin = mergeServerUserWithLocal(
      { id: 'u-admin', username: 'admin', role: 'TENANT_ADMIN', branchId: 'br-1', branchName: 'الفرع الرئيسي', isActive: true },
      { id: 'u-admin', name: 'المدير العام', cashboxId: 'cashbox-main', passwordHash: 'hash-1' },
      'tenant-1',
      branchMap
    );
    expect(mergedAdmin.username).toBe('admin');
    expect(mergedAdmin.name).toBe('المدير العام');
    expect(mergedAdmin.role).toBe('مدير نظام');
    expect(mergedAdmin.branch).toBe('الفرع الرئيسي');
    expect(mergedAdmin.cashboxId).toBe('cashbox-main');
    expect(mergedAdmin.status).toBe('active');
    expect(mergedAdmin.isServerUser).toBe(true);

    const mergedStaff = mergeServerUserWithLocal(
      { id: 'u-2', username: 'cashier1', role: 'CASHIER', branchId: 'br-2', isActive: false },
      undefined,
      'tenant-1',
      branchMap
    );
    expect(mergedStaff.branch).toBe('فرع الزبيري');
    expect(mergedStaff.role).toBe('كاشير مبيعات');
    expect(mergedStaff.status).toBe('inactive');
  });

  it('maps local module permissions to canonical server ALLOW/DENY overrides', () => {
    const overrides = mapModulesPermissionsToServerOverrides({
      'المبيعات': { read: true, add: true, edit: false, delete: false },
      'المشتريات': { read: true, add: false, edit: false, delete: false }
    });
    expect(overrides['sales.invoice.view']).toBe('ALLOW');
    expect(overrides['sales.invoice.create']).toBe('ALLOW');
    expect(overrides['sales.invoice.update']).toBe('DENY');
    expect(overrides['sales.invoice.delete']).toBe('DENY');
    expect(overrides['purchases.invoice.view']).toBe('ALLOW');
    expect(overrides['purchases.invoice.create']).toBe('DENY');
  });

  it("preserves the OWNER system role when saving user permissions", () => {
    expect(mapLocalRoleToSystemRoleId("مدير نظام", "OWNER")).toBe("sys-role-owner");
    expect(mapLocalRoleToSystemRoleId("مدير نظام", "TENANT_ADMIN")).toBe("sys-role-tenant-admin");
    expect(mapLocalRoleToSystemRoleId("مدير نظام", "ADMIN")).toBe("sys-role-admin");
  });

  it('starts new user job title empty and requires explicit manager selection', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(DEFAULT_NEW_USER_ROLE).toBe('');
    expect(componentSource).toContain('id="user-role-select"');
    expect(componentSource).toContain('اختر المسمى الوظيفي...');
    expect(mapServerRoleToLocalRole('ACCOUNTANT')).toBe('محاسب');
    expect(mapLocalRoleToServerRole('محاسب')).toBe('ACCOUNTANT');
    expect(mapServerRoleToLocalRole('INVENTORY_MANAGER')).toBe('مسؤول مخزون');
    expect(mapServerRoleToLocalRole('AUDITOR')).toBe('مراجع');
  });

  it('deactivates server users on delete and hides inactive accounts by default', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('/deactivate');
    expect(componentSource).toContain('LAST_ACTIVE_ADMIN_PROTECTED');
    const mixed = [
      { id: '1', status: 'active' },
      { id: '2', status: 'inactive' }
    ];
    expect(filterVisibleUsers(mixed, false)).toEqual([{ id: '1', status: 'active' }]);
    expect(filterVisibleUsers(mixed, true)).toHaveLength(2);
  });

  it('hydrates module permissions directly from server effective permissions', () => {
    const modules = mapServerEffectivePermissionsToModules([
      'sales.invoice.view',
      'sales.invoice.create',
      'accounting.voucher.view',
      'settings.backup.manage'
    ]);
    expect(modules['المبيعات']).toEqual({ read: true, add: true, edit: false, delete: false });
    expect(modules['قبض/صرف']).toEqual({ read: true, add: false, edit: false, delete: false });
    expect(modules['النسخ الاحتياطي']).toEqual({ read: true, add: true, edit: true, delete: true });
    expect(modules['المشتريات']).toEqual({ read: false, add: false, edit: false, delete: false });
  });

  it('supports quick-add cashbox, server cashbox sync, and 10-module permission round-trip', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(ADD_NEW_CASHBOX_OPTION).toBe('__ADD_NEW_CASHBOX__');
    expect(componentSource).toContain('/api/organization/cashboxes');
    expect(componentSource).toContain('++ إضافة صندوق جديد');
    expect(componentSource).not.toContain('(عرض تجريبي)');

    const merged = mergeServerUserWithLocal(
      { id: 'u1', username: 'admin', role: 'ADMIN', branchId: 'b1', cashboxId: 'cashbox-2', isActive: true },
      { id: 'u1', cashboxId: 'cashbox-main' },
      'tenant-1',
      new Map([['b1', 'الفرع الرئيسي']])
    );
    expect(merged.cashboxId).toBe('cashbox-2');

    const overrides = mapModulesPermissionsToServerOverrides({
      'العملاء والموردون': { read: true, add: true, edit: false, delete: false },
      'التقارير والتحليلات': { read: true, add: true, edit: true, delete: false },
      'الفروع والتحويلات': { read: true, add: false, edit: true, delete: false },
      'الأسعار والمرتجعات': { read: true, add: false, edit: true, delete: true }
    });
    expect(overrides['partners.customer.create']).toBe('ALLOW');
    expect(overrides['reports.financial.view']).toBe('ALLOW');
    expect(overrides['branches.update']).toBe('ALLOW');
    expect(overrides['sales.price.override']).toBe('ALLOW');
    expect(overrides['sales.refund']).toBe('ALLOW');

    const roundTrip = mapServerEffectivePermissionsToModules(
      Object.entries(overrides).filter(([, v]) => v === 'ALLOW').map(([k]) => k)
    );
    expect(roundTrip['العملاء والموردون']).toEqual({ read: true, add: true, edit: false, delete: false });
    expect(roundTrip['التقارير والتحليلات']).toEqual({ read: true, add: true, edit: true, delete: false });
    expect(roundTrip['الفروع والتحويلات']).toEqual({ read: true, add: false, edit: true, delete: false });
    expect(roundTrip['الأسعار والمرتجعات']).toEqual({ read: true, add: false, edit: true, delete: true });
  });

  it('enforces fail-closed server-authoritative permission loading without Dexie fallback', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    // Must never fall back to local cache after server effective-permissions error
    expect(componentSource).not.toContain('falling back to local cache');
    expect(componentSource).toContain('permissionsLoading');
    expect(componentSource).toContain('permissionsLoadError');
    expect(componentSource).toContain('disabled={!canSavePermissionsNow}');

    // Empty array from server is authoritative (ok: true, keys: [])
    expect(resolveServerEffectivePermissionsPayload({ success: true, data: [] })).toEqual({ ok: true, keys: [] });
    expect(resolveServerEffectivePermissionsPayload({ permissions: ['sales.invoice.view'] })).toEqual({
      ok: true,
      keys: ['sales.invoice.view']
    });
    expect(resolveServerEffectivePermissionsPayload({ success: false })).toEqual({ ok: false, keys: [] });

    // Save disabled during loading, error, or before server load completes in server-authoritative mode
    expect(canSaveUserPermissions({ hasServerAuth: true, isServerUser: true, loading: true, error: null, loadedFromServer: false })).toBe(false);
    expect(canSaveUserPermissions({ hasServerAuth: true, isServerUser: true, loading: false, error: '503', loadedFromServer: false })).toBe(false);
    expect(canSaveUserPermissions({ hasServerAuth: true, isServerUser: true, loading: false, error: null, loadedFromServer: false })).toBe(false);
    expect(canSaveUserPermissions({ hasServerAuth: true, isServerUser: true, loading: false, error: null, loadedFromServer: true })).toBe(true);
    // Offline/local user can still save when not loading or errored
    expect(canSaveUserPermissions({ hasServerAuth: false, isServerUser: false, loading: false, error: null, loadedFromServer: false })).toBe(true);
  });
  it('removes the duplicate users subheader and keeps the section icon in the mobile header', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const headerSource = readFileSync(new URL('../navigation/SettingsHeader.tsx', import.meta.url), 'utf8');
    const settingsModuleSource = readFileSync(new URL('../../pages/SettingsModule.tsx', import.meta.url), 'utf8');

    expect(componentSource).not.toContain('(النظام والأمان)');
    expect(componentSource).not.toContain('المعطلون (');
    expect(componentSource).not.toContain('مستخدم)');
    expect(componentSource).toContain('showInactiveUsers');
    expect(componentSource).toContain('إظهار المستخدمين غير النشطين');
    expect(componentSource).toContain('filterVisibleUsers(allUsers, showInactiveUsers)');
    expect(componentSource).toMatch(/onInternalViewChange\?\.\(\s*activeView !== 'users'/);
    expect(headerSource).toContain('<IconComponent size={20}');
    expect(headerSource).toContain('activeSectionHasInternalView && onBackFromActiveSection');
    expect(settingsModuleSource).toContain('activeSectionHasInternalView={activeTab === \'users\' && isUsersTabInternalView}');
    expect(settingsModuleSource).toContain('onBackFromActiveSection={() => {');
    expect(settingsModuleSource).toContain('if (isSettingsInternalViewHistoryState(window.history.state)) {');
    expect(settingsModuleSource).toContain('window.history.back();');
    expect(settingsModuleSource).toContain('usersTabBackRef.current?.();');
  });

  it('keeps the server permission catalog and batch override API contracts', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('/api/rbac/permissions');
    expect(componentSource).toContain('/permission-breakdown');
    expect(componentSource).toContain('/overrides/batch');
    expect(componentSource).toContain('permission.description');
    expect(componentSource).not.toContain('<option value="INHERIT">');
    expect(componentSource).not.toContain('<option value="ALLOW">');
    expect(componentSource).not.toContain('<option value="DENY">');
    expect(componentSource).not.toContain('value={override}');
  });

  it('keeps the permission list scrollable beyond the fixed save bar and safe area', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('pb-[calc(65px+env(safe-area-inset-bottom,0px))]');
    expect(componentSource).toContain("bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))'");
    expect(componentSource).toContain('pointer-events-none fixed inset-x-0 z-50');
    expect(componentSource).toContain('pointer-events-auto rounded-2xl');
  });

  it('keeps the permission save action fixed above the mobile safe area with one 96px content clearance', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const settingsModuleSource = readFileSync(new URL('../../pages/SettingsModule.tsx', import.meta.url), 'utf8');

    expect(componentSource).toContain("className={\u0060relative min-h-[420px] space-y-2.5 dir-rtl \u0024{activeView === 'permissions' ? 'pb-0' : 'pb-24'} text-right font-cairo\u0060}");
    expect(componentSource).toContain('className="grid grid-cols-1 gap-3 lg:grid-cols-2"');
    expect(settingsModuleSource).toContain("activeTab === 'users' ? 'block lg:hidden w-full pb-0'");
    expect(componentSource).toContain("bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))'");
    expect(componentSource).toContain('aria-label="حفظ الصلاحيات"');
    expect(componentSource).toContain('onClick={handleSavePermissions}');
    expect(componentSource).toContain('disabled={!canSavePermissionsNow}');
  });

  it('returns to the users list after successful server and local saves, after the success toast is queued', async () => {
    const serverEvents: string[] = [];
    const serverSaved = await savePermissionsWithFeedback(
      async () => { serverEvents.push('server-save'); },
      () => { serverEvents.push('success-toast'); serverEvents.push('users-view'); },
      () => serverEvents.push('error-toast')
    );
    expect(serverSaved).toBe(true);
    expect(serverEvents).toEqual(['server-save', 'success-toast', 'users-view']);

    const localEvents: string[] = [];
    const localSaved = await savePermissionsWithFeedback(
      async () => { localEvents.push('local-save'); },
      () => { localEvents.push('success-toast'); localEvents.push('users-view'); },
      () => localEvents.push('error-toast')
    );
    expect(localSaved).toBe(true);
    expect(localEvents).toEqual(['local-save', 'success-toast', 'users-view']);
  });

  it('does not return to the users list when saving permissions fails', async () => {
    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    const failed = await savePermissionsWithFeedback(
      async () => { throw new Error('save failed'); },
      onSuccess,
      onFailure
    );

    expect(failed).toBe(false);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith(expect.any(Error));
  });

  it('preserves permission-save messages and wires success-only navigation for both save paths', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const handlerStart = componentSource.indexOf('const handleSavePermissions = async () => {');
    const handlerEnd = componentSource.indexOf("if (activeView === 'cash-report')", handlerStart);
    const handler = componentSource.slice(handlerStart, handlerEnd);

    expect(handler).toContain('savePermissionsWithFeedback(');
    expect(handler).toContain("'تم حفظ استثناءات الصلاحيات المحددة بنجاح.'");
    expect(handler).toContain("'تم حفظ الصلاحيات محلياً بنجاح.'");
    expect(handler).toContain("setActiveView('users')");
    expect(handler).toContain('فشل حفظ الصلاحيات:');
    expect(handler).toContain('canSaveUserPermissions');
  });

  it('shows cash-report header actions only while the cash movement report is active', () => {
    const headerSource = readFileSync(new URL('../navigation/SettingsHeader.tsx', import.meta.url), 'utf8');
    const settingsModuleSource = readFileSync(new URL('../../pages/SettingsModule.tsx', import.meta.url), 'utf8');
    const usersSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(shouldShowCashReportActions('cash-report', {} as any)).toBe(true);
    expect(shouldShowCashReportActions('permissions', {} as any)).toBe(false);
    expect(shouldShowCashReportActions(null, {} as any)).toBe(false);
    expect(headerSource).toContain('MoreVertical');
    const cashActionsStart = headerSource.indexOf('const renderCashReportActions');
    const cashActionsEnd = headerSource.indexOf('const handleSignOut', cashActionsStart);
    const cashActionsSource = headerSource.slice(cashActionsStart, cashActionsEnd);
    expect(cashActionsSource).not.toContain('aria-label="طباعة تقرير حركة الصندوق"');
    expect(cashActionsSource).toContain('<MoreVertical size={19} />');
    expect(cashActionsSource).toContain('<Printer size={16} />');
    expect(cashActionsSource).toContain('طباعة التقرير');
    expect(headerSource).toContain('تصدير Excel (CSV)');
    expect(headerSource).toContain('تصدير PDF');
    expect(headerSource).toContain('مشاركة كملف PDF');
    expect(headerSource).toContain('بحث متقدم');
    expect(settingsModuleSource).toContain("usersInternalView === 'cash-report'");
    expect(usersSource).toContain('onActionsChange={onCashReportActionsChange}');
  });

  it('switches the settings header for cash report and permissions, then restores the users list title', () => {
    const cashHeader = resolveSettingsHeaderContent('المستخدمون والصلاحيات', 'إدارة المستخدمين', undefined, 'cash-report', 'موظف تجريبي');
    expect(cashHeader.title).toBe('حركة الصندوق');
    expect(cashHeader.subtitle).toBe('المستخدم: موظف تجريبي');
    expect(cashHeader.title).not.toContain('المستخدمون والصلاحيات');

    const permissionsHeader = resolveSettingsHeaderContent('المستخدمون والصلاحيات', 'إدارة المستخدمين', undefined, 'permissions', 'موظف تجريبي');
    expect(permissionsHeader.title).toBe('مصفوفة الصلاحيات');
    expect(permissionsHeader.subtitle).toBe('المستخدم: موظف تجريبي');
    expect(permissionsHeader.title).not.toContain('المستخدمون والصلاحيات');

    const restoredHeader = resolveSettingsHeaderContent('المستخدمون والصلاحيات', 'إدارة المستخدمين', undefined, null, null);
    expect(restoredHeader.title).toBe('المستخدمون والصلاحيات');
    expect(restoredHeader.subtitle).toBe('إدارة المستخدمين');

    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const settingsModuleSource = readFileSync(new URL('../../pages/SettingsModule.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('selectedUser?.name || selectedUser?.username || null');
    expect(componentSource).not.toContain('مصفوفة الصلاحيات — المستخدم:');
    expect(settingsModuleSource).toContain('activeInternalUserName={activeTab === \'users\' ? usersInternalUserName : null}');
  });


  it('resolves branch and cashbox identity for the selected user report', () => {
    const branches = [
      { id: 'branch-1', code: 'B1', name: 'فرع صنعاء', location: 'شارع حدة', phone: '01111111' },
      { id: 'branch-2', code: 'B2', name: 'فرع عدن', location: 'المعلا', phone: '02222222' }
    ];
    expect(resolveSelectedUserBranch({ branchId: 'branch-2', branch: 'فرع صنعاء' }, branches)).toEqual(branches[1]);
    expect(resolveSelectedUserBranch({ branchId: 'legacy', branch: 'فرع صنعاء' }, branches)).toEqual(branches[0]);
    expect(resolveSelectedUserCashboxName({ cashboxId: 'box-2' }, [{ id: 'box-2', name: 'صندوق المبيعات' }])).toBe('صندوق المبيعات');
    expect(resolveSelectedUserCashboxName({ cashboxId: 'cashbox-main' }, [])).toBe('الصندوق الرئيسي');
    const source = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(source).toContain('location?: string | null');
    expect(source).toContain('phone?: string | null');
    expect(source).toContain('branch={selectedUserBranch}');
    expect(source).toContain('cashboxName={selectedUserCashboxName}');
  });

  it('formats plain dates and early local timestamps without UTC day shifts', () => {
    expect(formatMovementLocalDate('2026-12-20')).toBe('2026-12-20');
    expect(formatMovementLocalDate('2026/12/20')).toBe('2026-12-20');
    expect(formatMovementLocalDate(new Date(2026, 11, 20, 0, 0))).toBe('2026-12-20');
    expect(formatMovementLocalDate(new Date(2026, 11, 20, 2, 59))).toBe('2026-12-20');
  });

  it('keeps the mobile settings header height stable and closes the actions menu with a pointer backdrop', () => {
    const headerSource = readFileSync(new URL('../navigation/SettingsHeader.tsx', import.meta.url), 'utf8');
    const mobileStart = headerSource.indexOf('if (isMobileDrillDown)');
    const mobileEnd = headerSource.indexOf('\n  return (', mobileStart);
    const mobileHeader = headerSource.slice(mobileStart, mobileEnd);
    expect(headerSource).not.toContain('transition-all');
    expect(mobileHeader).toContain('min-h-[64px] flex items-center');
    expect(headerSource).toContain('onPointerDown={() => setIsCashReportMenuOpen(false)}');
    expect(headerSource).not.toContain("addEventListener('mousedown'");
    expect(headerSource).toContain('cashReportActions.onMenuOpen?.()');
    expect(headerSource).toContain('z-[240]');
    expect(headerSource).toContain('z-[250]');
  });

  it('synchronizes the internal header before paint and floats permission loading without changing layout', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const headerSyncStart = componentSource.indexOf('useLayoutEffect(() => {');
    const headerSyncEnd = componentSource.indexOf('  const [isModalOpen', headerSyncStart);
    const headerSync = componentSource.slice(headerSyncStart, headerSyncEnd);
    expect(headerSync).toContain('onInternalViewChange?.(');
    expect(headerSync).toContain('onCashReportActionsChange?.(null)');
    expect(componentSource).toContain('<section className="relative space-y-2 pb-[calc(65px+env(safe-area-inset-bottom,0px))]">');
    expect(componentSource).toContain('absolute inset-x-0 top-2 z-20 flex justify-center');
    expect(componentSource).toContain('pointer-events-none');
    expect(componentSource).toContain('role="status"');
    expect(componentSource).toContain('disabled={permissionsLoading || Boolean(permissionsLoadError) || !permissionsLoadedFromServer}');
    expect(componentSource).toContain('permissionsLoadError');
    expect(componentSource).toContain('إعادة المحاولة');
  });

});