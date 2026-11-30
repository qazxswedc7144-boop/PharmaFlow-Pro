// server/services/rbac/role.service.ts
import { RoleDefinition, UserRoleBinding, UserPermissionOverrideItem } from './types.js';
import { PermissionService, SYSTEM_ROLE_PERMISSIONS } from './permission.service.js';
import { prisma } from '../../database/prisma.js';

export class RoleService {
  // In-memory backing store for local/fast fallback or preview environments
  private static inMemoryRoles = new Map<string, RoleDefinition>();

  // Bump a database-backed RBAC revision in the same transaction as every
  // permission mutation. Warm instances include Tenant.updatedAt in their
  // permission-cache key, so revocations propagate across serverless workers.
  private static async bumpTenantRbacRevision(tx: any, tenantId: string): Promise<void> {
    await tx.tenant.update({
      where: { id: tenantId },
      data: { updatedAt: new Date() },
    });
  }

  static {
    // Seed initial system roles in memory
    const systemRoleNames = Object.keys(SYSTEM_ROLE_PERMISSIONS);
    for (const name of systemRoleNames) {
      const id = `sys-role-${name.toLowerCase().replace(/_/g, '-')}`;
      this.inMemoryRoles.set(id, {
        id,
        tenantId: null,
        name,
        description: `دور نظامي قياسي: ${name}`,
        isSystemRole: true,
        permissions: SYSTEM_ROLE_PERMISSIONS[name] || [],
        createdAt: new Date(),
        updatedAt: new Date()
      });
    }
  }

  static async getRoles(tenantId?: string | null): Promise<RoleDefinition[]> {
    const isDbReady = prisma.isConnected && prisma.isConnected();

    if (!isDbReady || !prisma.customRole) {
      if (tenantId) throw new Error("RBAC_ROLE_DATA_UNAVAILABLE");
      return Array.from(this.inMemoryRoles.values()).filter(r => r.isSystemRole);
    }

    try {
        const dbRoles = await prisma.customRole.findMany({
          where: tenantId
            ? { OR: [{ isSystemRole: true, tenantId: null }, { tenantId }] }
            : { isSystemRole: true, tenantId: null },
          include: {
            permissions: {
              include: { permission: true }
            }
          }
        });

        const mappedDatabaseRoles = (dbRoles || []).map((r: any) => ({
          id: r.id,
          tenantId: r.tenantId,
          name: r.name,
          description: r.description,
          isSystemRole: r.isSystemRole,
          permissions: r.permissions?.map((rp: any) => rp.permission?.key).filter(Boolean) || [],
          createdAt: r.createdAt,
          updatedAt: r.updatedAt
        }));
        const databaseRoleIds = new Set(mappedDatabaseRoles.map(role => role.id));
        const builtInSystemRoles = Array.from(this.inMemoryRoles.values()).filter(
          role => role.isSystemRole && !databaseRoleIds.has(role.id),
        );
        return [...builtInSystemRoles, ...mappedDatabaseRoles];
    } catch (err) {
      console.error("[RoleService] DB role listing failed closed:", err);
      if (tenantId) throw new Error("RBAC_ROLE_DATA_UNAVAILABLE");
      return Array.from(this.inMemoryRoles.values()).filter(r => r.isSystemRole);
    }
  }

  static async getRoleById(roleId: string, tenantId?: string | null): Promise<RoleDefinition | null> {
    if (tenantId !== undefined) {
      const all = await this.getRoles(tenantId);
      return all.find(r => r.id === roleId) || null;
    }
    const cached = this.inMemoryRoles.get(roleId);
    if (cached) return cached;
    const isDbReady = prisma.isConnected && prisma.isConnected();
    if (isDbReady && prisma.customRole) {
      try {
        const r = await prisma.customRole.findUnique({
          where: { id: roleId },
          include: { permissions: { include: { permission: true } } }
        });
        if (r) {
          return {
            id: r.id,
            tenantId: r.tenantId,
            name: r.name,
            description: r.description,
            isSystemRole: r.isSystemRole,
            permissions: r.permissions?.map((rp: any) => rp.permission?.key).filter(Boolean) || [],
            createdAt: r.createdAt,
            updatedAt: r.updatedAt
          };
        }
      } catch (err) {
        console.warn('[RoleService] DB getRoleById error:', (err as Error).message);
      }
    }
    return null;
  }

