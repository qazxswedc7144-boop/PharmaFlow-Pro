import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { AddressInfo } from "node:net";
import { definePostgresHttpSuite, request, type PostgresHttpContext } from "./helpers/postgres-http.integration.helpers.js";
import { authenticateToken } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { prisma } from "../database/prisma.js";

definePostgresHttpSuite(
  "Wave 0 IAM reproduction — PostgreSQL + production HTTP routes",
  (getContext) => {
    let ctx: PostgresHttpContext;
    let server: Server;
    let baseUrl = "";
    const createdUsernames: string[] = [];
    const createdRoleIds: string[] = [];

    async function http(path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: options.method || "GET",
        headers: {
          authorization: `Bearer ${ctx.tokenA}`,
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          ...(options.headers || {}),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      const raw = await response.text();
      let body: any = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      return { status: response.status, body };
    }

    beforeAll(async () => {
      ctx = getContext();
      const app = express();
      app.use(express.json({ limit: "1mb" }));
      app.use("/api", authenticateToken);
      app.use("/api", tenantContextMiddleware);
      app.use("/api", subscriptionGuard);

      const { default: organizationRouter } = await import("../routes/organization.routes.js");
      const { default: rbacRouter } = await import("../routes/rbac.routes.js");
      app.use("/api/organization", organizationRouter);
      app.use("/api/rbac", rbacRouter);

      // Test-only probe through the real production permission middleware.
      app.get(
        "/api/__iam_wave0/branch-probe",
        requirePermission("inventory.product.view"),
        (req, res) => res.status(200).json({ ok: true, selectedBranch: req.headers["x-branch-id"] || null })
      );

      server = app.listen(0);
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      if (createdRoleIds.length) {
        await prisma.userRole.deleteMany({ where: { roleId: { in: createdRoleIds } } });
        await prisma.rolePermission.deleteMany({ where: { roleId: { in: createdRoleIds } } });
        await prisma.customRole.deleteMany({ where: { id: { in: createdRoleIds } } });
      }
      if (createdUsernames.length) {
        const users = await prisma.user.findMany({
          where: { username: { in: createdUsernames } },
          select: { id: true },
        });
        const ids = users.map((u) => u.id);
        if (ids.length) {
          await prisma.userRole.deleteMany({ where: { userId: { in: ids } } });
          await prisma.userPermissionOverride.deleteMany({ where: { userId: { in: ids } } });
          await prisma.branchUser.deleteMany({ where: { userId: { in: ids } } });
          await prisma.tenantUser.deleteMany({ where: { userId: { in: ids } } });
          await prisma.user.deleteMany({ where: { id: { in: ids } } });
        }
      }
      if (server) {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    });

    it("IAM-001 rejects a cross-tenant branch header through the production requirePermission middleware", async () => {
      const result = await http("/api/__iam_wave0/branch-probe", {
        headers: { "x-branch-id": ctx.branchBId },
      });

      // The actor belongs to Tenant A; a request-selected Tenant B branch must fail closed.
      expect(result.status, JSON.stringify(result.body)).toBe(403);
    });

    it("IAM-002 returns target CASHIER permissions rather than inheriting the caller ADMIN role", async () => {
      const username = `ci_iam002_cashier_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "not-used-by-this-test", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" },
      });

      const result = await http(`/api/rbac/users/${target.id}/effective-permissions`);

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.data.userId).toBe(target.id);
      expect(result.body.data.effectivePermissions).not.toContain("users.create");
    });

    it("IAM-003 rejects assigning a Tenant A role to a Tenant B user without Tenant A membership", async () => {
      const role = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `CI IAM003 ${ctx.suffix}`, isSystemRole: false },
      });
      createdRoleIds.push(role.id);

      const { RoleService } = await import("../services/rbac/role.service.js");
      await expect(RoleService.assignUserRoles(ctx.tenantAId, ctx.userBId, [role.id]))
        .rejects.toThrow("RBAC_TARGET_MEMBERSHIP_REQUIRED");

      const targetMembership = await prisma.tenantUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: ctx.userBId },
      });
      const illegalBinding = await prisma.userRole.findFirst({
        where: { tenantId: ctx.tenantAId, userId: ctx.userBId, roleId: role.id },
      });

      expect(targetMembership).toBeNull();
      expect(illegalBinding).toBeNull();
    });

    it("IAM-004 creates a real user and tenant/branch membership atomically", async () => {
      const username = `ci_iam004_user_${ctx.suffix}`;
      createdUsernames.push(username);
      const result = await http("/api/organization/users", {
        method: "POST",
        body: { username, password: "CI-only-password-2026", role: "CASHIER", branchId: ctx.branchAId, isActive: true },
      });

      expect(result.status, JSON.stringify(result.body)).toBe(201);
      const persisted = await prisma.user.findUnique({ where: { username } });
      expect(persisted).not.toBeNull();
      expect(result.body.data.id).toBe(persisted?.id);
      expect(persisted?.passwordHash).not.toBe("secure_placeholder_hash");
      const membership = await prisma.tenantUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: persisted!.id },
      });
      const branchMembership = await prisma.branchUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: persisted!.id, branchId: ctx.branchAId },
      });
      expect(membership?.role).toBe("STAFF");
      expect(branchMembership).not.toBeNull();
    });

    it("IAM-004 rejects duplicate usernames without returning a false success", async () => {
      const result = await http("/api/organization/users", {
        method: "POST",
        body: { username: ctx.usernameA, password: "CI-only-password-2026", role: "CASHIER", branchId: ctx.branchAId, isActive: true },
      });

      expect(result.status).toBe(409);
      expect(result.body?.success).toBe(false);
    });
  }
);
