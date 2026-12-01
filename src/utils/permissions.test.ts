import { describe, expect, it, vi } from 'vitest';
import { saveRolePermissions } from '@/features/organization/components/permissionMatrix.service';
import { filterRolePermissions } from '@/features/organization/components/roleManagement.helpers';
import { getVerifiedBranchMembers, hasVerifiedBranchMembership } from '@/features/organization/components/branchSecurity.helpers';
import { fetchOrganizationUsers } from '@/features/settings/components/tabs/usersTab.data';
import type { RoleItem } from '@/features/organization/types';
import { can, canAny, canAll, hasPermission, resolveCanonicalPermission, DEV_PREVIEW_PERMISSION_KEYS } from './permissions';
import { useAuthStore } from '@/store/authStore';

describe('Permission matrix role updates', () => {
  const role: RoleItem = { id: 'custom-role-1', tenantId: 'tenant-1', name: 'صيدلي فرع', description: 'صلاحيات الصيدلي', isSystemRole: false, permissions: ['sales.invoice.view'] };
  const allowed = ['sales.invoice.view', 'sales.invoice.create', 'users.view'];
  it('persists selected permissions using the existing role PUT endpoint', async () => {
    const put = vi.fn().mockResolvedValue({ success: true });
    await expect(saveRolePermissions(role, ['sales.invoice.view', 'users.view'], allowed, { put })).resolves.toBeUndefined();
    expect(put).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledWith('/api/rbac/roles/custom-role-1', { name: 'صيدلي فرع', description: 'صلاحيات الصيدلي', permissions: ['sales.invoice.view', 'users.view'] });
  });
  it('surfaces save failures without treating them as success', async () => {
    const put = vi.fn().mockRejectedValue(new Error('HTTP 503'));
    await expect(saveRolePermissions(role, ['users.view'], allowed, { put })).rejects.toThrow('HTTP 503');
    expect(put).toHaveBeenCalledOnce();
  });
  it('refuses protected system roles before calling the API', async () => {
    const put = vi.fn();
    await expect(saveRolePermissions({ ...role, isSystemRole: true }, ['users.view'], allowed, { put })).rejects.toThrow('SYSTEM_ROLE_PROTECTED');
    expect(put).not.toHaveBeenCalled();
  });
  it.each(['platform.tenants.read', 'system.admin_reset', '*', 'unknown.permission'])('refuses non-assignable permission %s before calling the API', async (key) => {
    const put = vi.fn();
    await expect(saveRolePermissions(role, [key], allowed, { put })).rejects.toThrow('PERMISSION_NOT_ASSIGNABLE');
    expect(put).not.toHaveBeenCalled();
  });
});

describe('Role management permission search', () => {
  const catalog = [
    { key: 'sales.invoice.view', module: 'sales', action: 'view', description: 'عرض فواتير المبيعات' },
    { key: 'users.roles.manage', module: 'users', action: 'manage', description: 'إدارة الأدوار' },
    { key: 'platform.tenants.read', module: 'platform', action: 'view', description: 'منصة' },
    { key: 'system.admin_reset', module: 'system', action: 'manage', description: 'إعادة ضبط' },
  ];
  it('searches description, key, and module while excluding protected platform permissions', () => {
    expect(filterRolePermissions(catalog, 'فواتير').map((item) => item.key)).toEqual(['sales.invoice.view']);
    expect(filterRolePermissions(catalog, 'users').map((item) => item.key)).toEqual(['users.roles.manage']);
    expect(filterRolePermissions(catalog, '').map((item) => item.key)).toEqual(['sales.invoice.view', 'users.roles.manage']);
  });
});

