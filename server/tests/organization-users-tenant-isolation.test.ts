import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockUserRecord {
  id: string;
  username: string;
  role: string;
  tenantRole: string;
  isActive: boolean;
  lastLoginAt: Date;
  createdAt: Date;
  tenantIds: string[];
}

const mocks = vi.hoisted(() => ({
  activeTenantId: "TENANT-A" as string | undefined,
  isConnected: vi.fn(),
  userFindMany: vi.fn(),
  userFindFirst: vi.fn(),
  userUpdateMany: vi.fn(),
  tenantUserUpdateMany: vi.fn(),
  tenantUserFindFirst: vi.fn(),
  tenantUserCount: vi.fn(),
  userUpdate: vi.fn(),
  getUserRoles: vi.fn(),
  getUserPermissionOverrides: vi.fn(),
  invalidateUserCache: vi.fn(),
  auditLogFindMany: vi.fn(),
  auditLogCreate: vi.fn(),
  authorizationCan: vi.fn(),
  authorizationCanAssign: vi.fn(),
  authorizationGetEffective: vi.fn()
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = {
      userId: "admin-tenant-a",
      username: "admin_a",
      role: "TENANT_ADMIN",
      tenantId: mocks.activeTenantId
    };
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

vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: mocks.isConnected,
    $transaction: async (callback: (tx: any) => Promise<any>) => callback({
      tenantUser: {
        findFirst: mocks.tenantUserFindFirst,
        count: mocks.tenantUserCount,
        updateMany: mocks.tenantUserUpdateMany
      },
      auditLog: { create: mocks.auditLogCreate }
    }),
    user: {
      findMany: mocks.userFindMany,
      findFirst: mocks.userFindFirst,
      updateMany: mocks.userUpdateMany,
      update: mocks.userUpdate
    },
    tenantUser: { updateMany: mocks.tenantUserUpdateMany },
    auditLog: { findMany: mocks.auditLogFindMany, create: mocks.auditLogCreate }
  }
}));

vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: {
    getUserRoles: mocks.getUserRoles,
    getUserPermissionOverrides: mocks.getUserPermissionOverrides
  }
}));

vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: {
    invalidateUserCache: mocks.invalidateUserCache
  }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: {
    can: mocks.authorizationCan,
    canAssignUserToBranch: mocks.authorizationCanAssign,
    getUserEffectivePermissions: mocks.authorizationGetEffective
  }
}));

import organizationRouter from "../routes/organization.routes.js";

function matchesTenantUsersFilter(user: MockUserRecord, where: any): boolean {
  if (!where) return true;
  if (where.id !== undefined && user.id !== where.id) return false;
  if (where.tenantUsers) {
    const someTenantId = where.tenantUsers.some?.tenantId;
    if (someTenantId !== undefined && !user.tenantIds.includes(someTenantId)) {
      return false;
    }
    const everyTenantId = where.tenantUsers.every?.tenantId;
    if (everyTenantId !== undefined && !user.tenantIds.every((t) => t === everyTenantId)) {
      return false;
    }
  }
  return true;
}