  static async createRole(
    tenantId: string,
    data: { name: string; description?: string; permissions: string[] }
  ): Promise<RoleDefinition> {
    if (!tenantId || !prisma.isConnected?.() || !prisma.customRole || !prisma.permission || !prisma.rolePermission) {
      throw new Error("RBAC_ROLE_WRITE_UNAVAILABLE");
    }
    const cleanName = data.name.trim();
    PermissionService.assertTenantAssignablePermissionKeys(data.permissions || []);

    try {
      const createdRole = await prisma.$transaction(async (tx: any) => {
        const created = await tx.customRole.create({
          data: {
            name: cleanName,
            description: data.description || null,
            tenantId,
            isSystemRole: false
          }
        });

        for (const key of data.permissions || []) {
          let perm = await tx.permission.findUnique({ where: { key } });
          if (!perm) {
            perm = await tx.permission.create({
              data: { key, module: key.split('.')[0] || 'general', action: key.split('.')[2] || 'manage' }
            });
          }
          await tx.rolePermission.create({
            data: { roleId: created.id, permissionId: perm.id }
          });
        }
        await this.bumpTenantRbacRevision(tx, tenantId);
        return created;
      });

      PermissionService.invalidateTenantCache(tenantId);
      return {
        id: createdRole.id,
        tenantId: createdRole.tenantId,
        name: createdRole.name,
        description: createdRole.description,
        isSystemRole: false,
        permissions: data.permissions || [],
        createdAt: createdRole.createdAt,
        updatedAt: createdRole.updatedAt
      };
    } catch (err) {
      console.error("[RoleService] DB role creation failed closed:", err);
      if (err instanceof Error && err.message.startsWith("RBAC_")) throw err;
      throw new Error("RBAC_ROLE_CREATE_FAILED");
    }
  }

  static async updateRole(
    tenantId: string,
    roleId: string,
    data: { name?: string; description?: string; permissions?: string[] }
  ): Promise<RoleDefinition> {
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for updateRole");
    }
    const existing = await this.getRoleById(roleId, tenantId);
    if (!existing) {
      throw new Error(`الدور برقم ${roleId} غير موجود.`);
    }
    if (existing.isSystemRole) {
      throw new Error('لا يمكن تعديل أو إعادة كتابة أدوار النظام المحمية.');
    }
    if (existing.tenantId && existing.tenantId !== tenantId) {
      throw new Error(`CROSS_TENANT_ROLE_FORBIDDEN: Role belongs to another tenant.`);
    }

    if (!prisma.isConnected?.() || !prisma.customRole || !prisma.rolePermission || !prisma.permission) {
      throw new Error("RBAC_ROLE_WRITE_UNAVAILABLE");
    }
    if (data.permissions !== undefined) {
      PermissionService.assertTenantAssignablePermissionKeys(data.permissions);
    }

