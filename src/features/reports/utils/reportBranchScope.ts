import { TokenProvider } from '@/services/auth/tokenProvider';

export interface ReportBranchScope {
  tenantId: string | null;
  branchId: string | null;
  canViewCrossBranch: boolean;
}

const CROSS_BRANCH_ROLES = new Set(['OWNER', 'TENANT_ADMIN', 'PLATFORM_OWNER']);

export function getReportBranchScope(selectedBranchId?: string | null): ReportBranchScope {
  const session = TokenProvider.getCurrentSession();
  const roles = [
    ...(Array.isArray(session.roles) ? session.roles : []),
    (session.user as any)?.role,
    (session.user as any)?.Role
  ].filter((role): role is string => typeof role === 'string').map(role => role.toUpperCase());
  const permissions = Array.isArray(session.permissions) ? session.permissions : [];
  const canViewCrossBranch = roles.some(role => CROSS_BRANCH_ROLES.has(role)) ||
    permissions.includes('reports.cross_branch.view');

  return {
    tenantId: session.tenantId || null,
    branchId: canViewCrossBranch ? (selectedBranchId || null) : (session.branchId || null),
    canViewCrossBranch
  };
}

/** Strict branch matching: branch-scoped users fail closed when scope or row branch is missing. */
export function matchesReportBranch(
  recordBranchId: string | null | undefined,
  scope: ReportBranchScope
): boolean {
  if (scope.canViewCrossBranch && !scope.branchId) return true;
  if (!scope.branchId || !recordBranchId) return false;
  return recordBranchId === scope.branchId;
}
