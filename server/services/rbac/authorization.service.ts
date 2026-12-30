import { UserIdentityContext, AuthorizationEvaluationContext } from './types.js';
import { PermissionService } from './permission.service.js';
import { PolicyEngine } from './policy.engine.js';
import { prisma } from '../../database/prisma.js';
import { resolveAuthenticatedRole } from '../auth/tenant-session-role.js';
import { getOpenTenantPermissionKeys, resolveTenantAccessMode } from './tenant-access-mode.js';
import {
  applyPermissionOverrides,
  hasEffectivePermission,
  isTenantPermissionKey
} from './authorization.policy.js';

export interface AuthorizationDecision {
  allowed: boolean;
  reason: string;
}

const PLATFORM_ROLES = new Set(['PLATFORM_OWNER', 'SUPER_ADMIN']);

function normalizeRole(role: unknown): string {
  return String(role || '').trim().toUpperCase();
}

function dateVersion(value: unknown): string {
  if (value instanceof Date) return String(value.getTime());
  if (value) {
    const parsed = new Date(String(value));
    if (Number.isFinite(parsed.getTime())) return String(parsed.getTime());
  }
  return '0';
}

export class AuthorizationService {
  /**
   * Resolve the actor's tenant role from the active database membership.
   * The JWT role is intentionally not used as the source of authority.
   */
  static async getTrustedTenantRole(tenantId: string, userId: string): Promise<string> {
    if (!tenantId || !userId) throw new Error('AUTHORIZATION_CONTEXT_REQUIRED');
    const [user, membership, activeMembershipCount] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { role: true, isActive: true } }),
      prisma.tenantUser.findUnique({
        where: { tenantId_userId: { tenantId, userId } },
        select: { role: true, isActive: true }
      }),
      prisma.tenantUser.count({ where: { userId, isActive: true, tenant: { isActive: true } } })
    ]);
    if (!user || user.isActive !== true) throw new Error('AUTHORIZATION_USER_INVALID_OR_INACTIVE');
    if (!membership) throw new Error('TENANT_MEMBERSHIP_REQUIRED');
    if (membership.isActive !== true) throw new Error('TENANT_MEMBERSHIP_INACTIVE');
    const resolvedRole = resolveAuthenticatedRole(normalizeRole(user.role), normalizeRole(membership.role), activeMembershipCount);
    const tenantRole = PLATFORM_ROLES.has(normalizeRole(resolvedRole))
      ? normalizeRole(membership.role)
      : normalizeRole(resolvedRole);
    if (!tenantRole || PLATFORM_ROLES.has(tenantRole)) throw new Error('TENANT_ROLE_INVALID');
    return tenantRole;
  }

  static async hasExplicitTenantPermissionDeny(tenantId: string, userId: string, permissionKey: string): Promise<boolean> {
    const overrides = await prisma.userPermissionOverride.findMany({
      where: { tenantId, userId, effect: 'DENY' },
      include: { permission: true }
    });
    return overrides.some((record: any) => record.permission?.key === permissionKey);
  }

  /**
   * Tenant-level branch assignment avoids requiring BranchUser membership in
   * the destination branch. Explicit DENY overrides remain authoritative.
   */
  static async canAssignUserToBranch(user: UserIdentityContext | undefined | null, tenantId: string): Promise<boolean> {
    if (!user?.userId || !tenantId || (user.tenantId && user.tenantId !== tenantId)) return false;
    const actorRole = await this.getTrustedTenantRole(tenantId, user.userId);
    if (['OWNER', 'TENANT_ADMIN', 'ADMIN'].includes(actorRole)) {
      return !(await this.hasExplicitTenantPermissionDeny(tenantId, user.userId, 'users.branch.assign'));
    }
    return this.can(user, 'users.branch.assign', { tenantId, branchId: null });
  }

  static async getUserEffectivePermissions(
    tenantId: string,
    userId: string,
    _baseRole?: string | null,
    branchId?: string | null,
    options?: { tx?: any; bypassCache?: boolean }
  ): Promise<Set<string>> {
    const db = options?.tx ?? prisma;
    const skipCache = options?.bypassCache === true || Boolean(options?.tx);
    if (!tenantId || !userId) {
      throw new Error('AUTHORIZATION_CONTEXT_REQUIRED');
    }

    const user = await db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        isActive: true,
        version: true,
        updatedAt: true
      }
    });

    if (!user || user.isActive !== true) {
      throw new Error('AUTHORIZATION_USER_INVALID_OR_INACTIVE');
    }

    const membership = await db.tenantUser.findUnique({
      where: {
        tenantId_userId: { tenantId, userId }
      },
      select: {
        role: true,
        isActive: true,
        updatedAt: true
      }
    });

    if (!membership) {
      throw new Error('TENANT_MEMBERSHIP_REQUIRED');
    }
    if (membership.isActive !== true) {
      throw new Error('TENANT_MEMBERSHIP_INACTIVE');
    }

    const activeMembershipCount = await db.tenantUser.count({
      where: {
        userId,
        isActive: true,
        tenant: { isActive: true }
      }
    });

    const resolvedRole = resolveAuthenticatedRole(
      normalizeRole(user.role),
      normalizeRole(membership.role),
      activeMembershipCount
    );

    const tenantRole = PLATFORM_ROLES.has(normalizeRole(resolvedRole))
      ? normalizeRole(membership.role)
      : normalizeRole(resolvedRole);

    if (!tenantRole || PLATFORM_ROLES.has(tenantRole)) {
      throw new Error('TENANT_ROLE_INVALID');
    }

    // Determine the access mode from authoritative, tenant-scoped database records.
    // The first TENANT_ADMIN/ADMIN membership is the tenant's primary owner
    // for legacy tenants created before the explicit OWNER role was introduced.
    const [tenantUserCount, tenantBranchCount, firstTenantMembership] = await Promise.all([
      db.tenantUser.count({ where: { tenantId } }),
      db.branch.count({ where: { tenantId } }),
      db.tenantUser.findFirst({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
        select: { userId: true, role: true }
      })
    ]);
    const isPrimaryTenantOwner =
      firstTenantMembership?.userId === userId &&
      ['TENANT_ADMIN', 'ADMIN', 'OWNER'].includes(normalizeRole(firstTenantMembership?.role));
    const tenantAccessMode = resolveTenantAccessMode({
      tenantRole,
      isTenantOwner: isPrimaryTenantOwner,
      tenantUserCount,
      branchCount: tenantBranchCount
    });

    let branchMembership: { updatedAt?: Date } | null = null;
    const scopedBranchId = branchId || null;

    if (scopedBranchId) {
      const branch = await db.branch.findFirst({
        where: {
          id: scopedBranchId,
          tenantId,
          isActive: true
        },
        select: { id: true }
      });

      if (!branch) {
        throw new Error('BRANCH_NOT_FOUND_OR_INACTIVE');
      }

      branchMembership = await db.branchUser.findFirst({
        where: {
          userId,
          tenantId,
          branchId: scopedBranchId
        },
        select: { updatedAt: true }
      });

      if (!branchMembership) {
        throw new Error('BRANCH_MEMBERSHIP_REQUIRED');
      }
    }

    const scopeVersion = [
      String(user.version ?? 0),
      dateVersion(user.updatedAt),
      dateVersion(membership.updatedAt),
      dateVersion(branchMembership?.updatedAt),
      String(tenantUserCount),
      String(tenantBranchCount),
      tenantAccessMode
    ].join(':');

    const cached = skipCache
      ? null
      : PermissionService.getCachedPermissions(
          tenantId,
          userId,
          scopedBranchId,
          scopeVersion
        );

    if (cached) {
      return new Set(cached.permissions);
    }

    const effectivePermissions = new Set<string>();
    const rolesCollected: string[] = [tenantRole];

    // OWNER and the initial single-user tenant receive all tenant-scoped
    // permissions explicitly. Platform permissions and wildcard grants remain excluded.
    const openTenantPermissionKeys = getOpenTenantPermissionKeys(
      tenantAccessMode,
      PermissionService.getAllPermissions().map((permission) => permission.key)
    );
    for (const key of openTenantPermissionKeys) {
      // Inventory valuation overrides are privileged exceptions even for the
      // initial tenant owner/open-tenant bootstrap mode; grant only via an
      // explicit user override or an explicitly assigned custom role.
      if (key !== "inventory.return.cost.override") {
        effectivePermissions.add(key);
      }
    }

    for (const permission of PermissionService.getSystemRolePermissions(tenantRole)) {
      if (isTenantPermissionKey(permission)) {
        effectivePermissions.add(permission);
      }
    }

    const userRoles = await db.userRole.findMany({
      where: {
        userId,
        tenantId,
        ...(scopedBranchId
          ? { OR: [{ branchId: null }, { branchId: scopedBranchId }] }
          : { branchId: null })
      },
      include: {
        role: {
          include: {
            permissions: {
              include: { permission: true }
            }
          }
        }
      }
    });

    for (const assignment of userRoles) {
      const role = assignment.role;

      if (!role) {
        throw new Error('ASSIGNED_ROLE_NOT_FOUND');
      }

      if (role.tenantId !== tenantId && role.tenantId !== null) {
        throw new Error('CROSS_TENANT_ROLE_FORBIDDEN');
      }

      if (role.tenantId === null && role.isSystemRole !== true) {
        throw new Error('UNTRUSTED_GLOBAL_ROLE_FORBIDDEN');
      }

      rolesCollected.push(role.name);

      for (const rolePermission of role.permissions || []) {
        const key = rolePermission.permission?.key;

        if (typeof key === 'string' && isTenantPermissionKey(key)) {
          effectivePermissions.add(key);
        }
      }
    }

    const databaseOverrides = await db.userPermissionOverride.findMany({
      where: { userId, tenantId },
      include: { permission: true }
    });

    const overrides = databaseOverrides
      .filter((record: any) => {
        return typeof record.permission?.key === 'string' &&
          isTenantPermissionKey(record.permission.key) &&
          (record.effect === 'ALLOW' || record.effect === 'DENY');
      })
      .map((record: any) => ({
        permissionKey: record.permission.key as string,
        effect: record.effect as 'ALLOW' | 'DENY'
      }));

    const finalPermissions = applyPermissionOverrides(
      effectivePermissions,
      overrides
    );

    if (!skipCache) {
      PermissionService.setCachedPermissions(
        tenantId,
        userId,
        finalPermissions,
        rolesCollected,
        scopedBranchId ? [scopedBranchId] : [],
        scopedBranchId,
        scopeVersion
      );
    }

    return new Set(finalPermissions);
  }

  static async evaluate(
    user: UserIdentityContext | undefined | null,
    permissionKey: string,
    context?: AuthorizationEvaluationContext
  ): Promise<AuthorizationDecision> {
    if (!user) {
      return { allowed: false, reason: 'UNAUTHENTICATED' };
    }

    if (!user.userId || !permissionKey || permissionKey === '*') {
      return { allowed: false, reason: 'INVALID_AUTHORIZATION_REQUEST' };
    }

    if (user.isActive === false) {
      return { allowed: false, reason: 'USER_INACTIVE' };
    }

    try {
      // Emergency reset is a platform-scoped capability, not a tenant permission.
      // Verify the persisted global role directly; never infer it from TenantUser.role.
      if (permissionKey.startsWith('platform.') || permissionKey === 'system.admin_reset') {
        const platformUser = await prisma.user.findUnique({
          where: { id: user.userId },
          select: { role: true, isActive: true }
        });

        if (!platformUser || platformUser.isActive !== true) {
          return { allowed: false, reason: 'PLATFORM_USER_INVALID_OR_INACTIVE' };
        }

        const globalRole = normalizeRole(platformUser.role);
        const allowed = PLATFORM_ROLES.has(globalRole);

        return {
          allowed,
          reason: allowed
            ? 'VERIFIED_PLATFORM_ROLE'
            : 'PLATFORM_ROLE_REQUIRED'
        };
      }

      const tenantId = context?.tenantId || user.tenantId || null;

      if (!tenantId) {
        return { allowed: false, reason: 'TENANT_REQUIRED' };
      }

      if (user.tenantId && user.tenantId !== tenantId) {
        return { allowed: false, reason: 'CROSS_TENANT_ACCESS_FORBIDDEN' };
      }

      const branchId = context && Object.prototype.hasOwnProperty.call(context, 'branchId')
        ? context.branchId || null
        : user.branchId || null;

      const effectivePermissions = await this.getUserEffectivePermissions(
        tenantId,
        user.userId,
        null,
        branchId
      );

      const allowed = hasEffectivePermission(
        effectivePermissions,
        permissionKey
      );

      return {
        allowed,
        reason: allowed
          ? `VERIFIED_PERMISSION:${permissionKey}`
          : `PERMISSION_DENIED:${permissionKey}`
      };
    } catch (error) {
      console.warn(
        '[AuthorizationService] Authorization failed closed:',
        error instanceof Error ? error.message : String(error)
      );

      return {
        allowed: false,
        reason: 'AUTHORIZATION_VERIFICATION_FAILED'
      };
    }
  }

  static async resolveDefaultBranchId(tenantId: string, userId: string): Promise<string | null> {
    if (!tenantId || !userId) return null;

    const assignment = await prisma.branchUser.findFirst({
      where: {
        tenantId,
        userId,
        isDefault: true,
        branch: {
          tenantId,
          isActive: true
        }
      },
      select: { branchId: true }
    });

    return assignment?.branchId || null;
  }

  static async can(
    user: UserIdentityContext | undefined | null,
    permissionKey: string,
    context?: AuthorizationEvaluationContext
  ): Promise<boolean> {
    const decision = await this.evaluate(user, permissionKey, context);
    return decision.allowed;
  }

  static async canAny(
    user: UserIdentityContext | undefined | null,
    permissionKeys: string[],
    context?: AuthorizationEvaluationContext
  ): Promise<boolean> {
    if (!user || !Array.isArray(permissionKeys) || permissionKeys.length === 0) {
      return false;
    }

    for (const key of permissionKeys) {
      if (await this.can(user, key, context)) {
        return true;
      }
    }

    return false;
  }

  static async canAll(
    user: UserIdentityContext | undefined | null,
    permissionKeys: string[],
    context?: AuthorizationEvaluationContext
  ): Promise<boolean> {
    if (!user || !Array.isArray(permissionKeys) || permissionKeys.length === 0) {
      return false;
    }

    for (const key of permissionKeys) {
      if (!(await this.can(user, key, context))) {
        return false;
      }
    }

    return true;
  }

  static hasRole(
    user: UserIdentityContext | undefined | null,
    roleName: string
  ): boolean {
    if (!user) return false;

    const target = roleName.toUpperCase();

    if ((user.role || '').toUpperCase() === target) return true;

    return Boolean(
      user.roles?.some(role => role.toUpperCase() === target)
    );
  }

  static canAccessBranch(
    user: UserIdentityContext,
    branchId?: string | null
  ): boolean {
    return PolicyEngine.canAccessBranch(user, branchId);
  }

  static canManageUser(
    actor: UserIdentityContext,
    targetRole?: string | null
  ): boolean {
    return PolicyEngine.canManageUser(actor, targetRole);
  }
}
