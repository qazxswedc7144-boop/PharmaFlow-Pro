import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isConnected: vi.fn(),
  branchFindMany: vi.fn(),
  branchFindFirst: vi.fn(),
  branchCreate: vi.fn(),
  branchUpdateMany: vi.fn(),
  branchCount: vi.fn(),
  userCount: vi.fn(),
  userCreate: vi.fn(),
  tenantUserCreate: vi.fn(),
  branchUserCreate: vi.fn(),
  transaction: vi.fn(),
  getTenantPlanLimits: vi.fn(),
  canAssignUserToBranch: vi.fn()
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
vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: mocks.isConnected,
    $transaction: mocks.transaction,
    branch: {
      findMany: mocks.branchFindMany,
      findFirst: mocks.branchFindFirst,
      create: mocks.branchCreate,
      updateMany: mocks.branchUpdateMany,
      count: mocks.branchCount
    },
    user: { count: mocks.userCount, create: mocks.userCreate },
    tenantUser: { create: mocks.tenantUserCreate },
    branchUser: { create: mocks.branchUserCreate }
  }
}));
vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: { getTenantPlanLimits: mocks.getTenantPlanLimits }
}));
vi.mock("bcryptjs", () => ({ default: { hash: vi.fn().mockResolvedValue("hashed-password") } }));
vi.mock("../services/rbac/role.service.js", () => ({ RoleService: {} }));
vi.mock("../services/rbac/permission.service.js", () => ({ PermissionService: { invalidateUserCache: vi.fn() } }));
vi.mock("../services/rbac/authorization.service.js", () => ({ AuthorizationService: { canAssignUserToBranch: mocks.canAssignUserToBranch } }));


import organizationRouter from "../routes/organization.routes.js";

