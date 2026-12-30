import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    user: {
      updateMany: vi.fn(),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }: any) => ({ id: "created-user-1", ...data, createdAt: new Date("2026-12-17T00:00:00.000Z") }))
    },
    tenantUser: {
      findFirst: vi.fn(async () => ({ role: "CASHIER", isActive: true })),
      count: vi.fn(async () => 2),
      updateMany: vi.fn(),
      create: vi.fn()
    },
    branch: { findFirst: vi.fn(async () => ({ id: "branch-new" })) },
    branchUser: { deleteMany: vi.fn(), create: vi.fn() },
    permission: { upsert: vi.fn() },
    userPermissionOverride: { deleteMany: vi.fn(), create: vi.fn() },
    auditLog: { create: vi.fn() }
  };
  return {
    tx,
    transaction: vi.fn(),
    userFindFirst: vi.fn(),
    branchFindFirst: vi.fn(),
    getUserRoles: vi.fn(),
    getUserPermissionOverrides: vi.fn(),
    getRoleById: vi.fn(),
    assignUserRoles: vi.fn(),
    invalidateUserCache: vi.fn(),
    getTenantPermissions: vi.fn(),
    actorRole: "TENANT_ADMIN",
    actorBranchId: "branch-admin" as string | undefined,
    can: vi.fn(),
    canAssignUserToBranch: vi.fn(),
    auditLogFindMany: vi.fn(),
    auditLogCreate: vi.fn(),
    getTenantPlanLimits: vi.fn(async () => ({ allowed: true, maxUsers: -1, planCode: "TEST" }))
  };
});

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = {
      userId: "admin-a",
      username: "admin_a",
      role: mocks.actorRole,
      tenantId: "TENANT-A",
      ...(mocks.actorBranchId ? { branchId: mocks.actorBranchId } : {})
    };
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
    const allowed = await mocks.can(req.user, permission, {
      tenantId: req.user?.tenantId,
      branchId: req.user?.branchId || null
    });
    if (!allowed) {
      res.status(403).json({ success: false, error: "PERMISSION_DENIED" });
      return;
    }
    next();
  }
}));
vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: () => true,
    $transaction: (callback: (tx: any) => Promise<any>, options?: any) => mocks.transaction(callback, options),
    user: { findFirst: mocks.userFindFirst },
    branch: { findFirst: mocks.branchFindFirst },
    tenantUser: {},
    branchUser: {},
    userPermissionOverride: {},
    auditLog: { findMany: mocks.auditLogFindMany, create: mocks.auditLogCreate }
  }
}));
vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: {
    getUserRoles: mocks.getUserRoles,
    getUserPermissionOverrides: mocks.getUserPermissionOverrides,
    getRoleById: mocks.getRoleById,
    assignUserRoles: mocks.assignUserRoles
  }
}));
vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: {
    getTenantPermissions: mocks.getTenantPermissions,
    invalidateUserCache: mocks.invalidateUserCache
  }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can, canAssignUserToBranch: mocks.canAssignUserToBranch }
}));
vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: { getTenantPlanLimits: mocks.getTenantPlanLimits }
}));
vi.mock("../services/rbac/rbac-audit.helper.js", () => ({
  recordRbacAuditLog: vi.fn()
}));

import organizationRouter from "../routes/organization.routes.js";

