// server/services/rbac/authorization.service.ts
import { UserIdentityContext, AuthorizationEvaluationContext } from './types.js';
import { PermissionService } from './permission.service.js';
import { RoleService } from './role.service.js';
import { PolicyEngine } from './policy.engine.js';
import { prisma } from '../../database/prisma.js';

export interface AuthorizationDecision {
  allowed: boolean;
  reason: string;
}

export interface TrustedAuthorizationSnapshot {
  readonly userId: string;
  readonly tenantId: string;
  readonly branchId: string | null;
  readonly permissions: readonly string[];
}

interface TrustedAuthorizationSnapshotRecord {
  userId: string;
  tenantId: string;
  branchId: string | null;
  permissions: Set<string>;
}

const trustedAuthorizationSnapshots = new WeakMap<object, TrustedAuthorizationSnapshotRecord>();

function getTrustedSnapshotRecord(
  snapshot: unknown,
  scope: { userId: string; tenantId: string; branchId?: string | null },
): TrustedAuthorizationSnapshotRecord {
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error("RBAC_AUTHORIZATION_SNAPSHOT_INVALID");
  }
  const record = trustedAuthorizationSnapshots.get(snapshot);
  if (!record) throw new Error("RBAC_AUTHORIZATION_SNAPSHOT_INVALID");

  const branchId = scope.branchId || null;
  const issuedSnapshot = snapshot as TrustedAuthorizationSnapshot;
  if (
    record.userId !== scope.userId ||
    record.tenantId !== scope.tenantId ||
    record.branchId !== branchId ||
    issuedSnapshot.userId !== record.userId ||
    issuedSnapshot.tenantId !== record.tenantId ||
    issuedSnapshot.branchId !== record.branchId
  ) {
    throw new Error("RBAC_AUTHORIZATION_SNAPSHOT_SCOPE_MISMATCH");
  }
  return record;
}

export class AuthorizationService {
  /**
   * Issues a process-local snapshot only after database-backed permission resolution succeeds.
   * The existing Set API remains available to callers that do not need a trusted snapshot.
   */
  static async createTrustedAuthorizationSnapshot(
    tenantId: string,
    userId: string,
    untrustedBaseRole?: string | null,
    branchId?: string | null,
    options: { allowCrossBranchSync?: boolean; bypassCache?: boolean } = {},
  ): Promise<TrustedAuthorizationSnapshot> {
    const permissions = await this.getUserEffectivePermissions(
      tenantId,
      userId,
      untrustedBaseRole,
      branchId,
      options,
    );
    const normalizedBranchId = branchId || null;
    const snapshot = Object.freeze({
      userId,
      tenantId,
      branchId: normalizedBranchId,
      permissions: Object.freeze(Array.from(permissions)),
    });
    trustedAuthorizationSnapshots.set(snapshot, {
      userId,
      tenantId,
      branchId: normalizedBranchId,
      permissions: new Set(permissions),
    });
    return snapshot;
  }

  static assertTrustedAuthorizationSnapshot(
    snapshot: unknown,
    scope: { userId: string; tenantId: string; branchId?: string | null },
  ): void {
    getTrustedSnapshotRecord(snapshot, scope);
  }

  static hasTrustedSnapshotPermission(
    snapshot: unknown,
    scope: { userId: string; tenantId: string; branchId?: string | null },
    permission: string,
  ): boolean {
    return getTrustedSnapshotRecord(snapshot, scope).permissions.has(permission);
  }

