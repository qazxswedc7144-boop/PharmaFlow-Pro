import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { AddressInfo } from "node:net";
import { definePostgresHttpSuite, request, type PostgresHttpContext } from "./helpers/postgres-http.integration.helpers.js";
import { authenticateToken } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { prisma } from "../database/prisma.js";
import { getJwtSecret } from "../security/jwtSecrets.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { RoleService } from "../services/rbac/role.service.js";
import { FinancialTransactionService } from "../modules/accounting/services/financialTransaction.service.js";

definePostgresHttpSuite(
  "Wave 0 IAM reproduction — PostgreSQL + production HTTP routes",
  (getContext) => {
    let ctx: PostgresHttpContext;
    let server: Server;
    let baseUrl = "";
    const createdUsernames: string[] = [];
    const createdRoleIds: string[] = [];
    const createdInvoiceIds: string[] = [];
    const createdBranchIds: string[] = [];

    function tokenFor(userId: string, username: string, role: string, tenantId: string, branchId?: string) {
      return jwt.sign({ userId, username, role, tenantId, branchId: branchId || null }, getJwtSecret(), {
        algorithm: "HS256", expiresIn: "1h",
      });
    }

    async function http(path: string, options: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: options.method || "GET",
        headers: {
          authorization: `Bearer ${options.token || ctx.tokenA}`,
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
      const { authRouter } = await import("../routes/auth.routes.js");
      const { invoiceRouter } = await import("../routes/invoice.routes.js");
      const { inventoryRouter } = await import("../routes/inventory.routes.js");
      app.use("/api/auth", authRouter);
      app.use("/api/organization", organizationRouter);
      app.use("/api/rbac", rbacRouter);
      app.use("/api/invoices", invoiceRouter);
      app.use("/api/inventory", inventoryRouter);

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
      if (createdInvoiceIds.length) {
        await prisma.invoice.deleteMany({ where: { id: { in: createdInvoiceIds }, tenantId: ctx.tenantAId } });
      }
      if (createdBranchIds.length) {
        await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantAId, branchId: { in: createdBranchIds } } });
        await prisma.branch.deleteMany({ where: { id: { in: createdBranchIds }, tenantId: ctx.tenantAId } });
      }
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

    it("preserves /api/auth/register STAFF compatibility using the verified legacy role", async () => {
      const username = `ci_iam005_registered_staff_${ctx.suffix}`;
      createdUsernames.push(username);
      const result = await http("/api/auth/register", {
        method: "POST",
        body: { username, password: "CI-only-password-2026", role: "PHARMACIST", branchId: ctx.branchAId },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(201);

      const created = await prisma.user.findUnique({ where: { username } });
      expect(created).not.toBeNull();
      const membership = await prisma.tenantUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: created!.id },
      });
      const branchMembership = await prisma.branchUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: created!.id, branchId: ctx.branchAId },
      });
      expect(membership?.role).toBe("STAFF");
      expect(branchMembership).not.toBeNull();

      const effective = await AuthorizationService.getUserEffectivePermissions(
        ctx.tenantAId, created!.id, undefined, ctx.branchAId,
      );
      expect(effective.has("sales.invoice.create")).toBe(true);
      expect(effective.has("inventory.product.view")).toBe(true);
    });

    it("denies tenant administrators from creating global PLATFORM_OWNER accounts", async () => {
      const result = await http("/api/auth/register", {
        method: "POST",
        body: {
          username: `ci_iam005_escalation_${ctx.suffix}`,
          password: "CI-only-password-2026",
          role: "PLATFORM_OWNER",
          branchId: ctx.branchAId,
        },
      });
      expect(result.status).toBe(403);
      expect(result.body?.error).toBe("PRIVILEGE_ESCALATION_FORBIDDEN");
    });

    it("enforces tenant-wide inventory permissions and does not accept branch-only grants", async () => {
      const username = `ci_iam005_inventory_staff_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      const role = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM005 Inventory Scope ${ctx.suffix}`,
        permissions: ["inventory.product.view", "inventory.adjust"],
      });
      createdRoleIds.push(role.id);
      const token = tokenFor(user.id, username, "ACCOUNTANT", ctx.tenantAId, ctx.branchAId);

      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);
      const branchOnly = await http("/api/inventory/products", { token });
      expect(branchOnly.status).toBe(403);

      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id]);
      const tenantWide = await http("/api/inventory/products", { token });
      expect(tenantWide.status, JSON.stringify(tenantWide.body)).toBe(200);

      const invalidMove = await http("/api/inventory/move", { method: "POST", token, body: {} });
      expect(invalidMove.status).toBe(400);
      expect(invalidMove.body?.error || invalidMove.body?.message).toBeTruthy();
    });

    it("enforces branch-specific invoice visibility and service-level posting authorization", async () => {
      const username = `ci_iam005_invoice_staff_${ctx.suffix}`;
      createdUsernames.push(username);
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM005-B-${ctx.suffix}`, name: "IAM-005 Branch B", isActive: true },
      });
      createdBranchIds.push(branchB.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "INVENTORY_MANAGER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
          { tenantId: ctx.tenantAId, userId: user.id, branchId: branchB.id, isDefault: false },
        ],
      });
      const role = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM005 Branch A Sales View ${ctx.suffix}`,
        permissions: ["sales.invoice.view"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);

      const invoiceA = await prisma.invoice.create({
        data: { tenantId: ctx.tenantAId, branchId: ctx.branchAId, invoiceNumber: `IAM005-A-${ctx.suffix}`, type: "SALE", totalAmount: 100 },
      });
      const invoiceB = await prisma.invoice.create({
        data: { tenantId: ctx.tenantAId, branchId: branchB.id, invoiceNumber: `IAM005-B-${ctx.suffix}`, type: "SALE", totalAmount: 200 },
      });
      createdInvoiceIds.push(invoiceA.id, invoiceB.id);

      const tokenA = tokenFor(user.id, username, "INVENTORY_MANAGER", ctx.tenantAId, ctx.branchAId);
      const tokenB = tokenFor(user.id, username, "INVENTORY_MANAGER", ctx.tenantAId, branchB.id);
      const noBranchToken = tokenFor(user.id, username, "INVENTORY_MANAGER", ctx.tenantAId);

      const branchAResult = await http("/api/invoices", { token: tokenA });
      expect(branchAResult.status, JSON.stringify(branchAResult.body)).toBe(200);
      expect(branchAResult.body.invoices.some((entry: any) => entry.id === invoiceA.id)).toBe(true);
      expect(branchAResult.body.invoices.some((entry: any) => entry.id === invoiceB.id)).toBe(false);

      const branchBResult = await http("/api/invoices", { token: tokenB });
      expect(branchBResult.status, JSON.stringify(branchBResult.body)).toBe(200);
      expect(branchBResult.body.invoices.some((entry: any) => entry.id === invoiceA.id || entry.id === invoiceB.id)).toBe(false);

      const noBranchResult = await http("/api/invoices", { token: noBranchToken });
      expect(noBranchResult.status, JSON.stringify(noBranchResult.body)).toBe(200);
      expect(noBranchResult.body.invoices.some((entry: any) => entry.id === invoiceA.id || entry.id === invoiceB.id)).toBe(false);

      const postDenied = await http("/api/invoices/post", {
        method: "POST", token: tokenA, body: { invoiceId: invoiceA.id },
      });
      expect(postDenied.status).toBe(403);
      expect(postDenied.body?.error).toBe("INVOICE_POST_FORBIDDEN");

      await expect(
        FinancialTransactionService.postInvoiceToLedger(invoiceA.id, user.id, "127.0.0.1", ctx.tenantAId, "INVENTORY_MANAGER"),
      ).rejects.toThrow("INVOICE_POST_FORBIDDEN");

      const unchanged = await prisma.invoice.findFirst({ where: { id: invoiceA.id, tenantId: ctx.tenantAId } });
      expect(unchanged?.documentStatus).toBe("ACTIVE");
      expect(await prisma.journalEntry.count({ where: { tenantId: ctx.tenantAId, sourceId: invoiceA.id } })).toBe(0);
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
