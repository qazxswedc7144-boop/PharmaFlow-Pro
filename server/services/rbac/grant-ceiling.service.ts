import { AuthorizationService } from './authorization.service.js';
import { PolicyEngine } from './policy.engine.js';
import { UserIdentityContext } from './types.js';
import { prisma } from '../../database/prisma.js';

export type GrantCeilingStatusCode = 403 | 409;

export class GrantCeilingError extends Error {
  readonly statusCode: GrantCeilingStatusCode;
  readonly code: string;
  readonly missingPermissions?: string[];

  constructor(statusCode: GrantCeilingStatusCode, code: string, message: string, missingPermissions?: string[]) {
    super(message);
    this.name = 'GrantCeilingError';
    this.statusCode = statusCode;
    this.code = code;
    this.missingPermissions = missingPermissions;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

type PermissionSet = ReadonlySet<string> | readonly string[];

function asPermissionSet(value: PermissionSet): Set<string> {
  return value instanceof Set ? new Set(value) : new Set(value);
}

export class GrantCeilingService {
  static async getActorEffectivePermissions(
    actor: UserIdentityContext,
    tenantId: string,
    branchId?: string | null,
    tx?: any
  ): Promise<Set<string>> {
    if (!actor?.userId || !tenantId) {
      throw new GrantCeilingError(403, 'AUTHORIZATION_CONTEXT_REQUIRED', 'A verified actor and tenant context are required.');
    }

    // AuthorizationService resolves platform global roles against the persisted user
    // record, then computes this tenant's live permissions without cache.
    return AuthorizationService.getUserEffectivePermissions(
      tenantId,
      actor.userId,
      null,
      branchId,
      { tx, bypassCache: true }
    );
  }

  static async assertActorCanGrantPermissions(
    actor: UserIdentityContext,
    tenantId: string,
    requestedPermissions: readonly string[],
    branchId?: string | null,
    tx?: any
  ): Promise<void> {
    if (!Array.isArray(requestedPermissions)) {
      throw new GrantCeilingError(403, 'GRANT_CEILING_EXCEEDED', 'Requested permissions must be an explicit list.');
    }

    const actorPermissions = await this.getActorEffectivePermissions(actor, tenantId, branchId, tx);
    const missingPermissions = [...new Set(requestedPermissions)]
      .filter((permission) => typeof permission !== 'string' || !actorPermissions.has(permission))
      .sort();

    if (missingPermissions.length > 0) {
      throw new GrantCeilingError(403, 'GRANT_CEILING_EXCEEDED', 'The actor cannot grant permissions they do not effectively hold.', missingPermissions);
    }
  }

  static async assertActorCanManageTarget(
    actor: UserIdentityContext,
    targetUserId: string,
    targetRole: string | null | undefined,
    tenantId: string,
    tx?: any
  ): Promise<void> {
    if (!actor?.userId || !targetUserId || !tenantId) {
      throw new GrantCeilingError(403, 'AUTHORIZATION_CONTEXT_REQUIRED', 'A verified actor, target, and tenant context are required.');
    }

    if (actor.userId === targetUserId) {
      throw new GrantCeilingError(403, 'SELF_ESCALATION_FORBIDDEN', 'Users cannot change their own roles or permissions.');
    }

    const db = tx ?? prisma;
    const persistedActor = await db.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, isActive: true }
    });
    if (!persistedActor || persistedActor.isActive !== true) {
      throw new GrantCeilingError(403, 'ACTOR_INVALID_OR_INACTIVE', 'The acting user is not active.');
    }

    const globalRole = String(persistedActor.role || '').trim().toUpperCase();
    const policyActor = globalRole === 'PLATFORM_OWNER'
      ? { ...actor, role: 'PLATFORM_OWNER' }
      : actor;

    if (!PolicyEngine.canManageUserInTenant(policyActor, targetRole, tenantId)) {
      throw new GrantCeilingError(403, 'ROLE_HIERARCHY_FORBIDDEN', 'The actor is not permitted to manage the target role in this tenant.');
    }
  }

  static async assertNoPrivilegeGainAboveActor(
    actor: UserIdentityContext,
    targetUserId: string,
    tenantId: string,
    beforePermissions: PermissionSet,
    afterPermissions: PermissionSet,
    branchId?: string | null,
    tx?: any
  ): Promise<void> {
    if (!targetUserId || !tenantId) {
      throw new GrantCeilingError(403, 'AUTHORIZATION_CONTEXT_REQUIRED', 'A target user and tenant context are required.');
    }

    const before = asPermissionSet(beforePermissions);
    const after = asPermissionSet(afterPermissions);
    const gained = [...after].filter((permission) => !before.has(permission)).sort();
    if (gained.length === 0) return;

    const actorPermissions = await this.getActorEffectivePermissions(actor, tenantId, branchId, tx);
    const missingPermissions = gained.filter((permission) => !actorPermissions.has(permission));

    if (missingPermissions.length > 0) {
      throw new GrantCeilingError(403, 'GRANT_CEILING_EXCEEDED', 'The change would grant the target permissions the actor does not effectively hold.', missingPermissions);
    }
  }
}
