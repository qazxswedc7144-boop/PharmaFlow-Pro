import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { getReportBranchScope, matchesReportBranch } from './reportBranchScope';
import { buildReportCacheKey } from '../services/reportCacheService';
import { buildAgingReportCacheKey } from '@features/accounting/services/accountingService';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: vi.fn() }
}));

const session = vi.mocked(TokenProvider.getCurrentSession);

describe('report branch scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not mix branch-A and branch-B records for a branch-A user', () => {
    session.mockReturnValue({
      user: { role: 'CASHIER' } as any, token: 'token', refreshToken: null,
      tenantId: 'tenant-A', branchId: 'branch-A', roles: ['CASHIER'],
      permissions: [], subscriptionPlan: null, isAuthenticated: true
    });
    const scope = getReportBranchScope();
    expect(matchesReportBranch('branch-A', scope)).toBe(true);
    expect(matchesReportBranch('branch-B', scope)).toBe(false);
  });

  it('fails closed for a non-admin user without a session branch', () => {
    session.mockReturnValue({
      user: { role: 'CASHIER' } as any, token: 'token', refreshToken: null,
      tenantId: 'tenant-A', branchId: null, roles: ['CASHIER'],
      permissions: [], subscriptionPlan: null, isAuthenticated: true
    });
    expect(matchesReportBranch('branch-A', getReportBranchScope())).toBe(false);
  });

  it('includes tenant and branch in report cache and aging cache keys', () => {
    session.mockReturnValue({
      user: { role: 'CASHIER' } as any, token: 'token', refreshToken: null,
      tenantId: 'tenant-A', branchId: 'branch-A', roles: ['CASHIER'],
      permissions: [], subscriptionPlan: null, isAuthenticated: true
    });
    const scope = getReportBranchScope();
    expect(buildReportCacheKey('report-x')).toContain('tenant-A_branch-A_report-x');
    expect(buildAgingReportCacheKey('CUSTOMER', scope)).toBe('aging_report_tenant-A_branch-A_CUSTOMER');
  });
});