  /**
   * Resolves the full set of effective permissions for a user within a tenant.
   * Order of evaluation:
   * 1. Cache hit (TTL 10m)
   * 2. Direct system role permissions
   * 3. Custom assigned role permissions (aggregated)
   * 4. User permission overrides (ALLOW / DENY - DENY takes precedence)
   */
  static async getUserEffectivePermissions(
    tenantId: string,
    userId: string,
    _untrustedBaseRole?: string | null,
    branchId?: string | null,
    options: { allowCrossBranchSync?: boolean; bypassCache?: boolean } = {},
  ): Promise<Set<string>> {
    // TenantUser.role is the authoritative role inside this tenant.
    // User.role is a global account attribute and must not cross tenant boundaries.
    try {
      const membership = await prisma.tenantUser.findFirst({
        where: {
          tenantId,
          userId,
          user: { isActive: true },
        },
        select: {
          role: true,
          updatedAt: true,
          tenant: { select: { updatedAt: true } },
          user: { select: { version: true, role: true } },
        },
      });
      if (!membership || !membership.role?.trim()) {
        throw new Error("RBAC_TARGET_MEMBERSHIP_MISSING_OR_INACTIVE");
      }

      let baseRole = membership.role.toUpperCase().trim();
      // Backward compatibility: /api/auth/register stores TenantUser.role=STAFF
      // while the selected legacy system role remains on User.role. Honor that
      // legacy role only for a single-tenant account; multi-tenant users must
      // receive tenant-specific roles to prevent global-role propagation.
      if (baseRole === "STAFF") {
        const activeMembershipCount = await prisma.tenantUser.count({
          where: { userId, user: { isActive: true } },
        });
        const legacyRole = String(membership.user.role || "").toUpperCase().trim();
        if (activeMembershipCount === 1 && legacyRole && legacyRole !== "PLATFORM_OWNER" && legacyRole !== "SUPER_ADMIN") {
          baseRole = legacyRole;
        }
      }
      // Platform authority belongs to the global User record, never to a
      // tenant membership string.
      // A platform identity is not a tenant role. Tenant operations require
      // an explicit operational role recorded on TenantUser.
      if (baseRole === "PLATFORM_OWNER" || baseRole === "SUPER_ADMIN") {
        throw new Error("RBAC_PLATFORM_ROLE_NOT_TENANT_ROLE");
      }
      let hasBranchMembership = false;
      if (branchId) {
        const branch = await prisma.branch.findFirst({
          where: { id: branchId, tenantId, isActive: true },
          select: { id: true },
        });
        if (!branch) throw new Error("RBAC_BRANCH_NOT_IN_TENANT");
        const branchMembership = await prisma.branchUser.findFirst({
          where: { tenantId, userId, branchId },
          select: { branchId: true },
        });
        hasBranchMembership = Boolean(branchMembership);
        if (!hasBranchMembership && !options.allowCrossBranchSync) {
          throw new Error("RBAC_BRANCH_MEMBERSHIP_REQUIRED");
        }
      }
      // Tenant.updatedAt is bumped transactionally by every RBAC mutation.
      // Including it in the cache key invalidates warm-instance caches across
      // Vercel/serverless workers, not only the process that performed the write.
      const version = `${membership.user.version}:${membership.updatedAt.getTime()}:${membership.tenant.updatedAt.getTime()}`;
      const canUseCache = !options.bypassCache && (!branchId || hasBranchMembership);
      const cached = canUseCache
        ? PermissionService.getCachedPermissions(tenantId, userId, baseRole, version, branchId)
        : null;
      if (cached) return new Set(cached.permissions);

      const effectivePermissions = new Set<string>();
      const rolesCollected: string[] = [baseRole];
      for (const permission of PermissionService.getSystemRolePermissions(baseRole)) {
        effectivePermissions.add(permission);
      }

      // Read all permission inputs directly from PostgreSQL. RoleService has
      // legacy in-memory fallbacks; those are intentionally bypassed here.
      const userRoles = await prisma.userRole.findMany({
        where: {
          tenantId,
          userId,
          ...(branchId && hasBranchMembership
            ? { OR: [{ branchId: null }, { branchId }] }
            : { branchId: null }),
        },
        include: {
          role: {
            include: { permissions: { include: { permission: true } } },
          },
        },
      });
      for (const userRole of userRoles) {
        if (!userRole.role || userRole.role.tenantId !== tenantId) {
          throw new Error("RBAC_ASSIGNED_ROLE_MISSING_OR_CROSS_TENANT");
        }
        rolesCollected.push(userRole.role.name);
        for (const rolePermission of userRole.role.permissions) {
          if (!rolePermission.permission?.key) {
            throw new Error("RBAC_ROLE_PERMISSION_DATA_INVALID");
          }
          effectivePermissions.add(rolePermission.permission.key);
        }
      }

      const overrides = await prisma.userPermissionOverride.findMany({
        where: { tenantId, userId },
        include: { permission: true },
      });
      for (const override of overrides) {
        const permissionKey = override.permission?.key;
        if (!permissionKey) throw new Error("RBAC_OVERRIDE_PERMISSION_DATA_INVALID");
        if (override.effect === "ALLOW") effectivePermissions.add(permissionKey);
        else if (override.effect === "DENY") effectivePermissions.delete(permissionKey);
      }

      // A missing BranchUser may be bypassed only for an explicitly granted
      // sync.all_branches permission, and only when the caller opted into the
      // Sync/Replication authorization path. It never creates other grants.
      if (branchId && !hasBranchMembership && !effectivePermissions.has("sync.all_branches")) {
        throw new Error("RBAC_BRANCH_MEMBERSHIP_REQUIRED");
      }

      if (canUseCache) {
        PermissionService.setCachedPermissions(
          tenantId,
          userId,
          effectivePermissions,
          rolesCollected,
          [],
          baseRole,
          version,
          branchId,
        );
      }
      return new Set(effectivePermissions);
    } catch (error) {
      // Preserve explicit scope failures; all other database/RBAC failures fail closed.
      console.error("[AuthService] Effective permission resolution failed closed:", error);
      if (error instanceof Error && [
        "RBAC_BRANCH_NOT_IN_TENANT",
        "RBAC_BRANCH_MEMBERSHIP_REQUIRED",
        "RBAC_TARGET_MEMBERSHIP_MISSING_OR_INACTIVE",
        "RBAC_PLATFORM_ROLE_NOT_TENANT_ROLE",
      ].includes(error.message)) {
        throw error;
      }
      throw new Error("RBAC_PERMISSION_DATA_UNAVAILABLE");
    }
  }

