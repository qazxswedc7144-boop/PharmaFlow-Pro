import express from "express";
import bcrypt from "bcryptjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isConnected: vi.fn(),
  branchFindFirst: vi.fn(),
  userCount: vi.fn(),
  userFindUnique: vi.fn(),
  tenantUserFindUnique: vi.fn(),
  tenantUserCount: vi.fn(),
  userPermissionOverrideFindMany: vi.fn(),
  getTenantPlanLimits: vi.fn(),
  userCreate: vi.fn(),
  userFindFirst: vi.fn(),
  userDelete: vi.fn(),
  tenantUserCreate: vi.fn(),
  branchUserCreate: vi.fn(),
  branchUserDeleteMany: vi.fn(),
  transaction: vi.fn(),
  assignUserRoles: vi.fn(),
  getUserRoles: vi.fn(),
  getRoleById: vi.fn(),
  invalidateUserCache: vi.fn(),
  actorRole: "TENANT_ADMIN",
  actorBranchId: undefined as string | undefined,
  can: vi.fn(),
  canAssignUserToBranch: vi.fn(),
  auditLogFindMany: vi.fn(),
  auditLogCreate: vi.fn()
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { userId: "admin-a", role: mocks.actorRole, tenantId: "TENANT-A", ...(mocks.actorBranchId ? { branchId: mocks.actorBranchId } : {}) };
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
vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: mocks.isConnected,
    $transaction: mocks.transaction,
    user: { create: mocks.userCreate, findFirst: mocks.userFindFirst, findUnique: mocks.userFindUnique, delete: mocks.userDelete, count: mocks.userCount },
    branch: { findFirst: mocks.branchFindFirst },
    tenantUser: { create: mocks.tenantUserCreate, findUnique: mocks.tenantUserFindUnique, count: mocks.tenantUserCount },
    branchUser: { create: mocks.branchUserCreate, deleteMany: mocks.branchUserDeleteMany },
    auditLog: { findMany: mocks.auditLogFindMany, create: mocks.auditLogCreate },
    userPermissionOverride: { findMany: mocks.userPermissionOverrideFindMany }
  }
}));
vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: { getTenantPlanLimits: mocks.getTenantPlanLimits }
}));
vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: { assignUserRoles: mocks.assignUserRoles, getUserRoles: mocks.getUserRoles, getRoleById: mocks.getRoleById }
}));
vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: { invalidateUserCache: mocks.invalidateUserCache }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can, canAssignUserToBranch: mocks.canAssignUserToBranch }
}));

import organizationRouter from "../routes/organization.routes.js";