describe("Organization user routes tenant isolation", () => {
  let server: ReturnType<typeof appListen> | undefined;
  let baseUrl = "";
  let usersStore: MockUserRecord[] = [];

  function appListen() {
    const app = express();
    app.use(express.json());
    app.use("/api/organization", organizationRouter);
    return app.listen(0);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.activeTenantId = "TENANT-A";
    mocks.isConnected.mockReturnValue(true);
    mocks.authorizationCan.mockResolvedValue(true);
    mocks.authorizationCanAssign.mockResolvedValue(true);
    mocks.authorizationGetEffective.mockResolvedValue(new Set());

    const now = new Date("2026-01-15T10:00:00.000Z");
    usersStore = [
      {
        id: "user-a-1",
        username: "admin_a",
        role: "TENANT_ADMIN",
        tenantRole: "TENANT_ADMIN",
        isActive: true,
        lastLoginAt: now,
        createdAt: now,
        tenantIds: ["TENANT-A"]
      },
      {
        id: "user-a-2",
        username: "cashier_a",
        role: "CASHIER",
        tenantRole: "CASHIER",
        isActive: true,
        lastLoginAt: now,
        createdAt: now,
        tenantIds: ["TENANT-A"]
      },
      {
        id: "user-b-1",
        username: "admin_b",
        role: "TENANT_ADMIN",
        tenantRole: "TENANT_ADMIN",
        isActive: true,
        lastLoginAt: now,
        createdAt: now,
        tenantIds: ["TENANT-B"]
      },
      {
        id: "user-shared-ab",
        username: "shared_consultant",
        role: "GLOBAL_STAFF",
        tenantRole: "AUDITOR",
        isActive: true,
        lastLoginAt: now,
        createdAt: now,
        tenantIds: ["TENANT-A", "TENANT-B"]
      }
    ];

    mocks.userFindMany.mockImplementation(async (args?: any) => {
      return usersStore
        .filter((u) => matchesTenantUsersFilter(u, args?.where))
        .map((u) => {
          const { tenantIds: _tenantIds, tenantRole: _tenantRole, ...publicFields } = u;
          return { ...publicFields, tenantUsers: [{ isActive: true, role: u.tenantRole }] };
        });
    });

    mocks.userFindFirst.mockImplementation(async ({ where }: any) => {
      const user = usersStore.find((candidate) => candidate.id === where.id && candidate.tenantIds.includes(where.tenantUsers.some.tenantId));
      return user ? { id: user.id, username: user.username, _count: { tenantUsers: user.tenantIds.length } } : null;
    });
    mocks.userUpdateMany.mockImplementation(async (args?: any) => {
      let count = 0;
      for (const user of usersStore) {
        if (matchesTenantUsersFilter(user, args?.where)) {
          if (typeof args?.data?.username === "string") user.username = args.data.username;
          if (typeof args?.data?.isActive === "boolean") user.isActive = args.data.isActive;
          count += 1;
        }
      }
      return { count };
    });

    mocks.tenantUserFindFirst.mockImplementation(async ({ where }: any) => {
      const user = usersStore.find((candidate) => candidate.id === where.userId && candidate.tenantIds.includes(where.tenantId));
      return user ? { role: user.tenantRole, isActive: user.isActive } : null;
    });
    mocks.tenantUserCount.mockImplementation(async ({ where }: any) =>
      usersStore.filter((user) => user.tenantIds.includes(where.tenantId) && user.isActive && user.tenantRole === "TENANT_ADMIN").length
    );
    mocks.tenantUserUpdateMany.mockImplementation(async ({ where }: any) => ({
      count: usersStore.some((user) => user.id === where.userId && user.tenantIds.includes(where.tenantId)) ? 1 : 0
    }));
    mocks.getUserRoles.mockResolvedValue([{ roleId: "role-1", roleName: "CASHIER" }]);
    mocks.getUserPermissionOverrides.mockResolvedValue([]);
    mocks.auditLogFindMany.mockResolvedValue([]);
    mocks.auditLogCreate.mockResolvedValue({ id: "audit-1" });

    server = appListen();
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server!.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not bind to a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => (error ? reject(error) : resolve()));
      });
      server = undefined;
    }
  });

  describe("tenant-safe profile and deactivation", () => {
    it("updates a single-tenant username through the active tenant scope", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/profile`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "cashier-renamed" })
      });
      expect(response.status).toBe(200);
      expect((await response.json()).data.username).toBe("cashier-renamed");
      expect(mocks.userUpdateMany).toHaveBeenCalledWith({
        where: { id: "user-a-2", tenantUsers: { some: { tenantId: "TENANT-A" } } },
        data: { username: "cashier-renamed" }
      });
    });

    it("refuses to rename a global account shared with another tenant", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-shared-ab/profile`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "shared-renamed" })
      });
      expect(response.status).toBe(409);
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
    });

    it("reactivates only the membership in the current tenant and never changes the global User", async () => {
      usersStore.find(user => user.id === "user-a-2")!.isActive = false;
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: true })
      });
      expect(response.status).toBe(200);
      expect(mocks.tenantUserUpdateMany).toHaveBeenCalledWith({
        where: { userId: "user-a-2", tenantId: "TENANT-A" }, data: { isActive: true }
      });
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
      expect(mocks.auditLogCreate).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          tenantId: "TENANT-A", entity: "TenantUser", entityId: "user-a-2",
          before: JSON.stringify({ isActive: false }),
          after: JSON.stringify({ isActive: true, action: "REACTIVATE" })
        })
      }));
    });

    it("requires users.update to reactivate a tenant membership", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: true })
      });
      expect(response.status).toBe(200);
      expect(mocks.authorizationCan).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "admin-tenant-a" }),
        "users.update",
        { tenantId: "TENANT-A", branchId: null }
      );
      expect(mocks.tenantUserUpdateMany).toHaveBeenCalledWith({
        where: { userId: "user-a-2", tenantId: "TENANT-A" }, data: { isActive: true }
      });
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
    });

    it("requires users.delete to deactivate through the status route", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: false })
      });
      expect(response.status).toBe(200);
      expect(mocks.authorizationCan).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "admin-tenant-a" }),
        "users.delete",
        { tenantId: "TENANT-A", branchId: null }
      );
    });

    it("denies reactivation when users.update is missing", async () => {
      mocks.authorizationCan.mockResolvedValueOnce(false);
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: true })
      });
      expect(response.status).toBe(403);
      expect(mocks.tenantUserUpdateMany).not.toHaveBeenCalled();
    });

    it("denies status-based deactivation when users.delete is missing", async () => {
      mocks.authorizationCan.mockResolvedValueOnce(false);
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: false })
      });
      expect(response.status).toBe(403);
      expect(mocks.tenantUserUpdateMany).not.toHaveBeenCalled();
    });

    it("rejects reactivation for a membership outside the active tenant", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-b-1/status`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: true })
      });
      expect(response.status).toBe(404);
      expect(mocks.tenantUserUpdateMany).not.toHaveBeenCalled();
    });

    it("rejects self-reactivation before touching membership state", async () => {
      usersStore[0]!.id = "admin-tenant-a";
      const response = await fetch(`${baseUrl}/api/organization/users/admin-tenant-a/status`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: true })
      });
      expect(response.status).toBe(403);
      expect(mocks.tenantUserUpdateMany).not.toHaveBeenCalled();
    });

    it("deactivates only the membership in the current tenant", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/deactivate`, { method: "POST" });
      expect(response.status).toBe(200);
      expect(mocks.tenantUserUpdateMany).toHaveBeenCalledWith({
        where: { userId: "user-a-2", tenantId: "TENANT-A" }, data: { isActive: false }
      });
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
    });
  });

  describe("GET /api/organization/users", () => {
    it("returns only users belonging to the authenticated tenant", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users`);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(mocks.userFindMany).toHaveBeenCalledWith({
        where: {
          tenantUsers: {
            some: { tenantId: "TENANT-A" }
          }
        },
        select: {
          tenantUsers: { where: { tenantId: "TENANT-A" }, select: { isActive: true, role: true } },
          id: true,
          username: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          branchUsers: {
            where: { tenantId: "TENANT-A" },
            select: {
              branchId: true,
              isDefault: true,
              branch: { select: { name: true } }
            }
          }
        }
      });

      const returnedIds = body.data.map((u: any) => u.id);
      expect(returnedIds).toContain("user-a-1");
      expect(returnedIds).toContain("user-a-2");
      expect(returnedIds).not.toContain("user-b-1");
      expect(body.data[0].assignedRoles).toEqual(["CASHIER"]);
      expect(body.data[0].overridesCount).toBe(0);
      expect(body.data.find((user: any) => user.id === "user-shared-ab").role).toBe("AUDITOR");
      expect(body.data.find((user: any) => user.id === "user-shared-ab").accountIsActive).toBe(true);
    });

    it("returns an empty array when the tenant has no users instead of mock users", async () => {
      mocks.activeTenantId = "TENANT-EMPTY";

      const response = await fetch(`${baseUrl}/api/organization/users`);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ success: true, data: [] });
      expect(mocks.userFindMany).toHaveBeenCalledWith({
        where: {
          tenantUsers: {
            some: { tenantId: "TENANT-EMPTY" }
          }
        },
        select: {
          tenantUsers: { where: { tenantId: "TENANT-EMPTY" }, select: { isActive: true, role: true } },
          id: true,
          username: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          branchUsers: {
            where: { tenantId: "TENANT-EMPTY" },
            select: {
              branchId: true,
              isDefault: true,
              branch: { select: { name: true } }
            }
          }
        }
      });
      expect(mocks.getUserRoles).not.toHaveBeenCalled();
      expect(mocks.getUserPermissionOverrides).not.toHaveBeenCalled();
    });

    it("fails closed with 503 and returns no mock users when database is disconnected", async () => {
      mocks.isConnected.mockReturnValue(false);

      const response = await fetch(`${baseUrl}/api/organization/users`);
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.success).toBe(false);
      expect(body.data).toBeUndefined();
      expect(mocks.userFindMany).not.toHaveBeenCalled();
    });

    it("fails closed with 503 and returns no mock users when database query fails", async () => {
      mocks.userFindMany.mockRejectedValueOnce(new Error("connection terminated unexpectedly"));

      const response = await fetch(`${baseUrl}/api/organization/users`);
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.success).toBe(false);
      expect(body.data).toBeUndefined();
      expect(mocks.getUserRoles).not.toHaveBeenCalled();
      expect(mocks.getUserPermissionOverrides).not.toHaveBeenCalled();
    });

    it("fails closed with 403 when tenant context is missing", async () => {
      mocks.activeTenantId = undefined;

      const response = await fetch(`${baseUrl}/api/organization/users`);
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.success).toBe(false);
      expect(mocks.userFindMany).not.toHaveBeenCalled();
    });
  });

  describe("PUT /api/organization/users/:id/status", () => {
    it("updates status and invalidates cache for a user in the same tenant", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: false })
      });
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({
        success: true,
        message: "تم تعطيل عضوية المستخدم في المؤسسة",
        data: { id: "user-a-2", isActive: false }
      });
      expect(mocks.userUpdate).not.toHaveBeenCalled();
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
      expect(mocks.tenantUserUpdateMany).toHaveBeenCalledWith({ where: { userId: "user-a-2", tenantId: "TENANT-A" }, data: { isActive: false } });
      expect(usersStore.find((u) => u.id === "user-a-2")?.isActive).toBe(true);
      expect(mocks.invalidateUserCache).toHaveBeenCalledWith("TENANT-A", "user-a-2");
    });

    it("rejects updating a user from another tenant without mutating or revealing existence", async () => {
      const crossTenantResponse = await fetch(`${baseUrl}/api/organization/users/user-b-1/status`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: false })
      });
      const crossTenantBody = await crossTenantResponse.json();

      const missingUserResponse = await fetch(`${baseUrl}/api/organization/users/nonexistent-id/status`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: false })
      });
      const missingUserBody = await missingUserResponse.json();

      expect(crossTenantResponse.status).toBe(404);
      expect(crossTenantBody).toEqual(missingUserBody);
      expect(crossTenantBody.success).toBe(false);
      expect(usersStore.find((u) => u.id === "user-b-1")?.isActive).toBe(true);
      expect(mocks.invalidateUserCache).not.toHaveBeenCalled();
    });

    it("updates a multi-tenant user's selected membership without changing the global account", async () => {
      const response = await fetch(`${baseUrl}/api/organization/users/user-shared-ab/status`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ isActive: false })
      });
      expect(response.status).toBe(200);
      expect(usersStore.find((u) => u.id === "user-shared-ab")?.isActive).toBe(true);
      expect(mocks.tenantUserUpdateMany).toHaveBeenCalledWith({ where: { userId: "user-shared-ab", tenantId: "TENANT-A" }, data: { isActive: false } });
    });

    it("fails closed with 503 when database is disconnected", async () => {
      mocks.isConnected.mockReturnValue(false);

      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: false })
      });
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.success).toBe(false);
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
      expect(usersStore.find((u) => u.id === "user-a-2")?.isActive).toBe(true);
      expect(mocks.invalidateUserCache).not.toHaveBeenCalled();
    });

    it("fails closed with 403 when tenant context is missing", async () => {
      mocks.activeTenantId = undefined;

      const response = await fetch(`${baseUrl}/api/organization/users/user-a-2/status`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isActive: false })
      });
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.success).toBe(false);
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
      expect(mocks.invalidateUserCache).not.toHaveBeenCalled();
    });
  });

  describe("cashboxes and assignments Fail-Closed 503", () => {
    it("returns 503 on GET /api/organization/cashboxes when auditLog.findMany rejects instead of falling back to cashbox-main", async () => {
      mocks.auditLogFindMany.mockRejectedValueOnce(new Error("audit table unavailable"));
      const response = await fetch(`${baseUrl}/api/organization/cashboxes`);
      const body = await response.json() as any;
      expect(response.status).toBe(503);
      expect(body.success).toBe(false);
      expect(body.data).toBeUndefined();
    });

    it("returns 503 on GET /api/organization/cashboxes when audit payload JSON is malformed", async () => {
      mocks.auditLogFindMany.mockResolvedValueOnce([
        { entityId: "cb-corrupt", after: "{bad-json", branchId: "branch-a" }
      ]);
      const response = await fetch(`${baseUrl}/api/organization/cashboxes`);
      expect(response.status).toBe(503);
    });

    it("returns 503 on GET /api/organization/users when loading UserCashboxAssignment fails", async () => {
      mocks.auditLogFindMany.mockRejectedValueOnce(new Error("DB connection reset"));
      const response = await fetch(`${baseUrl}/api/organization/users`);
      expect(response.status).toBe(503);
    });
  });
});
