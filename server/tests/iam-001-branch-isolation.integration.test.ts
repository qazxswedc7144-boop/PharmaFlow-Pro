import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { definePostgresHttpSuite, type PostgresHttpContext } from "./helpers/postgres-http.integration.helpers.js";
import { authenticateToken } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { requireAnyPermission, requireBranchAccess, requirePermission } from "../middleware/permission.middleware.js";
import { getJwtSecret } from "../security/jwtSecrets.js";
import { prisma } from "../database/prisma.js";

definePostgresHttpSuite(
  "IAM-001 branch isolation — PostgreSQL security integration",
  (getContext) => {
    let ctx: PostgresHttpContext;
    let server: Server;
    let baseUrl = "";
    let cashierToken = "";
    let multiBranchToken = "";
    let cashierUserId = "";
    let multiBranchUserId = "";
    let sameTenantBranchBId = "";
    let multiBranchCId = "";
    let unassignedBranchDId = "";

    const permission = "inventory.product.view";

    function issueToken(userId: string, username: string, role: string, tenantId: string, branchId?: string) {
      return jwt.sign(
        { userId, username, role, tenantId, branchId: branchId || null },
        getJwtSecret(),
        { algorithm: "HS256", expiresIn: "15m" },
      );
    }

    async function http(
      path: string,
      options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
    ) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: options.method || "GET",
        headers: {
          authorization: `Bearer ${options.token || cashierToken}`,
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

      const cashierUsername = `ci_iam001_cashier_${ctx.suffix}`;
      const multiUsername = `ci_iam001_multi_${ctx.suffix}`;
      const cashier = await prisma.user.create({
        data: { username: cashierUsername, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      const multi = await prisma.user.create({
        data: { username: multiUsername, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      cashierUserId = cashier.id;
      multiBranchUserId = multi.id;

      await prisma.tenantUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: cashier.id, role: "CASHIER" },
          { tenantId: ctx.tenantAId, userId: multi.id, role: "CASHIER" },
        ],
      });

      const sameTenantBranchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM001-B-${ctx.suffix}`, name: "IAM-001 Branch B", isActive: true },
      });
      const multiBranchC = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM001-C-${ctx.suffix}`, name: "IAM-001 Branch C", isActive: true },
      });
      const unassignedBranchD = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM001-D-${ctx.suffix}`, name: "IAM-001 Branch D", isActive: true },
      });
      sameTenantBranchBId = sameTenantBranchB.id;
      multiBranchCId = multiBranchC.id;
      unassignedBranchDId = unassignedBranchD.id;

      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: cashier.id, branchId: ctx.branchAId, isDefault: true },
          { tenantId: ctx.tenantAId, userId: multi.id, branchId: ctx.branchAId, isDefault: true },
          { tenantId: ctx.tenantAId, userId: multi.id, branchId: multiBranchC.id, isDefault: false },
        ],
      });

      cashierToken = issueToken(cashier.id, cashierUsername, "CASHIER", ctx.tenantAId, ctx.branchAId);
      multiBranchToken = issueToken(multi.id, multiUsername, "CASHIER", ctx.tenantAId, ctx.branchAId);

      const app = express();
      app.use(express.json({ limit: "1mb" }));
      app.use("/api", authenticateToken);
      app.use("/api", tenantContextMiddleware);
      app.use("/api", subscriptionGuard);

      app.get("/api/iam001/permission", requirePermission(permission), (_req, res) => res.status(200).json({ ok: true }));
      app.post("/api/iam001/permission", requirePermission(permission), (_req, res) => res.status(200).json({ ok: true }));
      app.get("/api/iam001/any", requireAnyPermission([permission]), (_req, res) => res.status(200).json({ ok: true }));
      app.get("/api/iam001/branch/:branchId", requireBranchAccess(), (_req, res) => res.status(200).json({ ok: true }));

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
      const userIds = [cashierUserId, multiBranchUserId].filter(Boolean);
      const branchIds = [sameTenantBranchBId, multiBranchCId, unassignedBranchDId].filter(Boolean);
      if (userIds.length) {
        await prisma.branchUser.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.tenantUser.deleteMany({ where: { userId: { in: userIds }, tenantId: ctx.tenantAId } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
      if (branchIds.length) {
        await prisma.branch.deleteMany({ where: { id: { in: branchIds }, tenantId: ctx.tenantAId } });
      }
    });

    it("rejects CASHIER branch spoofing through x-branch-id in requirePermission", async () => {
      const result = await http("/api/iam001/permission", {
        headers: { "x-branch-id": sameTenantBranchBId },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(403);
    });

    it("rejects CASHIER branch spoofing through req.body.branchId", async () => {
      const result = await http("/api/iam001/permission", {
        method: "POST",
        body: { branchId: sameTenantBranchBId },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(403);
    });

    it("rejects a foreign-tenant branch for a verified Tenant A administrator", async () => {
      // The fixture actor is ADMIN globally and TENANT_ADMIN in Tenant A.
      const result = await http("/api/iam001/permission", {
        token: ctx.tokenA,
        headers: { "x-branch-id": ctx.branchBId },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(403);
    });

    it("allows CASHIER to access its own Branch A through requirePermission and requireBranchAccess", async () => {
      const permissionResult = await http("/api/iam001/permission");
      const branchResult = await http(`/api/iam001/branch/${ctx.branchAId}`);
      expect(permissionResult.status, JSON.stringify(permissionResult.body)).toBe(200);
      expect(branchResult.status, JSON.stringify(branchResult.body)).toBe(200);
    });

    it("allows requireAnyPermission only for a branch with verified BranchUser membership", async () => {
      const allowed = await http("/api/iam001/any", {
        token: multiBranchToken,
        headers: { "x-branch-id": multiBranchCId },
      });
      const denied = await http("/api/iam001/any", {
        token: multiBranchToken,
        headers: { "x-branch-id": unassignedBranchDId },
      });
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    });

    it("allows a multi-branch user only on branches with actual BranchUser membership", async () => {
      const allowed = await http(`/api/iam001/branch/${multiBranchCId}`, { token: multiBranchToken });
      const denied = await http(`/api/iam001/branch/${unassignedBranchDId}`, { token: multiBranchToken });
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    });
  },
);
