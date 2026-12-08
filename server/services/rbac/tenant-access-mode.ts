export type TenantAccessMode = 'OWNER' | 'SINGLE_USER' | 'RBAC';

export interface TenantAccessModeInput {
  tenantRole: string | null | undefined;
  isTenantOwner?: boolean;
  tenantUserCount: number;
  branchCount: number;
}

/**
 * Owners retain tenant-wide access. A tenant with only its initial user and
 * exactly one branch stays open until another user or branch is created.
 * Counts must come from the server's tenant-scoped database queries.
 */
export function resolveTenantAccessMode(input: TenantAccessModeInput): TenantAccessMode {
  const role = String(input.tenantRole || '').trim().toUpperCase();
  if (role === 'OWNER' || input.isTenantOwner === true) return 'OWNER';
  if (['TENANT_ADMIN', 'ADMIN'].includes(role) && input.tenantUserCount === 1 && input.branchCount === 1) return 'SINGLE_USER';
  return 'RBAC';
}

/** Returns explicit tenant permissions for open modes; platform controls never pass through. */
export function getOpenTenantPermissionKeys(
  mode: TenantAccessMode,
  permissionKeys: string[]
): string[] {
  if (mode !== 'OWNER' && mode !== 'SINGLE_USER') return [];
  return permissionKeys.filter((key) =>
    typeof key === 'string' &&
    key.trim().length > 0 &&
    key !== '*' &&
    !key.startsWith('platform.') &&
    key !== 'system.admin_reset'
  );
}
