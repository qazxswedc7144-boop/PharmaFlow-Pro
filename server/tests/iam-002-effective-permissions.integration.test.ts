import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

async function withUnavailableTable<T>(
  tableName: "user_permission_overrides" | "user_roles" | "roles",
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
      cashierToken = tokenFor(cashier.id, createdUsername, "CASHIER", ctx.tenantAId);

      const app = express();
      app.use(express.json({ limit: "1mb" }));
      app.use("/api", authenticateToken);
      app.use("/api", tenantContextMiddleware);
      app.use("/api", subscriptionGuard);
      const { default: rbacRouter } = await import("../routes/rbac.routes.js");
      app.use("/api/rbac", rbacRouter);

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

    it("refreshes effective-permission cache for ALLOW → DENY and DENY → ALLOW overrides", async () => {
      const permissionKey = "users.create";
      try {
        await RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, permissionKey, "ALLOW");
        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId)).has(permissionKey)).toBe(true);

        await RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, permissionKey, "DENY");
        expect((await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, cashierId)).has(permissionKey)).toBe(false);

        await RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, permissionKey, "ALLOW");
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
        await prisma.customRole.delete({ where: { id_tenantId: { id: role.id, tenantId: ctx.tenantAId } } });
        await prisma.permission.deleteMany({ where: { key: branchScopedPermission } });
        await prisma.branch.delete({ where: { id: branchB.id } });
        PermissionService.invalidateUserCache(ctx.tenantAId, cashierId);
      }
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
      await withUnavailableTable("user_permission_overrides", async () => {
        await expect(RoleService.setUserPermissionOverride(ctx.tenantAId, cashierId, "users.create", "ALLOW"))
          .rejects.toThrow("RBAC_OVERRIDE_WRITE_FAILED");
      });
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
          .rejects.toThrow("RBAC_ROLE_DATA_UNAVAILABLE");
      });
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
