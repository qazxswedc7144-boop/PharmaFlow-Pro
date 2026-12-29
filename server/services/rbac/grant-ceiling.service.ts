import { AuthorizationService } from './authorization.service.js';
import { PolicyEngine } from './policy.engine.js';
import { UserIdentityContext } from './types.js';
import { prisma } from '../../database/prisma.js';
import { PermissionService } from './permission.service.js';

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


const OWNER_SELF_OPERATIONAL_PERMISSION_ALLOWLIST = new Set<string>([
  "sales.invoice.view","sales.invoice.create","sales.invoice.update","sales.invoice.export","sales.pos.access",
  "purchases.invoice.view","purchases.invoice.create","purchases.invoice.update","purchases.invoice.export",
  "inventory.product.view","inventory.product.create","inventory.product.update","inventory.batch.view","inventory.audit.view","inventory.transfer.create",
  "accounting.journal.view","accounting.account.view","accounting.voucher.view","accounting.voucher.create","accounting.voucher.update",
  "reports.view","reports.branch.view","reports.export","reports.export.pdf","reports.export.excel","reports.financial.view","reports.inventory.view","reports.customer.view","reports.supplier.view","reports.aging.view",
  "partners.view","partners.directory.view","partners.customer.view","partners.customer.create","partners.customer.update","partners.supplier.view","partners.supplier.create","partners.supplier.update","partners.partner.view","partners.partner.create","partners.partner.update"
]);
const OWNER_RECOVERY_PERMISSION_KEYS = ["users.permissions.override","users.roles.manage"] as const;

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


  static isOwnerSelfOperationalPermissionAllowed(permissionKey: string): boolean {
    return OWNER_SELF_OPERATIONAL_PERMISSION_ALLOWLIST.has(permissionKey);
  }

  static async assertActorCanManageSelfOperationalPermissions(
    actor: UserIdentityContext,
    tenantId: string,
    requestedPermissions: readonly string[],
    tx?: any,
    allowRecoveryKeys = false
  ): Promise<"OWNER" | "PLATFORM_OWNER"> {
    if (!actor?.userId || !tenantId || !tx) {
      throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "A verified active owner and transaction are required.");
    }
    if (typeof tx.$queryRawUnsafe !== "function") {
      throw new GrantCeilingError(409, "OWNER_RECOVERY_LOCK_UNAVAILABLE", "Owner recovery lock is unavailable.");
    }
    await tx.$queryRawUnsafe('SELECT "id" FROM "tenants" WHERE "id" = $1 FOR UPDATE', tenantId);

    const persistedActor = await tx.user.findUnique({ where: { id: actor.userId }, select: { role: true, isActive: true } });
    const membership = await tx.tenantUser.findUnique({
      where: { tenantId_userId: { tenantId, userId: actor.userId } },
      select: { role: true, isActive: true }
    });
    if (!persistedActor || persistedActor.isActive !== true || !membership || membership.isActive !== true) {
      throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "The acting account and tenant membership must both be active.");
    }
    const globalRole = String(persistedActor.role || "").trim().toUpperCase();
    const tenantRole = String(membership.role || "").trim().toUpperCase();
    const isPlatformOwner = globalRole === "PLATFORM_OWNER";
    if (!isPlatformOwner && tenantRole !== "OWNER") {
      throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "Only an active OWNER or PLATFORM_OWNER may change their own operational permission overrides.");
    }
    if (!Array.isArray(requestedPermissions)) {
      throw new GrantCeilingError(403, "SELF_PERMISSION_KEY_FORBIDDEN", "Self-service permissions must be an explicit allowlisted list.");
    }
    const tenantCatalog = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
    const invalid = [...new Set(requestedPermissions)].filter((key) =>
      typeof key !== "string" || key === "*" || key.startsWith("platform.") || !tenantCatalog.has(key) ||
      (!OWNER_SELF_OPERATIONAL_PERMISSION_ALLOWLIST.has(key) &&
        !(allowRecoveryKeys && OWNER_RECOVERY_PERMISSION_KEYS.includes(key as any)))
    );
    if (invalid.length > 0) {
      throw new GrantCeilingError(403, "SELF_PERMISSION_KEY_FORBIDDEN", "The requested permission is restricted from self-service changes.", invalid);
    }
    return isPlatformOwner ? "PLATFORM_OWNER" : "OWNER";
  }

  static async assertLastActiveOwnerRecoveryPermissions(
    tenantId: string,
    targetUserId: string,
    afterPermissions: PermissionSet,
    tx: any
  ): Promise<void> {
    if (!tenantId || !targetUserId || !tx?.tenantUser?.findMany || !tx?.user?.findUnique) {
      throw new GrantCeilingError(409, "LAST_ACTIVE_OWNER_PROTECTED", "Owner recovery state cannot be verified safely.");
    }
    const targetMembership = await tx.tenantUser.findUnique({
      where: { tenantId_userId: { tenantId, userId: targetUserId } },
      select: { role: true, isActive: true }
    });
    if (!targetMembership || targetMembership.isActive !== true || String(targetMembership.role || "").toUpperCase() !== "OWNER") return;

    const activeOwners = await tx.tenantUser.findMany({
      where: { tenantId, role: "OWNER", isActive: true },
      select: { userId: true }
    });
    let ownersWithRecovery = 0;
    for (const owner of activeOwners || []) {
      const persisted = await tx.user.findUnique({ where: { id: owner.userId }, select: { isActive: true } });
      if (!persisted || persisted.isActive !== true) continue;
      let effective: Set<string>;
      if (owner.userId === targetUserId) {
        effective = asPermissionSet(afterPermissions);
      } else {
        const branch = await tx.branchUser?.findFirst?.({
          where: { tenantId, userId: owner.userId, branch: { tenantId, isActive: true } },
          orderBy: { isDefault: "desc" }, select: { branchId: true }
        });
        effective = await AuthorizationService.getUserEffectivePermissions(
          tenantId, owner.userId, null, branch?.branchId || null, { tx, bypassCache: true }
        );
      }
      if (OWNER_RECOVERY_PERMISSION_KEYS.every((key) => effective.has(key))) ownersWithRecovery += 1;
    }
    if (ownersWithRecovery < 1) {
      throw new GrantCeilingError(409, "LAST_ACTIVE_OWNER_PROTECTED", "At least one active OWNER must retain both users.permissions.override and users.roles.manage.");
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
