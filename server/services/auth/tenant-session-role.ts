const PLATFORM_ROLE_NAMES = new Set(["PLATFORM_OWNER", "SUPER_ADMIN"]);

/**
 * Resolve the role claim for an authenticated tenant session.
 * Platform authority remains global; ordinary tenant sessions use TenantUser.role.
 */
export function resolveAuthenticatedRole(
  globalRole: string | null | undefined,
  tenantRole: string | null | undefined,
  activeMembershipCount: number,
): string | null {
  const normalizedGlobalRole = String(globalRole || "").trim().toUpperCase();
  const normalizedTenantRole = String(tenantRole || "").trim().toUpperCase();

  // Platform roles are global identities, never valid TenantUser roles.
  if (!normalizedTenantRole || PLATFORM_ROLE_NAMES.has(normalizedTenantRole)) return null;

  // An explicitly unassigned tenant membership must never inherit User.role.
  if (normalizedTenantRole === "NO_ACCESS" || normalizedTenantRole === "UNASSIGNED") return "NO_ACCESS";
  if (PLATFORM_ROLE_NAMES.has(normalizedGlobalRole)) return normalizedGlobalRole;

  // Keep AuthorizationService's legacy STAFF compatibility rule identical:
  // only a single-membership account may inherit its non-platform User.role.
  if (normalizedTenantRole === "STAFF" && activeMembershipCount === 1 && normalizedGlobalRole) {
    return normalizedGlobalRole;
  }
  return normalizedTenantRole;
}