  /**
   * Resolve the database-backed source(s) for a permission without using the
   * permission cache. DENY/ALLOW overrides take precedence over role grants.
   */
  static async getPermissionSources(
    tenantId: string,
    userId: string,
    permissionKey: string,
    branchId?: string | null,
    allowCrossBranchSync = false,
  ): Promise<Array<{ type: string; roleName?: string; roleId?: string; scope?: string; effect?: string }>> {
    try {
      const membership = await prisma.tenantUser.findFirst({
        where: { tenantId, userId, user: { isActive: true } },
        select: { role: true, user: { select: { role: true } } },
      });
      if (!membership || !membership.role?.trim()) throw new Error("RBAC_TARGET_MEMBERSHIP_MISSING_OR_INACTIVE");

      let baseRole = membership.role.toUpperCase().trim();
      if (baseRole === "STAFF") {
        const activeMembershipCount = await prisma.tenantUser.count({
          where: { userId, user: { isActive: true } },
        });
        const legacyRole = String(membership.user.role || "").toUpperCase().trim();
        if (activeMembershipCount === 1 && legacyRole && legacyRole !== "PLATFORM_OWNER" && legacyRole !== "SUPER_ADMIN") {
          baseRole = legacyRole;
        }
      }
      if (baseRole === "PLATFORM_OWNER" || baseRole === "SUPER_ADMIN") {
        throw new Error("RBAC_PLATFORM_ROLE_NOT_TENANT_ROLE");
      }

      let hasBranchMembership = false;
      if (branchId) {
        const branch = await prisma.branch.findFirst({
          where: { id: branchId, tenantId, isActive: true },
          select: { id: true },
        });
        if (!branch) throw new Error("RBAC_BRANCH_NOT_IN_TENANT");
        hasBranchMembership = Boolean(await prisma.branchUser.findFirst({
          where: { tenantId, userId, branchId },
          select: { branchId: true },
        }));
        if (!hasBranchMembership && !allowCrossBranchSync) throw new Error("RBAC_BRANCH_MEMBERSHIP_REQUIRED");
      }

      const overrides = await prisma.userPermissionOverride.findMany({
        where: { tenantId, userId },
        include: { permission: true },
      });
      const override = overrides.find((item) => item.permission?.key === permissionKey);
      if (override) return [{ type: "USER_OVERRIDE", effect: override.effect }];

      const sources: Array<{ type: string; roleName?: string; roleId?: string; scope?: string }> = [];
      if (PermissionService.getSystemRolePermissions(baseRole).includes(permissionKey)) {
        sources.push({ type: "SYSTEM_ROLE", roleName: baseRole, scope: "TENANT" });
      }

      const bindings = await prisma.userRole.findMany({
        where: {
          tenantId,
          userId,
          ...(branchId && hasBranchMembership
            ? { OR: [{ branchId: null }, { branchId }] }
            : { branchId: null }),
        },
        include: { role: { include: { permissions: { include: { permission: true } } } } },
      });
      for (const binding of bindings) {
        if (!binding.role || binding.role.tenantId !== tenantId) throw new Error("RBAC_ASSIGNED_ROLE_MISSING_OR_CROSS_TENANT");
        const granted = binding.role.permissions.some((entry) => entry.permission?.key === permissionKey);
        if (granted) {
          sources.push({
            type: "ASSIGNED_ROLE",
            roleName: binding.role.name,
            roleId: binding.roleId,
            scope: binding.branchId ? "BRANCH" : "TENANT",
          });
        }
      }
      return sources;
    } catch (error) {
      console.error("[AuthService] Permission source lookup failed closed:", error);
      throw new Error("RBAC_PERMISSION_DATA_UNAVAILABLE");
    }
  }

