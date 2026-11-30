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

export class AuthorizationService {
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
    branchId?: string | null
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
          user: { select: { version: true } },
        },
      });
      if (!membership || !membership.role?.trim()) {
        throw new Error("RBAC_TARGET_MEMBERSHIP_MISSING_OR_INACTIVE");
      }

      const baseRole = membership.role.toUpperCase().trim();
      const version = `${membership.user.version}:${membership.updatedAt.getTime()}`;
      const cached = PermissionService.getCachedPermissions(tenantId, userId, baseRole, version, branchId);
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
          ...(branchId ? { OR: [{ branchId: null }, { branchId }] } : { branchId: null }),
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
      return new Set(effectivePermissions);
    } catch (error) {
      // Never return partial permissions or use an in-memory fallback.
      console.error("[AuthService] Effective permission resolution failed closed:", error);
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

    // 1. Platform Owner Wildcard Access
    if (roleUpper === 'PLATFORM_OWNER' || roleUpper === 'SUPER_ADMIN') {
      return { allowed: true, reason: "Platform Owner Wildcard Access (*)" };
    }

    // 2. Strict Platform Domain Protection: Any platform.* permission requires PLATFORM_OWNER or explicit override
    if (permissionKey.startsWith('platform.')) {
      // Check if user has explicit override or explicit permission in claims
      if (user.permissions && Array.isArray(user.permissions)) {
        if (user.permissions.includes('*') || user.permissions.includes(permissionKey)) {
          return { allowed: true, reason: "Platform permission present in user claims token" };
        }
      }
      return { allowed: false, reason: "Access Denied: Platform control plane operations are reserved exclusively for Platform Owners" };
    }

    // 3. Tenant Boundary & Membership Verification
    const tenantId = (context?.tenantId || user.tenantId || 'default-tenant') as string;
    if (!context?.tenantId && !user.tenantId) {
      return { allowed: false, reason: "TENANT_REQUIRED: Tenant context is required for tenant operations" };
    }
    if (context?.tenantId && user.tenantId && context.tenantId !== user.tenantId) {
      return { allowed: false, reason: "Cross-tenant access forbidden" };
    }
    if (!user.tenantId && roleUpper !== 'PLATFORM_OWNER' && roleUpper !== 'SUPER_ADMIN') {
      return { allowed: false, reason: "User has no verified tenant membership" };
    }

    // 4. Branch Level Security Check
    if (context?.branchId && !PolicyEngine.canAccessBranch(user, context.branchId)) {
      return { allowed: false, reason: `Branch access violation for branch ${context.branchId}` };
    }

    // 5. Resolve all database-backed permission sources before considering claims.
    // Any lookup failure is a denial; claims must not bypass unavailable RBAC data.
    let overrides: Awaited<ReturnType<typeof RoleService.getUserPermissionOverrides>>;
    let effective: Set<string>;
    try {
      overrides = await RoleService.getUserPermissionOverrides(tenantId, user.userId);
      effective = await this.getUserEffectivePermissions(tenantId, user.userId, undefined, context?.branchId);
    } catch (error) {
      console.error("[AuthService] Authorization data unavailable; denying:", error);
      return { allowed: false, reason: "RBAC_PERMISSION_DATA_UNAVAILABLE" };
    }

    const specificOverride = overrides.find(o => o.permissionKey === permissionKey);
    if (specificOverride?.effect === 'DENY') {
      return { allowed: false, reason: `Explicit DENY override for ${permissionKey}` };
    }
    if (specificOverride?.effect === 'ALLOW') {
      return { allowed: true, reason: `Explicit User Override (ALLOW) for ${permissionKey}` };
    }

    // 6. Explicit user permissions array if already attached. Database RBAC
    // sources above have already been verified successfully.
    if (user.permissions && Array.isArray(user.permissions)) {
      if (user.permissions.includes('*') || user.permissions.includes(permissionKey)) {
        return { allowed: true, reason: "Permission present in user claims token" };
      }
    }

    // 7. Compute effective permissions from roles
    if (effective.has('*') || effective.has(permissionKey)) {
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
