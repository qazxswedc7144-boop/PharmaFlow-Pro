import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { getReportBranchScope, matchesReportBranch } from './reportBranchScope';
import { buildReportCacheKey, reportCache } from '../services/reportCacheService';
import { buildAgingReportCacheKey } from '@features/accounting/services/accountingService';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: vi.fn() }
}));

const session = vi.mocked(TokenProvider.getCurrentSession);

type TestAuth = {
  tenantId?: string | null;
  branchId?: string | null;
  role?: string;
  roles?: string[];
  permissions?: string[];
  permissionsLoaded?: boolean;
  activeBranchIds?: string[];
  branchContextLoaded?: boolean;
  isAuthenticated?: boolean;
};

function configureAuth(options: TestAuth = {}) {
  const role = options.role || 'CASHIER';
  const roles = options.roles || [role];
  const permissions = options.permissions || [];
  const tenantId = options.tenantId === undefined ? 'tenant-A' : options.tenantId;
  const branchId = options.branchId === undefined ? 'branch-A' : options.branchId;
  const isAuthenticated = options.isAuthenticated !== false;

  useAuthStore.setState({
    user: { id: 'user-A', role } as any,
    tenantId,
    branchId,
    roles,
    permissions,
    permissionsLoaded: options.permissionsLoaded === true,
    activeBranchIds: options.activeBranchIds || ['branch-A'],
    branchContextLoaded: options.branchContextLoaded === true,
    isAuthenticated
  });

  session.mockReturnValue({
    user: { id: 'user-A', role } as any,
    token: isAuthenticated ? 'token' : null,
    refreshToken: null,
    tenantId,
    branchId,
    roles,
    permissions,
    subscriptionPlan: null,
    isAuthenticated,
    isOfflineSession: false
  } as any);
}

