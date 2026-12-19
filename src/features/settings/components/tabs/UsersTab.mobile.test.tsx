import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }));

import { useLiveQuery } from 'dexie-react-hooks';
import {
  ADD_NEW_BRANCH_OPTION,
  ADD_NEW_CASHBOX_OPTION,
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
  UsersTab,
  PERMISSION_MATRIX_TITLE_CLASS,
  PERMISSION_MATRIX_GRID_CLASS,
  PERMISSION_MATRIX_OPTION_CLASS,
  PERMISSION_MATRIX_CHECKBOX_CLASS
} from './UsersTab';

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

  it('applies a centered permission matrix heading and four compact horizontal options', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('<h4 className={PERMISSION_MATRIX_TITLE_CLASS}>');
    expect(componentSource).toContain('<div className={PERMISSION_MATRIX_GRID_CLASS}>');
    expect(PERMISSION_MATRIX_TITLE_CLASS).toContain('text-center');
    expect(PERMISSION_MATRIX_TITLE_CLASS).toContain('border-b');
    expect(PERMISSION_MATRIX_GRID_CLASS).toContain('grid-cols-4');
    expect(PERMISSION_MATRIX_OPTION_CLASS).toContain('justify-center');
    expect(PERMISSION_MATRIX_OPTION_CLASS).toContain('whitespace-nowrap');
    expect(PERMISSION_MATRIX_CHECKBOX_CLASS).toContain('h-3.5 w-3.5');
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
    expect(componentSource).toContain('/api/organization/users/${editingUser.id}/manage');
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
  it('shows the permission heading without the duplicate local back control and preserves the header back button', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const headerSource = readFileSync(new URL('../navigation/SettingsHeader.tsx', import.meta.url), 'utf8');

    expect(componentSource).toContain('مصفوفة الصلاحيات — المستخدم: {selectedUser?.name || \'—\'}');
    expect(componentSource).not.toContain('> رجوع</button>');
    expect(componentSource).not.toContain('rounded-2xl bg-[#1E4D4D] p-4 text-white shadow-sm');
    expect(headerSource).toContain('<BackButton onClick={handleBack}');
  });

  it('keeps the permission save action fixed above the mobile safe area with list clearance', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');

    expect(componentSource).toContain("bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))'");
    expect(componentSource).toContain('className="grid grid-cols-1 gap-3 pb-28 lg:grid-cols-2"');
    expect(componentSource).toContain('aria-label="حفظ الصلاحيات"');
    expect(componentSource).toContain('onClick={handleSavePermissions}');
    expect(componentSource).toContain('disabled={!canSavePermissionsNow}');
  });

  it('preserves the existing save handler and success/failure notifications', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    const handlerStart = componentSource.indexOf('const handleSavePermissions = async () => {');
    const handlerEnd = componentSource.indexOf("if (activeView === 'cash-report')", handlerStart);
    const handler = componentSource.slice(handlerStart, handlerEnd);

    expect(handler).toContain('const handleSavePermissions = async () => {');
    expect(handler).toContain("'تم حفظ الصلاحيات وتفعيلها على الخادم بنجاح.'");
    expect(handler).toContain('فشل حفظ الصلاحيات:');
    expect(handler).toContain('canSaveUserPermissions');
  });

});
