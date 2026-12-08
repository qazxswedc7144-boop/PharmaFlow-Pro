export function isTenantPermissionKey(permissionKey: string): boolean {
  return typeof permissionKey === 'string' && permissionKey.trim().length > 0 && permissionKey !== '*' && !permissionKey.startsWith('platform.') && permissionKey !== 'system.admin_reset';
}

export interface PermissionOverride {
  permissionKey: string;
  effect: 'ALLOW' | 'DENY';
}

/**
 * Applies explicit user overrides.
 * DENY always wins, regardless of the order of the supplied records.
 * Wildcard permissions are intentionally excluded from tenant permission sets.
 */
export function applyPermissionOverrides(
  basePermissions: Iterable<string>,
  overrides: PermissionOverride[]
): Set<string> {
  const result = new Set<string>();

  for (const permission of basePermissions) {
    if (isTenantPermissionKey(permission)) {
      result.add(permission);
    }
  }

  const allowed = new Set<string>();
  const denied = new Set<string>();

  for (const override of overrides) {
    if (
      !override ||
      typeof override.permissionKey !== 'string' ||
      !isTenantPermissionKey(override.permissionKey)
    ) continue;

    if (override.effect === 'DENY') {
      denied.add(override.permissionKey);
    } else if (override.effect === 'ALLOW') {
      allowed.add(override.permissionKey);
    }
  }

  for (const permission of allowed) {
    result.add(permission);
  }

  for (const permission of denied) {
    result.delete(permission);
  }

  return result;
}

/**
 * Tenant authorization never treats "*" as proof of an individual permission.
 */
export function hasEffectivePermission(
  permissions: ReadonlySet<string>,
  permissionKey: string
): boolean {
  return isTenantPermissionKey(permissionKey) && permissions.has(permissionKey);
}
