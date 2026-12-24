import { normalizeRole } from '@/utils/permissions';

type PermissionChecker = (permission: string) => boolean;

const ADMIN_CANONICAL_ROLES = new Set([
  'admin',
  'tenant_admin',
  'owner',
  'platform_owner'
]);

const ADMIN_MANAGEMENT_PERMISSIONS = [
  'settings.system.manage',
  'users.roles.manage',
  'organization.manage'
];

/**
 * Resolve archive-level administrator access from normalized identity roles
 * or an explicit, server-loaded administrative permission.
 *
 * Wildcard grants ('*' and 'ALL') are intentionally not treated as authority:
 * tenant UI authorization must remain fail-closed and must not bypass RBAC.
 */
export function isArchiveAdmin(
  users: unknown | unknown[],
  storeRoles: unknown,
  hasPermission?: PermissionChecker
): boolean {
  const profiles = Array.isArray(users) ? users : [users];
  const roleValues: unknown[] = [];

  for (const profile of profiles) {
    if (!profile || typeof profile !== 'object') continue;
    const record = profile as Record<string, unknown>;
    roleValues.push(record.Role, record.role, record.User_Role, record.Role_Type);
    if (Array.isArray(record.roles)) roleValues.push(...record.roles);
  }

  if (Array.isArray(storeRoles)) roleValues.push(...storeRoles);

  const hasAdminRole = roleValues.some((value) =>
    typeof value === 'string' && ADMIN_CANONICAL_ROLES.has(normalizeRole(value))
  );
  if (hasAdminRole) return true;

  if (typeof hasPermission !== 'function') return false;
  return ADMIN_MANAGEMENT_PERMISSIONS.some((permission) => {
    try {
      return hasPermission(permission) === true;
    } catch {
      return false;
    }
  });
}