describe("Organization user branch assignment", () => {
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
    mocks.isConnected.mockReturnValue(true);
    mocks.actorRole = "TENANT_ADMIN";
    mocks.actorBranchId = undefined;
    mocks.can.mockResolvedValue(true);
    mocks.canAssignUserToBranch.mockResolvedValue(true);
    mocks.userFindUnique.mockResolvedValue({ role: "TENANT_ADMIN", isActive: true });
    mocks.tenantUserFindUnique.mockResolvedValue({ role: "TENANT_ADMIN", isActive: true });
    mocks.tenantUserCount.mockResolvedValue(1);
    mocks.userPermissionOverrideFindMany.mockResolvedValue([]);
    mocks.branchFindFirst.mockResolvedValue({ id: "branch-a-1" });
    mocks.userCount.mockResolvedValue(0);
    mocks.getTenantPlanLimits.mockResolvedValue({ allowed: true, planCode: "BASIC", maxBranches: 1, maxUsers: 3 });
    mocks.userCreate.mockResolvedValue({
      id: "db-user-uuid-1", username: "cashier_1", role: "CASHIER", isActive: true, createdAt: new Date("2026-01-01T00:00:00Z")
    });
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => callback({
      user: { create: mocks.userCreate, count: mocks.userCount },
      branch: { findFirst: mocks.branchFindFirst },
      tenantUser: { create: mocks.tenantUserCreate, findUnique: mocks.tenantUserFindUnique, count: mocks.tenantUserCount },
      branchUser: { create: mocks.branchUserCreate, deleteMany: mocks.branchUserDeleteMany },
      auditLog: { findMany: mocks.auditLogFindMany, create: mocks.auditLogCreate }
    }));
    mocks.assignUserRoles.mockResolvedValue(undefined);
    mocks.getUserRoles.mockResolvedValue([{ roleId: "cashier-role", roleName: "CASHIER" }]);
    mocks.getRoleById.mockResolvedValue({ id: "cashier-role", name: "CASHIER", isSystemRole: true, tenantId: null, permissions: ["sales.invoice.view"] });
    mocks.userFindFirst.mockResolvedValue({ id: "db-user-uuid-1" });
    mocks.branchUserDeleteMany.mockResolvedValue({ count: 1 });
    mocks.branchUserCreate.mockResolvedValue({ id: "membership-1" });
    mocks.auditLogFindMany.mockResolvedValue([]);
    mocks.auditLogCreate.mockResolvedValue({ id: "audit-1" });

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

  it("creates the user with the database-generated ID and persists tenant plus one branch membership", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "cashier_1", password: "Passw0rd!", role: "CASHIER", branchId: "branch-a-1", roleIds: ["cashier-role"] })
    });
    const body = await response.json() as any;

    expect(response.status).toBe(201);
    expect(body.data.id).toBe("db-user-uuid-1");
    expect(mocks.canAssignUserToBranch).toHaveBeenCalledWith(expect.objectContaining({ userId: "admin-a" }), "TENANT-A");
    const createArgs = mocks.userCreate.mock.calls[0][0];
    expect(createArgs.data.passwordHash).not.toBe("secure_placeholder_hash");
    expect(await bcrypt.compare("Passw0rd!", createArgs.data.passwordHash)).toBe(true);
    expect(mocks.tenantUserCreate).toHaveBeenCalledWith({
      data: { tenantId: "TENANT-A", userId: "db-user-uuid-1", role: "CASHIER", isActive: true }
    });
    expect(mocks.branchUserCreate).toHaveBeenCalledWith({
      data: { tenantId: "TENANT-A", branchId: "branch-a-1", userId: "db-user-uuid-1", isDefault: true }
    });
    expect(mocks.assignUserRoles).toHaveBeenCalledWith("TENANT-A", "db-user-uuid-1", ["cashier-role"], "branch-a-1", expect.any(Object));
  });

  it("rejects a branch that is not owned by the authenticated tenant", async () => {
    mocks.branchFindFirst.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "cashier_2", password: "Passw0rd!", role: "CASHIER", branchId: "branch-from-other-tenant" })
    });
    expect(response.status).toBe(404);
    expect(mocks.transaction).toHaveBeenCalled();
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it("requires exactly one branch when creating a tenant employee", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "cashier_3", password: "Passw0rd!", role: "CASHIER" })
    });
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("updates the employee branch only after tenant and branch ownership checks", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users/db-user-uuid-1/branch`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchId: "branch-a-1" })
    });
    expect(response.status).toBe(200);
    expect(mocks.branchUserDeleteMany).toHaveBeenCalledWith({ where: { tenantId: "TENANT-A", userId: "db-user-uuid-1" } });
    expect(mocks.branchUserCreate).toHaveBeenCalledWith({
      data: { tenantId: "TENANT-A", branchId: "branch-a-1", userId: "db-user-uuid-1", isDefault: true }
    });
    expect(mocks.assignUserRoles).toHaveBeenCalledWith("TENANT-A", "db-user-uuid-1", ["cashier-role"], "branch-a-1", expect.any(Object));
  });

  it("does not change branch membership for a user from another tenant", async () => {
    mocks.userFindFirst.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/organization/users/other-tenant-user/branch`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branchId: "branch-a-1" })
    });
    expect(response.status).toBe(404);
    expect(mocks.branchUserDeleteMany).not.toHaveBeenCalled();
  });

  it("rejects creating a cashbox for a branch not owned by the active tenant", async () => {
    mocks.branchFindFirst.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/organization/cashboxes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "صندوق فرع أجنبي", branchId: "foreign-branch" })
    });
    expect(response.status).toBe(404);
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("rejects assigning a cashbox belonging to branch-a-2 when creating a user in branch-a-1", async () => {
    mocks.auditLogFindMany.mockResolvedValueOnce([
      {
        entityId: "cashbox-branch-2",
        branchId: "branch-a-2",
        after: JSON.stringify({ id: "cashbox-branch-2", name: "صندوق الفرع الثاني", branchId: "branch-a-2", isActive: true })
      }
    ]);
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "cashier_cb_mismatch",
        password: "Passw0rd!",
        role: "CASHIER",
        branchId: "branch-a-1",
        cashboxId: "cashbox-branch-2"
      })
    });
    expect(response.status).toBe(403);
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it("returns 503 without partial success if persisting UserCashboxAssignment fails during user creation", async () => {
    mocks.auditLogCreate.mockRejectedValueOnce(new Error("audit write failed"));
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "cashier_cb_fail",
        password: "Passw0rd!",
        role: "CASHIER",
        branchId: "branch-a-1",
        cashboxId: "cashbox-main"
      })
    });
    expect(response.status).toBe(503);
  });

  it("blocks a non-admin without a session branchId from creating a user in a target branch without users.branch.assign", async () => {
    mocks.actorRole = "PHARMACIST";
    mocks.actorBranchId = undefined;
    mocks.canAssignUserToBranch.mockResolvedValueOnce(false);
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "staff_no_branch_scope",
        password: "Passw0rd!",
        role: "CASHIER",
        branchId: "branch-a-1"
      })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_ACCESS_DENIED");
    expect(mocks.canAssignUserToBranch).toHaveBeenCalledWith(expect.objectContaining({ role: "PHARMACIST" }), "TENANT-A");
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it.each(["OWNER", "TENANT_ADMIN", "ADMIN"])("allows trusted %s membership to assign across branches without destination BranchUser membership", async (role) => {
    const actual = await vi.importActual<typeof import("../services/rbac/authorization.service.js")>("../services/rbac/authorization.service.js");
    mocks.userFindUnique.mockResolvedValue({ isActive: true });
    mocks.tenantUserFindUnique.mockResolvedValue({ role, isActive: true });
    mocks.userPermissionOverrideFindMany.mockResolvedValue([]);
    const canSpy = vi.spyOn(actual.AuthorizationService, "can");

    const allowed = await actual.AuthorizationService.canAssignUserToBranch(
      { userId: "admin-a", tenantId: "TENANT-A", role: "STAFF" } as any,
      "TENANT-A"
    );

    expect(allowed).toBe(true);
    expect(canSpy).not.toHaveBeenCalled();
    expect(mocks.userPermissionOverrideFindMany).toHaveBeenCalledWith({
      where: { tenantId: "TENANT-A", userId: "admin-a", effect: "DENY" },
      include: { permission: true }
    });
    canSpy.mockRestore();
  });

  it("denies an elevated actor when an explicit tenant DENY override exists", async () => {
    const actual = await vi.importActual<typeof import("../services/rbac/authorization.service.js")>("../services/rbac/authorization.service.js");
    mocks.userFindUnique.mockResolvedValue({ role: "ADMIN", isActive: true });
    mocks.tenantUserFindUnique.mockResolvedValue({ role: "OWNER", isActive: true });
    mocks.tenantUserCount.mockResolvedValue(1);
    mocks.userPermissionOverrideFindMany.mockResolvedValue([{ effect: "DENY", permission: { key: "users.branch.assign" } }]);
    const allowed = await actual.AuthorizationService.canAssignUserToBranch(
      { userId: "admin-a", tenantId: "TENANT-A" } as any, "TENANT-A"
    );
    expect(allowed).toBe(false);
    expect(mocks.userPermissionOverrideFindMany).toHaveBeenCalledWith({
      where: { tenantId: "TENANT-A", userId: "admin-a", effect: "DENY" },
      include: { permission: true }
    });
  });

  it("evaluates a non-elevated actor's assignment permission at tenant scope", async () => {
    const actual = await vi.importActual<typeof import("../services/rbac/authorization.service.js")>("../services/rbac/authorization.service.js");
    mocks.userFindUnique.mockResolvedValue({ role: "ADMIN", isActive: true });
    mocks.tenantUserFindUnique.mockResolvedValue({ role: "STAFF", isActive: true });
    mocks.tenantUserCount.mockResolvedValue(1);
    const canSpy = vi.spyOn(actual.AuthorizationService, "can").mockResolvedValue(true);
    const allowed = await actual.AuthorizationService.canAssignUserToBranch(
      { userId: "admin-a", tenantId: "TENANT-A", role: "STAFF" } as any, "TENANT-A"
    );
    expect(allowed).toBe(true);
    expect(canSpy).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "admin-a" }), "users.branch.assign",
      { tenantId: "TENANT-A", branchId: null }
    );
    canSpy.mockRestore();
  });

  it("blocks a non-admin bound to branch-a-1 from creating a user in branch-a-2 without target-branch permission", async () => {
    mocks.actorRole = "PHARMACIST";
    mocks.actorBranchId = "branch-a-1";
    mocks.canAssignUserToBranch.mockResolvedValueOnce(false);
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "staff_cross_branch",
        password: "Passw0rd!",
        role: "CASHIER",
        branchId: "branch-a-2"
      })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_ACCESS_DENIED");
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });
});
