import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getTenantPermissions: vi.fn(),
  getUserRoles: vi.fn(),
  getRoleById: vi.fn(),
  getUserPermissionOverrides: vi.fn(),
  setOverride: vi.fn(),
  removeOverride: vi.fn(),
  getEffective: vi.fn(),
  can: vi.fn(),
  targetMembership: vi.fn(),
  targetUser: vi.fn(),
  activeMembershipCount: vi.fn(),
  branchAssignment: vi.fn(),
  transaction: vi.fn(),
  invalidateUserCache: vi.fn(),
  audit: vi.fn(),
  tx: {
    user: { findFirst: vi.fn() },
    tenantUser: { findUnique: vi.fn() },
    branchUser: { findFirst: vi.fn() }
  }
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { userId: "admin-a", role: "ADMIN", tenantId: "TENANT-A" };
    next();
  }
}));
vi.mock("../middleware/tenant.middleware.js", () => ({
  tenantContextMiddleware: (req: any, _res: any, next: () => void) => {
    req.tenantId = "TENANT-A";
    next();
  }
}));
vi.mock("../middleware/permission.middleware.js", () => ({
  requirePermission: (permission: string) => async (req: any, res: any, next: () => void) => {
    const allowed = await mocks.can(req.user, permission, { tenantId: req.user?.tenantId, branchId: req.user?.branchId || null });
    if (!allowed) return res.status(403).json({ success: false, error: "PERMISSION_DENIED" });
    next();
  }
}));
vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: () => true,
    $transaction: mocks.transaction,
    tenantUser: { findFirst: mocks.targetMembership, count: mocks.activeMembershipCount },
    user: { findFirst: mocks.targetUser },
    branchUser: { findFirst: mocks.branchAssignment }
  }
}));
vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: {
    getTenantPermissions: mocks.getTenantPermissions,
    getSystemRolePermissions: vi.fn(() => []),
    invalidateUserCache: mocks.invalidateUserCache
  }
}));
vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: {
    getUserRoles: mocks.getUserRoles,
    getRoleById: mocks.getRoleById,
    getUserPermissionOverrides: mocks.getUserPermissionOverrides,
    setUserPermissionOverride: mocks.setOverride,
    removeUserPermissionOverride: mocks.removeOverride
  }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { getUserEffectivePermissions: mocks.getEffective, can: mocks.can }
}));
vi.mock("../services/rbac/grant-ceiling.service.js", () => ({
  GrantCeilingService: {
    assertNoPrivilegeGainAboveActor: vi.fn(),
    assertLastActiveOwnerRecoveryPermissions: vi.fn(),
    assertActorCanManageTarget: vi.fn()
  },
  GrantCeilingError: class GrantCeilingError extends Error {
    statusCode: number; code: string;
    constructor(statusCode: number, code: string, message: string) { super(message); this.statusCode = statusCode; this.code = code; }
  }
}));
vi.mock("../services/rbac/rbac-audit.helper.js", () => ({
  recordRbacAuditLog: mocks.audit
}));

import rbacRouter from "../routes/rbac.routes.js";