  /**
   * Detailed evaluation of authorization decision with reasoning.
   */
  static async evaluate(
    user: UserIdentityContext | undefined | null,
    permissionKey: string,
    context?: AuthorizationEvaluationContext
  ): Promise<AuthorizationDecision> {
    if (!user) {
      return { allowed: false, reason: "Unauthenticated context (No user provided)" };
    }
    if (user.isActive === false) {
      return { allowed: false, reason: "User account is deactivated" };
    }

    const roleUpper = (user.role || '').toUpperCase().trim();
    const isPlatformControlPermission =
      permissionKey.startsWith("platform.") || permissionKey === "system.admin_reset";

    // Platform authority is reloaded from PostgreSQL on every decision. JWT
    // role/permissions claims and tenant role mappings are not authoritative.
    let verifiedPlatformOwner = false;
    if (isPlatformControlPermission || roleUpper === "PLATFORM_OWNER" || roleUpper === "SUPER_ADMIN") {
      try {
        const platformIdentity = await prisma.user.findFirst({
          where: { id: user.userId, isActive: true },
          select: { role: true },
        });
        verifiedPlatformOwner = platformIdentity?.role === "PLATFORM_OWNER";
      } catch (error) {
        console.error("[AuthService] Platform identity lookup failed closed:", error);
        return { allowed: false, reason: "PLATFORM_IDENTITY_UNAVAILABLE" };
      }
    }

    if (isPlatformControlPermission) {
      return verifiedPlatformOwner
        ? { allowed: true, reason: "Verified platform identity from PostgreSQL" }
        : { allowed: false, reason: "PLATFORM_OWNER_REQUIRED" };
    }

    // Tenant operations require a tenant claim that matches the explicit
    // request context. No default tenant and no claim-only cross-tenant path.
    if (!user.tenantId) {
      return { allowed: false, reason: "TENANT_REQUIRED" };
    }
    if (context?.tenantId && context.tenantId !== user.tenantId) {
      return { allowed: false, reason: "CROSS_TENANT_ACCESS_FORBIDDEN" };
    }
    const tenantId = user.tenantId;

    // Branch ownership and BranchUser membership are revalidated by
    // getUserEffectivePermissions before branch-scoped assignments are read.
    // Without branch context, only tenant-wide role assignments are loaded.

    // Resolve all database-backed permission sources before making a decision.
    // Any lookup failure is a denial; claims must not bypass unavailable RBAC data.
    let overrides: Awaited<ReturnType<typeof RoleService.getUserPermissionOverrides>>;
    let effective: Set<string>;
    try {
      overrides = await RoleService.getUserPermissionOverrides(tenantId, user.userId);
      effective = await this.getUserEffectivePermissions(tenantId, user.userId, undefined, context?.branchId, {
        allowCrossBranchSync: context?.allowCrossBranchSync === true && permissionKey.startsWith("sync."),
        bypassCache: context?.bypassCache === true,
      });
    } catch (error) {
      console.error("[AuthService] Authorization data unavailable; denying:", error);
      if (error instanceof Error && error.message === "RBAC_BRANCH_MEMBERSHIP_REQUIRED") {
        return { allowed: false, reason: "RBAC_BRANCH_MEMBERSHIP_REQUIRED" };
      }
      if (error instanceof Error && error.message === "RBAC_BRANCH_NOT_IN_TENANT") {
        return { allowed: false, reason: "RBAC_BRANCH_NOT_IN_TENANT" };
      }
      if (error instanceof Error && [
        "RBAC_TARGET_MEMBERSHIP_REQUIRED",
        "RBAC_TARGET_MEMBERSHIP_MISSING_OR_INACTIVE",
      ].includes(error.message)) {
        return { allowed: false, reason: "RBAC_TARGET_MEMBERSHIP_REQUIRED" };
      }
      if (error instanceof Error && error.message === "RBAC_PLATFORM_ROLE_NOT_TENANT_ROLE") {
        return { allowed: false, reason: "RBAC_PLATFORM_ROLE_NOT_TENANT_ROLE" };
      }
      return { allowed: false, reason: "RBAC_PERMISSION_DATA_UNAVAILABLE" };
    }

    const specificOverride = overrides.find(o => o.permissionKey === permissionKey);
    if (specificOverride?.effect === 'DENY') {
      return { allowed: false, reason: `Explicit DENY override for ${permissionKey}` };
    }
    if (specificOverride?.effect === 'ALLOW') {
      return { allowed: true, reason: `Explicit User Override (ALLOW) for ${permissionKey}` };
    }

    // Claims are deliberately excluded from authorization. They may be stale,
    // copied from another tenant, or contain a wildcard. PostgreSQL RBAC is
    // the sole source for tenant permissions.
    if (effective.has(permissionKey)) {
      return { allowed: true, reason: `Permission granted via role matrix for ${permissionKey}` };
    }

    return { allowed: false, reason: `Insufficient permissions: missing ${permissionKey}` };
  }

