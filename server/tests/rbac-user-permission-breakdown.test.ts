import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getTenantPermissions: vi.fn(),
  getUserRoles: vi.fn(),
  getRoleById: vi.fn(),
  getUserPermissionOverrides: vi.fn(),
  getEffective: vi.fn(), can: vi.fn(), targetMembership: vi.fn(), targetUser: vi.fn(), activeMembershipCount: vi.fn()
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { userId: "admin-a", role: "TENANT_ADMIN", tenantId: "TENANT-A" };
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
  requirePermission: () => (_req: any, _res: any, next: () => void) => next()
}));
vi.mock("../database/prisma.js", () => ({ prisma: { isConnected: () => true, tenantUser: { findFirst: mocks.targetMembership, count: mocks.activeMembershipCount }, user: { findFirst: mocks.targetUser } } }));
vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: {
    getTenantPermissions: mocks.getTenantPermissions,
    getSystemRolePermissions: vi.fn(() => [])
  }
}));
vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: {
    getUserRoles: mocks.getUserRoles,
    getRoleById: mocks.getRoleById,
    getUserPermissionOverrides: mocks.getUserPermissionOverrides
  }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { getUserEffectivePermissions: mocks.getEffective, can: mocks.can }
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
  it("uses the target user's resolved tenant role for effective-permissions, never the ADMIN requester role", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/users/employee-1/effective-permissions`);
    expect(response.status).toBe(200);
    expect(mocks.getEffective).toHaveBeenCalledWith("TENANT-A", "employee-1", "CASHIER", null);
    expect(mocks.getEffective).not.toHaveBeenCalledWith("TENANT-A", "employee-1", "TENANT_ADMIN", null);
  });
  it.each(["permission-breakdown", "effective-permissions"])("returns 404 for a target outside the tenant on %s", async endpoint => {
    mocks.targetMembership.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/rbac/users/foreign-user/${endpoint}`);
    expect(response.status).toBe(404);
    expect(mocks.getEffective).not.toHaveBeenCalled();
  });

});
