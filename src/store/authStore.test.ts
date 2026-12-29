import { beforeEach, describe, expect, it } from 'vitest';
import { useAuthStore } from './authStore';

describe('authStore tenant and branch context isolation', () => {
  beforeEach(() => {
    useAuthStore.getState().logout();
    useAuthStore.getState().login({ id: 'user-1', tenantId: 'tenant-a', branchId: 'branch-a', role: 'TENANT_ADMIN' } as any, 'access-a', { tenantId: 'tenant-a', branchId: 'branch-a', roles: ['TENANT_ADMIN'] }, 'refresh-a');
    useAuthStore.getState().setServerPermissions(['sales.invoice.view'], true);
    useAuthStore.getState().setActiveBranches(['branch-a', 'branch-b'], true);
  });

  it('keeps the subscription plan null when neither trusted context nor user provides one', () => {
    expect(useAuthStore.getState().subscriptionPlan).toBeNull();
  });

  it('preserves a real subscription plan supplied by authenticated context', () => {
    useAuthStore.getState().login(
      { id: 'user-2', tenantId: 'tenant-a', branchId: 'branch-a', role: 'TENANT_ADMIN' } as any,
      'access-b',
      { tenantId: 'tenant-a', branchId: 'branch-a', subscriptionPlan: 'PRO' }
    );
    expect(useAuthStore.getState().subscriptionPlan).toBe('PRO');
  });

  it('clears previous branch permissions and branch membership immediately on branch switch', () => {
    useAuthStore.getState().setTenantContext({ tenantId: 'tenant-a', branchId: 'branch-b' });
    const state = useAuthStore.getState();

    expect(state.branchId).toBe('branch-b');
    expect(state.permissions).toEqual([]);
    expect(state.permissionsLoaded).toBe(false);
    expect(state.activeBranchIds).toEqual([]);
    expect(state.branchContextLoaded).toBe(false);
  });

  it('clears tenant roles, permissions, and branch context when tenant changes', () => {
    useAuthStore.getState().setTenantContext({ tenantId: 'tenant-b', branchId: 'branch-c' });
    const state = useAuthStore.getState();

    expect(state.tenantId).toBe('tenant-b');
    expect(state.branchId).toBe('branch-c');
    expect(state.roles).toEqual([]);
    expect(state.permissions).toEqual([]);
    expect(state.permissionsLoaded).toBe(false);
    expect(state.activeBranchIds).toEqual([]);
    expect(state.branchContextLoaded).toBe(false);
    expect(state.subscriptionPlan).toBeNull();
  });

  it('clears permissions and branch context on logout', () => {
    useAuthStore.getState().logout();
    const state = useAuthStore.getState();

    expect(state.user).toBeNull();
    expect(state.tenantId).toBeNull();
    expect(state.branchId).toBeNull();
    expect(state.roles).toEqual([]);
    expect(state.permissions).toEqual([]);
    expect(state.permissionsLoaded).toBe(false);
    expect(state.activeBranchIds).toEqual([]);
    expect(state.branchContextLoaded).toBe(false);
  });

  it('preserves hydrated state when the tenant and branch do not change', () => {
    useAuthStore.getState().setTenantContext({ tenantId: 'tenant-a', branchId: 'branch-a' });
    const state = useAuthStore.getState();

    expect(state.permissions).toEqual(['sales.invoice.view']);
    expect(state.permissionsLoaded).toBe(true);
    expect(state.activeBranchIds).toEqual(['branch-a', 'branch-b']);
    expect(state.branchContextLoaded).toBe(true);
  });
});
