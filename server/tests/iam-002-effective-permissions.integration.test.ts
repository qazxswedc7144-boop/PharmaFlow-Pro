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
  },
);
