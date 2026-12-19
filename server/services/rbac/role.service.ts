// server/services/rbac/role.service.ts
import { RoleDefinition, UserRoleBinding, UserPermissionOverrideItem } from './types.js';
import { PermissionService, SYSTEM_ROLE_PERMISSIONS } from './permission.service.js';
import { prisma } from '../../database/prisma.js';

export class RoleService {
  // In-memory backing store for local/fast fallback or preview environments
  private static inMemoryRoles = new Map<string, RoleDefinition>();
  private static inMemoryUserRoles = new Map<string, UserRoleBinding[]>();
  private static inMemoryUserOverrides = new Map<string, UserPermissionOverrideItem[]>();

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

  static async getRoles(tenantId: string, tx?: any): Promise<RoleDefinition[]> {
    const db = tx ?? prisma;
    if (tx && !db.customRole) throw new Error('ROLE_CATALOG_READ_FAILED: transaction client unavailable.');
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for getRoles");
    }
    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.customRole) {
      try {
        const dbRoles = await db.customRole.findMany({
          where: { OR: [{ isSystemRole: true }, { tenantId }] },
          include: { permissions: { include: { permission: true } } }
        });
        const merged = (dbRoles || []).map((r: any) => ({
          id: r.id,
          tenantId: r.tenantId,
          name: r.name,
          description: r.description,
          isSystemRole: r.isSystemRole,
          permissions: r.permissions?.map((rp: any) => rp.permission?.key).filter(Boolean) || [],
          createdAt: r.createdAt,
          updatedAt: r.updatedAt
        }));
        const knownIds = new Set(merged.map((role: RoleDefinition) => role.id));
        for (const role of this.inMemoryRoles.values()) {
          if (role.isSystemRole && !knownIds.has(role.id)) merged.push(role);
        }
        return merged;
      } catch (err) {
        throw new Error(`ROLE_CATALOG_READ_FAILED: ${(err as Error).message}`);
      }
    }

    // In-memory role catalog is used only when the database is not configured.
    return Array.from(this.inMemoryRoles.values()).filter(r =>
      r.isSystemRole || r.tenantId === tenantId
    );
  }

  static async getRoleById(roleId: string, tenantId?: string | null, tx?: any): Promise<RoleDefinition | null> {
    const db = tx ?? prisma;
    if (tx && !db.customRole) throw new Error('ROLE_LOOKUP_FAILED: transaction client unavailable.');
    if (tenantId !== undefined && tenantId !== null) {
      const all = await this.getRoles(tenantId, tx);
      return all.find(r => r.id === roleId) || null;
    }
    const cached = tx ? null : this.inMemoryRoles.get(roleId);
    if (cached) return cached;
    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.customRole) {
      try {
        const r = await db.customRole.findUnique({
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
        throw new Error(`ROLE_LOOKUP_FAILED: ${(err as Error).message}`);
      }
    }
    return null;
  }

  static async createRole(
    tenantId: string,
    data: { name: string; description?: string; permissions: string[] },
    tx?: any
  ): Promise<RoleDefinition> {
    const db = tx ?? prisma;
    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    const cleanName = data.name.trim();

    if (isDbReady && db.customRole) {
      if (!tx && !prisma.$transaction) {
        throw new Error("ROLE_PERSISTENCE_UNAVAILABLE: transaction support is required.");
      }
      try {
        const persist = async (client: any) => {
          const role = await client.customRole.create({
            data: {
              name: cleanName,
              description: data.description || null,
              tenantId,
              isSystemRole: false
            }
          });

          for (const key of data.permissions || []) {
            const permission = await client.permission.upsert({
              where: { key },
              create: { key, module: key.split('.')[0] || 'general', action: key.split('.')[2] || 'manage' },
              update: {}
            });
            await client.rolePermission.create({
              data: { roleId: role.id, permissionId: permission.id }
            });
          }
          return role;
        };
        const created = tx ? await persist(tx) : await prisma.$transaction(persist);

        if (!tx) PermissionService.invalidateTenantCache(tenantId);
        return {
          id: created.id,
          tenantId: created.tenantId,
          name: created.name,
          description: created.description,
          isSystemRole: false,
          permissions: data.permissions || [],
          createdAt: created.createdAt,
          updatedAt: created.updatedAt
        };
      } catch (err) {
        throw new Error(`ROLE_PERSISTENCE_FAILED: ${(err as Error).message}`);
      }
    }

    if (tx) throw new Error('ROLE_PERSISTENCE_UNAVAILABLE: transaction client unavailable.');
    // Memory storage
    const id = `custom-role-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
    const newRole: RoleDefinition = {
      id,
      tenantId,
      name: cleanName,
      description: data.description || null,
      isSystemRole: false,
      permissions: data.permissions || [],
      createdAt: new Date(),
      updatedAt: new Date()
    };
    this.inMemoryRoles.set(id, newRole);
    PermissionService.invalidateTenantCache(tenantId);
    return newRole;
  }

  static async updateRole(
    tenantId: string,
    roleId: string,
    data: { name?: string; description?: string; permissions?: string[] },
    tx?: any
  ): Promise<RoleDefinition> {
    const db = tx ?? prisma;
    if (tx && !db.customRole) throw new Error('ROLE_PERSISTENCE_UNAVAILABLE: transaction client unavailable.');
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for updateRole");
    }
    const existing = await this.getRoleById(roleId, tenantId, tx);
    if (!existing) {
      throw new Error(`الدور برقم ${roleId} غير موجود.`);
    }
    if (existing.isSystemRole) {
      throw new Error('لا يمكن تعديل أو إعادة كتابة أدوار النظام المحمية.');
    }
    if (existing.tenantId && existing.tenantId !== tenantId) {
      throw new Error(`CROSS_TENANT_ROLE_FORBIDDEN: Role belongs to another tenant.`);
    }

    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.customRole) {
      if (!tx && !prisma.$transaction) {
        throw new Error("ROLE_PERSISTENCE_UNAVAILABLE: transaction support is required.");
      }
      try {
        const persist = async (client: any) => {
          await client.customRole.update({
            where: { id_tenantId: { id: roleId, tenantId } },
            data: {
              name: data.name ?? existing.name,
              description: data.description !== undefined ? data.description : existing.description
            }
          });

          if (data.permissions !== undefined) {
            await client.rolePermission.deleteMany({ where: { roleId } });
            for (const key of data.permissions) {
              const permission = await client.permission.upsert({
                where: { key },
                create: { key, module: key.split('.')[0] || 'general', action: key.split('.')[2] || 'manage' },
                update: {}
              });
              await client.rolePermission.create({
                data: { roleId, permissionId: permission.id }
              });
            }
          }
        };
        if (tx) await persist(tx);
        else await prisma.$transaction(persist);
      } catch (err) {
        throw new Error(`ROLE_PERSISTENCE_FAILED: ${(err as Error).message}`);
      }
    }

    const updated: RoleDefinition = {
      ...existing,
      name: data.name ?? existing.name,
      description: data.description !== undefined ? data.description : existing.description,
      permissions: data.permissions ?? existing.permissions,
      updatedAt: new Date()
    };
    if (!tx) {
      this.inMemoryRoles.set(roleId, updated);
      PermissionService.invalidateTenantCache(tenantId);
    }
    return updated;
  }

  static async duplicateRole(tenantId: string, roleId: string, newName: string, tx?: any): Promise<RoleDefinition> {
    const existing = await this.getRoleById(roleId, tenantId, tx);
    if (!existing) {
      throw new Error('الدور المطلوب استنساخه غير موجود.');
    }
    return this.createRole(tenantId, {
      name: newName,
      description: `نسخة مستنسخة من: ${existing.name}`,
      permissions: [...existing.permissions]
    }, tx);
  }

  static async deleteRole(tenantId: string, roleId: string, tx?: any): Promise<boolean> {
    const db = tx ?? prisma;
    if (tx && !db.customRole) throw new Error('ROLE_DELETE_PERSISTENCE_UNAVAILABLE: transaction client unavailable.');
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for deleteRole");
    }
    const existing = await this.getRoleById(roleId, tenantId, tx);
    if (!existing) return false;
    if (existing.isSystemRole) {
      throw new Error('أدوار النظام القياسية محمية ولا يمكن حذفها نهائياً.');
    }
    if (existing.tenantId && existing.tenantId !== tenantId) {
      throw new Error(`CROSS_TENANT_ROLE_FORBIDDEN: Role belongs to another tenant.`);
    }

    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.customRole) {
      if (!tx && !prisma.$transaction) {
        throw new Error("ROLE_DELETE_PERSISTENCE_UNAVAILABLE: transaction support is required.");
      }
      if (db.userRole && typeof db.userRole.count === "function") {
        const assignedCount = await db.userRole.count({
          where: { tenantId, roleId }
        });
        if (assignedCount > 0) {
          throw new Error("ROLE_IN_USE: لا يمكن حذف دور مرتبط بمستخدمين حاليين. قم بنقل المستخدمين إلى دور آخر أولاً.");
        }
      }
      try {
        const remove = (client: any) => client.customRole.delete({
          where: { id_tenantId: { id: roleId, tenantId } }
        });
        if (tx) await remove(tx);
        else await prisma.$transaction(remove);
      } catch (err) {
        throw new Error(`ROLE_DELETE_PERSISTENCE_FAILED: ${(err as Error).message}`);
      }
    } else {
      for (const [key, bindings] of this.inMemoryUserRoles.entries()) {
        if (key.startsWith(`${tenantId}:`) && bindings.some((b) => b.roleId === roleId)) {
          throw new Error("ROLE_IN_USE: لا يمكن حذف دور مرتبط بمستخدمين حاليين. قم بنقل المستخدمين إلى دور آخر أولاً.");
        }
      }
    }

    if (!tx) {
      this.inMemoryRoles.delete(roleId);
      PermissionService.invalidateTenantCache(tenantId);
    }
    return true;
  }

  static async assignUserRoles(
    tenantId: string,
    userId: string,
    roleIds: string[],
    branchId?: string | null,
    tx?: any
  ): Promise<void> {
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for assignUserRoles");
    }

    const resolvedRoles: RoleDefinition[] = [];
    for (const roleId of roleIds) {
      const role = await this.getRoleById(roleId, tenantId, tx);
      if (!role) {
        throw new Error(`ROLE_NOT_FOUND: Role ${roleId} does not exist in this tenant context`);
      }
      if (role.isSystemRole && role.name.toUpperCase() === "PLATFORM_OWNER") {
        throw new Error("PLATFORM_ROLE_ASSIGNMENT_FORBIDDEN: Platform roles cannot be assigned to tenant users.");
      }
      if (role.tenantId && role.tenantId !== tenantId) {
        throw new Error(`CROSS_TENANT_ROLE_FORBIDDEN: Role ${roleId} belongs to tenant ${role.tenantId}, not ${tenantId}`);
      }
      if (!role.isSystemRole && role.tenantId !== tenantId) {
        throw new Error("CUSTOM_ROLE_TENANT_REQUIRED: Custom roles must belong to the active tenant.");
      }
      resolvedRoles.push(role);
    }

    const systemRoles = resolvedRoles.filter(role => role.isSystemRole);
    if (systemRoles.length > 1) {
      throw new Error("MULTIPLE_SYSTEM_ROLES_FORBIDDEN: A user can have only one primary tenant role.");
    }
    const primarySystemRole = systemRoles[0] || null;
    const customRoles = resolvedRoles.filter(role => !role.isSystemRole);
    const customBindings: UserRoleBinding[] = customRoles.map(role => ({
      userId,
      tenantId,
      roleId: role.id,
      roleName: role.name,
      branchId: branchId || null
    }));
    const allBindings: UserRoleBinding[] = primarySystemRole
      ? [{
          userId,
          tenantId,
          roleId: primarySystemRole.id,
          roleName: primarySystemRole.name,
          branchId: branchId || null
        }, ...customBindings]
      : customBindings;

    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && prisma.userRole && prisma.tenantUser) {
      const persist = async (client: any) => {
        if (primarySystemRole) {
          await client.tenantUser.update({
            where: { tenantId_userId: { tenantId, userId } },
            data: { role: primarySystemRole.name }
          });
          // Tenant-specific role assignment must never mutate global User.role.
        }
        await client.userRole.deleteMany({ where: { userId, tenantId } });
        for (const binding of customBindings) {
          await client.userRole.create({
            data: { userId: binding.userId, tenantId: binding.tenantId, roleId: binding.roleId, branchId: binding.branchId }
          });
        }
      };
      try {
        if (tx) await persist(tx);
        else if (prisma.$transaction) await prisma.$transaction(persist);
        else throw new Error("ROLE_ASSIGNMENT_PERSISTENCE_UNAVAILABLE: transaction support is required.");
      } catch (err) {
        throw new Error(`ROLE_ASSIGNMENT_PERSISTENCE_FAILED: ${(err as Error).message}`);
      }
    }
    if (!tx) {
      this.inMemoryUserRoles.set(`${tenantId}:${userId}`, allBindings);
      PermissionService.invalidateUserCache(tenantId, userId);
    }
  }

  static async getUserRoles(tenantId: string, userId: string, tx?: any): Promise<UserRoleBinding[]> {
    const db = tx ?? prisma;
    if (tx && (!db.userRole || !db.tenantUser)) throw new Error('USER_ROLE_READ_FAILED: transaction client unavailable.');
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for getUserRoles");
    }
    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.userRole && db.tenantUser) {
      try {
        const [membership, records, defaultBranch] = await Promise.all([
          db.tenantUser.findUnique({
            where: { tenantId_userId: { tenantId, userId } },
            select: { role: true }
          }),
          db.userRole.findMany({
            where: { userId, tenantId },
            include: { role: true }
          }),
          db.branchUser?.findFirst({
            where: { userId, tenantId, isDefault: true },
            select: { branchId: true }
          })
        ]);

        const bindings: UserRoleBinding[] = [];
        const systemRoleName = String(membership?.role || "").toUpperCase();
        if (systemRoleName && SYSTEM_ROLE_PERMISSIONS[systemRoleName]) {
          bindings.push({
            userId,
            tenantId,
            roleId: `sys-role-${systemRoleName.toLowerCase().replace(/_/g, '-')}`,
            roleName: systemRoleName,
            branchId: defaultBranch?.branchId || null
          });
        }

        for (const record of records || []) {
          if (!record.role || record.role.tenantId !== tenantId || record.role.isSystemRole) {
            throw new Error("INVALID_CUSTOM_ROLE_BINDING");
          }
          bindings.push({
            id: record.id,
            userId: record.userId,
            tenantId: record.tenantId,
            roleId: record.roleId,
            roleName: record.role.name,
            branchId: record.branchId
          });
        }
        if (!tx) this.inMemoryUserRoles.set(`${tenantId}:${userId}`, bindings);
        return bindings;
      } catch (err) {
        throw new Error(`USER_ROLE_READ_FAILED: ${(err as Error).message}`);
      }
    }

    return tx ? [] : (this.inMemoryUserRoles.get(`${tenantId}:${userId}`) || []);
  }

  static async setUserPermissionOverride(
    tenantId: string,
    userId: string,
    permissionKey: string,
    effect: 'ALLOW' | 'DENY',
    tx?: any
  ): Promise<void> {
    const db = tx ?? prisma;
    if (tx && (!db.userPermissionOverride || !db.permission)) throw new Error('OVERRIDE_PERSISTENCE_UNAVAILABLE: transaction client unavailable.');
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for UserPermissionOverride operations.");
    }
    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.userPermissionOverride && db.permission) {
      if (!tx && !prisma.$transaction) {
        throw new Error("OVERRIDE_PERSISTENCE_UNAVAILABLE: transaction support is required.");
      }
      try {
        const persist = async (client: any) => {
          const permission = await client.permission.upsert({
            where: { key: permissionKey },
            create: { key: permissionKey, module: permissionKey.split('.')[0] || 'general', action: permissionKey.split('.')[2] || 'custom' },
            update: {}
          });
          await client.userPermissionOverride.upsert({
            where: { userId_permissionId_tenantId: { userId, permissionId: permission.id, tenantId } },
            create: { userId, permissionId: permission.id, tenantId, effect },
            update: { effect }
          });
        };
        if (tx) await persist(tx);
        else await prisma.$transaction(persist);
      } catch (err) {
        throw new Error(`OVERRIDE_PERSISTENCE_FAILED: ${(err as Error).message}`);
      }
    }

    if (!tx) {
      const key = `${tenantId}:${userId}`;
      const current = this.inMemoryUserOverrides.get(key) || [];
      const filtered = current.filter(o => o.permissionKey !== permissionKey);
      filtered.push({ userId, permissionKey, effect });
      this.inMemoryUserOverrides.set(key, filtered);
      PermissionService.invalidateUserCache(tenantId, userId);
    }
  }

  static async removeUserPermissionOverride(
    tenantId: string,
    userId: string,
    permissionKey: string,
    tx?: any
  ): Promise<void> {
    const db = tx ?? prisma;
    if (tx && (!db.userPermissionOverride || !db.permission)) throw new Error('OVERRIDE_PERSISTENCE_UNAVAILABLE: transaction client unavailable.');
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for UserPermissionOverride operations.");
    }
    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.userPermissionOverride && db.permission) {
      if (!tx && !prisma.$transaction) {
        throw new Error("OVERRIDE_PERSISTENCE_UNAVAILABLE: transaction support is required.");
      }
      try {
        const persist = async (client: any) => {
          const permission = await client.permission.findUnique({ where: { key: permissionKey } });
          if (permission) {
            await client.userPermissionOverride.deleteMany({
              where: { userId, permissionId: permission.id, tenantId }
            });
          }
        };
        if (tx) await persist(tx);
        else await prisma.$transaction(persist);
      } catch (err) {
        throw new Error(`OVERRIDE_PERSISTENCE_FAILED: ${(err as Error).message}`);
      }
    }

    if (!tx) {
      const key = `${tenantId}:${userId}`;
      const current = this.inMemoryUserOverrides.get(key) || [];
      this.inMemoryUserOverrides.set(key, current.filter(o => o.permissionKey !== permissionKey));
      PermissionService.invalidateUserCache(tenantId, userId);
    }
  }

  static async getUserPermissionOverrides(tenantId: string, userId: string, tx?: any): Promise<UserPermissionOverrideItem[]> {
    const db = tx ?? prisma;
    if (tx && !db.userPermissionOverride) throw new Error('USER_PERMISSION_OVERRIDE_READ_FAILED: transaction client unavailable.');
    if (!tenantId) {
      throw new Error("FATAL: tenantId is mandatory for UserPermissionOverride operations.");
    }
    const isDbReady = Boolean(tx) || (prisma.isConnected && prisma.isConnected());
    if (isDbReady && db.userPermissionOverride) {
      try {
        const records = await db.userPermissionOverride.findMany({
          where: { userId, tenantId },
          include: { permission: true }
        });
        return (records || []).map((r: any) => ({
          id: r.id,
          userId: r.userId,
          permissionKey: r.permission?.key,
          effect: r.effect
        })).filter((o: any) => Boolean(o.permissionKey));
      } catch (err) {
        throw new Error(`USER_PERMISSION_OVERRIDE_READ_FAILED: ${(err as Error).message}`);
      }
    }

    return tx ? [] : (this.inMemoryUserOverrides.get(`${tenantId}:${userId}`) || []);
  }
}