describe("POST /api/organization/users timeout and error handling", () => {
  let server: ReturnType<typeof appListen> | undefined;
  let baseUrl = "";

  function appListen() {
    const app = express();
    app.use(express.json());
    app.use("/api/organization", organizationRouter);
    return app.listen(0);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => callback(mocks.tx));
    mocks.can.mockResolvedValue(true);
    mocks.canAssignUserToBranch.mockResolvedValue(true);
    mocks.getTenantPlanLimits.mockResolvedValue({ allowed: true, maxUsers: -1, planCode: "TEST" });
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

  it("uses Serializable with explicit wait and transaction timeouts when creating a user", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "new-cashier",
        password: "valid-password",
        role: "CASHIER",
        branchId: "branch-new",
        isActive: true
      })
    });
    const body = await response.json();

    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
      maxWait: 10000,
      timeout: 15000
    });
  });

  it("returns a sanitized 503 for Prisma transaction timeout errors", async () => {
    const prismaTimeout = Object.assign(new Error("Transaction already closed: expired transaction"), { code: "P2028" });
    mocks.transaction.mockRejectedValueOnce(prismaTimeout);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "timeout-user",
        password: "valid-password",
        role: "CASHIER",
        branchId: "branch-new",
        isActive: true
      })
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({
      success: false,
      error: "استغرقت العملية وقتاً أطول من المعتاد بسبب ضغط الخادم. يرجى المحاولة مرة أخرى."
    });
    expect(JSON.stringify(body)).not.toContain("P2028");
    expect(errorSpy).toHaveBeenCalledWith("[organization/users] User creation transaction timed out:", prismaTimeout);
    errorSpy.mockRestore();
  });

  it("sanitizes unexpected Prisma errors from the user profile endpoint", async () => {
    const prismaError = new Error("Invalid prisma.user.findFirst invocation: SELECT failed");
    mocks.userFindFirst.mockRejectedValueOnce(prismaError);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/profile`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "renamed-user" })
    });
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toEqual({
      success: false,
      error: "تعذر تحديث بيانات الموظف حالياً. يرجى المحاولة مرة أخرى."
    });
    expect(JSON.stringify(body)).not.toContain("prisma.user.findFirst");
    expect(errorSpy).toHaveBeenCalledWith("[organization/users/:id/profile] Unexpected profile update error:", prismaError);
    errorSpy.mockRestore();
  });

  it("never exposes raw Prisma invocation text for unexpected user creation errors", async () => {
    const prismaError = new Error("Invalid prisma.user.create invocation: SELECT failed");
    mocks.transaction.mockRejectedValueOnce(prismaError);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "unexpected-error-user",
        password: "valid-password",
        role: "CASHIER",
        branchId: "branch-new",
        isActive: true
      })
    });
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toEqual({
      success: false,
      error: "تعذر إنشاء المستخدم حالياً. يرجى المحاولة مرة أخرى."
    });
    expect(JSON.stringify(body)).not.toContain("prisma.user.create");
    expect(errorSpy).toHaveBeenCalledWith("[organization/users] Unexpected user creation error:", prismaError);
    errorSpy.mockRestore();
  });

});

describe("PUT /api/organization/users/:id/manage", () => {
  let server: ReturnType<typeof appListen> | undefined;
  let baseUrl = "";

  function appListen() {
    const app = express();
    app.use(express.json());
    app.use("/api/organization", organizationRouter);
    return app.listen(0);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => callback(mocks.tx));
    mocks.tx.user.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.tenantUser.updateMany.mockResolvedValue({ count: 1 });
    mocks.userFindFirst.mockResolvedValue({
      id: "employee-1",
      username: "employee",
      _count: { tenantUsers: 1 },
      tenantUsers: [{ isActive: true }],
      branchUsers: [{ branchId: "branch-old", isDefault: true }]
    });
    mocks.branchFindFirst.mockResolvedValue({ id: "branch-new" });
    mocks.getUserRoles.mockResolvedValue([{ roleId: "role-old", roleName: "CASHIER", branchId: "branch-old" }]);
    mocks.getUserPermissionOverrides.mockResolvedValue([]);
    mocks.getRoleById.mockImplementation(async (id: string) => id === "role-platform"
      ? { id, name: "PLATFORM_OWNER", isSystemRole: true, tenantId: null, permissions: ["platform.users.manage"] }
      : id === "role-emergency"
        ? { id, name: "CUSTOM_ROLE", isSystemRole: false, tenantId: "TENANT-A", permissions: ["system.admin_reset"] }
        : { id, name: "CASHIER", isSystemRole: true, tenantId: null, permissions: ["sales.invoice.view"] });
    mocks.getTenantPermissions.mockReturnValue([
      { key: "sales.invoice.view", module: "sales", action: "view", description: "عرض فواتير المبيعات" }
    ]);
    mocks.actorRole = "TENANT_ADMIN";
    mocks.actorBranchId = "branch-admin";
    mocks.can.mockResolvedValue(true);
    mocks.canAssignUserToBranch.mockResolvedValue(true);
    mocks.tx.permission.upsert.mockResolvedValue({ id: "permission-sales-view" });
    mocks.auditLogFindMany.mockResolvedValue([]);
    mocks.auditLogCreate.mockResolvedValue({ id: "audit-1" });
    mocks.tx.auditLog.create.mockResolvedValue({ id: "audit-tx-1" });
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

  it("saves profile, membership status, one branch, role and safe overrides in one authorized transaction", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee-renamed",
        isActive: false,
        roleIds: ["role-new"],
        branchId: "branch-new",
        overrides: { "sales.invoice.view": "ALLOW" }
      })
    });
    const body = await response.json();

    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(mocks.can.mock.calls.map(call => call[1])).toEqual([
      "users.update", "users.delete", "users.roles.manage", "users.permissions.override"
    ]);
    expect(mocks.canAssignUserToBranch).toHaveBeenCalledWith(expect.objectContaining({ userId: "admin-a" }), "TENANT-A");
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: "employee-1", tenantUsers: { some: { tenantId: "TENANT-A" } } },
      data: { username: "employee-renamed" }
    });
    expect(mocks.tx.tenantUser.updateMany).toHaveBeenCalledWith({
      where: { userId: "employee-1", tenantId: "TENANT-A" }, data: { isActive: false }
    });
    expect(mocks.tx.branchUser.deleteMany).toHaveBeenCalledWith({ where: { tenantId: "TENANT-A", userId: "employee-1" } });
    expect(mocks.tx.branchUser.create).toHaveBeenCalledWith({
      data: { tenantId: "TENANT-A", branchId: "branch-new", userId: "employee-1", isDefault: true }
    });
    expect(mocks.assignUserRoles).toHaveBeenCalledWith("TENANT-A", "employee-1", ["role-new"], "branch-new", mocks.tx);
    expect(mocks.tx.userPermissionOverride.create).toHaveBeenCalledWith({
      data: { tenantId: "TENANT-A", userId: "employee-1", permissionId: "permission-sales-view", effect: "ALLOW" }
    });
    expect(mocks.invalidateUserCache).toHaveBeenCalledWith("TENANT-A", "employee-1");
  });

  it("requires users.delete before deactivating a tenant membership", async () => {
    mocks.can.mockImplementation(async (_user: any, permission: string) => permission !== "users.delete");
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: false,
        roleIds: ["role-old"],
        branchId: "branch-old",
        overrides: {}
      })
    });
    expect(response.status).toBe(403);
    expect(mocks.can).toHaveBeenCalledWith(expect.any(Object), "users.delete", expect.any(Object));
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("preserves existing overrides when the client cannot provide a permission breakdown", async () => {
    mocks.getUserPermissionOverrides.mockResolvedValue([
      { permissionKey: "sales.invoice.view", effect: "DENY" }
    ]);
    const response = await fetch(baseUrl + "/api/organization/users/employee-1/manage", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-old"
      })
    });
    expect(response.status).toBe(200);
    expect(mocks.can).not.toHaveBeenCalled();
    expect(mocks.tx.userPermissionOverride.deleteMany).not.toHaveBeenCalled();
    expect(mocks.tx.userPermissionOverride.create).not.toHaveBeenCalled();
  });

  it("rejects platform roles before any write", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-platform"],
        branchId: "branch-old",
        overrides: {}
      })
    });
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects custom roles containing system emergency permissions", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old", "role-emergency"],
        branchId: "branch-old",
        overrides: {}
      })
    });
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects TENANT_ADMIN and ADMIN creation when the actor has users.create but not users.roles.manage", async () => {
    mocks.can.mockImplementation(async (_user: any, permission: string) => permission === "users.create");
    for (const role of ["TENANT_ADMIN", "ADMIN"]) {
      const response = await fetch(`${baseUrl}/api/organization/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: `elevated-${role.toLowerCase()}`,
          password: "valid-password",
          role,
          branchId: "branch-new"
        })
      });
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(403);
    }
    expect(mocks.can).toHaveBeenCalledWith(
      expect.any(Object),
      "users.create",
      { tenantId: "TENANT-A", branchId: "branch-admin" }
    );
    expect(mocks.can).toHaveBeenCalledWith(
      expect.any(Object),
      "users.roles.manage",
      { tenantId: "TENANT-A", branchId: "branch-admin" }
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it("never permits PLATFORM_OWNER or unknown OWNER roles through tenant user creation", async () => {
    mocks.can.mockResolvedValue(true);
    mocks.canAssignUserToBranch.mockResolvedValue(true);
    for (const role of ["PLATFORM_OWNER", "OWNER"]) {
      const response = await fetch(`${baseUrl}/api/organization/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: `blocked-${role.toLowerCase()}`,
          password: "valid-password",
          role,
          branchId: "branch-new"
        })
      });
      expect(response.status).toBe(400);
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects platform and emergency permissions before any write", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-old",
        overrides: { "platform.users.manage": "ALLOW", "system.admin_reset": "ALLOW" }
      })
    });
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.can).not.toHaveBeenCalled();
  });

  it("rejects assigning a cashbox from another branch before running the manage transaction", async () => {
    mocks.auditLogFindMany.mockResolvedValueOnce([
      {
        entityId: "cb-other-branch",
        branchId: "branch-other",
        after: JSON.stringify({ id: "cb-other-branch", name: "صندوق فرع آخر", branchId: "branch-other", isActive: true })
      }
    ]);
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-new",
        cashboxId: "cb-other-branch"
      })
    });
    expect(response.status).toBe(403);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects an unknown or cross-tenant cashboxId before running the manage transaction", async () => {
    mocks.auditLogFindMany.mockResolvedValueOnce([]);
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-new",
        cashboxId: "cashbox-tenant-b"
      })
    });
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("returns 503 without misleading success when persisting UserCashboxAssignment fails inside manage transaction", async () => {
    mocks.tx.auditLog.create.mockRejectedValueOnce(new Error("audit write failed"));
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-new",
        cashboxId: "cashbox-main"
      })
    });
    expect(response.status).toBe(503);
  });

  it("returns 503 and never writes outside transaction when tx.auditLog is missing", async () => {
    mocks.transaction.mockImplementationOnce(async (callback: (tx: any) => Promise<any>) => {
      const { auditLog: _omitted, ...txWithoutAudit } = mocks.tx;
      return callback(txWithoutAudit);
    });
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-new",
        cashboxId: "cashbox-main"
      })
    });
    expect(response.status).toBe(503);
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("blocks a non-admin without a session branchId from managing a user in a target branch without users.branch.assign", async () => {
    mocks.actorRole = "PHARMACIST";
    mocks.actorBranchId = undefined;
    mocks.canAssignUserToBranch.mockResolvedValueOnce(false);
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-new"
      })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_ACCESS_DENIED");
    expect(mocks.canAssignUserToBranch).toHaveBeenCalledWith(expect.objectContaining({ role: "PHARMACIST" }), "TENANT-A");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("blocks a non-admin bound to branch-old from managing a user into branch-new without target-branch permission", async () => {
    mocks.actorRole = "PHARMACIST";
    mocks.actorBranchId = "branch-old";
    mocks.canAssignUserToBranch.mockResolvedValueOnce(false);
    const response = await fetch(`${baseUrl}/api/organization/users/employee-1/manage`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "employee",
        isActive: true,
        roleIds: ["role-old"],
        branchId: "branch-new"
      })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_ACCESS_DENIED");
    expect(mocks.canAssignUserToBranch).toHaveBeenCalledWith(expect.objectContaining({ role: "PHARMACIST" }), "TENANT-A");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