describe('Branch membership verification', () => {
  const user = {
    id: 'user-branch-a',
    branchId: 'branch-a',
    branchUsers: [
      { tenantId: 'tenant-a', branchId: 'branch-a', branch: { id: 'branch-a' } },
    ],
  };
  it('confirms only an exact tenant and branch BranchUser record', () => {
    expect(hasVerifiedBranchMembership(user, 'tenant-a', 'branch-a')).toBe(true);
    expect(hasVerifiedBranchMembership(user, 'tenant-a', 'branch-b')).toBe(false);
    expect(hasVerifiedBranchMembership(user, 'tenant-b', 'branch-a')).toBe(false);
  });
  it('does not infer membership from the legacy branchId field alone', () => {
    expect(hasVerifiedBranchMembership({ id: 'legacy', branchId: 'branch-a' }, 'tenant-a', 'branch-a')).toBe(false);
  });
  it('filters branch members using verified BranchUser rows only', () => {
    const otherBranch = { id: 'user-branch-b', branchUsers: [{ tenantId: 'tenant-a', branchId: 'branch-b', branch: { id: 'branch-b' } }] };
    const foreignTenant = { id: 'foreign', branchUsers: [{ tenantId: 'tenant-b', branchId: 'branch-a', branch: { id: 'branch-a' } }] };
    expect(getVerifiedBranchMembers([user, otherBranch, foreignTenant], 'tenant-a', 'branch-a').map((item) => item.id)).toEqual(['user-branch-a']);
  });
});

describe('UsersTab server source of truth', () => {
  it('loads tenant user records only from the organization users API', async () => {
    const serverUsers = [{ id: 'u-1', username: 'pharmacist', role: 'PHARMACIST', isActive: true }];
    const get = vi.fn().mockResolvedValue({ data: serverUsers });
    await expect(fetchOrganizationUsers({ get })).resolves.toEqual(serverUsers);
    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('/api/organization/users');
  });
  it('rejects malformed server user responses instead of falling back to local users', async () => {
    const get = vi.fn().mockResolvedValue({ data: null });
    await expect(fetchOrganizationUsers({ get })).rejects.toThrow('INVALID_ORGANIZATION_USERS_RESPONSE');
    expect(get).toHaveBeenCalledOnce();
  });
});

describe('UI permission guards', () => {
  it('grants access only from a loaded server permission list', () => {
    expect(can('users.view', ['users.view'], true)).toBe(true);
    expect(can('users.view', [], true)).toBe(false);
    expect(can('users.view', ['users.view'], false)).toBe(false);
  });

  it('never treats wildcard or platform permissions as tenant UI grants', () => {
    expect(can('users.view', ['*'], true)).toBe(false);
    expect(can('platform.tenants.read', ['platform.tenants.read'], true)).toBe(false);
    expect(can('system.admin_reset', ['system.admin_reset'], true)).toBe(false);
    expect(DEV_PREVIEW_PERMISSION_KEYS).not.toContain('*');
    expect(DEV_PREVIEW_PERMISSION_KEYS.some((key) => key.startsWith('platform.'))).toBe(false);
  });

  it('resolves legacy aliases against the server permission list', () => {
    expect(resolveCanonicalPermission('MANAGE_SYSTEM')).toBe('settings.view');
    expect(can('MANAGE_SYSTEM', ['settings.view'], true)).toBe(true);
  });

  it('fails closed for missing, inactive, or mismatched branch context even for ADMIN', () => {
    const store = useAuthStore.getState();
    useAuthStore.setState({
      user: { id: 'ui-test-admin', role: 'ADMIN' } as any,
      branchId: null,
      activeBranchIds: [],
      branchContextLoaded: false,
    });
    expect(useAuthStore.getState().canAccessBranch('branch-a')).toBe(false);

    useAuthStore.setState({ branchId: 'branch-a', activeBranchIds: ['branch-a'], branchContextLoaded: true });
    expect(useAuthStore.getState().canAccessBranch('branch-a')).toBe(true);
    expect(useAuthStore.getState().canAccessBranch('branch-b')).toBe(false);

    useAuthStore.setState({ activeBranchIds: [], branchContextLoaded: true });
    expect(useAuthStore.getState().canAccessBranch('branch-a')).toBe(false);
    useAuthStore.setState({ user: store.user, branchId: store.branchId, activeBranchIds: store.activeBranchIds, branchContextLoaded: store.branchContextLoaded });
  });

  it('evaluates any/all using server permissions, not role names', () => {
    expect(canAny(['users.view', 'reports.view'], ['reports.view'], true)).toBe(true);
    expect(canAll(['users.view', 'reports.view'], ['reports.view'], true)).toBe(false);
    expect(hasPermission('TENANT_ADMIN', 'users.view')).toBe(true); // read-only role-template preview only
    expect(hasPermission('PLATFORM_OWNER', 'sales.invoice.create')).toBe(false); // platform role is not a tenant-operational role
  });
});