describe('report branch scope', () => {
  beforeEach(() => {
    reportCache.purge();
    useAuthStore.getState().logout();
    vi.clearAllMocks();
  });

  it('does not mix branch-A and branch-B records for a branch-A user', () => {
    configureAuth();
    const scope = getReportBranchScope();
    expect(matchesReportBranch('branch-A', scope)).toBe(true);
    expect(matchesReportBranch('branch-B', scope)).toBe(false);
  });

  it('fails closed for a non-admin user without a session branch', () => {
    configureAuth({ branchId: null });
    const scope = getReportBranchScope();
    expect(scope.branchId).toBeNull();
    expect(matchesReportBranch('branch-A', scope)).toBe(false);
  });

  it('includes tenant and branch in report cache and aging cache keys', () => {
    configureAuth();
    const scope = getReportBranchScope();
    expect(buildReportCacheKey('report-x')).toContain('tenant-A_branch-A_report-x');
    expect(buildAgingReportCacheKey('CUSTOMER', scope)).toBe('aging_report_tenant-A_branch-A_CUSTOMER');
  });

  it.each(['TENANT_ADMIN', 'OWNER'])(
    'applies DENY precedence for %s when server permissions are loaded without cross-branch grant',
    (role) => {
      configureAuth({ role, permissionsLoaded: true, permissions: [] });
      const scope = getReportBranchScope();
      expect(scope.canViewCrossBranch).toBe(false);
      expect(scope.branchId).toBe('branch-A');
      expect(matchesReportBranch('branch-B', scope)).toBe(false);
    }
  );

  it('allows all-branch matching only for valid branches in the loaded active branch list', () => {
    configureAuth({
      role: 'OWNER',
      permissionsLoaded: true,
      permissions: ['reports.cross_branch.view'],
      activeBranchIds: ['branch-A', 'branch-B'],
      branchContextLoaded: true
    });
    const scope = getReportBranchScope();
    expect(scope).toMatchObject({ branchId: null, canViewCrossBranch: true });
    expect(matchesReportBranch('branch-A', scope)).toBe(true);
    expect(matchesReportBranch('branch-B', scope)).toBe(true);
    expect(matchesReportBranch('branch-C', scope)).toBe(false);
    expect(matchesReportBranch('main', scope)).toBe(false);
  });

  it('rejects report rows when the scope tenant is missing or forbidden', () => {
    expect(matchesReportBranch('branch-A', {
      tenantId: null,
      branchId: 'branch-A',
      canViewCrossBranch: false
    })).toBe(false);
    expect(matchesReportBranch('branch-A', {
      tenantId: 'default-tenant',
      branchId: 'branch-A',
      canViewCrossBranch: true
    })).toBe(false);
  });

  it('accepts an authorized selected branch and limits matching to that branch', () => {
    configureAuth({
      role: 'TENANT_ADMIN',
      permissionsLoaded: true,
      permissions: ['reports.cross_branch.view'],
      activeBranchIds: ['branch-A', 'branch-B'],
      branchContextLoaded: true
    });
    const scope = getReportBranchScope('branch-B');
    expect(scope).toMatchObject({ tenantId: 'tenant-A', branchId: 'branch-B', canViewCrossBranch: true });
    expect(matchesReportBranch('branch-B', scope)).toBe(true);
    expect(matchesReportBranch('branch-A', scope)).toBe(false);
  });

  it('fails closed for a selected branch outside activeBranchIds', () => {
    configureAuth({
      role: 'OWNER',
      permissionsLoaded: true,
      permissions: ['reports.cross_branch.view'],
      activeBranchIds: ['branch-A'],
      branchContextLoaded: true
    });
    const scope = getReportBranchScope('branch-B');
    expect(scope).toMatchObject({ branchId: null, canViewCrossBranch: false });
    expect(matchesReportBranch('branch-A', scope)).toBe(false);
  });

  it.each(['main', '*', 'BRH-DEFAULT'])(
    'fails closed for forbidden selected branch %s',
    (selectedBranchId) => {
      configureAuth({
        role: 'OWNER',
        permissionsLoaded: true,
        permissions: ['reports.cross_branch.view'],
        activeBranchIds: ['branch-A', selectedBranchId],
        branchContextLoaded: true
      });
      const scope = getReportBranchScope(selectedBranchId);
      expect(scope).toMatchObject({ branchId: null, canViewCrossBranch: false });
      expect(matchesReportBranch('branch-A', scope)).toBe(false);
    }
  );

  it('honors an explicit DENY before role fallback permissions are loaded', () => {
    configureAuth({
      role: 'OWNER',
      permissionsLoaded: false,
      permissions: ['deny:reports.cross_branch.view']
    });
    expect(getReportBranchScope().canViewCrossBranch).toBe(false);
  });

  it('fails closed when authentication or tenant identity is missing/forbidden', () => {
    configureAuth({ isAuthenticated: false });
    expect(getReportBranchScope()).toEqual({ tenantId: null, branchId: null, canViewCrossBranch: false });

    configureAuth({ tenantId: 'default-tenant' });
    expect(getReportBranchScope()).toEqual({ tenantId: null, branchId: null, canViewCrossBranch: false });
  });

  it('uses no-branch for a branch-scoped user without a valid branch', () => {
    configureAuth({ branchId: null, permissionsLoaded: true, permissions: [] });
    expect(buildReportCacheKey('report-x')).toBe('tenant-A_no-branch_report-x');
  });

  it('separates selected branch A, branch B, and authorized all-branch cache keys', () => {
    configureAuth({
      role: 'OWNER',
      permissionsLoaded: true,
      permissions: ['reports.cross_branch.view'],
      activeBranchIds: ['branch-A', 'branch-B'],
      branchContextLoaded: true
    });
    const branchAKey = buildReportCacheKey('report-x', 'branch-A');
    const branchBKey = buildReportCacheKey('report-x', 'branch-B');
    const allBranchesKey = buildReportCacheKey('report-x');
    expect(new Set([branchAKey, branchBKey, allBranchesKey]).size).toBe(3);
    expect(allBranchesKey).toBe('tenant-A_all_report-x');
  });

  it('purges report cache when branch, tenant, or authentication changes', () => {
    configureAuth();
    reportCache.set('cached-report', { value: 1 });
    expect(reportCache.size).toBe(1);

    useAuthStore.setState({ branchId: 'branch-B' });
    expect(reportCache.size).toBe(0);

    reportCache.set('cached-report', { value: 2 });
    useAuthStore.setState({ tenantId: 'tenant-B' });
    expect(reportCache.size).toBe(0);

    reportCache.set('cached-report', { value: 3 });
    useAuthStore.getState().logout();
    expect(reportCache.size).toBe(0);
  });

  it('purges report cache when server permission loading state changes', () => {
    configureAuth();
    reportCache.set('cached-report', { value: 1 });
    useAuthStore.setState({ permissionsLoaded: true });
    expect(reportCache.size).toBe(0);
  });

  it('uses no-branch rather than all for aging reports without cross-branch permission', () => {
    expect(buildAgingReportCacheKey('CUSTOMER', {
      tenantId: 'tenant-A',
      branchId: null,
      canViewCrossBranch: false
    })).toBe('aging_report_tenant-A_no-branch_CUSTOMER');
  });
});