describe("Tenant branch management API", () => {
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
    mocks.getTenantPlanLimits.mockResolvedValue({ allowed: true, planCode: "BUSINESS", maxBranches: 5, maxUsers: 15 });
    mocks.canAssignUserToBranch.mockResolvedValue(true);
    mocks.branchCount.mockResolvedValue(1);
    mocks.userCount.mockResolvedValue(1);
    mocks.userCreate.mockResolvedValue({ id: "user-created", username: "staff", role: "CASHIER", createdAt: new Date() });
    mocks.tenantUserCreate.mockResolvedValue({});
    mocks.branchUserCreate.mockResolvedValue({});
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => callback({
      branch: { count: mocks.branchCount, create: mocks.branchCreate, findFirst: mocks.branchFindFirst },
      user: { count: mocks.userCount, create: mocks.userCreate },
      tenantUser: { create: mocks.tenantUserCreate },
      branchUser: { create: mocks.branchUserCreate }
    }));
    mocks.branchFindMany.mockResolvedValue([
      { id: "branch-a", tenantId: "TENANT-A", code: "A-01", name: "فرع أ", location: null, phone: null, isActive: true }
    ]);
    mocks.branchFindFirst.mockResolvedValue({
      id: "branch-a", tenantId: "TENANT-A", code: "A-01", name: "فرع أ", location: null, phone: null, isActive: true
    });
    mocks.branchCreate.mockResolvedValue({
      id: "branch-created", tenantId: "TENANT-A", code: "B-01", name: "فرع ب", location: null, phone: null, isActive: true
    });
    mocks.branchUpdateMany.mockResolvedValue({ count: 1 });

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

  it("lists only the authenticated tenant's branches", async () => {
    const response = await fetch(`${baseUrl}/api/organization/branches`);
    expect(response.status).toBe(200);
    expect(mocks.branchFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: "TENANT-A" },
      select: expect.objectContaining({ tenantId: true })
    }));
    const body = await response.json() as any;
    expect(body.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: "branch-a", tenantId: "TENANT-A" })]));
  });

  it("creates a branch under the authenticated tenant", async () => {
    const response = await fetch(`${baseUrl}/api/organization/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "B-01", name: "فرع ب", tenantId: "TENANT-ATTACKER", organizationId: "TENANT-ATTACKER" })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(201);
    expect(mocks.branchCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ tenantId: "TENANT-A", code: "B-01", name: "فرع ب" })
    }));
    expect(body.data).toMatchObject({ id: "branch-created", tenantId: "TENANT-A" });
    mocks.branchFindMany.mockResolvedValueOnce([body.data]);
    const listed = await fetch(`${baseUrl}/api/organization/branches`);
    const listedBody = await listed.json() as any;
    expect(listedBody.data).toEqual([expect.objectContaining({ id: "branch-created", tenantId: "TENANT-A" })]);
  });

  it("rejects branch creation when the tenant has reached the canonical plan limit", async () => {
    mocks.getTenantPlanLimits.mockResolvedValueOnce({ allowed: true, planCode: "BASIC", maxBranches: 1, maxUsers: 3 });
    mocks.branchCount.mockResolvedValueOnce(1);
    const response = await fetch(`${baseUrl}/api/organization/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "B-02", name: "فرع إضافي" })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(403);
    expect(body.error).toContain("الحد الأقصى للفروع");
    expect(mocks.branchCreate).not.toHaveBeenCalled();
  });

  it("validates a newly assigned employee branch against the trusted tenant and active status", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "new-employee", password: "valid-password", role: "CASHIER", branchId: "branch-a" })
    });
    expect(response.status).toBe(201);
    expect(mocks.branchFindFirst).toHaveBeenCalledWith({
      where: { id: "branch-a", tenantId: "TENANT-A", isActive: true },
      select: { id: true }
    });
    expect(mocks.branchUserCreate).toHaveBeenCalledWith({
      data: { tenantId: "TENANT-A", branchId: "branch-a", userId: "user-created", isDefault: true }
    });
  });

  it("rejects user creation when the tenant has reached the canonical plan limit", async () => {
    mocks.getTenantPlanLimits.mockResolvedValueOnce({ allowed: true, planCode: "TRIAL", maxBranches: 1, maxUsers: 1 });
    mocks.userCount.mockResolvedValueOnce(1);
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "second-user", password: "valid-password", branchId: "branch-a" })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(403);
    expect(body.error).toContain("الحد الأقصى للمستخدمين");
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it("rejects invalid branch create payloads", async () => {
    const response = await fetch(`${baseUrl}/api/organization/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "", name: "" })
    });
    expect(response.status).toBe(400);
    expect(mocks.branchCreate).not.toHaveBeenCalled();
  });

  it("updates a branch with tenant-scoped where conditions", async () => {
    const response = await fetch(`${baseUrl}/api/organization/branches/branch-a`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "فرع أ المحدّث" })
    });
    expect(response.status).toBe(200);
    expect(mocks.branchUpdateMany).toHaveBeenCalledWith({
      where: { id: "branch-a", tenantId: "TENANT-A" },
      data: { name: "فرع أ المحدّث" }
    });
  });

  it("does not update a branch outside the authenticated tenant", async () => {
    mocks.branchUpdateMany.mockResolvedValueOnce({ count: 0 });
    const response = await fetch(`${baseUrl}/api/organization/branches/foreign-branch`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "should not be written" })
    });
    expect(response.status).toBe(404);
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it("returns 409 with clear Arabic message when branch code is duplicated (P2002)", async () => {
    mocks.branchCreate.mockRejectedValueOnce({ code: "P2002", meta: { target: ["tenantId", "code"] } });
    const response = await fetch(`${baseUrl}/api/organization/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "A-01", name: "فرع مكرر" })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(409);
    expect(body.error).toBe("رمز الفرع مستخدم بالفعل، يرجى اختيار رمز آخر.");
  });

  it("returns 409 with clear Arabic message when username is duplicated (P2002)", async () => {
    mocks.userCreate.mockRejectedValueOnce({ code: "P2002", meta: { target: ["username"] } });
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "existing_user", password: "valid-password", branchId: "branch-a" })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(409);
    expect(body.error).toBe("اسم المستخدم مستخدم بالفعل، يرجى اختيار اسم آخر.");
  });
});
