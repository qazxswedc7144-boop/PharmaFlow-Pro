import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actorId: "platform-owner-a",
  actorRole: "PLATFORM_OWNER",
  ownerActive: true,
  actorExists: true,
  tx: null as any
}));
const tx = {
  user: {
    findUnique: vi.fn(async ({ where }: any) => where.id === state.actorId && state.actorExists
      ? { role: state.actorRole, isActive: state.ownerActive } : null),
    count: vi.fn(async () => 0),
    create: vi.fn(async ({ data }: any) => ({
      id: "created-user", username: data.username, role: data.role,
      createdAt: new Date("2026-12-10T00:00:00.000Z")
    }))
  },
  tenantSubscription: { findFirst: vi.fn(async () => null) },
  branch: {
    count: vi.fn(async () => 0),
    findFirst: vi.fn(async ({ where }: any) =>
      where.tenantId === "TENANT-A" && where.id === "branch-a" && where.isActive ? { id: "branch-a" } : null
    ),
    create: vi.fn(async ({ data }: any) => ({ id: "created-branch", ...data }))
  },
  tenantUser: { create: vi.fn(async () => ({})) },
  branchUser: { create: vi.fn(async () => ({})) }
};
state.tx = tx;

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { userId: state.actorId, username: "actor", role: state.actorRole, tenantId: "TENANT-A", branchId: "branch-a" };
    next();
  }
}));
vi.mock("../middleware/tenant.middleware.js", () => ({
  tenantContextMiddleware: (req: any, _res: any, next: () => void) => { req.tenantId = "TENANT-A"; next(); }
}));
vi.mock("../middleware/permission.middleware.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: () => void) => next()
}));
vi.mock("../database/prisma.js", () => ({
  prisma: { isConnected: () => true, $transaction: (callback: (client: any) => Promise<any>) => callback(state.tx) }
}));
vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: {
    isPlatformOwner: async (userId: string, client: any) => {
      const actor = await client.user.findUnique({ where: { id: userId }, select: { role: true, isActive: true } });
      return actor?.role === "PLATFORM_OWNER" && actor.isActive === true;
    },
    getTenantPlanLimits: async (_tenantId: string, client: any) => {
      await client.tenantSubscription.findFirst({ where: { tenantId: "TENANT-A", isActive: true } });
      return { allowed: false, planCode: null, maxBranches: 0, maxUsers: 0, reason: "NO_ACTIVE_SUBSCRIPTION" };
    }
  }
}));
vi.mock("../services/rbac/role.service.js", () => ({ RoleService: { getRoleById: vi.fn(), assignUserRoles: vi.fn() } }));
vi.mock("../services/rbac/permission.service.js", () => ({ PermissionService: { invalidateUserCache: vi.fn() } }));
vi.mock("../services/rbac/authorization.service.js", () => ({ AuthorizationService: { can: vi.fn(async () => true) } }));

import organizationRouter from "../routes/organization.routes.js";

describe("PLATFORM_OWNER subscription-limit exemption", () => {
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
    state.actorId = "platform-owner-a";
    state.actorRole = "PLATFORM_OWNER";
    state.ownerActive = true;
    state.actorExists = true;
    state.tx = tx;
    tx.branch.findFirst.mockImplementation(async ({ where }: any) =>
      where.tenantId === "TENANT-A" && where.id === "branch-a" && where.isActive ? { id: "branch-a" } : null
    );
    tx.user.create.mockImplementation(async ({ data }: any) => ({
      id: "created-user", username: data.username, role: data.role,
      createdAt: new Date("2026-12-10T00:00:00.000Z")
    }));
    server = appListen();
    await new Promise<void>(resolve => server!.once("listening", resolve));
    const address = server!.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server = undefined;
    }
  });

  it.each(["TENANT_ADMIN", "CASHIER"])("creates %s for a verified platform owner without an active subscription", async role => {
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: `employee-${role}`, password: "valid-password", role, branchId: "branch-a" })
    });
    expect(response.status).toBe(201);
    expect(tx.user.findUnique).toHaveBeenCalledWith({
      where: { id: "platform-owner-a" }, select: { role: true, isActive: true }
    });
    expect(tx.tenantSubscription.findFirst).not.toHaveBeenCalled();
    expect(tx.user.create).toHaveBeenCalled();
    expect(tx.tenantUser.create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: "TENANT-A", role }) });
  });

  it.each([
    ["inactive platform owner", "PLATFORM_OWNER", false],
    ["ordinary tenant administrator", "TENANT_ADMIN", true]
  ])("retains subscription rejection for %s", async (_label, role, active) => {
    state.actorRole = role;
    state.ownerActive = active;
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "blocked", password: "valid-password", role: "CASHIER", branchId: "branch-a" })
    });
    expect(response.status).toBe(403);
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(tx.tenantSubscription.findFirst).toHaveBeenCalled();
  });

  it("does not exempt a token claiming PLATFORM_OWNER when no matching database user exists", async () => {
    state.actorRole = "PLATFORM_OWNER";
    state.actorExists = false;
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "unverified", password: "valid-password", role: "CASHIER", branchId: "branch-a" })
    });
    expect(response.status).toBe(403);
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(tx.tenantSubscription.findFirst).toHaveBeenCalled();
  });

  it("never allows a tenant employee to be assigned the PLATFORM_OWNER role", async () => {
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "platform-role", password: "valid-password", role: "PLATFORM_OWNER", branchId: "branch-a" })
    });
    expect(response.status).toBe(400);
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(tx.tenantSubscription.findFirst).not.toHaveBeenCalled();
  });

  it("rejects a branch owned by another tenant even when the payload supplies that tenantId", async () => {
    tx.branch.findFirst.mockResolvedValueOnce(null);
    const response = await fetch(`${baseUrl}/api/organization/users`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "TENANT-B", username: "cross-tenant", password: "valid-password", role: "CASHIER", branchId: "branch-b" })
    });
    expect(response.status).toBe(404);
    expect(tx.branch.findFirst).toHaveBeenCalledWith({
      where: { id: "branch-b", tenantId: "TENANT-A", isActive: true }, select: { id: true }
    });
    expect(tx.user.create).not.toHaveBeenCalled();
  });

  it("allows a verified platform owner to create a branch without a subscription", async () => {
    const response = await fetch(`${baseUrl}/api/organization/branches`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "BR-02", name: "فرع جديد" })
    });
    expect(response.status).toBe(201);
    expect(tx.tenantSubscription.findFirst).not.toHaveBeenCalled();
    expect(tx.branch.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: "TENANT-A", code: "BR-02", name: "فرع جديد", isActive: true }),
      select: { id: true, code: true, name: true, location: true, phone: true, isActive: true }
    });
  });
});