describe("RBAC user permission breakdown", () => {
  let server: ReturnType<typeof appListen> | undefined;
  let baseUrl = "";

  function appListen() {
    const app = express();
    app.use(express.json());
    app.use("/api/rbac", rbacRouter);
    return app.listen(0);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.getTenantPermissions.mockReturnValue([
      { key: "sales.invoice.view", module: "sales", action: "view", description: "عرض فواتير المبيعات" },
      { key: "purchases.invoice.view", module: "purchases", action: "view", description: "عرض فواتير المشتريات" }
    ]);
    mocks.getUserRoles.mockResolvedValue([
      { roleId: "role-cashier", roleName: "CASHIER", branchId: "branch-a" },
      { roleId: "role-auditor", roleName: "AUDITOR", branchId: null }
    ]);
    mocks.getRoleById.mockImplementation(async (id: string) => ({
      id,
      name: id === "role-cashier" ? "CASHIER" : "AUDITOR",
      permissions: id === "role-cashier" ? ["sales.invoice.view"] : ["purchases.invoice.view"]
    }));
    mocks.getUserPermissionOverrides.mockResolvedValue([
      { permissionKey: "sales.invoice.view", effect: "DENY" },
      { permissionKey: "purchases.invoice.view", effect: "ALLOW" },
      { permissionKey: "platform.users.manage", effect: "ALLOW" },
      { permissionKey: "system.admin_reset", effect: "ALLOW" }
    ]);
    mocks.getEffective.mockResolvedValue(new Set(["purchases.invoice.view"]));
    mocks.can.mockResolvedValue(true);
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => callback(mocks.tx));
    mocks.tx.user.findFirst.mockResolvedValue({ id: "employee-1", tenantUsers: [{ role: "CASHIER", isActive: true }] });
    mocks.tx.tenantUser.findUnique.mockResolvedValue({ role: "CASHIER", isActive: true });
    mocks.tx.branchUser.findFirst.mockResolvedValue({ branchId: "branch-a" });
    mocks.branchAssignment.mockResolvedValue({ branchId: "branch-a" });
    mocks.setOverride.mockResolvedValue(undefined);
    mocks.removeOverride.mockResolvedValue(undefined);
    mocks.audit.mockResolvedValue(undefined);
    mocks.targetMembership.mockResolvedValue({ role: "CASHIER" });
    mocks.targetUser.mockResolvedValue({ role: "CASHIER", isActive: true });
    mocks.activeMembershipCount.mockResolvedValue(1);
    server = appListen();
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server!.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server = undefined;
    }
  });

  it("returns every tenant permission with role source, override and effective result, excluding platform keys", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/permission-breakdown?branchId=branch-a`);
    expect(response.status).toBe(200);
    const body = await response.json();
    const rows = body.data.permissionBreakdown;
    expect(rows).toHaveLength(2);
    expect(rows.find((p: any) => p.key === "sales.invoice.view")).toMatchObject({
      grantedByRoles: ["CASHIER"], override: "DENY", effective: false, source: "DENY"
    });
    expect(rows.find((p: any) => p.key === "purchases.invoice.view")).toMatchObject({
      grantedByRoles: ["AUDITOR"], override: "ALLOW", effective: true, source: "ALLOW"
    });
    expect(rows.some((p: any) => p.key.startsWith("platform.") || p.key === "system.admin_reset")).toBe(false);
    expect(mocks.getEffective).toHaveBeenCalledWith("TENANT-A", "employee-1", "CASHIER", "branch-a");
  });
  it("requires users.permissions.override, not users.view or users.roles.manage, to read the editable breakdown", async () => {
    mocks.can.mockResolvedValueOnce(false);
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/permission-breakdown`);
    expect(response.status).toBe(403);
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "admin-a" }),
      "users.permissions.override",
      expect.any(Object)
    );
  });

  it("applies only requested ALLOW, DENY and INHERIT changes in one serializable transaction", async () => {
    mocks.getUserPermissionOverrides.mockResolvedValue([
      { permissionKey: "sales.invoice.view", effect: "DENY" },
      { permissionKey: "purchases.invoice.view", effect: "ALLOW" }
    ]);
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/overrides/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changes: [
        { permissionKey: "sales.invoice.view", effect: "ALLOW" },
        { permissionKey: "purchases.invoice.view", effect: "INHERIT" }
      ] })
    });
    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(mocks.setOverride).toHaveBeenCalledWith("TENANT-A", "employee-1", "sales.invoice.view", "ALLOW", mocks.tx);
    expect(mocks.removeOverride).toHaveBeenCalledWith("TENANT-A", "employee-1", "purchases.invoice.view", mocks.tx);
    expect(mocks.invalidateUserCache).toHaveBeenCalledWith("TENANT-A", "employee-1");
    expect(mocks.audit).toHaveBeenCalled();
  });

  it("rolls back a failed override write and never invalidates cache before commit", async () => {
    mocks.setOverride.mockRejectedValueOnce(new Error("simulated override persistence failure"));
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/overrides/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changes: [{ permissionKey: "sales.invoice.view", effect: "ALLOW" }] })
    });
    expect(response.status).toBe(500);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.invalidateUserCache).not.toHaveBeenCalled();
  });

  it("rejects self-targeted override changes without opening a transaction", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/users/admin-a/overrides/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changes: [{ permissionKey: "sales.invoice.view", effect: "ALLOW" }] })
    });
    expect(response.status).toBe(403);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects non-catalog and platform permission keys before opening a transaction", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/overrides/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changes: [{ permissionKey: "platform.users.manage", effect: "ALLOW" }] })
    });
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("does not apply branch-bound role grants when the target has no trusted branch assignment", async () => {
    mocks.branchAssignment.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/permission-breakdown`);
    expect(response.status).toBe(200);
    const rows = (await response.json()).data.permissionBreakdown;
    expect(rows.find((item: any) => item.key === "sales.invoice.view").grantedByRoles).toEqual([]);
    expect(rows.find((item: any) => item.key === "purchases.invoice.view").grantedByRoles).toEqual(["AUDITOR"]);
    expect(mocks.getEffective).toHaveBeenCalledWith("TENANT-A", "employee-1", "CASHIER", null);
  });

  it("rejects a caller-supplied branch that differs from the target user's trusted branch", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/permission-breakdown?branchId=branch-foreign`);
    expect(response.status).toBe(403);
    expect(mocks.getEffective).not.toHaveBeenCalled();
  });

  it("uses the target user's resolved tenant role for effective-permissions, never the ADMIN requester role", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/effective-permissions`);
    expect(response.status).toBe(200);
    expect(mocks.getEffective).toHaveBeenCalledWith("TENANT-A", "employee-1", "CASHIER", null);
    expect(mocks.getEffective).not.toHaveBeenCalledWith("TENANT-A", "employee-1", "ADMIN", null);
  });
  it.each(["permission-breakdown", "effective-permissions"])("returns 404 for a target outside the tenant on %s", async endpoint => {
    mocks.targetMembership.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/rbac/users/foreign-user/${endpoint}`);
    expect(response.status).toBe(404);
    expect(mocks.getEffective).not.toHaveBeenCalled();
  });

});
