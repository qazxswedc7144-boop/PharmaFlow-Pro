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
