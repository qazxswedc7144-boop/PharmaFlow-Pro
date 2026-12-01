import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Role } from "@prisma/client";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { definePostgresHttpSuite, type PostgresHttpContext } from "./helpers/postgres-http.integration.helpers.js";
import { authenticateToken } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { getJwtSecret } from "../security/jwtSecrets.js";
import { prisma } from "../database/prisma.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { RoleService } from "../services/rbac/role.service.js";
import organizationRouter from "../routes/organization.routes.js";

async function withUnavailableTable<T>(
  tableName: "user_permission_overrides" | "user_roles" | "roles" | "role_permissions",
  run: () => Promise<T>,
): Promise<T> {
  const unavailableTableName = `${tableName}_iam002_unavailable`;
  await prisma.$executeRawUnsafe(`ALTER TABLE "${tableName}" RENAME TO "${unavailableTableName}"`);
  try {
    return await run();
  } finally {
    await prisma.$executeRawUnsafe(`ALTER TABLE "${unavailableTableName}" RENAME TO "${tableName}"`);
  }
}

definePostgresHttpSuite(
  "IAM-002 effective permissions isolation — PostgreSQL integration",
  (getContext) => {
    let ctx: PostgresHttpContext;
    let server: Server;
    let baseUrl = "";
    let cashierId = "";
    let cashierToken = "";
    let createdUsername = "";

    function tokenFor(userId: string, username: string, role: string, tenantId: string): string {
      return jwt.sign(
        { userId, username, role, tenantId },
        getJwtSecret(),
        { algorithm: "HS256", expiresIn: "15m" },
      );
    }

    async function getPermissions(userId: string, token: string) {
      const response = await fetch(`${baseUrl}/api/rbac/users/${userId}/effective-permissions`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const raw = await response.text();
      let body: any = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      return { status: response.status, body };
    }

    beforeAll(async () => {
      ctx = getContext();
      createdUsername = `ci_iam002_target_${ctx.suffix}`;
      const cashier = await prisma.user.create({
        data: { username: createdUsername, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      cashierId = cashier.id;
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: cashier.id, role: "CASHIER" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: cashier.id, branchId: ctx.branchAId, isDefault: true },
      });
      cashierToken = tokenFor(cashier.id, createdUsername, "CASHIER", ctx.tenantAId);

      const app = express();
      app.use(express.json({ limit: "1mb" }));
      app.use("/api", authenticateToken);
      app.use("/api", tenantContextMiddleware);
      app.use("/api", subscriptionGuard);
      const { default: rbacRouter } = await import("../routes/rbac.routes.js");
      app.use("/api/rbac", rbacRouter);
      app.use("/api/organization", organizationRouter);

      server = app.listen(0);
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 60000);

    afterAll(async () => {
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeAllConnections?.();
        });
      }
      if (cashierId) {
        PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
        await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId } });
        await prisma.userPermissionOverride.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId } });
        await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId } });
        await prisma.tenantUser.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId } });
        await prisma.user.deleteMany({ where: { id: cashierId } });
      }
    });

    it("ADMIN reads same-tenant CASHIER permissions without inheriting users.create or poisoning cache", async () => {
      const adminRead = await getPermissions(cashierId, ctx.tokenA);
      expect(adminRead.status, JSON.stringify(adminRead.body)).toBe(200);
      expect(adminRead.body.data.effectivePermissions).not.toContain("users.create");

      const cashierSelfRead = await getPermissions(cashierId, cashierToken);
      expect(cashierSelfRead.status, JSON.stringify(cashierSelfRead.body)).toBe(200);
      expect(cashierSelfRead.body.data.effectivePermissions).not.toContain("users.create");
    });

    it("rejects CASHIER reading another user's permissions", async () => {
      const result = await getPermissions(ctx.userAId, cashierToken);
      expect(result.status, JSON.stringify(result.body)).toBe(403);
    });

    it("allows CASHIER self-read using only the target's database role", async () => {
      const result = await getPermissions(cashierId, cashierToken);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.data.userId).toBe(cashierId);
      expect(result.body.data.effectivePermissions).not.toContain("users.create");
    });

    it("rejects Tenant A administrator reading a Tenant B user's permissions", async () => {
      const result = await getPermissions(ctx.userBId, ctx.tokenA);
      expect([403, 404]).toContain(result.status);
    });

    it("invalidates warm permission caches across workers when the tenant RBAC revision changes", async () => {
      const role = await RoleService.createRole(ctx.tenantAId, {
        name: `CI cross-worker cache revision ${ctx.suffix}`,
        permissions: ["inventory.adjust"],
      });
      try {
        await RoleService.assignUserRoles(ctx.tenantAId, cashierId, [role.id]);
        const firstPermissions = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId);
        expect(firstPermissions).toContain("inventory.adjust");

        const membership = await prisma.tenantUser.findFirst({
          where: { tenantId: ctx.tenantAId, userId: cashierId },
          select: {
            updatedAt: true,
            tenant: { select: { updatedAt: true } },
            user: { select: { version: true } },
          },
        });
        expect(membership).not.toBeNull();
        const oldVersion = `${membership!.user.version}:${membership!.updatedAt.getTime()}:${membership!.tenant.updatedAt.getTime()}`;
        expect(PermissionService.getCachedPermissions(
          ctx.tenantAId,
          cashierId,
          "CASHIER",
          oldVersion,
        )).not.toBeNull();

        // Simulate a second serverless worker updating the role in PostgreSQL:
        // no local PermissionService invalidation occurs in this process.
        const permission = await prisma.permission.findUnique({ where: { key: "inventory.adjust" } });
        expect(permission).not.toBeNull();
        await prisma.$transaction(async (tx) => {
          await tx.rolePermission.deleteMany({
            where: { roleId: role.id, permissionId: permission!.id },
          });
          await tx.tenant.update({
            where: { id: ctx.tenantAId },
            data: { updatedAt: new Date(membership!.tenant.updatedAt.getTime() + 10000) },
          });
        });

        const refreshedPermissions = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId);
        expect(refreshedPermissions).not.toContain("inventory.adjust");
      } finally {
        await RoleService.deleteRole(ctx.tenantAId, role.id);
      }
    });

    it("refreshes effective-permission cache for ALLOW → DENY and DENY → ALLOW overrides", async () => {
      const permissionKey = "users.create";
      try {
        await RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, permissionKey, "ALLOW", ctx.userAId);
        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId)).has(permissionKey)).toBe(true);

        await RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, permissionKey, "DENY", ctx.userAId);
        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId)).has(permissionKey)).toBe(false);

        await RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, permissionKey, "ALLOW", ctx.userAId);
        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId)).has(permissionKey)).toBe(true);
      } finally {
        await RoleService.removeUserPermissionOverride(ctx.tenantAId, cashierId, permissionKey);
      }
    });

    it("does not apply a branch-assigned custom role outside its assigned branch", async () => {
      const branchScopedPermission = `iam002.branch_scope.${ctx.suffix}`;
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM002-B-${ctx.suffix}`, name: "IAM-002 Branch Scope B", isActive: true },
      });
      const role = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `IAM002 Branch Role ${ctx.suffix}`, isSystemRole: false },
      });
      PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
      try {
        await prisma.branchUser.create({
          data: { tenantId: ctx.tenantAId, userId: cashierId, branchId: branchB.id, isDefault: false },
        });
        const permission = await prisma.permission.create({
          data: { key: branchScopedPermission, module: "iam002", action: "branch_scope" },
        });
        await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: permission.id } });
        await prisma.userRole.create({
          data: { tenantId: ctx.tenantAId, userId: cashierId, roleId: role.id, branchId: ctx.branchAId },
        });

        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId, undefined, ctx.branchAId)).has(branchScopedPermission)).toBe(true);
        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId, undefined, branchB.id)).has(branchScopedPermission)).toBe(false);
        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId)).has(branchScopedPermission)).toBe(false);
      } finally {
        await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId, roleId: role.id } });
        await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId, branchId: branchB.id } });
        await prisma.customRole.delete({ where: { id_tenantId: { id: role.id, tenantId: ctx.tenantAId } } });
        await prisma.permission.deleteMany({ where: { key: branchScopedPermission } });
        await prisma.branch.delete({ where: { id: branchB.id } });
        PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
      }
    });

    it("does not grant tenant permissions from stale or wildcard JWT claims", async () => {
      const explicit = await AuthorizationService.evaluate({
        userId: cashierId, role: "CASHIER", tenantId: ctx.tenantAId, isActive: true, permissions: ["users.create"],
      }, "users.create", { tenantId: ctx.tenantAId });
      const wildcard = await AuthorizationService.evaluate({
        userId: cashierId, role: "CASHIER", tenantId: ctx.tenantAId, isActive: true, permissions: ["*"],
      }, "users.create", { tenantId: ctx.tenantAId });
      expect(explicit.allowed).toBe(false);
      expect(wildcard.allowed).toBe(false);
    });

    it("denies AuthorizationService.evaluate when PostgreSQL override reads fail, even if claims contain permission", async () => {
      PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
      await withUnavailableTable("user_permission_overrides", async () => {
        const decision = await AuthorizationService.evaluate({
          userId: cashierId,
          username: createdUsername,
          role: "CASHIER",
          tenantId: ctx.tenantAId,
          isActive: true,
          permissions: ["users.create"],
        }, "users.create", { tenantId: ctx.tenantAId });
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toBe("RBAC_PERMISSION_DATA_UNAVAILABLE");
      });
    });

    it("denies AuthorizationService.evaluate when PostgreSQL role reads fail, even if claims contain permission", async () => {
      PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
      await withUnavailableTable("user_roles", async () => {
        const decision = await AuthorizationService.evaluate({
          userId: cashierId,
          username: createdUsername,
          role: "CASHIER",
          tenantId: ctx.tenantAId,
          isActive: true,
          permissions: ["users.create"],
        }, "users.create", { tenantId: ctx.tenantAId });
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toBe("RBAC_PERMISSION_DATA_UNAVAILABLE");
      });
    });

    it("does not report override save success when PostgreSQL write fails", async () => {
      await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION pharmaflow_fail_override_write() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated PostgreSQL write failure'; END; $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`CREATE TRIGGER pharmaflow_fail_override_write_trigger BEFORE INSERT OR UPDATE ON "user_permission_overrides" FOR EACH ROW EXECUTE FUNCTION pharmaflow_fail_override_write()`);
      try {
        await expect(RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, "users.create", "ALLOW", ctx.userAId))
          .rejects.toThrow("RBAC_OVERRIDE_WRITE_FAILED");
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS pharmaflow_fail_override_write_trigger ON "user_permission_overrides"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS pharmaflow_fail_override_write()`);
      }
    });

    it("preserves built-in system role definitions while loading tenant roles from PostgreSQL", async () => {
      await expect(RoleService.getRoleById("sys-role-tenant-admin", ctx.tenantAId))
        .resolves.toMatchObject({ id: "sys-role-tenant-admin", tenantId: null, isSystemRole: true });
    });

    it("persists custom-role create, update, and delete atomically in PostgreSQL", async () => {
      const roleName = `IAM002 CRUD ${ctx.suffix}`;
      const created = await RoleService.createRole(ctx.tenantAId, {
        name: roleName,
        permissions: ["users.view"],
      });
      try {
        expect(created.id).toBeTruthy();
        expect(created.permissions).toEqual(["users.view"]);

        const storedAfterCreate = await prisma.customRole.findUnique({
          where: { id_tenantId: { id: created.id, tenantId: ctx.tenantAId } },
          include: { permissions: { include: { permission: true } } },
        });
        expect(storedAfterCreate?.permissions.map((entry: any) => entry.permission.key)).toEqual(["users.view"]);

        const updated = await RoleService.updateRole(ctx.tenantAId, created.id, {
          name: `${roleName} updated`,
          permissions: ["users.create"],
        });
        expect(updated.name).toBe(`${roleName} updated`);
        expect(updated.permissions).toEqual(["users.create"]);
        await expect(RoleService.updateRole(ctx.tenantAId, created.id, {
          permissions: ["platform.tenants.read"],
        })).rejects.toThrow("RBAC_PLATFORM_PERMISSION_FORBIDDEN");

        const storedAfterUpdate = await prisma.customRole.findUnique({
          where: { id_tenantId: { id: created.id, tenantId: ctx.tenantAId } },
          include: { permissions: { include: { permission: true } } },
        });
        expect(storedAfterUpdate?.permissions.map((entry: any) => entry.permission.key)).toEqual(["users.create"]);

        await expect(RoleService.deleteRole(ctx.tenantAId, created.id)).resolves.toBe(true);
        await expect(prisma.customRole.findUnique({
          where: { id_tenantId: { id: created.id, tenantId: ctx.tenantAId } },
        })).resolves.toBeNull();
      } finally {
        await prisma.customRole.deleteMany({ where: { id: created.id, tenantId: ctx.tenantAId } });
      }
    });

    it("fails closed for custom-role CRUD and role assignment when PostgreSQL role data is unavailable", async () => {
      await withUnavailableTable("roles", async () => {
        await expect(RoleService.createRole(ctx.tenantAId, {
          name: `IAM002 unavailable role ${ctx.suffix}`,
          permissions: ["users.view"],
        })).rejects.toThrow("RBAC_ROLE_CREATE_FAILED");

        await expect(RoleService.updateRole(ctx.tenantAId, "missing-role", { name: "Should not persist" }))
          .rejects.toThrow("RBAC_ROLE_DATA_UNAVAILABLE");
        await expect(RoleService.deleteRole(ctx.tenantAId, "missing-role"))
          .rejects.toThrow("RBAC_ROLE_DATA_UNAVAILABLE");
        await expect(RoleService.assignUserRoles(ctx.tenantAId, cashierId, ["missing-role"]))
          .rejects.toThrow("RBAC_ROLE_ASSIGNMENT_FAILED");
      });
    });

    it("applies tenant-wide roles across branches while isolating branch-scoped roles", async () => {
      const generalKey = `iam002.general_scope.${ctx.suffix}`;
      const branchAKey = `iam002.branch_a_scope.${ctx.suffix}`;
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM002-GEN-B-${ctx.suffix}`, name: "IAM-002 General Scope B", isActive: true },
      });
      const generalRole = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `IAM002 General Role ${ctx.suffix}`, isSystemRole: false },
      });
      const branchRole = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `IAM002 Branch A Role ${ctx.suffix}`, isSystemRole: false },
      });
      try {
        await prisma.branchUser.create({
          data: { tenantId: ctx.tenantAId, userId: cashierId, branchId: branchB.id, isDefault: false },
        });
        const generalPermission = await prisma.permission.create({
          data: { key: generalKey, module: "iam002", action: "general_scope" },
        });
        const branchPermission = await prisma.permission.create({
          data: { key: branchAKey, module: "iam002", action: "branch_a_scope" },
        });
        await prisma.rolePermission.createMany({
          data: [
            { roleId: generalRole.id, permissionId: generalPermission.id },
            { roleId: branchRole.id, permissionId: branchPermission.id },
          ],
        });
        await RoleService.assignUserRoles(ctx.tenantAId, cashierId, [generalRole.id]);
        await RoleService.assignUserRoles(ctx.tenantAId, cashierId, [branchRole.id], ctx.branchAId);
        PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);

        const branchA = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId, undefined, ctx.branchAId);
        const branchBPermissions = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId, undefined, branchB.id);
        const noBranch = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId);

        expect(branchA.has(generalKey)).toBe(true);
        expect(branchA.has(branchAKey)).toBe(true);
        expect(branchBPermissions.has(generalKey)).toBe(true);
        expect(branchBPermissions.has(branchAKey)).toBe(false);
        expect(noBranch.has(generalKey)).toBe(true);
        expect(noBranch.has(branchAKey)).toBe(false);

        await expect(
          AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId, undefined, ctx.branchBId),
        ).rejects.toThrow("RBAC_BRANCH_NOT_IN_TENANT");
        await expect(
          AuthorizationService.getUserEffectivePermissions(ctx.tenantBId, cashierId),
        ).rejects.toThrow("RBAC_TARGET_MEMBERSHIP_MISSING_OR_INACTIVE");
      } finally {
        await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId, roleId: { in: [generalRole.id, branchRole.id] } } });
        await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId, branchId: branchB.id } });
        await prisma.customRole.deleteMany({ where: { id: { in: [generalRole.id, branchRole.id] }, tenantId: ctx.tenantAId } });
        await prisma.permission.deleteMany({ where: { key: { in: [generalKey, branchAKey] } } });
        await prisma.branch.delete({ where: { id: branchB.id } });
        PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
      }
    });

    it("denies platform permissions from tenant claims, wildcard claims, tenant roles, and stale owner claims", async () => {
      const platformKey = `platform.iam002_probe.${ctx.suffix}`;
      const role = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `IAM002 Platform Attempt ${ctx.suffix}`, isSystemRole: false },
      });
      try {
        const permission = await prisma.permission.create({
          data: { key: platformKey, module: "platform", action: "probe" },
        });
        await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: permission.id } });
        await prisma.userRole.create({
          data: { tenantId: ctx.tenantAId, userId: cashierId, roleId: role.id, branchId: null },
        });

        const explicitClaim = await AuthorizationService.evaluate({
          userId: cashierId, role: "CASHIER", tenantId: ctx.tenantAId, isActive: true, permissions: [platformKey],
        }, platformKey, { tenantId: ctx.tenantAId });
        const wildcardClaim = await AuthorizationService.evaluate({
          userId: cashierId, role: "CASHIER", tenantId: ctx.tenantAId, isActive: true, permissions: ["*"],
        }, platformKey, { tenantId: ctx.tenantAId });
        const staleOwnerClaim = await AuthorizationService.evaluate({
          userId: cashierId, role: "PLATFORM_OWNER", tenantId: ctx.tenantAId, isActive: true, permissions: ["*"],
        }, platformKey, { tenantId: ctx.tenantAId });
        const systemReset = await AuthorizationService.evaluate({
          userId: cashierId, role: "CASHIER", tenantId: ctx.tenantAId, isActive: true,
        }, "system.admin_reset", { tenantId: ctx.tenantAId });

        expect(explicitClaim.allowed).toBe(false);
        expect(wildcardClaim.allowed).toBe(false);
        expect(staleOwnerClaim.allowed).toBe(false);
        expect(systemReset.allowed).toBe(false);
      } finally {
        await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId, roleId: role.id } });
        await prisma.customRole.delete({ where: { id_tenantId: { id: role.id, tenantId: ctx.tenantAId } } });
        await prisma.permission.deleteMany({ where: { key: platformKey } });
        PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
      }
    });

    it("allows only a database-verified PLATFORM_OWNER and rejects platform authority mapped into TenantUser.role", async () => {
      const ownerUsername = `ci_iam002_platform_owner_${ctx.suffix}`;
      const forgedUsername = `ci_iam002_forged_platform_${ctx.suffix}`;
      const owner = await prisma.user.create({
        data: { username: ownerUsername, passwordHash: "ci-only-not-used", role: Role.PLATFORM_OWNER, isActive: true },
      });
      const forged = await prisma.user.create({
        data: { username: forgedUsername, passwordHash: "ci-only-not-used", role: Role.CASHIER, isActive: true },
      });
      try {
        await prisma.tenantUser.createMany({
          data: [
            { tenantId: ctx.tenantAId, userId: owner.id, role: "STAFF" },
            { tenantId: ctx.tenantAId, userId: forged.id, role: "PLATFORM_OWNER" },
          ],
        });
        const verifiedOwner = await AuthorizationService.evaluate({
          userId: owner.id, role: "PLATFORM_OWNER", tenantId: ctx.tenantAId, isActive: true,
        }, "platform.dashboard.view", { tenantId: ctx.tenantAId });
        expect(verifiedOwner.allowed).toBe(true);

        await expect(
          AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, forged.id),
        ).rejects.toThrow("RBAC_PLATFORM_ROLE_NOT_TENANT_ROLE");
      } finally {
        PermissionService.invalidateUser(owner.id);
        PermissionService.invalidateUser(forged.id);
        await prisma.tenantUser.deleteMany({ where: { userId: { in: [owner.id, forged.id] } } });
        await prisma.user.deleteMany({ where: { id: { in: [owner.id, forged.id] } } });
      }
    });

    it("preserves the legacy User.role for a single registered STAFF membership", async () => {
      const username = `ci_iam002_staff_compat_${ctx.suffix}`;
      const customKey = `iam002.staff_custom.${ctx.suffix}`;
      const staff = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: Role.PHARMACIST, isActive: true },
      });
      const role = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `IAM002 STAFF Compatibility ${ctx.suffix}`, isSystemRole: false },
      });
      try {
        await prisma.tenantUser.create({
          data: { tenantId: ctx.tenantAId, userId: staff.id, role: "STAFF" },
        });
        const permission = await prisma.permission.create({
          data: { key: customKey, module: "iam002", action: "staff_custom" },
        });
        await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: permission.id } });
        await RoleService.assignUserRoles(ctx.tenantAId, staff.id, [role.id]);

        const effective = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, staff.id);
        expect(effective.has(customKey)).toBe(true);
        expect(effective.has("sales.invoice.create")).toBe(true);
        expect(effective.has("purchases.invoice.create")).toBe(true);
        expect(effective.has("sync.view")).toBe(true);
      } finally {
        PermissionService.invalidateUser(staff.id);
        await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: staff.id } });
        await prisma.customRole.deleteMany({ where: { id: role.id, tenantId: ctx.tenantAId } });
        await prisma.permission.deleteMany({ where: { key: customKey } });
        await prisma.tenantUser.deleteMany({ where: { tenantId: ctx.tenantAId, userId: staff.id } });
        await prisma.user.delete({ where: { id: staff.id } });
      }
    });

    it("does not propagate a legacy STAFF global role across multiple tenant memberships", async () => {
      const username = `ci_iam002_staff_multi_${ctx.suffix}`;
      const customKey = `iam002.staff_tenant_a_only.${ctx.suffix}`;
      const staff = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: Role.PHARMACIST, isActive: true },
      });
      const role = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `IAM002 STAFF Tenant A ${ctx.suffix}`, isSystemRole: false },
      });
      try {
        await prisma.tenantUser.createMany({
          data: [
            { tenantId: ctx.tenantAId, userId: staff.id, role: "STAFF" },
            { tenantId: ctx.tenantBId, userId: staff.id, role: "STAFF" },
          ],
        });
        const permission = await prisma.permission.create({
          data: { key: customKey, module: "iam002", action: "tenant_a_only" },
        });
        await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: permission.id } });
        await RoleService.assignUserRoles(ctx.tenantAId, staff.id, [role.id]);

        const tenantA = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, staff.id);
        const tenantB = await AuthorizationService.getUserEffectivePermissions(ctx.tenantBId, staff.id);
        expect(tenantA.has(customKey)).toBe(true);
        expect(tenantA.has("sales.invoice.create")).toBe(false);
        expect(tenantB.has(customKey)).toBe(false);
        expect(tenantB.has("sales.invoice.create")).toBe(false);
      } finally {
        PermissionService.invalidateUser(staff.id);
        await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: staff.id } });
        await prisma.customRole.deleteMany({ where: { id: role.id, tenantId: ctx.tenantAId } });
        await prisma.permission.deleteMany({ where: { key: customKey } });
        await prisma.tenantUser.deleteMany({ where: { userId: staff.id } });
        await prisma.user.delete({ where: { id: staff.id } });
      }
    });

    it("rejects Platform permissions from tenant custom roles and user overrides", async () => {
      const platformPermission = "platform.backups.manage";
      await expect(
        RoleService.createRole(ctx.tenantAId, {
          name: `IAM002 Platform Role Block ${ctx.suffix}`,
          permissions: [platformPermission],
        })
      ).rejects.toThrow("RBAC_PLATFORM_PERMISSION_FORBIDDEN");

      await expect(
        RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, platformPermission, "ALLOW", ctx.userAId)
      ).rejects.toThrow("RBAC_PLATFORM_PERMISSION_FORBIDDEN");

      const createdRole = await prisma.customRole.findFirst({
        where: { tenantId: ctx.tenantAId, name: `IAM002 Platform Role Block ${ctx.suffix}` },
      });
      const override = await prisma.userPermissionOverride.findFirst({
        where: { tenantId: ctx.tenantAId, userId: cashierId, permission: { key: platformPermission } },
      });
      expect(createdRole).toBeNull();
      expect(override).toBeNull();
    });

    it("validates target membership, tenant role ownership and branch membership before replacing assignments", async () => {
      const tenantARole = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM002 Assign A ${ctx.suffix}`, permissions: ["users.view"],
      });
      const tenantBRole = await RoleService.createRole(ctx.tenantBId, {
        name: `IAM002 Assign B ${ctx.suffix}`, permissions: ["users.view"],
      });
      try {
        await RoleService.assignUserRoles(ctx.tenantAId, cashierId, [tenantARole.id, tenantARole.id]);
        expect(await prisma.userRole.count({ where: { tenantId: ctx.tenantAId, userId: cashierId, roleId: tenantARole.id } })).toBe(1);

        await expect(RoleService.assignUserRoles(ctx.tenantAId, ctx.userBId, [tenantARole.id]))
          .rejects.toThrow("RBAC_TARGET_MEMBERSHIP_REQUIRED");
        await expect(RoleService.assignUserRoles(ctx.tenantAId, cashierId, [tenantBRole.id]))
          .rejects.toThrow("RBAC_ROLE_NOT_IN_TENANT");
        await expect(RoleService.assignUserRoles(ctx.tenantAId, cashierId, [tenantARole.id], ctx.branchBId))
          .rejects.toThrow("RBAC_BRANCH_NOT_IN_TENANT");

        expect(await prisma.userRole.count({ where: { tenantId: ctx.tenantAId, userId: cashierId, roleId: tenantARole.id } })).toBe(1);
        const tenantRoles = await RoleService.getRoles(ctx.tenantAId);
        expect(tenantRoles.some((entry) => entry.id === tenantBRole.id)).toBe(false);
      } finally {
        await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: cashierId } });
        await RoleService.deleteRole(ctx.tenantAId, tenantARole.id);
        await RoleService.deleteRole(ctx.tenantBId, tenantBRole.id);
      }
    });

    it("rolls back custom-role create and update when a duplicate permission binding fails", async () => {
      const createName = `IAM002 Create Rollback ${ctx.suffix}`;
      const createKey = `iam002.rollback_create.${ctx.suffix}`;
      await expect(RoleService.createRole(ctx.tenantAId, {
        name: createName, permissions: [createKey, createKey],
      })).rejects.toThrow("RBAC_PERMISSION_KEY_UNKNOWN");
      expect(await prisma.customRole.findFirst({ where: { tenantId: ctx.tenantAId, name: createName } })).toBeNull();
      expect(await prisma.permission.findUnique({ where: { key: createKey } })).toBeNull();

      const updateRole = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM002 Update Rollback ${ctx.suffix}`, permissions: ["users.view"],
      });
      try {
        await expect(RoleService.updateRole(ctx.tenantAId, updateRole.id, {
          name: `IAM002 Update Rollback Changed ${ctx.suffix}`,
          permissions: ["users.create", "users.create"],
        })).rejects.toThrow("RBAC_ROLE_UPDATE_FAILED");

        const stored = await prisma.customRole.findUnique({
          where: { id_tenantId: { id: updateRole.id, tenantId: ctx.tenantAId } },
          include: { permissions: { include: { permission: true } } },
        });
        expect(stored?.name).toBe(`IAM002 Update Rollback ${ctx.suffix}`);
        expect(stored?.permissions.map((entry: any) => entry.permission.key)).toEqual(["users.view"]);
      } finally {
        await prisma.customRole.deleteMany({ where: { id: updateRole.id, tenantId: ctx.tenantAId } });
      }
    });

    it("rejects tenant wildcard permission grants through RoleService", async () => {
      await expect(RoleService.createRole(ctx.tenantAId, {
        name: `IAM002 Wildcard ${ctx.suffix}`, permissions: ["*"],
      })).rejects.toThrow("RBAC_TENANT_WILDCARD_FORBIDDEN");
    });


    it("rejects unknown, wildcard, and platform permission keys before creating Permission rows", async () => {
      const unknownKey = `ci.unregistered.${ctx.suffix}`;
      await expect(RoleService.createRole(ctx.tenantAId, {
        name: `U1 unknown key ${ctx.suffix}`, permissions: [unknownKey],
      })).rejects.toThrow("RBAC_PERMISSION_KEY_UNKNOWN");
      await expect(RoleService.createRole(ctx.tenantAId, {
        name: `U1 platform key ${ctx.suffix}`, permissions: ["platform.tenants.read"],
      })).rejects.toThrow("RBAC_PLATFORM_PERMISSION_FORBIDDEN");
      await expect(RoleService.createRole(ctx.tenantAId, {
        name: `U1 reset key ${ctx.suffix}`, permissions: ["system.admin_reset"],
      })).rejects.toThrow("RBAC_PLATFORM_PERMISSION_FORBIDDEN");
      expect(await prisma.permission.findUnique({ where: { key: unknownKey } })).toBeNull();
      expect(await prisma.customRole.findFirst({ where: { tenantId: ctx.tenantAId, name: `U1 unknown key ${ctx.suffix}` } })).toBeNull();
    });

    it("keeps prior role permissions unchanged when updateRole receives an unknown catalog key", async () => {
      const role = await RoleService.createRole(ctx.tenantAId, {
        name: `U1 atomic role ${ctx.suffix}`, permissions: ["users.view"],
      });
      const unknownKey = `not.in.catalog.${ctx.suffix}`;
      try {
        await expect(RoleService.updateRole(ctx.tenantAId, role.id, {
          name: `U1 atomic changed ${ctx.suffix}`, permissions: [unknownKey],
        })).rejects.toThrow("RBAC_PERMISSION_KEY_UNKNOWN");
        const stored = await prisma.customRole.findUnique({
          where: { id_tenantId: { id: role.id, tenantId: ctx.tenantAId } },
          include: { permissions: { include: { permission: true } } },
        });
        expect(stored?.name).toBe(`U1 atomic role ${ctx.suffix}`);
        expect(stored?.permissions.map((entry: any) => entry.permission.key)).toEqual(["users.view"]);
        expect(await prisma.permission.findUnique({ where: { key: unknownKey } })).toBeNull();
      } finally {
        await prisma.customRole.deleteMany({ where: { id: role.id, tenantId: ctx.tenantAId } });
      }
    });

    it("lists only active branches from the authenticated tenant and rejects a foreign tenant query", async () => {
      const result = await fetch(`${baseUrl}/api/organization/branches`, {
        headers: { authorization: `Bearer ${ctx.tokenA}` },
      });
      const body = await result.json();
      expect(result.status, JSON.stringify(body)).toBe(200);
      expect(body.data.some((branch: any) => branch.id === ctx.branchAId)).toBe(true);
      expect(body.data.some((branch: any) => branch.id === ctx.branchBId)).toBe(false);
      expect(body.data.every((branch: any) => branch.isActive === true)).toBe(true);

      const foreignScope = await fetch(`${baseUrl}/api/organization/branches?tenantId=${ctx.tenantBId}`, {
        headers: { authorization: `Bearer ${ctx.tokenA}` },
      });
      expect(foreignScope.status).toBe(403);
      expect(await foreignScope.json()).toEqual({ error: "TENANT_CONTEXT_MISMATCH" });
    });

    it("creates users with the selected TenantUser.role and one verified branch in a single transaction", async () => {
      const username = `ci_u1_create_${ctx.suffix}`;
      const result = await fetch(`${baseUrl}/api/organization/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ username, password: "CI-only-password-2026!", role: "CASHIER", branchId: ctx.branchAId, roleIds: [] }),
      });
      const body = await result.json();
      expect(result.status, JSON.stringify(body)).toBe(201);
      const created = await prisma.user.findUnique({ where: { username }, select: { id: true, role: true } });
      expect(created?.role).toBe("CASHIER");
      const membership = await prisma.tenantUser.findUnique({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: created!.id } },
        select: { role: true },
      });
      expect(membership?.role).toBe("CASHIER");
      expect(await prisma.branchUser.findFirst({ where: { tenantId: ctx.tenantAId, userId: created!.id, branchId: ctx.branchAId } })).not.toBeNull();
      await prisma.branchUser.deleteMany({ where: { userId: created!.id } });
      await prisma.tenantUser.deleteMany({ where: { userId: created!.id } });
      await prisma.auditLog.deleteMany({ where: { entityId: created!.id } });
      await prisma.user.delete({ where: { id: created!.id } });
    });

    it("rejects protected base roles, short passwords, foreign branches, and role names in roleIds", async () => {
      const privilegedName = `ci_u1_privileged_${ctx.suffix}`;
      const privileged = await fetch(`${baseUrl}/api/organization/users`, {
        method: "POST", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ username: privilegedName, password: "CI-only-password-2026!", role: "TENANT_ADMIN", branchId: ctx.branchAId, roleIds: [] }),
      });
      expect(privileged.status).toBe(403);
      expect(await prisma.user.findUnique({ where: { username: privilegedName } })).toBeNull();

      const shortPasswordName = `ci_u1_short_pw_${ctx.suffix}`;
      const shortPassword = await fetch(`${baseUrl}/api/organization/users`, {
        method: "POST", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ username: shortPasswordName, password: "short", role: "CASHIER", branchId: ctx.branchAId, roleIds: [] }),
      });
      expect(shortPassword.status).toBe(400);
      expect(await prisma.user.findUnique({ where: { username: shortPasswordName } })).toBeNull();

      const roleNameUsername = `ci_u1_role_name_${ctx.suffix}`;
      const roleNameAsId = await fetch(`${baseUrl}/api/organization/users`, {
        method: "POST", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ username: roleNameUsername, password: "CI-only-password-2026!", role: "CASHIER", branchId: ctx.branchAId, roleIds: ["CASHIER"] }),
      });
      expect(roleNameAsId.status).toBe(400);
      expect(await prisma.user.findUnique({ where: { username: roleNameUsername } })).toBeNull();

      const foreignBranchUsername = `ci_u1_foreign_branch_${ctx.suffix}`;
      const foreignBranch = await fetch(`${baseUrl}/api/organization/users`, {
        method: "POST", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ username: foreignBranchUsername, password: "CI-only-password-2026!", role: "CASHIER", branchId: ctx.branchBId, roleIds: [] }),
      });
      expect(foreignBranch.status).toBe(403);
      expect(await prisma.user.findUnique({ where: { username: foreignBranchUsername } })).toBeNull();
    });

    it("requires an active tenant member with users.permissions.override to write a user override", async () => {
      await expect(RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, "sales.invoice.view", "ALLOW", ctx.userBId))
        .rejects.toThrow("RBAC_OVERRIDE_ACTOR_MEMBERSHIP_REQUIRED");
      await expect(RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, "sales.invoice.view", "ALLOW", cashierId))
        .rejects.toThrow("RBAC_OVERRIDE_ACTOR_FORBIDDEN");
    });

    it("replaces permission overrides atomically through GET/PUT and rejects cross-tenant targets", async () => {
      const username = `ci_u1_override_target_${ctx.suffix}`;
      const target = await prisma.user.create({ data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true } });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });
      const endpoint = `${baseUrl}/api/rbac/users/${target.id}/overrides`;
      try {
        const emptyRead = await fetch(endpoint, { headers: { authorization: `Bearer ${ctx.tokenA}` } });
        expect(emptyRead.status).toBe(200);
        expect((await emptyRead.json()).data).toEqual([]);

        const saved = await fetch(endpoint, {
          method: "PUT", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({ overrides: [
            { permissionKey: "sales.invoice.view", effect: "ALLOW" },
            { permissionKey: "sales.invoice.approve", effect: "DENY" },
          ] }),
        });
        expect(saved.status).toBe(200);
        const readBack = await fetch(endpoint, { headers: { authorization: `Bearer ${ctx.tokenA}` } });
        const records = (await readBack.json()).data;
        expect(records).toEqual(expect.arrayContaining([
          { permissionKey: "sales.invoice.view", effect: "ALLOW" },
          { permissionKey: "sales.invoice.approve", effect: "DENY" },
        ]));

        const invalid = await fetch(endpoint, {
          method: "PUT", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({ overrides: [
            { permissionKey: "sales.invoice.view", effect: "ALLOW" },
            { permissionKey: `unknown.permission.${ctx.suffix}`, effect: "DENY" },
          ] }),
        });
        expect(invalid.status).toBe(400);
        const preserved = (await RoleService.getUserPermissionOverrides(ctx.tenantAId, target.id))
          .map((x) => [x.permissionKey, x.effect])
          .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
        expect(preserved).toEqual([
          ["sales.invoice.approve", "DENY"], ["sales.invoice.view", "ALLOW"],
        ]);

        const duplicate = await fetch(endpoint, {
          method: "PUT", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({ overrides: [
            { permissionKey: "sales.invoice.view", effect: "ALLOW" },
            { permissionKey: "sales.invoice.view", effect: "DENY" },
          ] }),
        });
        expect(duplicate.status).toBe(400);

        const invalidEffect = await fetch(endpoint, {
          method: "PUT", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({ overrides: [{ permissionKey: "sales.invoice.view", effect: "INHERIT" }] }),
        });
        expect(invalidEffect.status).toBe(400);
        const stillPreserved = (await RoleService.getUserPermissionOverrides(ctx.tenantAId, target.id))
          .map((x) => [x.permissionKey, x.effect])
          .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
        expect(stillPreserved).toEqual([
          ["sales.invoice.approve", "DENY"], ["sales.invoice.view", "ALLOW"],
        ]);

        // Prove a real PostgreSQL write failure after the replacement transaction
        // starts cannot delete the previously committed override set.
        try {
          await prisma.$executeRawUnsafe("CREATE OR REPLACE FUNCTION pharmaflow_fail_override_replace() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''simulated atomic override replacement failure''; END;'");
          await prisma.$executeRawUnsafe(`CREATE TRIGGER pharmaflow_fail_override_replace_trigger BEFORE INSERT ON "user_permission_overrides" FOR EACH ROW EXECUTE FUNCTION pharmaflow_fail_override_replace()`);
          const failedReplacement = await fetch(endpoint, {
            method: "PUT", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
            body: JSON.stringify({ overrides: [{ permissionKey: "sales.invoice.create", effect: "ALLOW" }] }),
          });
          expect(failedReplacement.status).toBe(400);
          const afterWriteFailure = (await RoleService.getUserPermissionOverrides(ctx.tenantAId, target.id))
            .map((x) => [x.permissionKey, x.effect])
            .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
          expect(afterWriteFailure).toEqual([
            ["sales.invoice.approve", "DENY"], ["sales.invoice.view", "ALLOW"],
          ]);
        } finally {
          await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS pharmaflow_fail_override_replace_trigger ON "user_permission_overrides"`);
          await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS pharmaflow_fail_override_replace()");
        }

        const cleared = await fetch(endpoint, {
          method: "PUT", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({ overrides: [] }),
        });
        expect(cleared.status).toBe(200);
        expect(await RoleService.getUserPermissionOverrides(ctx.tenantAId, target.id)).toEqual([]);

        const foreign = await fetch(`${baseUrl}/api/rbac/users/${ctx.userBId}/overrides`, {
          method: "PUT", headers: { authorization: `Bearer ${ctx.tokenA}`, "content-type": "application/json" },
          body: JSON.stringify({ overrides: [{ permissionKey: "users.view", effect: "DENY" }] }),
        });
        expect([403, 404]).toContain(foreign.status);
        expect(await prisma.userPermissionOverride.count({ where: { tenantId: ctx.tenantBId, userId: ctx.userBId } })).toBe(0);
      } finally {
        await prisma.userPermissionOverride.deleteMany({ where: { tenantId: ctx.tenantAId, userId: target.id } });
        await prisma.tenantUser.deleteMany({ where: { tenantId: ctx.tenantAId, userId: target.id } });
        await prisma.user.deleteMany({ where: { id: target.id } });
      }
    });

    it("uses TenantUser.role per tenant and refreshes cached permissions after role change", async () => {
      const scopedUsername = `ci_iam002_multi_tenant_${ctx.suffix}`;
      const scopedUser = await prisma.user.create({
        data: { username: scopedUsername, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      try {
        await prisma.tenantUser.createMany({
          data: [
            { tenantId: ctx.tenantAId, userId: scopedUser.id, role: "CASHIER" },
            { tenantId: ctx.tenantBId, userId: scopedUser.id, role: "TENANT_ADMIN" },
          ],
        });

        const tenantAToken = tokenFor(scopedUser.id, scopedUsername, "CASHIER", ctx.tenantAId);
        const tenantBToken = tokenFor(scopedUser.id, scopedUsername, "CASHIER", ctx.tenantBId);
        const tenantAResult = await getPermissions(scopedUser.id, tenantAToken);
        const tenantBResult = await getPermissions(scopedUser.id, tenantBToken);
        expect(tenantAResult.status, JSON.stringify(tenantAResult.body)).toBe(200);
        expect(tenantBResult.status, JSON.stringify(tenantBResult.body)).toBe(200);
        expect(tenantAResult.body.data.effectivePermissions).not.toContain("users.create");
        expect(tenantBResult.body.data.effectivePermissions).toContain("users.create");

        await prisma.tenantUser.update({
          where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: scopedUser.id } },
          data: { role: "TENANT_ADMIN", updatedAt: new Date(Date.now() + 2000) },
        });
        const changedRoleResult = await getPermissions(scopedUser.id, tenantAToken);
        expect(changedRoleResult.status, JSON.stringify(changedRoleResult.body)).toBe(200);
        expect(changedRoleResult.body.data.effectivePermissions).toContain("users.create");

        await prisma.tenantUser.delete({
          where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: scopedUser.id } },
        });
        const removedMembershipResult = await getPermissions(scopedUser.id, tenantAToken);
        expect(removedMembershipResult.status).toBe(403);
      } finally {
        PermissionService.invalidateUser(scopedUser.id);
        await prisma.userRole.deleteMany({ where: { userId: scopedUser.id } });
        await prisma.userPermissionOverride.deleteMany({ where: { userId: scopedUser.id } });
        await prisma.tenantUser.deleteMany({ where: { userId: scopedUser.id } });
        await prisma.user.delete({ where: { id: scopedUser.id } });
      }
    });
  },
);
