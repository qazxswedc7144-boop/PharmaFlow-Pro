import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isConnected: vi.fn(),
  branchFindMany: vi.fn(),
  branchFindFirst: vi.fn(),
  branchCreate: vi.fn(),
  branchUpdateMany: vi.fn()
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
    branch: {
      findMany: mocks.branchFindMany,
      findFirst: mocks.branchFindFirst,
      create: mocks.branchCreate,
      updateMany: mocks.branchUpdateMany
    }
  }
}));
vi.mock("../services/rbac/role.service.js", () => ({ RoleService: {} }));
vi.mock("../services/rbac/permission.service.js", () => ({ PermissionService: {} }));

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
    mocks.branchFindMany.mockResolvedValue([
      { id: "branch-a", code: "A-01", name: "فرع أ", location: null, phone: null, isActive: true }
    ]);
    mocks.branchFindFirst.mockResolvedValue({
      id: "branch-a", code: "A-01", name: "فرع أ", location: null, phone: null, isActive: true
    });
    mocks.branchCreate.mockResolvedValue({
      id: "branch-created", code: "B-01", name: "فرع ب", location: null, phone: null, isActive: true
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
      where: { tenantId: "TENANT-A" }
    }));
  });

  it("creates a branch under the authenticated tenant", async () => {
    const response = await fetch(`${baseUrl}/api/organization/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "B-01", name: "فرع ب" })
    });
    const body = await response.json() as any;
    expect(response.status).toBe(201);
    expect(mocks.branchCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ tenantId: "TENANT-A", code: "B-01", name: "فرع ب" })
    }));
    expect(body.data.id).toBe("branch-created");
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
});
