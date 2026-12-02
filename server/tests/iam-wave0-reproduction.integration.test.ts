import express from "express";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { AddressInfo } from "node:net";
import { definePostgresHttpSuite, request, type PostgresHttpContext } from "./helpers/postgres-http.integration.helpers.js";
import { authenticateToken } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { prisma } from "../database/prisma.js";
import { getJwtSecret, getJwtRefreshSecret } from "../security/jwtSecrets.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { RoleService } from "../services/rbac/role.service.js";
import { FinancialTransactionService } from "../modules/accounting/services/financialTransaction.service.js";
import { ReplicationGateway } from "../modules/replication/replication.gateway.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { SyncConflictService } from "../modules/sync/sync-conflict.service.js";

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
    const createdDeviceIds: string[] = [];
    const createdAccountIds: string[] = [];
    const createdAccountingPeriodIds: string[] = [];
    const createdJournalIds: string[] = [];
    const createdSyncEventIds: string[] = [];
    const createdReplicationAuditIds: string[] = [];

    function tokenFor(userId: string, username: string, role: string, tenantId: string, branchId?: string, extra: Record<string, unknown> = {}) {
      return jwt.sign({ userId, username, role, tenantId, branchId: branchId || null, ...extra }, getJwtSecret(), {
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
      const { requireRoles } = await import("../middleware/auth.middleware.js");
      const { Role } = await import("@prisma/client");
      const { default: organizationRouter } = await import("../routes/organization.routes.js");
      const { default: rbacRouter } = await import("../routes/rbac.routes.js");
      const { authRouter } = await import("../routes/auth.routes.js");
      const { authV1Router } = await import("../../../apps/api/src/modules/auth/auth.routes.js");
      const { invoiceRouter } = await import("../routes/invoice.routes.js");
      const { inventoryRouter } = await import("../routes/inventory.routes.js");
      const { accountingRouter } = await import("../routes/accounting.routes.js");
      const { default: securityRouter } = await import("../routes/security.routes.js");
      const { default: replicationRouter } = await import("../modules/replication/replication.router.js");
      const { syncRouter } = await import("../modules/sync/sync.router.js");
      const { saasRouter } = await import("../modules/saas/saas.router.js");
      const { consolidationRouter } = await import("../modules/consolidation/consolidation.router.js");
      const { lockingRouter } = await import("../modules/locking/locking.router.js");
      const { platformRouter } = await import("../modules/platform/platform.router.js");

      // Auth routes own their authentication requirements: login and refresh stay public,
      // while register and branch-context enforce authenticateToken themselves.
      app.use("/api/auth", authRouter);
      app.use("/api/v1/auth", authV1Router);
      app.use("/api", authenticateToken);
      app.use("/api", tenantContextMiddleware);
      app.use("/api", subscriptionGuard);
      app.get("/api/iam/tenant-admin-only", authenticateToken, requireRoles([Role.TENANT_ADMIN]), (_req, res) => res.json({ success: true }));
      app.use("/api/organization", organizationRouter);
      app.use("/api/rbac", rbacRouter);
      app.use("/api/invoices", invoiceRouter);
      app.use("/api/inventory", inventoryRouter);
      app.use("/api/accounting", accountingRouter);
      app.use("/api/security", securityRouter);
      app.use("/api/replication", replicationRouter);
      app.use("/api/v1/sync", syncRouter);
      app.use("/api/sync", syncRouter);
      app.use("/api/saas", saasRouter);
      app.use("/api/consolidation", consolidationRouter);
      app.use("/api/locks", lockingRouter);
      app.use("/api/platform", platformRouter);

      // Test-only probe through the real production permission middleware.
      app.get(
        "/api/__iam_wave0/branch-probe",
        requirePermission("inventory.product.view"),
        (req, res) => res.status(200).json({ ok: true, selectedBranch: req.headers["x-branch-id"] || null })
      );
      const operationalPermissionProbes = [
        ["sales-create", "sales.invoice.create"],
        ["purchase-create", "purchases.invoice.create"],
        ["accounting-post", "accounting.journal.post"],
        ["inventory-create", "inventory.product.create"],
        ["sync-view", "sync.view"],
        ["sync-trigger", "sync.trigger"],
        ["sync-all-branches", "sync.all_branches"],
      ] as const;
      for (const [slug, permission] of operationalPermissionProbes) {
        app.get("/api/__iam_wave0/" + slug, requirePermission(permission), (_req, res) => res.status(200).json({ ok: true }));
      }

      server = app.listen(0);
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${address.port}`;
      ReplicationGateway.init(server);
    });

    afterAll(async () => {
      ReplicationGateway.close();
      if (createdInvoiceIds.length) {
        await prisma.invoice.deleteMany({ where: { id: { in: createdInvoiceIds }, tenantId: ctx.tenantAId } });
      }
      if (createdDeviceIds.length) {
        await prisma.deviceRegistration.deleteMany({ where: { tenantId: ctx.tenantAId, deviceId: { in: createdDeviceIds } } });
      }
      if (createdJournalIds.length) {
        await prisma.journalEntry.deleteMany({ where: { tenantId: ctx.tenantAId, id: { in: createdJournalIds } } });
      }
      if (createdAccountIds.length) {
        await prisma.account.deleteMany({ where: { tenantId: ctx.tenantAId, id: { in: createdAccountIds } } });
      }
      if (createdAccountingPeriodIds.length) {
        await prisma.accountingPeriod.deleteMany({ where: { tenantId: ctx.tenantAId, clientId: { in: createdAccountingPeriodIds } } });
      }
      if (createdSyncEventIds.length) {
        await prisma.syncEvent.deleteMany({ where: { eventId: { in: createdSyncEventIds }, tenantId: ctx.tenantAId } });
      }
      if (createdReplicationAuditIds.length) {
        await prisma.auditLog.deleteMany({ where: { entityId: { in: createdReplicationAuditIds }, tenantId: ctx.tenantAId } });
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

    it("IAM-003 allows role assignment to an active user with valid Tenant A membership", async () => {
      const role = await prisma.customRole.create({
        data: { tenantId: ctx.tenantAId, name: `CI IAM003 member ${ctx.suffix}`, isSystemRole: false },
      });
      createdRoleIds.push(role.id);

      const membership = await prisma.tenantUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: ctx.userAId, user: { isActive: true } },
        select: { userId: true },
      });
      expect(membership?.userId).toBe(ctx.userAId);

      await expect(RoleService.assignUserRoles(ctx.tenantAId, ctx.userAId, [role.id])).resolves.toBeUndefined();

      const persistedBinding = await prisma.userRole.findFirst({
        where: { tenantId: ctx.tenantAId, userId: ctx.userAId, roleId: role.id, branchId: null },
      });
      expect(persistedBinding).not.toBeNull();
      expect(persistedBinding).toMatchObject({
        tenantId: ctx.tenantAId,
        userId: ctx.userAId,
        roleId: role.id,
        branchId: null,
      });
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
      expect(membership?.role).toBe("CASHIER");
      expect(branchMembership).not.toBeNull();
    });

    it("requireRoles uses the current PostgreSQL User.role instead of a stale JWT role claim", async () => {
      const username = `ci_iam_require_roles_db_role_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: target.id, role: "STAFF" },
      });
      const staleTenantAdminToken = tokenFor(
        target.id, username, "TENANT_ADMIN", ctx.tenantAId,
      );

      const deniedByDatabaseRole = await http("/api/iam/tenant-admin-only", {
        token: staleTenantAdminToken,
      });
      expect(deniedByDatabaseRole.status).toBe(403);

      await prisma.user.update({
        where: { id: target.id },
        data: { role: "TENANT_ADMIN" },
      });
      const allowedByDatabaseRole = await http("/api/iam/tenant-admin-only", {
        token: staleTenantAdminToken,
      });
      expect(allowedByDatabaseRole.status, JSON.stringify(allowedByDatabaseRole.body)).toBe(200);

      await prisma.user.update({
        where: { id: target.id },
        data: { role: "CASHIER" },
      });
      const revokedByDatabaseRole = await http("/api/iam/tenant-admin-only", {
        token: staleTenantAdminToken,
      });
      expect(revokedByDatabaseRole.status).toBe(403);
    });

    it("does not persist Redis lock bearer tokens in audit records", async () => {
      const { toLockAuditData } = await import("../modules/locking/locking.service.js");
      const bearerToken = "IAM-LOCK-AUDIT-BEARER-SECRET";
      const lockKey = "invoice:private-resource";
      const auditData = toLockAuditData({
        id: bearerToken,
        lockKey,
        branchId: ctx.branchAId,
        ownerId: ctx.userAId,
        ttl: 15000,
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 15000).toISOString(),
        status: "ACQUIRED",
        lockType: "GENERIC",
      }, "LOCK_ACQUIRED", "test lock audit redaction");

      expect(auditData.entityId).toBe(lockKey);
      expect(JSON.stringify(auditData)).not.toContain(bearerToken);
    });

    it("redacts Redis lock bearer tokens from active-lock diagnostics", async () => {
      const { LockingService } = await import("../modules/locking/locking.service.js");
      const { RedisConnectionManager } = await import("../database/redis.js");
      const bearerToken = "IAM-LOCK-BEARER-SECRET";
      const scan = vi.spyOn(RedisConnectionManager, "scanKeys")
        .mockResolvedValue([`lock:${ctx.branchAId}:invoice:private-key`]);
      const get = vi.spyOn(RedisConnectionManager, "get").mockResolvedValue(bearerToken);
      try {
        const activeLocks = await LockingService.getActiveLocks(ctx.branchAId);
        expect(activeLocks).toEqual([{
          lockKey: "invoice:private-key",
          branchId: ctx.branchAId,
          status: "ACQUIRED",
        }]);
        expect(JSON.stringify(activeLocks)).not.toContain(bearerToken);
        expect(activeLocks[0]).not.toHaveProperty("id");
      } finally {
        scan.mockRestore();
        get.mockRestore();
      }
    });

    it("requires sync.all_branches before branchless status, metrics, or device-fleet reads", async () => {
      const username = `ci_iam_sync_tenantwide_view_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      const role = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM Tenantwide Sync View Only ${ctx.suffix}`,
        permissions: ["sync.view"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], null);
      const token = tokenFor(user.id, username, "CASHIER", ctx.tenantAId);

      for (const path of ["/api/sync/status", "/api/sync/metrics", "/api/sync/devices"]) {
        const denied = await http(path, { token });
        expect(denied.status, `${path}: ${JSON.stringify(denied.body)}`).toBe(403);
        expect(denied.body.error).toBe("SYNC_PERMISSION_DENIED");
      }

      await RoleService.updateRole(ctx.tenantAId, role.id, {
        permissions: ["sync.view", "sync.all_branches"],
      });
      const status = await http("/api/sync/status", { token });
      expect(status.status, JSON.stringify(status.body)).toBe(200);
      const metrics = await http("/api/sync/metrics", { token });
      expect(metrics.status, JSON.stringify(metrics.body)).toBe(200);
      const devices = await http("/api/sync/devices", { token });
      expect(devices.status, JSON.stringify(devices.body)).toBe(200);
      expect(devices.body.data.every((device: any) => device.tenantId === ctx.tenantAId)).toBe(true);
    });

    it("persists device revocation and prevents cross-tenant or cross-branch device reuse", async () => {
      const { DeviceService } = await import("../modules/sync/device.service.js");
      const deviceId = `IAM-DEVICE-DURABLE-${ctx.suffix}`;
      createdDeviceIds.push(deviceId);
      const branchA2 = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-DEVICE-BRANCH2-${ctx.suffix}`, name: "IAM Device Branch A2", isActive: true },
      });
      createdBranchIds.push(branchA2.id);

      const registered = await DeviceService.registerDevice({
        deviceId,
        deviceName: "IAM Durable Device",
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId,
        userId: ctx.userAId,
        appVersion: "iam-test",
      });
      expect(registered.status).toBe("ACTIVE");
      const initial = await DeviceService.verifyDevice(ctx.tenantAId, deviceId);
      expect(initial.allowed).toBe(true);

      // Simulate revocation from another serverless instance while this worker
      // still has an ACTIVE cache entry.
      await prisma.deviceRegistration.update({
        where: { deviceId },
        data: {
          status: "REVOKED",
          revokedAt: new Date(),
          revocationReason: "remote worker revocation",
        },
      });
      const remoteRevocation = await DeviceService.verifyDevice(ctx.tenantAId, deviceId);
      expect(remoteRevocation.allowed).toBe(false);
      expect(remoteRevocation.status).toBe("REVOKED");

      const wrongBranchUpdate = await DeviceService.updateDeviceStatus(
        ctx.tenantAId, deviceId, "ACTIVE", "wrong branch", branchA2.id,
      );
      expect(wrongBranchUpdate).toBeNull();

      const reactivated = await DeviceService.updateDeviceStatus(
        ctx.tenantAId, deviceId, "ACTIVE", "authorized reactivation", ctx.branchAId,
      );
      expect(reactivated?.status).toBe("ACTIVE");
      const revoked = await DeviceService.updateDeviceStatus(
        ctx.tenantAId, deviceId, "REVOKED", "security test revocation", ctx.branchAId,
      );
      expect(revoked?.status).toBe("REVOKED");
      const persisted = await prisma.deviceRegistration.findUnique({ where: { deviceId } });
      expect(persisted?.status).toBe("REVOKED");
      expect(persisted?.revocationReason).toBe("security test revocation");

      await expect(DeviceService.registerDevice({
        deviceId,
        deviceName: "Attempted Reactivation",
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId,
        userId: ctx.userAId,
        appVersion: "iam-test",
      })).rejects.toThrow("DEVICE_REVOKED");

      await expect(DeviceService.registerDevice({
        deviceId,
        deviceName: "Cross Tenant Reuse",
        tenantId: ctx.tenantBId,
        branchId: ctx.branchBId,
        userId: ctx.userBId,
        appVersion: "iam-test",
      })).rejects.toThrow("DEVICE_ID_TENANT_CONFLICT");

      await expect(DeviceService.registerDevice({
        deviceId,
        deviceName: "Cross Branch Reuse",
        tenantId: ctx.tenantAId,
        branchId: branchA2.id,
        userId: ctx.userAId,
        appVersion: "iam-test",
      })).rejects.toThrow("DEVICE_ID_BRANCH_CONFLICT");

      const previousNodeEnv = process.env.NODE_ENV;
      try {
        vi.stubEnv("NODE_ENV", "production");
        const unknown = await DeviceService.verifyDevice(ctx.tenantAId, `IAM-UNKNOWN-${ctx.suffix}`);
        expect(unknown.allowed).toBe(false);
        expect(unknown.reason).toBe("DEVICE_NOT_REGISTERED");
      } finally {
        if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
        else vi.stubEnv("NODE_ENV", previousNodeEnv);
        vi.unstubAllEnvs();
      }
    });

    it("denies ordinary branch staff access to lock tokens and lock control endpoints", async () => {
      const username = `ci_iam_lock_staff_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      const token = tokenFor(user.id, username, "CASHIER", ctx.tenantAId, ctx.branchAId);

      const active = await http(`/api/locks/active?branchId=${ctx.branchAId}`, { token });
      expect(active.status, JSON.stringify(active.body)).toBe(403);

      const check = await http(`/api/locks/check/iam-lock?branchId=${ctx.branchAId}`, { token });
      expect(check.status, JSON.stringify(check.body)).toBe(403);

      const release = await http("/api/locks/release", {
        method: "POST",
        token,
        body: { key: "iam-lock", lockId: "not-a-real-token", branchId: ctx.branchAId },
      });
      expect(release.status, JSON.stringify(release.body)).toBe(403);

      const extend = await http("/api/locks/extend", {
        method: "POST",
        token,
        body: { key: "iam-lock", lockId: "not-a-real-token", branchId: ctx.branchAId, ttl: 30000 },
      });
      expect(extend.status, JSON.stringify(extend.body)).toBe(403);

      const recover = await http("/api/locks/recover", {
        method: "POST",
        token,
        body: { branchId: ctx.branchAId },
      });
      expect(recover.status, JSON.stringify(recover.body)).toBe(403);
    });

    it("keeps organization and RBAC administration tenant-wide while allowing explicit branch role assignment", async () => {
      const actorUsername = `ci_iam_branch_admin_scope_${ctx.suffix}`;
      const targetUsername = `ci_iam_branch_admin_target_${ctx.suffix}`;
      createdUsernames.push(actorUsername, targetUsername);
      const actor = await prisma.user.create({
        data: { username: actorUsername, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: actor.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: actor.id, branchId: ctx.branchAId, isDefault: true },
      });
      const target = await prisma.user.create({
        data: { username: targetUsername, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: target.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: target.id, branchId: ctx.branchAId, isDefault: true },
      });

      const branchAdminRole = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM Branch Admin Scope ${ctx.suffix}`,
        permissions: ["users.view", "users.update", "users.roles.manage", "users.permissions.override"],
      });
      const targetBranchRole = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM Target Branch Role ${ctx.suffix}`,
        permissions: ["inventory.adjust"],
      });
      createdRoleIds.push(branchAdminRole.id, targetBranchRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, actor.id, [branchAdminRole.id], ctx.branchAId);
      const token = tokenFor(actor.id, actorUsername, "CASHIER", ctx.tenantAId, ctx.branchAId);

      const userList = await http("/api/organization/users", { token });
      expect(userList.status, JSON.stringify(userList.body)).toBe(403);

      const userStatus = await http(`/api/organization/users/${target.id}/status`, {
        method: "PUT",
        token,
        body: { isActive: false },
      });
      expect(userStatus.status, JSON.stringify(userStatus.body)).toBe(403);

      const roleCatalog = await http("/api/rbac/roles", { token });
      expect(roleCatalog.status, JSON.stringify(roleCatalog.body)).toBe(403);

      const override = await http(`/api/rbac/users/${target.id}/overrides`, {
        method: "POST",
        token,
        body: { permissionKey: "inventory.adjust", effect: "DENY" },
      });
      expect(override.status, JSON.stringify(override.body)).toBe(403);

      const tenantWideAssignment = await http(`/api/organization/users/${target.id}/roles`, {
        method: "POST",
        token,
        body: { roleIds: [targetBranchRole.id] },
      });
      expect(tenantWideAssignment.status, JSON.stringify(tenantWideAssignment.body)).toBe(403);
      expect(tenantWideAssignment.body.error).toBe("TENANT_WIDE_ROLE_ASSIGNMENT_FORBIDDEN");

      const branchAssignment = await http(`/api/organization/users/${target.id}/roles`, {
        method: "POST",
        token,
        body: { roleIds: [targetBranchRole.id], branchId: ctx.branchAId },
      });
      expect(branchAssignment.status, JSON.stringify(branchAssignment.body)).toBe(200);
      const binding = await prisma.userRole.findFirst({
        where: { tenantId: ctx.tenantAId, userId: target.id, roleId: targetBranchRole.id, branchId: ctx.branchAId },
      });
      expect(binding).not.toBeNull();
    });

    it("honors financial report DENY overrides on tenant-wide consolidation endpoints", async () => {
      const username = `ci_iam_consolidation_deny_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "ACCOUNTANT" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      await RoleService.setUserPermissionOverride(ctx.tenantAId, user.id, "reports.financial.view", "DENY", ctx.userAId);
      const token = tokenFor(user.id, username, "ACCOUNTANT", ctx.tenantAId, ctx.branchAId);

      const summary = await http("/api/consolidation/summary", { token });
      expect(summary.status, JSON.stringify(summary.body)).toBe(403);
      expect(summary.body.error).toBe("PERMISSION_DENIED");
    });

    it("does not let users.create assign custom roles or create tenant-wide role bindings", async () => {
      const username = `ci_iam_users_create_only_${ctx.suffix}`;
      createdUsernames.push(username);
      const actor = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "AUDITOR", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: actor.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: actor.id, branchId: ctx.branchAId, isDefault: true },
      });
      const createOnlyRole = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM users.create only ${ctx.suffix}`,
        permissions: ["users.create"],
      });
      createdRoleIds.push(createOnlyRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, actor.id, [createOnlyRole.id], ctx.branchAId);
      const token = tokenFor(actor.id, username, "AUDITOR", ctx.tenantAId, ctx.branchAId);

      const scopedAttempt = await http("/api/organization/users", {
        method: "POST",
        token,
        body: {
          username: `ci_iam_escalated_scoped_${ctx.suffix}`,
          password: "CI-only-password-2026",
          role: "CASHIER",
          branchId: ctx.branchAId,
          roleIds: [createOnlyRole.id],
        },
      });
      expect(scopedAttempt.status, JSON.stringify(scopedAttempt.body)).toBe(403);
      expect(scopedAttempt.body.error).toBe("ROLE_ASSIGNMENT_FORBIDDEN");

      const tenantWideAttempt = await http("/api/organization/users", {
        method: "POST",
        token,
        body: {
          username: `ci_iam_escalated_global_${ctx.suffix}`,
          password: "CI-only-password-2026",
          role: "CASHIER",
          roleIds: [createOnlyRole.id],
        },
      });
      expect(tenantWideAttempt.status, JSON.stringify(tenantWideAttempt.body)).toBe(403);
      expect(tenantWideAttempt.body.error).toBe("ROLE_ASSIGNMENT_REQUIRES_BRANCH_SCOPE");

      const created = await prisma.user.findMany({
        where: { username: { in: [
          `ci_iam_escalated_scoped_${ctx.suffix}`,
          `ci_iam_escalated_global_${ctx.suffix}`,
        ] } },
      });
      expect(created).toHaveLength(0);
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

    it("does not auto-create branch membership for a tenant user during login", async () => {
      const username = `ci_iam_login_no_branch_${ctx.suffix}`;
      const password = "CI-only-login-password-2026";
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: {
          username,
          passwordHash: await bcrypt.hash(password, 4),
          role: "CASHIER",
          isActive: true,
        },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });

      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const body = await response.json() as any;
      const branchMembership = await prisma.branchUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: user.id },
      });

      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(body.error).toBe("BRANCH_MEMBERSHIP_REQUIRED");
      expect(branchMembership).toBeNull();
    });

    it("v1 login requires tenant selection for multi-tenant users and signs the selected branch", async () => {
      const username = `ci_iam_v1_multi_tenant_login_${ctx.suffix}`;
      const password = "CI-only-v1-login-password-2026";
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: await bcrypt.hash(password, 4), role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
          { tenantId: ctx.tenantBId, userId: user.id, role: "STAFF" },
        ],
      });
      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
          { tenantId: ctx.tenantBId, userId: user.id, branchId: ctx.branchBId, isDefault: true },
        ],
      });

      const ambiguous = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const ambiguousBody = await ambiguous.json() as any;
      expect(ambiguous.status, JSON.stringify(ambiguousBody)).toBe(409);
      expect(ambiguousBody.error).toBe("TENANT_SELECTION_REQUIRED");

      const selected = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, tenantId: ctx.tenantAId }),
      });
      const selectedBody = await selected.json() as any;
      expect(selected.status, JSON.stringify(selectedBody)).toBe(200);
      const claims = jwt.verify(selectedBody.accessToken, getJwtSecret()) as any;
      expect(claims.tenantId).toBe(ctx.tenantAId);
      expect(claims.branchId).toBe(ctx.branchAId);
      expect(selectedBody.user.branchId).toBe(ctx.branchAId);

      const legacyAmbiguous = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const legacyAmbiguousBody = await legacyAmbiguous.json() as any;
      expect(legacyAmbiguous.status, JSON.stringify(legacyAmbiguousBody)).toBe(409);
      expect(legacyAmbiguousBody.error).toBe("TENANT_SELECTION_REQUIRED");

      const legacySelected = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, tenantId: ctx.tenantAId }),
      });
      const legacySelectedBody = await legacySelected.json() as any;
      expect(legacySelected.status, JSON.stringify(legacySelectedBody)).toBe(200);
      const legacyClaims = jwt.verify(legacySelectedBody.accessToken, getJwtSecret()) as any;
      expect(legacyClaims.tenantId).toBe(ctx.tenantAId);
      expect(legacyClaims.branchId).toBe(ctx.branchAId);
    });

    it("v1 login requires explicit branch selection when multiple active branches have no unique default", async () => {
      const username = `ci_iam_v1_multi_branch_login_${ctx.suffix}`;
      const password = "CI-only-v1-branch-password-2026";
      createdUsernames.push(username);
      const branchC = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-V1-C-${ctx.suffix}`, name: "IAM V1 Branch C", isActive: true },
      });
      createdBranchIds.push(branchC.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: await bcrypt.hash(password, 4), role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: false },
          { tenantId: ctx.tenantAId, userId: user.id, branchId: branchC.id, isDefault: false },
        ],
      });

      const ambiguous = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, tenantId: ctx.tenantAId }),
      });
      const ambiguousBody = await ambiguous.json() as any;
      expect(ambiguous.status, JSON.stringify(ambiguousBody)).toBe(409);
      expect(ambiguousBody.error).toBe("BRANCH_SELECTION_REQUIRED");

      const selected = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, tenantId: ctx.tenantAId, branchId: branchC.id }),
      });
      const selectedBody = await selected.json() as any;
      expect(selected.status, JSON.stringify(selectedBody)).toBe(200);
      const claims = jwt.verify(selectedBody.accessToken, getJwtSecret()) as any;
      expect(claims.tenantId).toBe(ctx.tenantAId);
      expect(claims.branchId).toBe(branchC.id);

      const legacyAmbiguous = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, tenantId: ctx.tenantAId }),
      });
      const legacyAmbiguousBody = await legacyAmbiguous.json() as any;
      expect(legacyAmbiguous.status, JSON.stringify(legacyAmbiguousBody)).toBe(409);
      expect(legacyAmbiguousBody.error).toBe("BRANCH_SELECTION_REQUIRED");

      const legacySelected = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, tenantId: ctx.tenantAId, branchId: branchC.id }),
      });
      const legacySelectedBody = await legacySelected.json() as any;
      expect(legacySelected.status, JSON.stringify(legacySelectedBody)).toBe(200);
      const legacyClaims = jwt.verify(legacySelectedBody.accessToken, getJwtSecret()) as any;
      expect(legacyClaims.tenantId).toBe(ctx.tenantAId);
      expect(legacyClaims.branchId).toBe(branchC.id);
    });

    it("v1 refresh rejects ambiguous legacy branch context instead of selecting the first branch", async () => {
      const username = `ci_iam_v1_refresh_ambiguous_${ctx.suffix}`;
      createdUsernames.push(username);
      const branchC = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-V1-REFRESH-C-${ctx.suffix}`, name: "IAM V1 Refresh Branch C", isActive: true },
      });
      createdBranchIds.push(branchC.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: false },
          { tenantId: ctx.tenantAId, userId: user.id, branchId: branchC.id, isDefault: false },
        ],
      });

      const refreshToken = jwt.sign(
        { userId: user.id, tenantId: ctx.tenantAId, jti: crypto.randomUUID() },
        getJwtRefreshSecret(),
        { expiresIn: "7d" },
      );
      const tokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
      await prisma.refreshToken.create({
        data: { userId: user.id, token: tokenHash, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      });

      const response = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      const body = await response.json() as any;
      expect(response.status, JSON.stringify(body)).toBe(409);
      expect(body.error).toBe("BRANCH_SELECTION_REQUIRED");
    });

    it("does not let a refresh token for Tenant A silently switch to Tenant B", async () => {
      const username = `ci_iam_refresh_tenant_scope_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantBId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantBId, userId: user.id, branchId: ctx.branchBId, isDefault: true },
      });

      const refreshToken = jwt.sign(
        { userId: user.id, tenantId: ctx.tenantAId, branchId: ctx.branchAId, jti: crypto.randomUUID() },
        getJwtRefreshSecret(),
        { expiresIn: "7d" },
      );
      const tokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
      await prisma.refreshToken.create({
        data: { userId: user.id, token: tokenHash, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      });

      const response = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      const body = await response.json() as any;

      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(body.error).toBe("TENANT_MEMBERSHIP_REQUIRED");
    });

    it("rejects a legacy refresh token without a branch when multiple active memberships have no unique default", async () => {
      const username = `ci_iam_refresh_ambiguous_branch_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      const branchC = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-REFRESH-C-${ctx.suffix}`, name: "IAM Refresh Branch C", isActive: true },
      });
      createdBranchIds.push(branchC.id);
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "CASHIER" },
      });
      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: false },
          { tenantId: ctx.tenantAId, userId: user.id, branchId: branchC.id, isDefault: false },
        ],
      });

      const refreshToken = jwt.sign(
        { userId: user.id, tenantId: ctx.tenantAId, jti: crypto.randomUUID() },
        getJwtRefreshSecret(),
        { expiresIn: "7d" },
      );
      const tokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
      await prisma.refreshToken.create({
        data: { userId: user.id, token: tokenHash, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      });

      const response = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      const body = await response.json() as any;

      expect(response.status, JSON.stringify(body)).toBe(409);
      expect(body.error).toBe("BRANCH_SELECTION_REQUIRED");
    });

    it("rejects a refresh token whose signed branch is no longer assigned instead of silently switching branches", async () => {
      const username = `ci_iam_refresh_stale_branch_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      const branchC = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-REFRESH-D-${ctx.suffix}`, name: "IAM Refresh Branch D", isActive: true },
      });
      createdBranchIds.push(branchC.id);
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "CASHIER" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: branchC.id, isDefault: true },
      });

      const refreshToken = jwt.sign(
        { userId: user.id, tenantId: ctx.tenantAId, branchId: ctx.branchAId, jti: crypto.randomUUID() },
        getJwtRefreshSecret(),
        { expiresIn: "7d" },
      );
      const tokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
      await prisma.refreshToken.create({
        data: { userId: user.id, token: tokenHash, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      });

      const response = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      const body = await response.json() as any;

      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(body.error).toBe("BRANCH_MEMBERSHIP_REQUIRED");
    });

    it("does not leak a legacy global ADMIN role into login permissions for a multi-tenant STAFF user", async () => {
      const username = `ci_iam_login_multitenant_staff_${ctx.suffix}`;
      const password = "CI-only-login-password-2026";
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: {
          username,
          passwordHash: await bcrypt.hash(password, 4),
          role: "ADMIN",
          isActive: true,
        },
      });
      await prisma.tenantUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
          { tenantId: ctx.tenantBId, userId: user.id, role: "STAFF" },
        ],
      });
      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
          { tenantId: ctx.tenantBId, userId: user.id, branchId: ctx.branchBId, isDefault: true },
        ],
      });

      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, tenantId: ctx.tenantAId }),
      });
      const body = await response.json() as any;

      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.user?.permissions).not.toContain("users.create");
      expect(body.user?.permissions).not.toContain("*");
    });

    it("rejects a crash log branch supplied outside the verified session branch", async () => {
      const result = await http("/api/security/crash", {
        method: "POST",
        body: {
          branchId: ctx.branchBId,
          route: "/iam-branch-probe",
          errorMessage: "cross-tenant branch must not be accepted",
        },
      });

      expect(result.status, JSON.stringify(result.body)).toBe(403);
      expect(result.body.error).toBe("BRANCH_NOT_IN_TENANT");
    });

    it("enforces accounting permission overrides on chart, trial-balance and journal routes", async () => {
      const username = `ci_iam_accounting_deny_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "ACCOUNTANT" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      await RoleService.setUserPermissionOverride(ctx.tenantAId, user.id, "accounting.account.view", "DENY", ctx.userAId);
      await RoleService.setUserPermissionOverride(ctx.tenantAId, user.id, "accounting.journal.post", "DENY", ctx.userAId);

      const token = tokenFor(user.id, username, "ACCOUNTANT", ctx.tenantAId, ctx.branchAId);
      const accounts = await http("/api/accounting/accounts", { token });
      const trialBalance = await http("/api/accounting/reports/trial-balance", { token });
      const journal = await http("/api/accounting/journal", { method: "POST", body: {}, token });

      expect(accounts.status, JSON.stringify(accounts.body)).toBe(403);
      expect(trialBalance.status, JSON.stringify(trialBalance.body)).toBe(403);
      expect(journal.status, JSON.stringify(journal.body)).toBe(403);
    });

    it("honors the users.create DENY override on the registration endpoint", async () => {
      const username = `ci_iam_register_deny_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ADMIN", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      await RoleService.setUserPermissionOverride(ctx.tenantAId, user.id, "users.create", "DENY", ctx.userAId);

      const token = tokenFor(user.id, username, "ADMIN", ctx.tenantAId, ctx.branchAId);
      const result = await http("/api/auth/register", { method: "POST", body: {}, token });

      expect(result.status, JSON.stringify(result.body)).toBe(403);
      expect(result.body.requiredPermission).toBe("users.create");
    });

    it("requires tenant security permission before listing registered devices", async () => {
      const username = `ci_iam_device_read_denied_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "CASHIER" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      const token = tokenFor(user.id, username, "CASHIER", ctx.tenantAId, ctx.branchAId);

      const devices = await http("/api/security/devices", { token });
      const deviceStatus = await http("/api/security/device/status/ci-unknown-device", { token });

      expect(devices.status, JSON.stringify(devices.body)).toBe(403);
      expect(deviceStatus.status, JSON.stringify(deviceStatus.body)).toBe(403);
      expect(devices.body.requiredPermission).toBe("settings.security.view");
    });

    it("denies tenant users from generating platform-signed device licenses", async () => {
      const result = await http("/api/security/license/generate", {
        method: "POST",
        body: {
          deviceFingerprint: "ci-device-fingerprint",
          expiryDate: "2027-12-31T23:59:59.999Z",
        },
      });

      expect(result.status, JSON.stringify(result.body)).toBe(403);
      expect(result.body.error).toBe("PERMISSION_DENIED");
      expect(result.body.requiredPermission).toBe("platform.licenses.create");
    });

    it("requires a verified session branch before acquiring the journal posting lock", async () => {
      const username = `ci_iam_journal_no_branch_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "ACCOUNTANT" },
      });

      const token = tokenFor(user.id, username, "ACCOUNTANT", ctx.tenantAId);
      const result = await http("/api/accounting/journal", {
        method: "POST",
        token,
        body: {
          lines: [
            { accountId: "00000000-0000-4000-8000-000000000001", debit: 1, credit: 0 },
            { accountId: "00000000-0000-4000-8000-000000000002", debit: 0, credit: 1 },
          ],
        },
      });

      expect(result.status, JSON.stringify(result.body)).toBe(403);
      expect(result.body.error).toBe("TRUSTED_BRANCH_CONTEXT_REQUIRED");
    });

    it("enforces the accounting period management DENY override on period creation", async () => {
      const username = `ci_iam_period_deny_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ADMIN", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "ADMIN" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      await RoleService.setUserPermissionOverride(ctx.tenantAId, user.id, "accounting.period.manage", "DENY", ctx.userAId);

      const token = tokenFor(user.id, username, "ADMIN", ctx.tenantAId, ctx.branchAId);
      const result = await http("/api/accounting/periods", {
        method: "POST",
        token,
        body: {
          clientId: `IAM-PERIOD-DENY-${ctx.suffix}`,
          startDate: "2026-01-01T00:00:00.000Z",
          endDate: "2026-12-31T23:59:59.999Z",
          isLocked: false,
        },
      });

      expect(result.status, JSON.stringify(result.body)).toBe(403);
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

    it("requires a verified branch and explicit inventory permission for inventory adjustments", async () => {
      const reason = `IAM verified branch adjustment ${ctx.suffix}`;
      const body = {
        productId: ctx.productAId,
        qty: 1,
        batchNumber: `IAM-ADJ-${ctx.suffix}`,
        cost: 3,
        expiryDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString(),
        reason,
      };
      const noBranchToken = tokenFor(ctx.userAId, ctx.usernameA, "TENANT_ADMIN", ctx.tenantAId);
      const noBranch = await http("/api/inventory/move", { method: "POST", token: noBranchToken, body });
      expect(noBranch.status, JSON.stringify(noBranch.body)).toBe(403);
      expect(noBranch.body.error).toBe("TRUSTED_BRANCH_CONTEXT_REQUIRED");

      const tenantAdminWithBranch = await http("/api/inventory/move", { method: "POST", token: ctx.tokenA, body });
      expect(tenantAdminWithBranch.status).toBe(403);
      expect(tenantAdminWithBranch.body.error).toBe("PERMISSION_DENIED");

      const operatorName = `ci_u6_inventory_operator_${ctx.suffix}`;
      createdUsernames.push(operatorName);
      const operator = await prisma.user.create({
        data: { username: operatorName, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: operator.id, role: "STAFF" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: operator.id, branchId: ctx.branchAId } });
      const inventoryRole = await RoleService.createRole(ctx.tenantAId, {
        name: `U6 inventory adjustment ${ctx.suffix}`,
        permissions: ["inventory.adjust", "inventory.product.view"],
      });
      createdRoleIds.push(inventoryRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, operator.id, [inventoryRole.id], ctx.branchAId);
      const operatorToken = tokenFor(operator.id, operatorName, "CASHIER", ctx.tenantAId, ctx.branchAId);

      const accepted = await http("/api/inventory/move", { method: "POST", token: operatorToken, body });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);

      const movement = await prisma.inventoryMovement.findFirst({
        where: {
          tenantId: ctx.tenantAId,
          productId: ctx.productAId,
          referenceType: "ADJUSTMENT",
          reason,
        },
        select: { branchId: true },
      });
      expect(movement?.branchId).toBe(ctx.branchAId);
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

    it("creates invoices only with the verified session branch and honors branch-scoped create grants", async () => {
      const username = `ci_iam_invoice_create_branch_${ctx.suffix}`;
      createdUsernames.push(username);
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-CREATE-B-${ctx.suffix}`, name: "IAM Invoice Create Branch B", isActive: true },
      });
      createdBranchIds.push(branchB.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "AUDITOR", isActive: true },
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
        name: `IAM Invoice Create Branch A ${ctx.suffix}`,
        permissions: ["sales.invoice.create"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);

      const tokenA = tokenFor(user.id, username, "AUDITOR", ctx.tenantAId, ctx.branchAId);
      const tokenB = tokenFor(user.id, username, "AUDITOR", ctx.tenantAId, branchB.id);
      const invoiceBody = {
        invoiceNumber: `IAM-CREATE-A-${ctx.suffix}`,
        type: "SALE",
        totalAmount: 10,
        items: [{ productId: ctx.productAId, qty: 1, price: 10 }],
      };

      const branchBDenied = await http("/api/invoices/create", {
        method: "POST",
        token: tokenB,
        body: { ...invoiceBody, invoiceNumber: `IAM-CREATE-B-${ctx.suffix}` },
      });
      expect(branchBDenied.status, JSON.stringify(branchBDenied.body)).toBe(403);
      expect(branchBDenied.body.error).toBe("INVOICE_CREATE_FORBIDDEN");

      const branchAAllowed = await http("/api/invoices/create", {
        method: "POST",
        token: tokenA,
        body: invoiceBody,
      });
      expect(branchAAllowed.status, JSON.stringify(branchAAllowed.body)).toBe(201);
      createdInvoiceIds.push(branchAAllowed.body.invoice.id);
      expect(branchAAllowed.body.invoice.branchId).toBe(ctx.branchAId);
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

    it("replication recovery returns only global or explicitly targeted events for the verified branch", async () => {
      const originBranch = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-REP-ORIGIN-${ctx.suffix}`, name: "IAM Replication Origin", isActive: true },
      });
      const otherTargetBranch = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-REP-OTHER-${ctx.suffix}`, name: "IAM Replication Other Target", isActive: true },
      });
      createdBranchIds.push(originBranch.id, otherTargetBranch.id);

      const recoveryUsername = `ci_u6_replication_recovery_${ctx.suffix}`;
      createdUsernames.push(recoveryUsername);
      const recoveryUser = await prisma.user.create({
        data: { username: recoveryUsername, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: recoveryUser.id, role: "STAFF" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: recoveryUser.id, branchId: ctx.branchAId } });
      const recoveryRole = await RoleService.createRole(ctx.tenantAId, {
        name: `U6 replication trigger ${ctx.suffix}`,
        permissions: ["sync.trigger"],
      });
      createdRoleIds.push(recoveryRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, recoveryUser.id, [recoveryRole.id], ctx.branchAId);
      const recoveryToken = tokenFor(recoveryUser.id, recoveryUsername, "CASHIER", ctx.tenantAId, ctx.branchAId);

      const createPublishedEvent = async (eventBranchId: string, targetBranchId: string | null, label: string) => {
        const event = await prisma.syncEvent.create({
          data: {
            tenantId: ctx.tenantAId,
            eventType: "InventoryUpdated",
            entityType: "REPLICATION",
            entityId: `IAM-RECOVERY-${label}-${ctx.suffix}`,
            branchId: eventBranchId,
            payload: { label },
            clientTime: new Date(),
          },
        });
        createdSyncEventIds.push(event.eventId);
        const audit = await prisma.auditLog.create({
          data: {
            tenantId: ctx.tenantAId,
            action: "REPLICATION_PUBLISHED",
            entity: "ReplicationEvent",
            entityId: event.eventId,
            branchId: eventBranchId,
            userId: ctx.userAId,
            after: JSON.stringify({
              type: "InventoryUpdated",
              branchId: eventBranchId,
              targetBranchId,
              targetBranchIds: null,
            }),
          },
        });
        createdReplicationAuditIds.push(audit.entityId);
        return event;
      };

      const globalEvent = await createPublishedEvent(originBranch.id, null, "GLOBAL");
      const targetedElsewhere = await createPublishedEvent(originBranch.id, otherTargetBranch.id, "OTHER");
      const targetedHere = await createPublishedEvent(originBranch.id, ctx.branchAId, "HERE");
      const originatedHere = await createPublishedEvent(ctx.branchAId, null, "OWN");

      const response = await http("/api/replication/recover", {
        method: "POST",
        token: recoveryToken,
        body: { branchId: ctx.branchAId, lastKnownSequence: 0, vectorClock: {} },
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const recoveredIds = response.body.recoveredEvents.map((event: any) => event.id);
      expect(recoveredIds).toContain(globalEvent.eventId);
      expect(recoveredIds).toContain(targetedHere.eventId);
      expect(recoveredIds).not.toContain(targetedElsewhere.eventId);
      expect(recoveredIds).not.toContain(originatedHere.eventId);
      await prisma.auditLog.deleteMany({
        where: { tenantId: ctx.tenantAId, action: "UPDATE", entity: "BranchReplicationState", entityId: ctx.branchAId, userId: { in: [ctx.userAId, recoveryUser.id] } },
      });
    });

    it("replication replay is limited to the caller's branch unless sync.all_branches is granted", async () => {
      const username = `ci_iam_replication_branch_view_${ctx.suffix}`;
      createdUsernames.push(username);
      const otherBranch = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-REP-VIEW-B-${ctx.suffix}`, name: "IAM Replication View Branch B", isActive: true },
      });
      createdBranchIds.push(otherBranch.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "INVENTORY_MANAGER", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "INVENTORY_MANAGER" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });

      const ownEvent = await prisma.syncEvent.create({
        data: {
          tenantId: ctx.tenantAId,
          eventType: "InventoryUpdated",
          entityType: "REPLICATION",
          entityId: `IAM-REPLAY-OWN-${ctx.suffix}`,
          branchId: ctx.branchAId,
          payload: { label: "own-branch" },
          clientTime: new Date(),
        },
      });
      const otherEvent = await prisma.syncEvent.create({
        data: {
          tenantId: ctx.tenantAId,
          eventType: "InventoryUpdated",
          entityType: "REPLICATION",
          entityId: `IAM-REPLAY-OTHER-${ctx.suffix}`,
          branchId: otherBranch.id,
          payload: { label: "other-branch" },
          clientTime: new Date(),
        },
      });
      createdSyncEventIds.push(ownEvent.eventId, otherEvent.eventId);
      const token = tokenFor(user.id, username, "INVENTORY_MANAGER", ctx.tenantAId, ctx.branchAId);

      const ownReplay = await http("/api/replication/replay", { token });
      expect(ownReplay.status, JSON.stringify(ownReplay.body)).toBe(200);
      expect(ownReplay.body.events.map((event: any) => event.id)).toContain(ownEvent.eventId);
      expect(ownReplay.body.events.map((event: any) => event.id)).not.toContain(otherEvent.eventId);

      const crossBranchReplay = await http(`/api/replication/replay?originBranchId=${otherBranch.id}`, { token });
      expect(crossBranchReplay.status, JSON.stringify(crossBranchReplay.body)).toBe(403);
      await prisma.auditLog.deleteMany({
        where: { tenantId: ctx.tenantAId, action: "CREATE", entity: "ReplicationReplay", entityId: "ReplayStream", userId: user.id },
      });
    });

    it("IAM-WS-001 ignores forged role claims and isolates WebSocket replication by branch", async () => {
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAMWS-B-${ctx.suffix}`, name: "IAM-WS Branch B", isActive: true },
      });
      createdBranchIds.push(branchB.id);

      const forgedUsername = `ci_iamws_forged_${ctx.suffix}`;
      createdUsernames.push(forgedUsername);
      const forgedUser = await prisma.user.create({
        data: { username: forgedUsername, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: forgedUser.id, role: "STAFF" } });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantBId, userId: forgedUser.id, role: "STAFF" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: forgedUser.id, branchId: ctx.branchAId, isDefault: true } });

      const forgedToken = tokenFor(
        forgedUser.id, forgedUsername, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId,
        { permissions: ["*"], roles: ["PLATFORM_OWNER"] },
      );
      const port = (server.address() as any).port;
      const deniedStatus = await new Promise<number>((resolve) => {
        const deniedSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(forgedToken)}`);
        deniedSocket.on("unexpected-response", (_request, response) => {
          resolve(response.statusCode || 0);
          deniedSocket.terminate();
        });
        deniedSocket.on("open", () => {
          resolve(200);
          deniedSocket.close();
        });
        deniedSocket.on("error", () => resolve(0));
      });
      expect(deniedStatus).toBe(403);

      const username = `ci_iamws_branch_user_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" } });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantBId, userId: user.id, role: "STAFF" } });
      await prisma.branchUser.createMany({
        data: [
          { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
          { tenantId: ctx.tenantAId, userId: user.id, branchId: branchB.id, isDefault: false },
        ],
      });
      const role = await RoleService.createRole(ctx.tenantAId, {
        name: `IAM-WS Branch A Sync View ${ctx.suffix}`,
        permissions: ["sync.view"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);

      const tokenA = tokenFor(user.id, username, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId, {
        permissions: ["*"], roles: ["PLATFORM_OWNER"],
      });
      const tokenB = tokenFor(user.id, username, "PLATFORM_OWNER", ctx.tenantAId, branchB.id, {
        permissions: ["*"], roles: ["PLATFORM_OWNER"],
      });

      const connect = (token: string) => new Promise<{ socket: WebSocket; ack: any }>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
        socket.on("message", (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.type === "HandshakeAck") resolve({ socket, ack: message });
        });
        socket.on("unexpected-response", (_request, response) => reject(new Error(`unexpected HTTP ${response.statusCode}`)));
        socket.on("error", reject);
      });
      const { socket, ack } = await connect(tokenA);
      expect(ack.session.role).toBe("STAFF");
      expect(ack.session.branchId).toBe(ctx.branchAId);
      expect(ack.session.canViewAllBranches).toBe(false);

      const deniedBranchB = await new Promise<number>((resolve) => {
        const branchSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(tokenB)}`);
        branchSocket.on("unexpected-response", (_request, response) => {
          resolve(response.statusCode || 0);
          branchSocket.terminate();
        });
        branchSocket.on("open", () => {
          resolve(200);
          branchSocket.close();
        });
        branchSocket.on("error", () => resolve(0));
      });
      expect(deniedBranchB).toBe(403);

      const receiveMessage = (timeoutMs = 150) => new Promise<any>((resolve) => {
        const handler = (raw: any) => {
          clearTimeout(timer);
          socket.off("message", handler);
          resolve(JSON.parse(raw.toString()));
        };
        const timer = setTimeout(() => {
          socket.off("message", handler);
          resolve(null);
        }, timeoutMs);
        socket.on("message", handler);
      });
      const event = {
        id: `iamws-${ctx.suffix}`, type: "InventoryUpdated", tenantId: ctx.tenantAId,
        branchId: ctx.branchAId, timestamp: new Date().toISOString(), payload: { safe: true },
        sequence: 1, vectorClock: {}, scope: "SAME_BRANCH",
      };

      const wrongBranchMessage = receiveMessage();
      await (ReplicationGateway as any).routeEventToClients(event, `branch:${branchB.id}`);
      expect(await wrongBranchMessage).toBeNull();

      const sameBranchMessage = receiveMessage(500);
      await (ReplicationGateway as any).routeEventToClients(event, `branch:${ctx.branchAId}`);
      expect((await sameBranchMessage)?.type).toBe("ReplicationEvent");

      const crossTenantMessage = receiveMessage();
      await (ReplicationGateway as any).routeEventToClients({
        ...event,
        id: `iamws-cross-tenant-${ctx.suffix}`,
        tenantId: ctx.tenantBId,
        branchId: ctx.branchBId,
      }, `branch:${ctx.branchBId}`);
      expect(await crossTenantMessage).toBeNull();

      const switchMessage = receiveMessage(500);
      socket.send(JSON.stringify({ type: "ChangeBranch", branchId: branchB.id }));
      expect((await switchMessage)?.type).toBe("Error");

      await prisma.userRole.deleteMany({
        where: { tenantId: ctx.tenantAId, userId: user.id, roleId: role.id, branchId: ctx.branchAId },
      });
      PermissionService.invalidateUserCache(ctx.tenantAId, user.id);
      const serverSocket = (ReplicationGateway as any).activeSockets.get(ack.session.sessionId);
      serverSocket.session.authorizationCheckedAt = 0;
      const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
      await (ReplicationGateway as any).routeEventToClients(event, `branch:${ctx.branchAId}`);
      expect(await closed).toBe(4403);
    });

    it("closes WebSocket sessions after tenant membership revocation, account deactivation, or database failure", async () => {
      const port = (server.address() as any).port;
      const createSession = async (label: string, globalRole = "ACCOUNTANT") => {
        const username = `ci_iamws_revalidate_${label}_${ctx.suffix}`;
        createdUsernames.push(username);
        const user = await prisma.user.create({
          data: { username, passwordHash: "ci-only-not-used", role: globalRole, isActive: true },
        });
        await prisma.tenantUser.create({
          data: { tenantId: ctx.tenantAId, userId: user.id, role: "STAFF" },
        });
        await prisma.branchUser.create({
          data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
        });
        const role = await RoleService.createRole(ctx.tenantAId, {
          name: `IAM-WS Revalidate ${label} ${ctx.suffix}`,
          permissions: ["sync.view"],
        });
        createdRoleIds.push(role.id);
        await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);
        const token = tokenFor(user.id, username, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId, {
          permissions: ["*"], roles: ["PLATFORM_OWNER"],
        });
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
        const ack = await new Promise<any>((resolve, reject) => {
          socket.on("message", (raw) => {
            const message = JSON.parse(raw.toString());
            if (message.type === "HandshakeAck") resolve(message);
          });
          socket.on("unexpected-response", (_request, response) => reject(new Error(`unexpected HTTP ${response.statusCode}`)));
          socket.on("error", reject);
        });
        return { user, socket, ack };
      };

      const expectRevoked = async (session: { socket: WebSocket; ack: any }, expectedCloseCode = 4403) => {
        const serverSocket = (ReplicationGateway as any).activeSockets.get(session.ack.session.sessionId);
        expect(serverSocket).toBeDefined();
        serverSocket.session.authorizationCheckedAt = 0;
        const closed = new Promise<number>((resolve) => session.socket.once("close", (code) => resolve(code)));
        const valid = await (ReplicationGateway as any).revalidateSession(serverSocket);
        expect(valid).toBe(false);
        expect(await closed).toBe(expectedCloseCode);
      };

      const membershipSession = await createSession("membership");
      await prisma.tenantUser.deleteMany({
        where: { tenantId: ctx.tenantAId, userId: membershipSession.user.id },
      });
      await expectRevoked(membershipSession);

      const platformOwnerSession = await createSession("platform-owner", "PLATFORM_OWNER");
      await prisma.tenantUser.deleteMany({
        where: { tenantId: ctx.tenantAId, userId: platformOwnerSession.user.id },
      });
      await expectRevoked(platformOwnerSession);


      const branchMembershipSession = await createSession("branch-membership");
      await prisma.branchUser.deleteMany({
        where: {
          tenantId: ctx.tenantAId,
          userId: branchMembershipSession.user.id,
          branchId: ctx.branchAId,
        },
      });
      const branchServerSocket = (ReplicationGateway as any).activeSockets.get(
        branchMembershipSession.ack.session.sessionId,
      );
      branchServerSocket.session.authorizationCheckedAt = Date.now();
      const revokedEvent = {
        id: `iamws-branch-revoked-${ctx.suffix}`,
        type: "InventoryUpdated",
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId,
        timestamp: new Date().toISOString(),
        payload: { mustNotBeDelivered: true },
        sequence: 1,
        vectorClock: {},
        scope: "SAME_BRANCH",
      };
      const receivedAfterRevocation = new Promise<any>((resolve) => {
        const timer = setTimeout(() => resolve(null), 150);
        branchMembershipSession.socket.once("message", (raw) => {
          clearTimeout(timer);
          resolve(JSON.parse(raw.toString()));
        });
      });
      const branchRevokedClose = new Promise<number>((resolve) => {
        branchMembershipSession.socket.once("close", (code) => resolve(code));
      });
      await (ReplicationGateway as any).routeEventToClients(revokedEvent, `branch:${ctx.branchAId}`);
      const postRevocationMessage = await receivedAfterRevocation;
      const branchRevokedCode = await Promise.race([
        branchRevokedClose,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
      ]);
      if (branchRevokedCode === null) branchMembershipSession.socket.terminate();
      expect(postRevocationMessage).toBeNull();
      expect(branchRevokedCode).toBe(4403);

      const disabledSession = await createSession("disabled");
      await prisma.user.update({
        where: { id: disabledSession.user.id },
        data: { isActive: false },
      });
      await expectRevoked(disabledSession);

      const unavailableSession = await createSession("database");
      const authorizationSpy = vi.spyOn(ReplicationGateway as any, "resolveSessionAuthorization")
        .mockRejectedValueOnce(new Error("simulated PostgreSQL outage"));
      try {
        // Fault-inject the session's database-authority resolver without
        // replacing Prisma delegates used by the rest of the HTTP suite.
        await expectRevoked(unavailableSession, 1011);
      } finally {
        authorizationSpy.mockRestore();
      }
    });

    it("requires branch-scoped journal permission and persists manual journal entries to the verified branch", async () => {
      const username = `ci_iam_journal_branch_${ctx.suffix}`;
      createdUsernames.push(username);
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-JOURNAL-B-${ctx.suffix}`, name: "IAM Journal Branch B", isActive: true },
      });
      createdBranchIds.push(branchB.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "AUDITOR", isActive: true },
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
        name: `IAM Journal Post Branch A ${ctx.suffix}`,
        permissions: ["accounting.journal.post"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);
      const tokenA = tokenFor(user.id, username, "AUDITOR", ctx.tenantAId, ctx.branchAId);
      const tokenB = tokenFor(user.id, username, "AUDITOR", ctx.tenantAId, branchB.id);

      const debitAccount = await prisma.account.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-DA-${ctx.suffix}`, name: "IAM Debit Account", type: "ASSET" },
      });
      const creditAccount = await prisma.account.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-CR-${ctx.suffix}`, name: "IAM Credit Account", type: "LIABILITY" },
      });
      createdAccountIds.push(debitAccount.id, creditAccount.id);
      const periodClientId = `IAM-JOURNAL-PERIOD-${ctx.suffix}`;
      await prisma.accountingPeriod.create({
        data: {
          tenantId: ctx.tenantAId,
          clientId: periodClientId,
          startDate: new Date("2200-01-01T00:00:00.000Z"),
          endDate: new Date("2200-12-31T23:59:59.999Z"),
          isLocked: false,
        },
      });
      createdAccountingPeriodIds.push(periodClientId);
      const body = {
        date: "2200-06-01T12:00:00.000Z",
        description: "IAM branch-scoped manual journal",
        lines: [
          { accountId: debitAccount.id, debit: 125, credit: 0 },
          { accountId: creditAccount.id, debit: 0, credit: 125 },
        ],
      };

      const denied = await http("/api/accounting/journal", { method: "POST", token: tokenB, body });
      expect(denied.status, JSON.stringify(denied.body)).toBe(403);

      const accepted = await http("/api/accounting/journal", { method: "POST", token: tokenA, body });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
      const entry = await prisma.journalEntry.findFirst({
        where: { tenantId: ctx.tenantAId, description: "IAM branch-scoped manual journal" },
        select: { id: true, branchId: true },
      });
      expect(entry?.branchId).toBe(ctx.branchAId);
      if (entry?.id) createdJournalIds.push(entry.id);
    });

    it("uses the signed session branch for sync permissions and blocks actions on another branch's device", async () => {
      const username = `ci_iam_sync_branch_device_${ctx.suffix}`;
      createdUsernames.push(username);
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-SYNC-B-${ctx.suffix}`, name: "IAM Sync Branch B", isActive: true },
      });
      createdBranchIds.push(branchB.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "AUDITOR", isActive: true },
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
        name: `IAM Sync View Configure Branch A ${ctx.suffix}`,
        permissions: ["sync.view", "sync.configure"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);
      const tokenA = tokenFor(user.id, username, "AUDITOR", ctx.tenantAId, ctx.branchAId);

      const ownStatus = await http("/api/v1/sync/status", { token: tokenA });
      expect(ownStatus.status, JSON.stringify(ownStatus.body)).toBe(200);

      const otherBranchStatus = await http("/api/v1/sync/status", {
        token: tokenA,
        headers: { "x-branch-id": branchB.id },
      });
      expect(otherBranchStatus.status, JSON.stringify(otherBranchStatus.body)).toBe(403);

      const deviceId = `IAM-SYNC-DEVICE-B-${ctx.suffix}`;
      await prisma.deviceRegistration.create({
        data: {
          deviceId,
          tenantId: ctx.tenantAId,
          branchId: branchB.id,
          deviceName: "Branch B Protected Device",
          appVersion: "test",
        },
      });
      createdDeviceIds.push(deviceId);

      const revokeOtherBranchDevice = await http("/api/v1/sync/device/revoke", {
        method: "POST",
        token: tokenA,
        body: { deviceId, reason: "IAM branch isolation test" },
      });
      expect(revokeOtherBranchDevice.status, JSON.stringify(revokeOtherBranchDevice.body)).toBe(403);
      expect(revokeOtherBranchDevice.body.error).toBe("SYNC_DEVICE_BRANCH_FORBIDDEN");

      const viewOtherBranchDevice = await http(`/api/v1/sync/device/${deviceId}/status`, { token: tokenA });
      expect(viewOtherBranchDevice.status, JSON.stringify(viewOtherBranchDevice.body)).toBe(403);
    });

    it("enforces branch-scoped sync.configure on the security device registration endpoint", async () => {
      const username = `ci_iam_security_device_branch_${ctx.suffix}`;
      createdUsernames.push(username);
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-SEC-DEVICE-B-${ctx.suffix}`, name: "IAM Security Device Branch B", isActive: true },
      });
      createdBranchIds.push(branchB.id);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "AUDITOR", isActive: true },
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
        name: `IAM Device Configure Branch A ${ctx.suffix}`,
        permissions: ["sync.configure"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id], ctx.branchAId);

      const tokenA = tokenFor(user.id, username, "AUDITOR", ctx.tenantAId, ctx.branchAId);
      const tokenB = tokenFor(user.id, username, "AUDITOR", ctx.tenantAId, branchB.id);
      const deviceA = `IAM-SEC-DEVICE-A-${ctx.suffix}`;
      const deviceB = `IAM-SEC-DEVICE-B-${ctx.suffix}`;

      const allowed = await http("/api/security/device/register", {
        method: "POST",
        token: tokenA,
        body: { deviceId: deviceA, branchId: ctx.branchAId, deviceName: "Branch A Device" },
      });
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      createdDeviceIds.push(deviceA);

      const denied = await http("/api/security/device/register", {
        method: "POST",
        token: tokenB,
        body: { deviceId: deviceB, branchId: branchB.id, deviceName: "Branch B Device" },
      });
      expect(denied.status, JSON.stringify(denied.body)).toBe(403);
      expect(denied.body.error).toBe("PERMISSION_DENIED");
    });

    it("denies tenant administrators from platform SaaS metrics, plan seeding, and other-tenant subscription status", async () => {
      const metrics = await http("/api/saas/metrics");
      expect(metrics.status, JSON.stringify(metrics.body)).toBe(403);

      const seedPlans = await http("/api/saas/seed-plans", { method: "POST", body: {} });
      expect(seedPlans.status, JSON.stringify(seedPlans.body)).toBe(403);

      const crossTenantStatus = await http(`/api/saas/subscription-status/${ctx.tenantBId}`);
      expect(crossTenantStatus.status, JSON.stringify(crossTenantStatus.body)).toBe(403);

      const ownTenantStatus = await http(`/api/saas/subscription-status/${ctx.tenantAId}`);
      expect(ownTenantStatus.status, JSON.stringify(ownTenantStatus.body)).toBe(200);
    });

    it("does not treat a tenant ADMIN role as TENANT_ADMIN in database-backed requireRoles", async () => {
      const username = `ci_iam_admin_not_tenant_admin_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ADMIN", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, role: "ADMIN" },
      });
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
      });
      const adminToken = tokenFor(user.id, username, "ADMIN", ctx.tenantAId, ctx.branchAId);

      const tenantAdmin = await http("/api/iam/tenant-admin-only", { token: ctx.tokenA });
      expect(tenantAdmin.status, JSON.stringify(tenantAdmin.body)).toBe(200);

      const ordinaryAdmin = await http("/api/iam/tenant-admin-only", { token: adminToken });
      expect(ordinaryAdmin.status, JSON.stringify(ordinaryAdmin.body)).toBe(403);
      expect(ordinaryAdmin.body.error).toBe("ACCESS_DENIED");
    });

    it("keeps STAFF registration compatible while blocking tenant role escalation", async () => {
      const elevatedUsername = `ci_iam_register_escalation_${ctx.suffix}`;
      createdUsernames.push(elevatedUsername);
      const elevated = await http("/api/auth/register", {
        method: "POST",
        body: {
          username: elevatedUsername,
          password: "CI-only-registration-password",
          role: "TENANT_ADMIN",
          branchId: ctx.branchAId,
        },
      });
      expect(elevated.status, JSON.stringify(elevated.body)).toBe(403);
      expect(elevated.body.error).toBe("ROLE_ASSIGNMENT_FORBIDDEN");
      expect(await prisma.user.findUnique({ where: { username: elevatedUsername }, select: { id: true } })).toBeNull();

      const staffUsername = `ci_iam_register_staff_${ctx.suffix}`;
      createdUsernames.push(staffUsername);
      const registered = await http("/api/auth/register", {
        method: "POST",
        body: {
          username: staffUsername,
          password: "CI-only-registration-password",
          role: "CASHIER",
          branchId: ctx.branchAId,
        },
      });
      expect(registered.status, JSON.stringify(registered.body)).toBe(201);
      const createdUser = await prisma.user.findUnique({
        where: { username: staffUsername },
        select: { id: true, role: true },
      });
      expect(createdUser?.role).toBe("CASHIER");
      const tenantMembership = await prisma.tenantUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: createdUser!.id },
        select: { role: true },
      });
      expect(tenantMembership?.role).toBe("STAFF");
      const branchMembership = await prisma.branchUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: createdUser!.id, branchId: ctx.branchAId },
        select: { id: true },
      });
      expect(branchMembership).not.toBeNull();
    });

    it("rejects /push when a device registered to Branch A is presented for Branch B", async () => {
      const username = `ci_iam_sync_device_branch_binding_${ctx.suffix}`;
      createdUsernames.push(username);
      const branchB = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `IAM-DEVICE-BIND-B-${ctx.suffix}`, name: "IAM Device Binding Branch B", isActive: true },
      });
      createdBranchIds.push(branchB.id);

      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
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

      const deviceId = `IAM-DEVICE-BOUND-A-${ctx.suffix}`;
      createdDeviceIds.push(deviceId);
      const { DeviceService } = await import("../modules/sync/device.service.js");
      await DeviceService.registerDevice({
        deviceId,
        deviceName: "Branch A bound device",
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId,
        userId: user.id,
        appVersion: "iam-test",
      });

      // The user legitimately belongs to both branches. Only the device is
      // out of scope: its PostgreSQL registration binds it to Branch A.
      const token = tokenFor(user.id, username, "ACCOUNTANT", ctx.tenantAId, branchB.id);
      const result = await http("/api/v1/sync/push", {
        method: "POST",
        token,
        body: {
          branchId: branchB.id,
          deviceId,
          mutations: [],
        },
      });

      expect(result.status, JSON.stringify(result.body)).toBe(403);
      expect(result.body.success).toBe(false);
      expect(result.body.errorCode).toBe("DEVICE_BRANCH_MISMATCH");
    });

    it("limits PLATFORM_OWNER authority to the active PostgreSQL identity and preserves explicit cross-tenant targets", async () => {
      const forgedUsername = `ci_platform_forged_${ctx.suffix}`;
      createdUsernames.push(forgedUsername);
      const forgedUser = await prisma.user.create({
        data: { username: forgedUsername, passwordHash: "ci-only-not-used", role: "ACCOUNTANT", isActive: true },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantAId, userId: forgedUser.id, role: "STAFF" },
      });
      const forgedToken = tokenFor(forgedUser.id, forgedUsername, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId, {
        permissions: ["*"], roles: ["PLATFORM_OWNER"],
      });
      const forgedAccess = await http(`/api/platform/tenants/${ctx.tenantBId}`, { token: forgedToken });
      expect(forgedAccess.status, JSON.stringify(forgedAccess.body)).toBe(403);

      const ownerUsername = `ci_platform_owner_verified_${ctx.suffix}`;
      createdUsernames.push(ownerUsername);
      const owner = await prisma.user.create({
        data: { username: ownerUsername, passwordHash: "ci-only-not-used", role: "PLATFORM_OWNER", isActive: true },
      });
      // No Tenant B membership is created. The JWT deliberately carries a
      // non-platform role; PostgreSQL alone establishes platform authority.
      const ownerToken = tokenFor(owner.id, ownerUsername, "STAFF", ctx.tenantAId, undefined, {
        permissions: ["*"], roles: ["PLATFORM_OWNER"],
      });
      const originalTenant = await prisma.tenant.findUnique({
        where: { id: ctx.tenantBId },
        select: { isActive: true },
      });
      try {
        const read = await http(`/api/platform/tenants/${ctx.tenantBId}`, { token: ownerToken });
        expect(read.status, JSON.stringify(read.body)).toBe(200);
        expect(read.body.data.tenant.id).toBe(ctx.tenantBId);

        const suspend = await http(`/api/platform/tenants/${ctx.tenantBId}/status`, {
          method: "PUT",
          token: ownerToken,
          body: { status: "SUSPENDED", reason: "Isolated IAM platform-owner boundary test" },
        });
        expect(suspend.status, JSON.stringify(suspend.body)).toBe(200);
        const suspended = await prisma.tenant.findUnique({
          where: { id: ctx.tenantBId },
          select: { isActive: true },
        });
        expect(suspended?.isActive).toBe(false);
      } finally {
        await prisma.tenant.update({
          where: { id: ctx.tenantBId },
          data: { isActive: originalTenant?.isActive ?? true },
        });
      }

      await prisma.user.update({ where: { id: owner.id }, data: { role: "ACCOUNTANT" } });
      const staleRole = await http(`/api/platform/tenants/${ctx.tenantBId}`, { token: ownerToken });
      expect(staleRole.status).toBe(403);

      await prisma.user.update({ where: { id: owner.id }, data: { role: "PLATFORM_OWNER", isActive: false } });
      const inactiveOwner = await http(`/api/platform/tenants/${ctx.tenantBId}`, { token: ownerToken });
      expect(inactiveOwner.status).toBe(401);
    });

    it("IAM-004 rejects duplicate usernames without returning a false success", async () => {
      const result = await http("/api/organization/users", {
        method: "POST",
        body: { username: ctx.usernameA, password: "CI-only-password-2026", role: "CASHIER", branchId: ctx.branchAId, isActive: true },
      });

      expect(result.status).toBe(409);
      expect(result.body?.success).toBe(false);
    });

    it("PLATFORM_OWNER platform authority does not grant tenant operational permissions", async () => {
      const username = `ci_platform_separation_${ctx.suffix}`;
      createdUsernames.push(username);
      const owner = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "PLATFORM_OWNER", isActive: true },
      });
      const ownerToken = tokenFor(owner.id, username, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId);
      const context = { userId: owner.id, tenantId: ctx.tenantAId, role: "PLATFORM_OWNER" };
      expect(await AuthorizationService.can(context, "platform.tenants.read")).toBe(true);
      for (const permission of [
        "sales.invoice.view", "sales.invoice.create", "purchases.invoice.create",
        "accounting.journal.create", "accounting.journal.post",
        "inventory.product.view", "inventory.product.create", "inventory.product.update",
        "sync.view", "sync.trigger", "sync.all_branches",
      ]) {
        expect(await AuthorizationService.can(context, permission, { tenantId: ctx.tenantAId, branchId: ctx.branchAId })).toBe(false);
      }
      expect(await (ReplicationGateway as any).resolveSessionAuthorization(owner.id, ctx.tenantAId, ctx.branchAId)).toBeNull();
      const port = (server.address() as AddressInfo).port;
      const websocketStatus = await new Promise<number>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(ownerToken)}`);
        socket.on("unexpected-response", (_request, response) => {
          resolve(response.statusCode || 0);
          socket.terminate();
        });
        socket.on("open", () => {
          resolve(200);
          socket.close();
        });
        socket.on("error", () => resolve(0));
      });
      expect(websocketStatus).toBe(403);
      for (const path of [
        "/api/__iam_wave0/sales-create", "/api/__iam_wave0/purchase-create",
        "/api/__iam_wave0/accounting-post", "/api/__iam_wave0/inventory-create",
        "/api/__iam_wave0/sync-view", "/api/__iam_wave0/sync-trigger", "/api/__iam_wave0/sync-all-branches",
      ]) {
        expect((await http(path, { token: ownerToken })).status).toBe(403);
      }
      expect((await http("/api/v1/sync/push", { method: "POST", token: ownerToken, body: {} })).status).toBe(403);
      expect((await http("/api/replication/recover", {
        method: "POST", token: ownerToken, body: { branchId: ctx.branchAId, lastKnownSequence: 0 },
      })).status).toBe(403);
    });

    it("PLATFORM_OWNER requires TenantUser and BranchUser before branch-scoped operational access", async () => {
      const username = `ci_platform_separation_membership_${ctx.suffix}`;
      createdUsernames.push(username);
      const owner = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "PLATFORM_OWNER", isActive: true },
      });
      const token = tokenFor(owner.id, username, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId);
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: owner.id, role: "STAFF" } });
      expect((await http("/api/__iam_wave0/branch-probe", { token })).status).toBe(403);
      expect((await http("/api/v1/sync/status", { token })).status).toBe(403);
      expect((await http("/api/replication/status", { token })).status).toBe(403);
      expect((await http("/api/v1/sync/push", { method: "POST", token, body: {} })).status).toBe(403);
      expect((await http("/api/replication/recover", {
        method: "POST", token, body: { branchId: ctx.branchAId, lastKnownSequence: 0 },
      })).status).toBe(403);
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: owner.id, branchId: ctx.branchAId } });
      expect((await http("/api/__iam_wave0/branch-probe", { token })).status).toBe(403);
      const role = await RoleService.createRole(ctx.tenantAId, {
        name: `Platform separation inventory view ${ctx.suffix}`, permissions: ["inventory.product.view"],
      });
      createdRoleIds.push(role.id);
      await RoleService.assignUserRoles(ctx.tenantAId, owner.id, [role.id], ctx.branchAId);
      PermissionService.invalidateUserCache(ctx.tenantAId, owner.id);
      expect((await http("/api/__iam_wave0/branch-probe", { token })).status).toBe(200);
      for (const path of [
        "/api/__iam_wave0/sales-create", "/api/__iam_wave0/purchase-create",
        "/api/__iam_wave0/accounting-post", "/api/__iam_wave0/inventory-create",
        "/api/__iam_wave0/sync-view", "/api/__iam_wave0/sync-trigger", "/api/__iam_wave0/sync-all-branches",
      ]) {
        expect((await http(path, { token })).status).toBe(403);
      }

      // Even an explicit tenant-wide role cannot let a platform owner skip
      // BranchUser membership on an operational branch.
      await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantAId, userId: owner.id, branchId: ctx.branchAId } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: owner.id } },
        data: { role: "TENANT_ADMIN" },
      });
      PermissionService.invalidateUserCache(ctx.tenantAId, owner.id);
      expect(await AuthorizationService.can(
        { userId: owner.id, tenantId: ctx.tenantAId, role: "PLATFORM_OWNER" },
        "inventory.product.view", { tenantId: ctx.tenantAId, branchId: ctx.branchAId },
      )).toBe(false);
      expect((await http("/api/__iam_wave0/branch-probe", { token })).status).toBe(403);
      expect((await http("/api/v1/sync/push", { method: "POST", token, body: {} })).status).toBe(403);
      expect((await http("/api/replication/recover", {
        method: "POST", token, body: { branchId: ctx.branchAId, lastKnownSequence: 0 },
      })).status).toBe(403);

      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: owner.id, branchId: ctx.branchAId } });
      PermissionService.invalidateUserCache(ctx.tenantAId, owner.id);
      const platformOwnerPermissions = await AuthorizationService.getUserEffectivePermissions(
        ctx.tenantAId, owner.id, "PLATFORM_OWNER", ctx.branchAId,
      );
      expect(platformOwnerPermissions.has("sync.all_branches")).toBe(false);
      expect((await http("/api/__iam_wave0/branch-probe", { token })).status).toBe(200);
      for (const path of [
        "/api/__iam_wave0/sales-create", "/api/__iam_wave0/purchase-create",
        "/api/__iam_wave0/accounting-post", "/api/__iam_wave0/inventory-create",
        "/api/__iam_wave0/sync-view", "/api/__iam_wave0/sync-trigger",
      ]) {
        expect((await http(path, { token })).status).toBe(403);
      }
      expect((await http("/api/__iam_wave0/sync-all-branches", { token })).status).toBe(403);

      await prisma.tenantUser.delete({ where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: owner.id } } });
      expect(await AuthorizationService.can(
        { userId: owner.id, tenantId: ctx.tenantAId, role: "PLATFORM_OWNER" },
        "inventory.product.view", { tenantId: ctx.tenantAId, branchId: ctx.branchAId },
      )).toBe(false);
    });

    it("JWT role spoofing cannot gain platform authority and deactivation revokes it", async () => {
      const username = `ci_platform_spoof_${ctx.suffix}`;
      createdUsernames.push(username);
      const user = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: user.id, role: "CASHIER" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId } });
      const token = tokenFor(user.id, username, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId);
      expect(await AuthorizationService.can(
        { userId: user.id, tenantId: ctx.tenantAId, role: "PLATFORM_OWNER" }, "platform.tenants.read",
      )).toBe(false);
      expect((await http("/api/platform/tenants", { token })).status).toBe(403);
      const disabledName = `ci_platform_disabled_${ctx.suffix}`;
      createdUsernames.push(disabledName);
      const disabled = await prisma.user.create({
        data: { username: disabledName, passwordHash: "ci-only-not-used", role: "PLATFORM_OWNER", isActive: true },
      });
      await prisma.user.update({ where: { id: disabled.id }, data: { isActive: false } });
      expect(await AuthorizationService.can(
        { userId: disabled.id, tenantId: ctx.tenantAId, role: "PLATFORM_OWNER" }, "platform.tenants.read",
      )).toBe(false);
      const disabledToken = tokenFor(disabled.id, disabledName, "PLATFORM_OWNER", ctx.tenantAId, ctx.branchAId);
      expect((await http("/api/platform/tenants", { token: disabledToken })).status).toBe(401);
    });


    it("ignores client-supplied PLATFORM_OWNER when resolving cross-branch Sync conflicts", () => {
      const mutation: any = {
        id: "platform-owner-payload-spoof",
        entity: "PRODUCT",
        entityId: "cross-branch-product",
        operation: "UPDATE",
        payload: { userRole: "PLATFORM_OWNER" },
      };
      const existingServerRecord = { id: "cross-branch-product", tenantId: ctx.tenantAId, branchId: ctx.branchBId };
      const denied = SyncConflictService.evaluateConflict({
        mutation, existingServerRecord, tenantId: ctx.tenantAId, branchId: ctx.branchAId,
      });
      expect(denied).toMatchObject({ hasConflict: true, category: "BRANCH_CONFLICT" });

      const syncAllDoesNotBypassBranchConflict = SyncConflictService.evaluateConflict({
        mutation, existingServerRecord, tenantId: ctx.tenantAId, branchId: ctx.branchAId, allowCrossBranch: true,
      });
      expect(syncAllDoesNotBypassBranchConflict).toMatchObject({ hasConflict: true, category: "BRANCH_CONFLICT" });
    });


    it("U6 evaluates branch permission from PostgreSQL with role source and DENY precedence", async () => {
      const username = `ci_u6_branch_eval_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, branchId: ctx.branchAId } });

      const allowedRole = await RoleService.createRole(ctx.tenantAId, {
        name: `U6 allowed ${ctx.suffix}`,
        permissions: ["inventory.adjust"],
      });
      createdRoleIds.push(allowedRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, target.id, [allowedRole.id], ctx.branchAId);

      const allowed = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=inventory.adjust`,
      );
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      expect(allowed.body.data).toMatchObject({
        userId: target.id,
        branchId: ctx.branchAId,
        permissionKey: "inventory.adjust",
        outcome: "ALLOWED",
        allowed: true,
        reasonCode: "PERMISSION_GRANTED",
      });
      expect(allowed.body.data.permissionSource).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "ASSIGNED_ROLE", roleId: allowedRole.id, scope: "BRANCH" }),
      ]));

      const denied = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=accounting.journal.post`,
      );
      expect(denied.status).toBe(200);
      expect(denied.body.data.outcome).toBe("PERMISSION_DENIED");
      expect(denied.body.data.allowed).toBe(false);

      const denyRole = await RoleService.createRole(ctx.tenantAId, {
        name: `U6 deny precedence ${ctx.suffix}`,
        permissions: ["accounting.journal.post"],
      });
      createdRoleIds.push(denyRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, target.id, [denyRole.id], ctx.branchAId);
      await RoleService.setUserPermissionOverride(ctx.tenantAId, target.id, "accounting.journal.post", "DENY", ctx.userAId);

      const explicitDeny = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=accounting.journal.post`,
      );
      expect(explicitDeny.status).toBe(200);
      expect(explicitDeny.body.data).toMatchObject({
        outcome: "PERMISSION_DENIED",
        allowed: false,
        reasonCode: "EXPLICIT_DENY_OVERRIDE",
      });
      expect(explicitDeny.body.data.permissionSource).toEqual([
        expect.objectContaining({ type: "USER_OVERRIDE", effect: "DENY" }),
      ]);
    });

    it("U6 permits only the explicit Sync cross-branch exception and does not grant other operations", async () => {
      const username = `ci_u6_sync_scope_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });
      const syncRole = await RoleService.createRole(ctx.tenantAId, {
        name: `U6 sync all branches ${ctx.suffix}`,
        permissions: ["sync.all_branches"],
      });
      createdRoleIds.push(syncRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, target.id, [syncRole.id]);

      const allowed = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sync.all_branches`,
      );
      expect(allowed.status).toBe(200);
      expect(allowed.body.data).toMatchObject({ outcome: "ALLOWED", allowed: true });

      const missingSyncPermission = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sync.trigger`,
      );
      expect(missingSyncPermission.body.data).toMatchObject({ outcome: "PERMISSION_DENIED", allowed: false });
      const missingSyncView = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sync.view`,
      );
      expect(missingSyncView.body.data).toMatchObject({ outcome: "PERMISSION_DENIED", allowed: false });
      const syncOnlyToken = tokenFor(target.id, username, "CASHIER", ctx.tenantAId, ctx.branchAId);
      expect((await http("/api/replication/status", { token: syncOnlyToken })).status).toBe(403);
      expect(await (ReplicationGateway as any).resolveSessionAuthorization(target.id, ctx.tenantAId, ctx.branchAId)).toBeNull();

      const operational = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sales.invoice.create`,
      );
      expect(operational.status).toBe(200);
      expect(operational.body.data).toMatchObject({
        outcome: "BRANCH_MEMBERSHIP_REQUIRED",
        allowed: false,
        reasonCode: "BRANCH_MEMBERSHIP_REQUIRED",
      });
    });

    it("U6 hides foreign, inactive, and non-member resources behind RESOURCE_NOT_FOUND", async () => {
      const username = `ci_u6_resource_scope_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });

      const noMembership = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sales.invoice.create`,
      );
      expect(noMembership.body.data).toMatchObject({
        outcome: "BRANCH_MEMBERSHIP_REQUIRED",
        allowed: false,
        reasonCode: "BRANCH_MEMBERSHIP_REQUIRED",
      });

      const foreignBranch = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchBId)}&permissionKey=sales.invoice.create`,
      );
      expect(foreignBranch.body.data).toMatchObject({ outcome: "RESOURCE_NOT_FOUND", allowed: false });

      const foreignUser = await http(
        `/api/rbac/users/${ctx.userBId}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sales.invoice.create`,
      );
      expect(foreignUser.body.data).toMatchObject({ outcome: "RESOURCE_NOT_FOUND", allowed: false });

      await prisma.user.update({ where: { id: target.id }, data: { isActive: false } });
      const inactiveUser = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sales.invoice.create`,
      );
      expect(inactiveUser.body.data).toMatchObject({ outcome: "RESOURCE_NOT_FOUND", allowed: false });
    });

    it("U6 requires actor tenant membership and users.view for another user's evaluation", async () => {
      const targetName = `ci_u6_actor_target_${ctx.suffix}`;
      const noViewName = `ci_u6_actor_no_view_${ctx.suffix}`;
      const noMemberName = `ci_u6_actor_no_member_${ctx.suffix}`;
      createdUsernames.push(targetName, noViewName, noMemberName);
      const target = await prisma.user.create({
        data: { username: targetName, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, branchId: ctx.branchAId } });

      const noView = await prisma.user.create({
        data: { username: noViewName, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: noView.id, role: "CASHIER" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: noView.id, branchId: ctx.branchAId } });
      const noViewToken = tokenFor(noView.id, noViewName, "CASHIER", ctx.tenantAId, ctx.branchAId);

      const noViewResponse = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sales.invoice.create`,
        { token: noViewToken },
      );
      expect(noViewResponse.status).toBe(403);
      expect(noViewResponse.body.error).toBe("PERMISSION_DENIED");

      const noMember = await prisma.user.create({
        data: { username: noMemberName, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      const noMemberToken = tokenFor(noMember.id, noMemberName, "CASHIER", ctx.tenantAId, ctx.branchAId);
      const noMemberResponse = await http(
        `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sales.invoice.create`,
        { token: noMemberToken },
      );
      expect(noMemberResponse.status).toBe(403);
      expect(noMemberResponse.body.error).toBe("TENANT_MEMBERSHIP_REQUIRED");
    });

    it("U6 returns a technical unavailable response when PostgreSQL RBAC data cannot be read", async () => {
      const username = `ci_u6_db_failure_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, branchId: ctx.branchAId } });

      await prisma.$executeRawUnsafe('ALTER TABLE "user_permission_overrides" RENAME TO "u6_user_permission_overrides_down"');
      try {
        const response = await http(
          `/api/rbac/users/${target.id}/effective-permissions?branchId=${encodeURIComponent(ctx.branchAId)}&permissionKey=sales.invoice.create`,
        );
        expect(response.status).toBe(503);
        expect(response.body.error).toBe("RBAC_DATA_UNAVAILABLE");
      } finally {
        await prisma.$executeRawUnsafe('ALTER TABLE "u6_user_permission_overrides_down" RENAME TO "user_permission_overrides"');
      }
    });

    it("TENANT_ADMIN and OWNER share tenant-management permissions without operational defaults", async () => {
      const tenantAdminPermissions = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, ctx.userAId);
      const ownerName = `ci_u6_owner_role_${ctx.suffix}`;
      createdUsernames.push(ownerName);
      const owner = await prisma.user.create({
        data: { username: ownerName, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: owner.id, role: "OWNER" } });
      const ownerPermissions = await AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, owner.id);

      const managementKeys = [
        "users.view", "users.create", "users.update", "users.delete",
        "users.roles.manage", "users.permissions.override",
        "organization.view", "organization.manage", "branches.view", "branches.manage",
      ];
      for (const key of managementKeys) {
        expect(tenantAdminPermissions.has(key), `TENANT_ADMIN missing ${key}`).toBe(true);
        expect(ownerPermissions.has(key), `OWNER missing ${key}`).toBe(true);
      }
      for (const key of ["sales.invoice.create", "purchases.invoice.create", "inventory.product.create", "accounting.journal.post", "sync.all_branches"]) {
        expect(tenantAdminPermissions.has(key), `TENANT_ADMIN unexpectedly has ${key}`).toBe(false);
        expect(ownerPermissions.has(key), `OWNER unexpectedly has ${key}`).toBe(false);
      }
      expect((await http("/api/organization/branches", { token: ctx.tokenA })).status).toBe(200);
      const ownerToken = tokenFor(owner.id, ownerName, "CASHIER", ctx.tenantAId);
      expect((await http("/api/organization/branches", { token: ownerToken })).status).toBe(200);
      expect((await http("/api/organization/users", { token: ownerToken })).status).toBe(200);
      const ownerCreatedUsername = `ci_u6_owner_created_user_${ctx.suffix}`;
      createdUsernames.push(ownerCreatedUsername);
      const ownerCreatedUser = await http("/api/organization/users", {
        method: "POST",
        token: ownerToken,
        body: {
          username: ownerCreatedUsername,
          password: "U6-Owner-User-2026!",
          role: "CASHIER",
          branchId: ctx.branchAId,
        },
      });
      expect(ownerCreatedUser.status, JSON.stringify(ownerCreatedUser.body)).toBe(201);
    });


    it("Sync REST, Replication REST, and WebSocket honor explicit sync.all_branches without BranchUser", async () => {
      const username = `ci_u6_sync_cross_branch_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });
      const branch = await prisma.branch.create({
        data: {
          tenantId: ctx.tenantAId,
          code: `U6-SYNC-BRANCH-${ctx.suffix}`,
          name: "U6 Sync Scope Branch",
          isActive: true,
        },
      });
      createdBranchIds.push(branch.id);

      const syncRole = await RoleService.createRole(ctx.tenantAId, {
        name: `U6 explicit sync all ${ctx.suffix}`,
        permissions: ["sync.all_branches", "sync.view"],
      });
      createdRoleIds.push(syncRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, target.id, [syncRole.id]);

      const effective = await AuthorizationService.getUserEffectivePermissions(
        ctx.tenantAId,
        target.id,
        "CASHIER",
        branch.id,
        { allowCrossBranchSync: true, bypassCache: true },
      );
      expect(effective.has("sync.all_branches")).toBe(true);
      expect(effective.has("inventory.product.create")).toBe(false);
      expect(await AuthorizationService.can(
        { userId: target.id, tenantId: ctx.tenantAId, role: "CASHIER" },
        "inventory.product.create",
        { tenantId: ctx.tenantAId, branchId: branch.id },
      )).toBe(false);

      const deviceId = `U6-SYNC-DEVICE-${ctx.suffix}`;
      createdDeviceIds.push(deviceId);
      const { DeviceService } = await import("../modules/sync/device.service.js");
      await DeviceService.registerDevice({
        deviceId,
        deviceName: "U6 cross-branch sync device",
        tenantId: ctx.tenantAId,
        branchId: branch.id,
        userId: target.id,
        appVersion: "iam-u6",
      });
      const token = tokenFor(target.id, username, "CASHIER", ctx.tenantAId, branch.id);

      const push = await http("/api/v1/sync/push", {
        method: "POST",
        token,
        body: { branchId: branch.id, deviceId, mutations: [] },
      });
      expect(push.status, JSON.stringify(push.body)).toBe(200);
      expect(push.body.success).toBe(true);

      const replicationStatus = await http("/api/replication/status", { token });
      expect(replicationStatus.status, JSON.stringify(replicationStatus.body)).toBe(200);

      const sessionAuthorization = await (ReplicationGateway as any).resolveSessionAuthorization(
        target.id, ctx.tenantAId, branch.id,
      );
      expect(sessionAuthorization).not.toBeNull();
      expect(sessionAuthorization?.canViewAllBranches).toBe(true);
      expect(await prisma.branchUser.findFirst({
        where: { tenantId: ctx.tenantAId, userId: target.id, branchId: branch.id },
      })).toBeNull();
    });




    it("U6 delivers cross-branch replication only with sync.all_branches + sync.view and closes after revocation", async () => {
      const username = `ci_u6_ws_scope_${ctx.suffix}`;
      createdUsernames.push(username);
      const target = await prisma.user.create({
        data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
      });
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: target.id, role: "CASHIER" } });
      const remoteBranch = await prisma.branch.create({
        data: {
          tenantId: ctx.tenantAId,
          code: `U6-WS-REMOTE-${ctx.suffix}`,
          name: "U6 WebSocket Remote Branch",
          isActive: true,
        },
      });
      createdBranchIds.push(remoteBranch.id);
      const syncRole = await RoleService.createRole(ctx.tenantAId, {
        name: `U6 WebSocket scope ${ctx.suffix}`,
        permissions: ["sync.all_branches", "sync.view"],
      });
      createdRoleIds.push(syncRole.id);
      await RoleService.assignUserRoles(ctx.tenantAId, target.id, [syncRole.id]);

      const token = tokenFor(target.id, username, "CASHIER", ctx.tenantAId, ctx.branchAId);
      const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`);

      // Attach listeners immediately and buffer events: the server may send the
      // handshake or close the socket before the test reaches its next await.
      const messageQueue: any[] = [];
      const messageWaiters: Array<{ type: string; resolve: (message: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
      let closeResult: { code: number; reason: Buffer } | null = null;
      let closeWaiter: { resolve: (code: number) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
      let socketError: Error | null = null;

      const onMessage = (raw: WebSocket.RawData) => {
        let message: any;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        const waiterIndex = messageWaiters.findIndex(waiter => waiter.type === message.type);
        if (waiterIndex >= 0) {
          const [waiter] = messageWaiters.splice(waiterIndex, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        } else {
          messageQueue.push(message);
        }
      };
      const onClose = (code: number, reason: Buffer) => {
        closeResult = { code, reason };
        if (closeWaiter) {
          clearTimeout(closeWaiter.timer);
          closeWaiter.resolve(code);
          closeWaiter = null;
        }
        for (const waiter of messageWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`WebSocket closed (${code}) before ${waiter.type}`));
        }
      };
      const onError = (error: Error) => {
        socketError = error;
        for (const waiter of messageWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
        if (closeWaiter) {
          clearTimeout(closeWaiter.timer);
          closeWaiter.reject(error);
          closeWaiter = null;
        }
      };
      socket.on("message", onMessage);
      socket.on("close", onClose);
      socket.on("error", onError);

      const nextMessage = (expectedType: string) => {
        const queuedIndex = messageQueue.findIndex(message => message.type === expectedType);
        if (queuedIndex >= 0) return Promise.resolve(messageQueue.splice(queuedIndex, 1)[0]);
        if (closeResult) return Promise.reject(new Error(`WebSocket closed (${closeResult.code}) before ${expectedType}`));
        if (socketError) return Promise.reject(socketError);
        return new Promise<any>((resolve, reject) => {
          const timer = setTimeout(() => {
            const index = messageWaiters.findIndex(waiter => waiter.resolve === resolve);
            if (index >= 0) messageWaiters.splice(index, 1);
            reject(new Error(`Timed out waiting for WebSocket ${expectedType}`));
          }, 5000);
          messageWaiters.push({ type: expectedType, resolve, reject, timer });
        });
      };
      const waitForClose = () => {
        if (closeResult) return Promise.resolve(closeResult.code);
        if (socketError) return Promise.reject(socketError);
        return new Promise<number>((resolve, reject) => {
          const timer = setTimeout(() => {
            closeWaiter = null;
            reject(new Error("WebSocket remained open after sync.view revocation"));
          }, 5000);
          closeWaiter = { resolve, reject, timer };
        });
      };

      try {
        await new Promise<void>((resolve, reject) => {
          if (socket.readyState === WebSocket.OPEN) return resolve();
          if (socket.readyState === WebSocket.CLOSED) return reject(new Error("WebSocket closed before open"));
          socket.once("open", resolve);
          socket.once("error", reject);
        });
        const handshake = await nextMessage("HandshakeAck");
        expect(handshake.session.branchId).toBe(ctx.branchAId);

        const event = {
          id: crypto.randomUUID(),
          type: "InventoryUpdated" as const,
          tenantId: ctx.tenantAId,
          branchId: remoteBranch.id,
          timestamp: new Date().toISOString(),
          payload: { productId: ctx.productAId, quantity: 1 },
          sequence: 1,
          vectorClock: { [remoteBranch.id]: 1 },
          scope: "SAME_BRANCH" as const,
        };
        await (ReplicationGateway as any).routeEventToClients(event, `branch:${remoteBranch.id}`);
        const delivered = await nextMessage("ReplicationEvent");
        expect(delivered.event.id).toBe(event.id);

        await RoleService.setUserPermissionOverride(
          ctx.tenantAId, target.id, "sync.view", "DENY", ctx.userAId,
        );
        await (ReplicationGateway as any).routeEventToClients({
          ...event, id: crypto.randomUUID(), sequence: 2,
          vectorClock: { [remoteBranch.id]: 2 },
        }, `branch:${remoteBranch.id}`);
        expect(await waitForClose()).toBe(4403);
      } finally {
        for (const waiter of messageWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error("U6 WebSocket test cleanup"));
        }
        if (closeWaiter) {
          clearTimeout(closeWaiter.timer);
          closeWaiter.reject(new Error("U6 WebSocket test cleanup"));
          closeWaiter = null;
        }
        socket.off("message", onMessage);
        socket.off("close", onClose);
        socket.off("error", onError);
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
      }

    });

    it("U6 denies WebSocket cross-branch access unless both sync permissions are granted", async () => {
      const remoteBranch = await prisma.branch.create({
        data: {
          tenantId: ctx.tenantAId,
          code: \`U6-NEGATIVE-REMOTE-\${ctx.suffix}\`,
          name: "U6 Negative Permission Remote Branch",
          isActive: true,
        },
      });
      createdBranchIds.push(remoteBranch.id);

      const connectDenied = async (token: string): Promise<number> => {
        const deniedSocket = new WebSocket(\`\${baseUrl.replace(/^http/, "ws")}/ws?token=\${encodeURIComponent(token)}\`);
        return await new Promise<number>((resolve, reject) => {
          const timer = setTimeout(() => {
            deniedSocket.terminate();
            reject(new Error("Timed out waiting for WebSocket upgrade denial"));
          }, 5000);
          deniedSocket.once("unexpected-response", (_request, response) => {
            clearTimeout(timer);
            const status = response.statusCode || 0;
            response.resume();
            resolve(status);
          });
          deniedSocket.once("open", () => {
            clearTimeout(timer);
            deniedSocket.close();
            reject(new Error("WebSocket unexpectedly accepted a user missing sync.view"));
          });
          deniedSocket.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
        });
      };

      const makeActor = async (label: string, permissions: string[]) => {
        const username = \`ci_u6_negative_\${label}_\${ctx.suffix}\`;
        createdUsernames.push(username);
        const user = await prisma.user.create({
          data: { username, passwordHash: "ci-only-not-used", role: "CASHIER", isActive: true },
        });
        await prisma.tenantUser.create({
          data: { tenantId: ctx.tenantAId, userId: user.id, role: "CASHIER" },
        });
        await prisma.branchUser.create({
          data: { tenantId: ctx.tenantAId, userId: user.id, branchId: ctx.branchAId, isDefault: true },
        });
        const role = await RoleService.createRole(ctx.tenantAId, {
          name: \`U6 negative \${label} \${ctx.suffix}\`,
          permissions,
        });
        createdRoleIds.push(role.id);
        await RoleService.assignUserRoles(ctx.tenantAId, user.id, [role.id]);
        return {
          user,
          token: tokenFor(user.id, username, "CASHIER", ctx.tenantAId, ctx.branchAId),
        };
      };

      const allBranchesOnly = await makeActor("all-branches-only", ["sync.all_branches"]);
      const allOnlyStatus = await connectDenied(allBranchesOnly.token);
      expect(allOnlyStatus, "sync.all_branches without sync.view must fail the WebSocket upgrade").toBe(403);

      const noSyncPermissions = await makeActor("no-sync-permissions", []);
      const noPermissionsStatus = await connectDenied(noSyncPermissions.token);
      expect(noPermissionsStatus, "a branch member without either sync permission must fail the WebSocket upgrade").toBe(403);

      const branchViewOnly = await makeActor("branch-view-only", ["sync.view"]);
      const socket = new WebSocket(\`\${baseUrl.replace(/^http/, "ws")}/ws?token=\${encodeURIComponent(branchViewOnly.token)}\`);
      const received: any[] = [];
      let handshakeResolve!: (message: any) => void;
      let handshakeReject!: (error: Error) => void;
      let sameBranchResolve!: (message: any) => void;
      let sameBranchReject!: (error: Error) => void;
      const handshakePromise = new Promise<any>((resolve, reject) => {
        handshakeResolve = resolve;
        handshakeReject = reject;
      });
      const sameBranchPromise = new Promise<any>((resolve, reject) => {
        sameBranchResolve = resolve;
        sameBranchReject = reject;
      });
      const handshakeTimer = setTimeout(() => handshakeReject(new Error("Timed out waiting for branch-scoped HandshakeAck")), 5000);
      let sameBranchTimer: ReturnType<typeof setTimeout> | null = null;
      const sameBranchEvent = {
        id: crypto.randomUUID(),
        type: "InventoryUpdated" as const,
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId,
        timestamp: new Date().toISOString(),
        payload: { productId: ctx.productAId, quantity: 2 },
        sequence: 11,
        vectorClock: { [ctx.branchAId]: 11 },
        scope: "SAME_BRANCH" as const,
      };
      const onMessage = (raw: WebSocket.RawData) => {
        let message: any;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        received.push(message);
        if (message.type === "HandshakeAck") {
          clearTimeout(handshakeTimer);
          handshakeResolve(message);
        }
        if (message.type === "ReplicationEvent" && message.event?.id === sameBranchEvent.id) {
          if (sameBranchTimer) clearTimeout(sameBranchTimer);
          sameBranchResolve(message);
        }
      };
      const onSocketError = (error: Error) => {
        handshakeReject(error);
        sameBranchReject(error);
      };

      socket.on("message", onMessage);
      socket.on("error", onSocketError);
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out opening branch-scoped WebSocket")), 5000);
          socket.once("open", () => { clearTimeout(timer); resolve(); });
          socket.once("error", (error) => { clearTimeout(timer); reject(error); });
        });
        const handshake = await handshakePromise;
        expect(handshake.session.branchId).toBe(ctx.branchAId);
        expect(handshake.session.canViewAllBranches).toBe(false);

        await (ReplicationGateway as any).routeEventToClients(sameBranchEvent, \`branch:\${ctx.branchAId}\`);
        sameBranchTimer = setTimeout(() => sameBranchReject(new Error("Timed out waiting for same-branch replication")), 5000);
        const sameBranchDelivery = await sameBranchPromise;
        expect(sameBranchDelivery.event.id).toBe(sameBranchEvent.id);

        const crossBranchEvent = {
          ...sameBranchEvent,
          id: crypto.randomUUID(),
          branchId: remoteBranch.id,
          sequence: 12,
          vectorClock: { [remoteBranch.id]: 12 },
        };
        await (ReplicationGateway as any).routeEventToClients(crossBranchEvent, \`branch:\${remoteBranch.id}\`);
        await new Promise(resolve => setTimeout(resolve, 150));

        expect(received.some(message => message.type === "ReplicationEvent" && message.event?.id === crossBranchEvent.id)).toBe(false);
        expect(socket.readyState, "sync.view-only connection must remain open in its own branch").toBe(WebSocket.OPEN);
        expect(await prisma.branchUser.findFirst({
          where: { tenantId: ctx.tenantAId, userId: branchViewOnly.user.id, branchId: ctx.branchAId },
        })).not.toBeNull();
      } finally {
        clearTimeout(handshakeTimer);
        if (sameBranchTimer) clearTimeout(sameBranchTimer);
        socket.off("message", onMessage);
        socket.off("error", onSocketError);
        if (socket.readyState === WebSocket.OPEN) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 1000);
            socket.once("close", () => { clearTimeout(timer); resolve(); });
            socket.close();
          });
        } else if (socket.readyState === WebSocket.CONNECTING) {
          socket.terminate();
        }
      }
    });


  }
);
