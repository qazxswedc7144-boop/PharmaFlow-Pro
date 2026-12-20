import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  activeTenantId: "TENANT-A" as string | undefined,
  getRoles: vi.fn(),
  getRoleById: vi.fn(),
  updateRole: vi.fn(),
  createRole: vi.fn(),
  duplicateRole: vi.fn(),
  setUserPermissionOverride: vi.fn(),
  removeUserPermissionOverride: vi.fn(),
  userFindFirst: vi.fn(),
  getUserEffectivePermissions: vi.fn(),
  can: vi.fn(),
  invalidateTenantCache: vi.fn(),
  prisma: {
    isConnected: () => true,
    user: { findFirst: vi.fn() },
    $transaction: vi.fn()
  }
}));
mocks.prisma.user.findFirst = mocks.userFindFirst;

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { userId: "admin-a", role: "TENANT_ADMIN", tenantId: mocks.activeTenantId };
    next();
  }
}));
vi.mock("../middleware/tenant.middleware.js", () => ({
  tenantContextMiddleware: (req: any, _res: any, next: () => void) => {
    req.tenantId = mocks.activeTenantId;
    next();
  }
}));
vi.mock("../middleware/permission.middleware.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: () => void) => next()
}));
vi.mock("../database/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: {
    getTenantPermissions: () => [
      { key: "sales.invoice.view", module: "sales", action: "view", description: "view sales" },
      { key: "branches.view", module: "branches", action: "view", description: "view branches" }
    ],
    invalidateTenantCache: mocks.invalidateTenantCache
  }
}));
vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: {
    getRoles: mocks.getRoles,
    getRoleById: mocks.getRoleById,
    updateRole: mocks.updateRole,
    createRole: mocks.createRole,
    duplicateRole: mocks.duplicateRole,
    setUserPermissionOverride: mocks.setUserPermissionOverride,
    removeUserPermissionOverride: mocks.removeUserPermissionOverride
  }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: async () => true, getUserEffectivePermissions: mocks.getUserEffectivePermissions }
}));

import rbacRouter from "../routes/rbac.routes.js";