  /**
   * Main authorization check returning boolean.
   */
  static async can(
    user: UserIdentityContext | undefined | null,
    permissionKey: string,
    context?: AuthorizationEvaluationContext
  ): Promise<boolean> {
    const decision = await this.evaluate(user, permissionKey, context);
    return decision.allowed;
  }

  /**
   * Evaluates if user has ANY of the specified permissions.
   */
  static async canAny(
    user: UserIdentityContext | undefined | null,
    permissionKeys: string[],
    context?: AuthorizationEvaluationContext
  ): Promise<boolean> {
    if (!user) return false;
    for (const key of permissionKeys) {
      if (await this.can(user, key, context)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates if user has ALL of the specified permissions.
   */
  static async canAll(
    user: UserIdentityContext | undefined | null,
    permissionKeys: string[],
    context?: AuthorizationEvaluationContext
  ): Promise<boolean> {
    if (!user) return false;
    for (const key of permissionKeys) {
      if (!(await this.can(user, key, context))) {
        return false;
      }
    }
    return true;
  }

  /**
   * Check user role membership.
   */
  static hasRole(user: UserIdentityContext | undefined | null, roleName: string): boolean {
    if (!user) return false;
    const target = roleName.toUpperCase();
    // This synchronous helper cannot consult PostgreSQL and cannot prove
    // privileged platform identity from JWT/identity claims.
    if (target === "PLATFORM_OWNER") return false;
    if ((user.role || '').toUpperCase() === target) return true;
    if (user.roles && user.roles.some(r => r.toUpperCase() === target)) return true;
    return false;
  }

  /**
   * Branch access helper.
   */
  static canAccessBranch(user: UserIdentityContext, branchId?: string | null): boolean {
    return PolicyEngine.canAccessBranch(user, branchId);
  }

  /**
   * Administrative management helper.
   */
  static canManageUser(actor: UserIdentityContext, targetRole?: string | null): boolean {
    return PolicyEngine.canManageUser(actor, targetRole);
  }
}
