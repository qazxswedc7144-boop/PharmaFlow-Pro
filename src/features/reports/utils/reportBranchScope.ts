import { TokenProvider } from '@/services/auth/tokenProvider';
import { isForbiddenBranchId, isForbiddenTenantId, normalizeScopeId } from '@/core/security/trustedScope';
import { useAuthStore } from '@/store/authStore';

export interface ReportBranchScope {
  tenantId: string | null;
  branchId: string | null;
  canViewCrossBranch: boolean;
  activeBranchIds?: string[];
}

const CROSS_BRANCH_PERMISSION = 'reports.cross_branch.view';
const CROSS_BRANCH_ROLES = new Set(['OWNER', 'TENANT_ADMIN', 'PLATFORM_OWNER']);

function hasExplicitDeny(permissions: unknown, permission: string): boolean {
  if (!Array.isArray(permissions)) return false;
  const expected = permission.trim().toLowerCase();
  return permissions.some((entry) => {
    if (typeof entry !== 'string') return false;
    const value = entry.trim().toLowerCase();
    return value === `deny:${expected}` || value === `!${expected}` || value === `-${expected}`;
  });
}

export function getReportBranchScope(selectedBranchId?: string | null): ReportBranchScope {
  const session = TokenProvider.getCurrentSession();
  const authState = useAuthStore.getState();

  if (session.isAuthenticated !== true) {
    return { tenantId: null, branchId: null, canViewCrossBranch: false };
  }

  const tenantId = normalizeScopeId(session.tenantId || authState.tenantId);
  if (isForbiddenTenantId(tenantId)) {
    return { tenantId: null, branchId: null, canViewCrossBranch: false };
  }

  const permissions = [
    ...(Array.isArray(authState.permissions) ? authState.permissions : []),
    ...(Array.isArray(session.permissions) ? session.permissions : [])
  ];
  const explicitlyDenied = hasExplicitDeny(permissions, CROSS_BRANCH_PERMISSION);

  let canViewCrossBranch = false;
  if (authState.permissionsLoaded === true) {
    // Server-loaded effective permissions are authoritative; roles never override them.
    canViewCrossBranch = !explicitlyDenied &&
      typeof authState.hasPermission === 'function' &&
      authState.hasPermission(CROSS_BRANCH_PERMISSION) === true;
  } else {
    const roles = [
      ...(Array.isArray(authState.roles) ? authState.roles : []),
      ...(Array.isArray(session.roles) ? session.roles : []),
      (session.user as any)?.role,
      (session.user as any)?.Role
    ];
    const hasRoleGrant = roles.some((role) =>
      typeof role === 'string' && CROSS_BRANCH_ROLES.has(role.trim().toUpperCase())
    );
    const hasExplicitGrant = permissions.some((entry) =>
      typeof entry === 'string' && entry.trim() === CROSS_BRANCH_PERMISSION
    );
    canViewCrossBranch = !explicitlyDenied && (hasRoleGrant || hasExplicitGrant);
  }

  const activeBranchIds = Array.isArray(authState.activeBranchIds)
    ? authState.activeBranchIds.map(normalizeScopeId).filter((id) => !isForbiddenBranchId(id))
    : [];
  const branchContextLoaded = authState.branchContextLoaded === true;
  const selected = normalizeScopeId(selectedBranchId);

  if (selected && (
    isForbiddenBranchId(selected) ||
    (branchContextLoaded && !activeBranchIds.includes(selected))
  )) {
    return { tenantId, branchId: null, canViewCrossBranch: false };
  }

  const sessionBranchId = normalizeScopeId(session.branchId || authState.branchId);
  if (canViewCrossBranch) {
    return {
      tenantId,
      branchId: selected || null,
      canViewCrossBranch: true,
      ...(branchContextLoaded ? { activeBranchIds } : {})
    };
  }

  if (
    isForbiddenBranchId(sessionBranchId) ||
    (branchContextLoaded && !activeBranchIds.includes(sessionBranchId))
  ) {
    return {
      tenantId,
      branchId: null,
      canViewCrossBranch: false,
      ...(branchContextLoaded ? { activeBranchIds } : {})
    };
  }

  // Branch-scoped users cannot switch scope by supplying another branch ID.
  return {
    tenantId,
    branchId: sessionBranchId || null,
    canViewCrossBranch: false,
    ...(branchContextLoaded ? { activeBranchIds } : {})
  };
}

/** Strict branch matching: invalid tenant/branch identities never match report rows. */
export function matchesReportBranch(
  recordBranchId: string | null | undefined,
  scope: ReportBranchScope
): boolean {
  const tenantId = normalizeScopeId(scope.tenantId);
  if (!tenantId || isForbiddenTenantId(tenantId)) return false;

  const recordBranch = normalizeScopeId(recordBranchId);
  if (isForbiddenBranchId(recordBranch)) return false;

  if (scope.canViewCrossBranch && !scope.branchId) {
    return !scope.activeBranchIds || scope.activeBranchIds.includes(recordBranch);
  }

  const scopedBranch = normalizeScopeId(scope.branchId);
  if (isForbiddenBranchId(scopedBranch)) return false;
  return recordBranch === scopedBranch;
}