describe("RBAC matrix tenant scope and persistence", () => {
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
    mocks.prisma.$transaction.mockImplementation(async (callback: (tx: any) => any) => callback(mocks.prisma));
    mocks.getUserEffectivePermissions.mockResolvedValue(new Set(["sales.invoice.view", "branches.view"]));
    mocks.activeTenantId = "TENANT-A";
    mocks.getRoles.mockResolvedValue([
      { id: "role-custom-a", tenantId: "TENANT-A", name: "Cashier Custom", isSystemRole: false, permissions: ["sales.invoice.view"] },
      { id: "role-system", name: "ADMIN", isSystemRole: true, permissions: ["branches.view"] },
      { id: "platform-role", name: "PLATFORM_OWNER", isSystemRole: true, permissions: ["platform.dashboard.view"] }
    ]);
    mocks.getRoleById.mockResolvedValue({
      id: "role-custom-a", tenantId: "TENANT-A", name: "Cashier Custom", isSystemRole: false, permissions: ["sales.invoice.view"]
    });
    mocks.userFindFirst.mockResolvedValue({ id: "user-a" });
    mocks.updateRole.mockImplementation(async (_tenantId: string, id: string, data: any) => ({
      id, tenantId: "TENANT-A", name: "Cashier Custom", isSystemRole: false, permissions: data.permissions
    }));

    server = appListen();
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server!.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
      server = undefined;
    }
  });

  it("returns a tenant-only permission matrix", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/matrix`);
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    expect(body.data.permissions.map((p: any) => p.key)).toEqual(["sales.invoice.view", "branches.view"]);
    expect(body.data.permissions.some((p: any) => p.key.startsWith("platform."))).toBe(false);
    expect(body.data.roles.some((role: any) => role.name === "PLATFORM_OWNER")).toBe(false);
  });

  it("sanitizes the role list and never returns the platform owner role", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/roles`);
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    expect(body.data.some((role: any) => role.name === "PLATFORM_OWNER")).toBe(false);
    expect(body.data.every((role: any) => role.permissions.every((key: string) => !key.startsWith("platform.")))).toBe(true);
  });

  it("rejects platform permissions when creating a custom role", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/roles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Unsafe role", permissions: ["platform.tenants.read"] })
    });
    expect(response.status).toBe(400);
    expect(mocks.createRole).not.toHaveBeenCalled();
  });

  it("does not allow duplicating the platform owner role into a tenant role", async () => {
    mocks.getRoleById.mockResolvedValueOnce({
      id: "platform-role", name: "PLATFORM_OWNER", isSystemRole: true, permissions: ["platform.dashboard.view"]
    });
    const response = await fetch(`${baseUrl}/api/rbac/roles/platform-role/duplicate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Tenant Platform Clone" })
    });
    expect(response.status).toBe(404);
    expect(mocks.duplicateRole).not.toHaveBeenCalled();
  });

  it("does not allow overrides for a user outside the active tenant", async () => {
    mocks.userFindFirst.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/rbac/users/foreign-user/overrides`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissionKey: "sales.invoice.view", effect: "ALLOW" })
    });
    expect(response.status).toBe(404);
    expect(mocks.setUserPermissionOverride).not.toHaveBeenCalled();
  });

  it("rejects platform permission overrides on create and delete", async () => {
    const createResponse = await fetch(`${baseUrl}/api/rbac/users/user-a/overrides`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissionKey: "platform.tenants.read", effect: "ALLOW" })
    });
    const deleteResponse = await fetch(`${baseUrl}/api/rbac/users/user-a/overrides/platform.tenants.read`, {
      method: "DELETE"
    });
    expect(createResponse.status).toBe(400);
    expect(deleteResponse.status).toBe(400);
    expect(mocks.setUserPermissionOverride).not.toHaveBeenCalled();
    expect(mocks.removeUserPermissionOverride).not.toHaveBeenCalled();
  });

  it("fails closed when tenant context is missing for role reads", async () => {
    mocks.activeTenantId = undefined;
    const response = await fetch(`${baseUrl}/api/rbac/roles`);
    expect(response.status).toBe(403);
  });

  it("persists a validated permission set for a custom role in the same tenant", async () => {
    const response = await fetch(`${baseUrl}/api/rbac/matrix/role-custom-a`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions: ["sales.invoice.view", "branches.view"] })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    expect(mocks.updateRole).toHaveBeenCalledWith("TENANT-A", "role-custom-a", {
      permissions: ["sales.invoice.view", "branches.view"]
    }, expect.anything());
    expect(body.data.permissions).toEqual(["sales.invoice.view", "branches.view"]);
  });

  it("rejects unknown, platform, and wildcard permission keys", async () => {
    for (const permissions of [["platform.tenants.read"], ["system.admin_reset"], ["*"], ["not.registered"]]) {
      const response = await fetch(`${baseUrl}/api/rbac/matrix/role-custom-a`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ permissions })
      });
      expect(response.status).toBe(400);
    }
    expect(mocks.updateRole).not.toHaveBeenCalled();
  });

  it("rejects edits to protected system roles", async () => {
    mocks.getRoleById.mockResolvedValueOnce({
      id: "role-system", name: "ADMIN", isSystemRole: true, permissions: ["branches.view"]
    });
    const response = await fetch(`${baseUrl}/api/rbac/matrix/role-system`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions: ["branches.view"] })
    });
    expect(response.status).toBe(403);
    expect(mocks.updateRole).not.toHaveBeenCalled();
  });

  it("does not update a role owned by another tenant", async () => {
    mocks.getRoleById.mockResolvedValueOnce({
      id: "role-custom-a", tenantId: "TENANT-B", name: "Other Tenant", isSystemRole: false, permissions: []
    });
    const response = await fetch(`${baseUrl}/api/rbac/matrix/role-custom-a`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions: ["branches.view"] })
    });
    expect(response.status).toBe(404);
    expect(mocks.updateRole).not.toHaveBeenCalled();
  });
});
