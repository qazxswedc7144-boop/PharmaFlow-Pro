import { describe, expect, it } from 'vitest';
import { can, canAny, canAll, hasPermission, resolveCanonicalPermission, DEV_PREVIEW_PERMISSION_KEYS } from './permissions';
import { useAuthStore } from '@/store/authStore';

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
  });
});