    try {
      const updatedRole = await prisma.$transaction(async (tx: any) => {
        const updated = await tx.customRole.update({
          where: { id_tenantId: { id: roleId, tenantId } },
          data: {
            name: data.name ?? existing.name,
            description: data.description !== undefined ? data.description : existing.description
          }
        });

        if (data.permissions !== undefined) {
          await tx.rolePermission.deleteMany({ where: { roleId } });
          for (const key of data.permissions) {
            let perm = await tx.permission.findUnique({ where: { key } });
            if (!perm) {
              perm = await tx.permission.create({
                data: { key, module: key.split('.')[0] || 'general', action: key.split('.')[2] || 'manage' }
              });
            }
            await tx.rolePermission.create({
              data: { roleId, permissionId: perm.id }
            });
          }
        }
        await this.bumpTenantRbacRevision(tx, tenantId);
        return updated;
      });

      PermissionService.invalidateTenantCache(tenantId);
      return {
        ...existing,
        id: updatedRole.id,
        tenantId: updatedRole.tenantId,
        name: updatedRole.name,
        description: updatedRole.description,
        permissions: data.permissions ?? existing.permissions,
        updatedAt: updatedRole.updatedAt
      };
    } catch (err) {
      console.error("[RoleService] DB role update failed closed:", err);
      if (err instanceof Error && err.message.startsWith("RBAC_")) throw err;
      throw new Error("RBAC_ROLE_UPDATE_FAILED");
    }
  }

  static async duplicateRole(tenantId: string, roleId: string, newName: string): Promise<RoleDefinition> {
    const existing = await this.getRoleById(roleId, tenantId);
    if (!existing) {
      throw new Error('الدور المطلوب استنساخه غير موجود.');
    }
    return this.createRole(tenantId, {
      name: newName,
      description: `نسخة مستنسخة من: ${existing.name}`,
      permissions: [...existing.permissions]
    });
  }

  static async deleteRole(tenantId: string, roleId: string): Promise<boolean> {
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for deleteRole");
    }
    const existing = await this.getRoleById(roleId, tenantId);
    if (!existing) return false;
    if (existing.isSystemRole) {
      throw new Error('أدوار النظام القياسية محمية ولا يمكن حذفها نهائياً.');
    }
    if (existing.tenantId && existing.tenantId !== tenantId) {
      throw new Error(`CROSS_TENANT_ROLE_FORBIDDEN: Role belongs to another tenant.`);
    }

    if (!prisma.isConnected?.() || !prisma.customRole) {
      throw new Error("RBAC_ROLE_WRITE_UNAVAILABLE");
    }
    try {
      await prisma.$transaction(async (tx: any) => {
        await tx.customRole.delete({
          where: { id_tenantId: { id: roleId, tenantId } }
        });
        await this.bumpTenantRbacRevision(tx, tenantId);
      });
    } catch (err) {
      console.error("[RoleService] DB role deletion failed closed:", err);
      throw new Error("RBAC_ROLE_DELETE_FAILED");
    }

    this.inMemoryRoles.delete(roleId);
    PermissionService.invalidateTenantCache(tenantId);
    return true;
  }

  static async assignUserRolesInTransaction(
    tx: any,
    tenantId: string,
    userId: string,
    roleIds: string[],
    branchId?: string | null
  ): Promise<void> {
    if (!tenantId || !userId || !Array.isArray(roleIds)) {
      throw new Error("RBAC_ROLE_ASSIGNMENT_INPUT_INVALID");
    }
    if (roleIds.some((roleId) => typeof roleId !== "string" || !roleId.trim())) {
      throw new Error("RBAC_ROLE_ASSIGNMENT_INPUT_INVALID");
    }
    const uniqueRoleIds = [...new Set(roleIds)];

    const targetMembership = await tx.tenantUser.findFirst({
      where: { tenantId, userId, user: { isActive: true } },
      select: { userId: true },
    });
    if (!targetMembership) throw new Error("RBAC_TARGET_MEMBERSHIP_REQUIRED");

    if (branchId) {
      const branch = await tx.branch.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!branch) throw new Error("RBAC_BRANCH_NOT_IN_TENANT");

      const branchMembership = await tx.branchUser.findFirst({
        where: { tenantId, userId, branchId },
        select: { branchId: true },
      });
      if (!branchMembership) throw new Error("RBAC_TARGET_BRANCH_MEMBERSHIP_REQUIRED");
    }

    const roles = uniqueRoleIds.length
      ? await tx.customRole.findMany({
          where: { id: { in: uniqueRoleIds }, tenantId },
          select: { id: true, tenantId: true, name: true, isSystemRole: true },
        })
      : [];
    if (roles.length !== uniqueRoleIds.length) throw new Error("RBAC_ROLE_NOT_IN_TENANT");
    if (roles.some((role: any) => role.isSystemRole)) throw new Error("RBAC_SYSTEM_ROLE_ASSIGNMENT_FORBIDDEN");

    // Replace assignments only inside the selected scope. Tenant-wide and
    // branch-specific bindings must coexist and must not erase each other.
    await tx.userRole.deleteMany({ where: { userId, tenantId, branchId: branchId || null } });
    for (const assignedRole of roles) {
      if (assignedRole.tenantId !== tenantId) throw new Error("RBAC_CROSS_TENANT_ROLE_FORBIDDEN");
      await tx.userRole.create({
        data: { userId, tenantId, roleId: assignedRole.id, branchId: branchId || null },
      });
    }
    await this.bumpTenantRbacRevision(tx, tenantId);
  }

  static async assignUserRoles(
    tenantId: string,
    userId: string,
    roleIds: string[],
    branchId?: string | null
  ): Promise<void> {
    if (!tenantId || !userId || !Array.isArray(roleIds)) {
      throw new Error("RBAC_ROLE_ASSIGNMENT_INPUT_INVALID");
    }
    if (roleIds.some((roleId) => typeof roleId !== "string" || !roleId.trim())) {
      throw new Error("RBAC_ROLE_ASSIGNMENT_INPUT_INVALID");
    }
    if (
      !prisma.isConnected?.() ||
      !prisma.userRole ||
      !prisma.tenantUser ||
      !prisma.branchUser ||
      !prisma.branch ||
      !prisma.customRole
    ) {
      throw new Error("RBAC_ROLE_WRITE_UNAVAILABLE");
    }

    try {
      await prisma.$transaction(
        (tx: any) => this.assignUserRolesInTransaction(tx, tenantId, userId, roleIds, branchId),
        { isolationLevel: "Serializable" }
      );
    } catch (err) {
      console.error("[RoleService] DB role assignment failed closed:", err);
      if (err instanceof Error && err.message.startsWith("RBAC_")) throw err;
      throw new Error("RBAC_ROLE_ASSIGNMENT_FAILED");
    }

    PermissionService.invalidateUserCache(tenantId, userId);
  }

  static async getUserRoles(tenantId: string, userId: string): Promise<UserRoleBinding[]> {
    if (!tenantId) throw new Error("FATAL: tenantId is mandatory for getUserRoles");
    if (!prisma.isConnected?.() || !prisma.userRole) {
      throw new Error("RBAC_ROLE_DATA_UNAVAILABLE");
    }
    try {
      const membership = await prisma.tenantUser.findFirst({
        where: { tenantId, userId, user: { isActive: true } },
        select: { userId: true },
      });
      if (!membership) throw new Error("RBAC_TARGET_MEMBERSHIP_REQUIRED");

      const records = await prisma.userRole.findMany({
        where: { userId, tenantId },
        include: { role: true },
      });
      return records.map((r: any) => ({
        id: r.id,
        userId: r.userId,
        tenantId: r.tenantId,
        roleId: r.roleId,
        roleName: r.role?.name,
        branchId: r.branchId,
      }));
    } catch (err) {
      console.error("[RoleService] User role lookup failed closed:", err);
      throw new Error("RBAC_ROLE_DATA_UNAVAILABLE");
    }
  }

  static async setUserPermissionOverride(
    tenantId: string,
    userId: string,
    permissionKey: string,
    effect: 'ALLOW' | 'DENY',
    actorUserId: string,
  ): Promise<void> {
    if (!tenantId) throw new Error("FATAL: tenantId is mandatory for UserPermissionOverride operations.");
    if (!["ALLOW", "DENY"].includes(effect)) throw new Error("RBAC_OVERRIDE_EFFECT_INVALID");
    PermissionService.assertTenantAssignablePermissionKeys([permissionKey]);
    if (!actorUserId) throw new Error("RBAC_OVERRIDE_ACTOR_REQUIRED");
    if (!prisma.isConnected?.() || !prisma.userPermissionOverride || !prisma.permission || !prisma.tenantUser) {
      throw new Error("RBAC_OVERRIDE_WRITE_UNAVAILABLE");
    }
    const { AuthorizationService } = await import("./authorization.service.js");
    let activeActorMembership: any;
    try {
      activeActorMembership = await prisma.tenantUser.findFirst({
        where: { tenantId, userId: actorUserId, user: { isActive: true } },
        select: { userId: true },
      });
    } catch {
      throw new Error("RBAC_OVERRIDE_AUTHORIZATION_UNAVAILABLE");
    }
    if (!activeActorMembership) throw new Error("RBAC_OVERRIDE_ACTOR_MEMBERSHIP_REQUIRED");
    const actorDecision = await AuthorizationService.evaluate(
      { userId: actorUserId, tenantId },
      "users.permissions.override",
      { tenantId },
    );
    if (!actorDecision.allowed) {
      if (actorDecision.reason === "RBAC_PERMISSION_DATA_UNAVAILABLE" || actorDecision.reason === "PLATFORM_IDENTITY_UNAVAILABLE") {
        throw new Error("RBAC_OVERRIDE_AUTHORIZATION_UNAVAILABLE");
      }
      throw new Error("RBAC_OVERRIDE_ACTOR_FORBIDDEN");
    }
    try {
      await prisma.$transaction(async (tx: any) => {
        const [actorMembership, membership] = await Promise.all([
          tx.tenantUser.findFirst({ where: { tenantId, userId: actorUserId, user: { isActive: true } }, select: { userId: true } }),
          tx.tenantUser.findFirst({ where: { tenantId, userId, user: { isActive: true } }, select: { userId: true } }),
        ]);
        if (!actorMembership) throw new Error("RBAC_OVERRIDE_ACTOR_MEMBERSHIP_REQUIRED");
        if (!membership) throw new Error("RBAC_TARGET_MEMBERSHIP_REQUIRED");

        let perm = await tx.permission.findUnique({ where: { key: permissionKey } });
        if (!perm) {
          perm = await tx.permission.create({
            data: { key: permissionKey, module: permissionKey.split('.')[0] || 'general', action: permissionKey.split('.')[2] || 'custom' },
          });
        }
        await tx.userPermissionOverride.upsert({
          where: { userId_permissionId_tenantId: { userId, permissionId: perm.id, tenantId } },
          create: { userId, permissionId: perm.id, tenantId, effect },
          update: { effect },
        });
        await this.bumpTenantRbacRevision(tx, tenantId);
      }, { isolationLevel: "Serializable" });
      PermissionService.invalidateUserCache(tenantId, userId);
    } catch (err) {
      console.error("[RoleService] Override write failed:", err);
      if (err instanceof Error && err.message.startsWith("RBAC_")) throw err;
      throw new Error("RBAC_OVERRIDE_WRITE_FAILED");
    }
  }

  static async replaceUserPermissionOverrides(
    tenantId: string,
    userId: string,
    actorUserId: string,
    overrides: Array<{ permissionKey: string; effect: "ALLOW" | "DENY" }>,
  ): Promise<void> {
    if (!tenantId || !userId || !actorUserId) throw new Error("RBAC_OVERRIDE_INPUT_INVALID");
    if (!Array.isArray(overrides)) throw new Error("RBAC_OVERRIDE_INPUT_INVALID");

    const seen = new Set<string>();
    for (const item of overrides) {
      if (!item || typeof item.permissionKey !== "string") throw new Error("RBAC_OVERRIDE_INPUT_INVALID");
      PermissionService.assertTenantAssignablePermissionKeys([item.permissionKey]);
      if (item.effect !== "ALLOW" && item.effect !== "DENY") throw new Error("RBAC_OVERRIDE_EFFECT_INVALID");
      if (seen.has(item.permissionKey)) throw new Error("RBAC_OVERRIDE_DUPLICATE_PERMISSION");
      seen.add(item.permissionKey);
    }

    if (!prisma.isConnected?.() || !prisma.userPermissionOverride || !prisma.permission || !prisma.tenantUser) {
      throw new Error("RBAC_OVERRIDE_WRITE_UNAVAILABLE");
    }

    const { AuthorizationService } = await import("./authorization.service.js");
    let activeActorMembership: any;
    try {
      activeActorMembership = await prisma.tenantUser.findFirst({
        where: { tenantId, userId: actorUserId, user: { isActive: true } },
        select: { userId: true },
      });
    } catch {
      throw new Error("RBAC_OVERRIDE_AUTHORIZATION_UNAVAILABLE");
    }
    if (!activeActorMembership) throw new Error("RBAC_OVERRIDE_ACTOR_MEMBERSHIP_REQUIRED");
    const actorDecision = await AuthorizationService.evaluate(
      { userId: actorUserId, tenantId },
      "users.permissions.override",
      { tenantId },
    );
    if (!actorDecision.allowed) {
      if (actorDecision.reason === "RBAC_PERMISSION_DATA_UNAVAILABLE" || actorDecision.reason === "PLATFORM_IDENTITY_UNAVAILABLE") {
        throw new Error("RBAC_OVERRIDE_AUTHORIZATION_UNAVAILABLE");
      }
      throw new Error("RBAC_OVERRIDE_ACTOR_FORBIDDEN");
    }

    try {
      await prisma.$transaction(async (tx: any) => {
        const [actorMembership, targetMembership] = await Promise.all([
          tx.tenantUser.findFirst({ where: { tenantId, userId: actorUserId, user: { isActive: true } }, select: { userId: true } }),
          tx.tenantUser.findFirst({ where: { tenantId, userId, user: { isActive: true } }, select: { userId: true } }),
        ]);
        if (!actorMembership) throw new Error("RBAC_OVERRIDE_ACTOR_MEMBERSHIP_REQUIRED");
        if (!targetMembership) throw new Error("RBAC_TARGET_MEMBERSHIP_REQUIRED");

        const permissionIds: Array<{ permissionId: string; effect: "ALLOW" | "DENY" }> = [];
        for (const item of overrides) {
          let permission = await tx.permission.findUnique({ where: { key: item.permissionKey } });
          if (!permission) {
            permission = await tx.permission.create({
              data: {
                key: item.permissionKey,
                module: item.permissionKey.split(".")[0],
                action: item.permissionKey.split(".").slice(-1)[0],
              },
            });
          }
          permissionIds.push({ permissionId: permission.id, effect: item.effect });
        }

        await tx.userPermissionOverride.deleteMany({ where: { tenantId, userId } });
        for (const item of permissionIds) {
          await tx.userPermissionOverride.create({
            data: { tenantId, userId, permissionId: item.permissionId, effect: item.effect },
          });
        }
        await this.bumpTenantRbacRevision(tx, tenantId);
      }, { isolationLevel: "Serializable" });
      PermissionService.invalidateUserCache(tenantId, userId);
    } catch (err) {
      console.error("[RoleService] Atomic override replacement failed:", err);
      if (err instanceof Error && err.message.startsWith("RBAC_")) throw err;
      throw new Error("RBAC_OVERRIDE_REPLACE_FAILED");
    }
  }

  static async removeUserPermissionOverride(
    tenantId: string,
    userId: string,
    permissionKey: string
  ): Promise<void> {
    if (!tenantId) throw new Error("FATAL: tenantId is mandatory for UserPermissionOverride operations.");
    if (!prisma.isConnected?.() || !prisma.userPermissionOverride || !prisma.permission) {
      throw new Error("RBAC_OVERRIDE_WRITE_UNAVAILABLE");
    }
    try {
      await prisma.$transaction(async (tx: any) => {
        const membership = await tx.tenantUser.findFirst({
          where: { tenantId, userId, user: { isActive: true } },
          select: { userId: true },
        });
        if (!membership) throw new Error("RBAC_TARGET_MEMBERSHIP_REQUIRED");

        const perm = await tx.permission.findUnique({ where: { key: permissionKey } });
        if (perm) {
          await tx.userPermissionOverride.deleteMany({
            where: { userId, permissionId: perm.id, tenantId },
          });
        }
        await this.bumpTenantRbacRevision(tx, tenantId);
      }, { isolationLevel: "Serializable" });
      PermissionService.invalidateUserCache(tenantId, userId);
    } catch (err) {
      console.error("[RoleService] Override deletion failed:", err);
      if (err instanceof Error && err.message.startsWith("RBAC_")) throw err;
      throw new Error("RBAC_OVERRIDE_DELETE_FAILED");
    }
  }

  static async getUserPermissionOverrides(tenantId: string, userId: string): Promise<UserPermissionOverrideItem[]> {
    if (!tenantId) throw new Error("FATAL: tenantId is mandatory for UserPermissionOverride operations.");
    if (!prisma.isConnected?.() || !prisma.userPermissionOverride || !prisma.tenantUser) {
      throw new Error("RBAC_OVERRIDE_DATA_UNAVAILABLE");
    }
    try {
      const membership = await prisma.tenantUser.findFirst({
        where: { tenantId, userId, user: { isActive: true } },
        select: { userId: true },
      });
      if (!membership) throw new Error("RBAC_TARGET_MEMBERSHIP_REQUIRED");

      const records = await prisma.userPermissionOverride.findMany({
        where: { userId, tenantId },
        include: { permission: true },
      });
      return records.map((r: any) => {
        if (!r.permission?.key) throw new Error("RBAC_OVERRIDE_PERMISSION_DATA_INVALID");
        return {
          id: r.id,
          userId: r.userId,
          permissionKey: r.permission.key,
          effect: r.effect,
        };
      });
    } catch (err) {
      console.error("[RoleService] Override lookup failed closed:", err);
      if (err instanceof Error && err.message.startsWith("RBAC_")) throw err;
      throw new Error("RBAC_OVERRIDE_DATA_UNAVAILABLE");
    }
  }

}
