import express from "express";
import bcrypt from "bcryptjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actor: {
    userId: "admin-1",
    username: "main_admin",
    role: "TENANT_ADMIN",
    tenantId: "TENANT-1",
    branchId: "branch-1"
  },
  auditLogs: [] as any[],
  userRolesCount: 0,
  activeAdminsCount: 1,
  transactionOptions: [] as any[],
  transactionTail: Promise.resolve() as Promise<void>,
  membershipActive: new Map<string, boolean>([["admin-1", true], ["admin-2", true], ["user-sales", true]]),
  targetMembershipRole: "TENANT_ADMIN",
  targetMembershipActive: true,
  targetPasswordHash: "",
  branchesInDb: [
    { id: "branch-1", tenantId: "TENANT-1", name: "الفرع الرئيسي", isActive: true },
    { id: "branch-2", tenantId: "TENANT-1", name: "فرع الزبيري", isActive: true },
    { id: "branch-foreign", tenantId: "TENANT-2", name: "فرع مؤسسة أخرى", isActive: true }
  ],
  userAllowedBranches: new Map<string, string[]>([
    ["user-sales", ["branch-1"]],
    ["admin-1", ["branch-1", "branch-2"]]
  ]),
  userEffectivePerms: new Map<string, Set<string>>([
    ["admin-1", new Set([
      "users.view", "users.create", "users.update", "users.delete",
      "users.branch.assign", "users.roles.manage", "users.permissions.override",
      "settings.audit.view", "sales.invoice.view", "sales.invoice.create", "sales.invoice.delete", "sales.pos.access"
    ])],
    ["user-sales", new Set(["sales.invoice.view"])]
  ]),
  roles: [
    {
      id: "sys-role-cashier",
      tenantId: null,
      name: "CASHIER",
      isSystemRole: true,
      permissions: ["sales.invoice.view", "sales.invoice.create", "sales.pos.access"]
    },
    {
      id: "custom-role-1",
      tenantId: "TENANT-1",
      name: "SALES_VIEWER",
      isSystemRole: false,
      permissions: ["sales.invoice.view"]
    },
    {
      id: "custom-role-2",
      tenantId: "TENANT-1",
      name: "SALES_CREATOR",
      isSystemRole: false,
      permissions: ["sales.invoice.view", "sales.invoice.create"]
    }
  ]
}));

const mocks = vi.hoisted(() => ({
  userUpdate: vi.fn(),
  refreshTokenUpdateMany: vi.fn(),
  sessionDeleteMany: vi.fn(),
  branchUserDeleteMany: vi.fn(),
  branchUserCreate: vi.fn(),
  overrideDeleteMany: vi.fn(),
  tenantUserUpdateMany: vi.fn(),
  invalidateUserCache: vi.fn(),
  invalidateTenantCache: vi.fn(),
  updateRole: vi.fn()
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { ...state.actor };
    next();
  }
}));

vi.mock("../middleware/tenant.middleware.js", () => ({
  tenantContextMiddleware: (req: any, _res: any, next: () => void) => {
    req.tenantId = state.actor.tenantId;
    next();
  }
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: () => true,
    $transaction: async (cb: (tx: any) => Promise<any>, options?: any) => {
      state.transactionOptions.push(options);
      const previous = state.transactionTail;
      let release!: () => void;
      state.transactionTail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await cb({
      $queryRawUnsafe: async () => [],
      branchUser: {
        deleteMany: mocks.branchUserDeleteMany,
        create: mocks.branchUserCreate
      },
      branch: {
        findMany: async ({ where }: any) => {
          const ids = where?.id?.in || [];
          return state.branchesInDb.filter((b) => ids.includes(b.id) && b.tenantId === where.tenantId);
        },
        findFirst: async ({ where }: any) =>
          state.branchesInDb.find((b) => b.id === where.id && b.tenantId === where.tenantId && b.isActive) || null
      },
      user: {
        findFirst: async ({ where }: any) => {
          if (where?.id === "foreign-user") return null;
          return {
            id: where?.id || "user-sales",
            username: where?.id === "admin-1" ? "main_admin" : "sales_user",
            passwordHash: state.targetPasswordHash,
            _count: { tenantUsers: 1 },
            tenantUsers: [{ role: state.targetMembershipRole, isActive: state.targetMembershipActive }],
            branchUsers: [{ branchId: "branch-1", isDefault: true }]
          };
        },
        findUnique: async ({ where }: any) => ({
          id: where?.id,
          role: where?.id === state.actor.userId ? state.actor.role : state.targetMembershipRole,
          isActive: state.membershipActive.get(where?.id) ?? true
        }),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: mocks.userUpdate
      },
      tenantUser: {
        findFirst: async ({ where }: any) => ({
          role: state.targetMembershipRole,
          isActive: state.membershipActive.get(where?.userId) ?? state.targetMembershipActive
        }),
        findUnique: async ({ where }: any) => ({
          role: state.targetMembershipRole,
          isActive: state.membershipActive.get(where?.tenantId_userId?.userId) ?? state.targetMembershipActive
        }),
        findMany: async () => [],
        count: async () => state.activeAdminsCount,
        updateMany: mocks.tenantUserUpdateMany
      },
      customRole: {
        delete: vi.fn(async () => ({ id: "custom-role-1" }))
      },
      userPermissionOverride: {
        findMany: async () => [],
        deleteMany: mocks.overrideDeleteMany
      },
      refreshToken: { updateMany: mocks.refreshTokenUpdateMany },
      session: { deleteMany: mocks.sessionDeleteMany },
      auditLog: { create: async ({ data }: any) => { state.auditLogs.push(data); return data; } }
        });
      } finally {
        release();
      }
    },
    user: {
      findFirst: async ({ where }: any) => {
        if (where?.id === "foreign-user") return null;
        return {
          id: where?.id || "user-sales",
          username: where?.id === "admin-1" ? "main_admin" : "sales_user",
          passwordHash: state.targetPasswordHash,
          _count: { tenantUsers: 1 },
          tenantUsers: [{ role: state.targetMembershipRole, isActive: state.targetMembershipActive }],
          branchUsers: [{ branchId: "branch-1", isDefault: true }]
        };
      },
      update: mocks.userUpdate
    },
    branch: {
      findMany: async ({ where }: any) => {
        const ids = where?.id?.in || [];
        return state.branchesInDb.filter((b) => ids.includes(b.id) && b.tenantId === where.tenantId);
      },
      findFirst: async ({ where }: any) =>
        state.branchesInDb.find((b) => b.id === where.id && b.tenantId === where.tenantId) || null
    },
    tenantUser: {
      findFirst: async () => ({
        role: state.targetMembershipRole,
        isActive: state.targetMembershipActive
      }),
      count: async () => state.activeAdminsCount,
      updateMany: mocks.tenantUserUpdateMany
    },
    branchUser: {},
    userRole: {
      count: async () => state.userRolesCount
    },
    userPermissionOverride: {
      deleteMany: mocks.overrideDeleteMany
    },
    refreshToken: {
      updateMany: mocks.refreshTokenUpdateMany
    },
    session: {
      deleteMany: mocks.sessionDeleteMany
    },
    auditLog: {
      create: async ({ data }: any) => {
        state.auditLogs.push({ id: `audit-${state.auditLogs.length + 1}`, timestamp: new Date().toISOString(), ...data });
        return data;
      },
      findMany: async ({ where }: any) =>
        state.auditLogs
          .filter((entry) => entry.tenantId === where.tenantId)
          .map((entry) => ({ ...entry, user: { username: "main_admin" } }))
    }
  }
}));

vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: {
    can: async (user: any, permission: string, scope?: { tenantId?: string; branchId?: string | null }) => {
      if (scope?.branchId) {
        const allowedBranches = state.userAllowedBranches.get(user.userId) || [];
        if (!allowedBranches.includes(scope.branchId)) return false;
      }
      const perms = state.userEffectivePerms.get(user.userId);
      return Boolean(perms && perms.has(permission));
    },
    getUserEffectivePermissions: async (_tenantId: string, userId: string) =>
      state.userEffectivePerms.get(userId) || new Set<string>(),
    resolveDefaultBranchId: async () => "branch-1"
  }
}));

vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: {
    getRoles: async () => state.roles,
    getRoleById: async (id: string) => state.roles.find((r) => r.id === id) || null,
    updateRole: async (tenantId: string, roleId: string, data: any) => {
      mocks.updateRole(tenantId, roleId, data);
      const target = state.roles.find((r) => r.id === roleId);
      if (target && data.permissions) target.permissions = [...data.permissions];
      return target;
    },
    getUserRoles: async () => [],
    getUserPermissionOverrides: async () => [],
    assignUserRoles: async () => undefined,
    setUserPermissionOverride: async () => undefined,
    removeUserPermissionOverride: async () => undefined,
    deleteRole: async (_tenantId: string, roleId: string) => {
      if (state.userRolesCount > 0) {
        throw new Error("ROLE_IN_USE: لا يمكن حذف دور مرتبط بمستخدمين حاليين.");
      }
      return Boolean(state.roles.find((r) => r.id === roleId));
    }
  }
}));

vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: {
    getTenantPermissions: () => [
      { key: "sales.invoice.view", module: "sales", action: "view", description: "عرض فواتير المبيعات" },
      { key: "sales.invoice.create", module: "sales", action: "create", description: "إنشاء فاتورة مبيعات" },
      { key: "sales.invoice.update", module: "sales", action: "edit", description: "تعديل فاتورة مبيعات" },
      { key: "sales.invoice.delete", module: "sales", action: "delete", description: "حذف فاتورة مبيعات" },
      { key: "sales.pos.access", module: "sales", action: "view", description: "نقطة البيع" },
      { key: "users.view", module: "users", action: "view", description: "عرض المستخدمين" }
    ],
    getSystemRolePermissions: (name: string) =>
      name === "CASHIER" ? ["sales.invoice.view", "sales.invoice.create", "sales.pos.access"] : [],
    invalidateUserCache: mocks.invalidateUserCache,
    invalidateTenantCache: mocks.invalidateTenantCache
  }
}));

import organizationRouter from "../routes/organization.routes.js";
import rbacRouter from "../routes/rbac.routes.js";
import { requirePermission, requireBodyBranchPermission } from "../middleware/permission.middleware.js";

function startServer() {
  const app = express();
  app.use(express.json());
  app.use("/api/organization", organizationRouter);
  app.use("/api/rbac", rbacRouter);

  // Representative protected API endpoints for sales & branch scope verification
  app.get("/api/test/sales", (req: any, _res, next) => { req.user = { ...state.actor }; next(); }, requirePermission("sales.invoice.view"), (_req, res) => {
    res.json({ success: true, items: [] });
  });
  app.post("/api/test/sales", (req: any, _res, next) => { req.user = { ...state.actor }; next(); }, requireBodyBranchPermission("sales.invoice.create"), (_req, res) => {
    res.status(201).json({ success: true });
  });
  app.delete("/api/test/sales/:id", (req: any, _res, next) => { req.user = { ...state.actor }; next(); }, requirePermission("sales.invoice.delete"), (_req, res) => {
    res.json({ success: true });
  });

  return app.listen(0);
}

describe("Users, Roles, Matrix, Branch Scope, Security & Audit Upgrade (11 Scenarios)", () => {
  let server: ReturnType<typeof startServer>;
  let baseUrl = "";

  beforeEach(async () => {
    state.actor = {
      userId: "admin-1",
      username: "main_admin",
      role: "TENANT_ADMIN",
      tenantId: "TENANT-1",
      branchId: "branch-1"
    };
    state.auditLogs = [];
    state.transactionOptions = [];
    state.transactionTail = Promise.resolve();
    state.membershipActive = new Map([["admin-1", true], ["admin-2", true], ["user-sales", true]]);
    state.userRolesCount = 0;
    state.activeAdminsCount = 1;
    state.targetMembershipRole = "TENANT_ADMIN";
    state.targetMembershipActive = true;
    state.targetPasswordHash = await bcrypt.hash("oldPass123", 10);
    state.userEffectivePerms.set("user-sales", new Set(["sales.invoice.view"]));
    state.userAllowedBranches.set("user-sales", ["branch-1"]);
    vi.clearAllMocks();
    mocks.tenantUserUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (data?.isActive === false) {
        state.membershipActive.set(where.userId, false);
        if (state.activeAdminsCount > 0) state.activeAdminsCount -= 1;
      }
      return { count: 1 };
    });
    server = startServer();
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("Scenario 1 & 2: resets password with bcrypt hash, revokes sessions, and writes AuditLog", async () => {
    // This fixture is an ordinary employee; elevated target resets have dedicated negative tests.
    state.targetMembershipRole = "CASHIER";
    const res = await fetch(`${baseUrl}/api/organization/users/user-sales/password`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newPassword: "NewSecurePassword!1" })
    });
    expect(res.status).toBe(200);
    expect(mocks.userUpdate).toHaveBeenCalledTimes(1);
    const savedHash = mocks.userUpdate.mock.calls[0][0].data.passwordHash;
    expect(savedHash).not.toBe("NewSecurePassword!1");
    expect(await bcrypt.compare("NewSecurePassword!1", savedHash)).toBe(true);
    expect(mocks.refreshTokenUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.sessionDeleteMany).toHaveBeenCalledTimes(1);
    expect(state.auditLogs.some((l) => l.entity === "User" && l.entityId === "user-sales")).toBe(true);
  });

  it("Scenario 3, 4, 5 & 6: enforces granular sales permissions (view only -> create without delete) and audits 403 denials", async () => {
    // Switch to sales user with view-only permission
    state.actor = {
      userId: "user-sales",
      username: "sales_user",
      role: "CASHIER",
      tenantId: "TENANT-1",
      branchId: "branch-1"
    };

    const viewRes = await fetch(`${baseUrl}/api/test/sales`);
    expect(viewRes.status).toBe(200);

    const createBlocked = await fetch(`${baseUrl}/api/test/sales`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branchId: "branch-1" })
    });
    expect(createBlocked.status).toBe(403);

    const deleteBlocked = await fetch(`${baseUrl}/api/test/sales/inv-1`, { method: "DELETE" });
    expect(deleteBlocked.status).toBe(403);
    expect(state.auditLogs.some((l) => l.entity === "AccessDenied" && l.entityId === "sales.invoice.delete")).toBe(true);

    // Grant create without delete
    state.userEffectivePerms.set("user-sales", new Set(["sales.invoice.view", "sales.invoice.create"]));
    const createAllowed = await fetch(`${baseUrl}/api/test/sales`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branchId: "branch-1" })
    });
    expect(createAllowed.status).toBe(201);

    const stillDeleteBlocked = await fetch(`${baseUrl}/api/test/sales/inv-1`, { method: "DELETE" });
    expect(stillDeleteBlocked.status).toBe(403);
  });

  it("Scenario 7 & 8: assigns exactly one tenant-owned branch and rejects legacy multi-branch assignment", async () => {
    const legacyRes = await fetch(`${baseUrl}/api/organization/users/user-sales/branches`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branchIds: ["branch-1", "branch-2"], defaultBranchId: "branch-1" })
    });
    expect(legacyRes.status).toBe(404);

    const multiManageRes = await fetch(`${baseUrl}/api/organization/users/user-sales/manage`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "sales_user", isActive: true, roleIds: ["sys-role-cashier"], branchId: "branch-1",
        branchIds: ["branch-1", "branch-2"]
      })
    });
    expect(multiManageRes.status).toBe(400);

    const assignRes = await fetch(`${baseUrl}/api/organization/users/user-sales/branch`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branchId: "branch-2" })
    });
    expect(assignRes.status).toBe(200);
    expect(mocks.branchUserCreate).toHaveBeenCalledTimes(1);
    expect(mocks.branchUserCreate.mock.calls[0][0].data.branchId).toBe("branch-2");

    const foreignBranchRes = await fetch(`${baseUrl}/api/organization/users/user-sales/branch`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branchId: "branch-foreign" })
    });
    expect(foreignBranchRes.status).toBe(404);

    state.actor = { userId: "user-sales", username: "sales_user", role: "CASHIER", tenantId: "TENANT-1", branchId: "branch-1" };
    state.userEffectivePerms.set("user-sales", new Set(["sales.invoice.create"]));
    state.userAllowedBranches.set("user-sales", ["branch-1"]);
    const crossBranchRes = await fetch(`${baseUrl}/api/test/sales`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branchId: "branch-2" })
    });
    expect(crossBranchRes.status).toBe(403);
  });

  it("Scenario 9: protects the last active TENANT_ADMIN from deactivation while allowing normal user deactivation", async () => {
    state.activeAdminsCount = 1;
    state.targetMembershipRole = "TENANT_ADMIN";
    const blockedRes = await fetch(`${baseUrl}/api/organization/users/admin-1/deactivate`, { method: "POST" });
    expect(blockedRes.status).toBe(409);
    const blockedBody = await blockedRes.json();
    expect(blockedBody.error).toBe("LAST_ACTIVE_ADMIN_PROTECTED");
    expect(state.transactionOptions.some((options: any) => options?.isolationLevel === "Serializable")).toBe(true);

    // Normal cashier deactivation succeeds
    state.targetMembershipRole = "CASHIER";
    const okRes = await fetch(`${baseUrl}/api/organization/users/user-sales/deactivate`, { method: "POST" });
    expect(okRes.status).toBe(200);
  });

  it("Scenario 9b: refuses to demote the last active tenant administrator", async () => {
    state.targetMembershipRole = "TENANT_ADMIN";
    state.activeAdminsCount = 1;
    const response = await fetch(`${baseUrl}/api/organization/users/admin-2/manage`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "sales_user", isActive: true, roleIds: ["sys-role-cashier"], branchId: "branch-1" })
    });
    const responseBody = await response.json();
    expect(response.status, JSON.stringify(responseBody)).toBe(409);
    expect(responseBody.error).toBe("LAST_ACTIVE_ADMIN_PROTECTED");
    expect(state.transactionOptions.some((options: any) => options?.isolationLevel === "Serializable")).toBe(true);
  });

  it("Scenario 9d: legacy status endpoint also protects the last active administrator atomically", async () => {
    state.targetMembershipRole = "TENANT_ADMIN";
    state.activeAdminsCount = 1;
    const response = await fetch(`${baseUrl}/api/organization/users/admin-1/status`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ isActive: false })
    });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("LAST_ACTIVE_ADMIN_PROTECTED");
    expect(state.transactionOptions.some((options: any) => options?.isolationLevel === "Serializable")).toBe(true);
  });

  it("Scenario 9e: legacy role assignment cannot demote the last active administrator", async () => {
    state.targetMembershipRole = "TENANT_ADMIN";
    state.activeAdminsCount = 1;
    const response = await fetch(`${baseUrl}/api/organization/users/admin-2/roles`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roleIds: ["sys-role-cashier"], branchId: "branch-1" })
    });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("LAST_ACTIVE_ADMIN_PROTECTED");
  });

  it("Scenario 9c: serializes concurrent admin deactivations so the last administrator remains active", async () => {
    state.targetMembershipRole = "TENANT_ADMIN";
    state.activeAdminsCount = 2;
    const results = await Promise.all([
      fetch(`${baseUrl}/api/organization/users/admin-1/deactivate`, { method: "POST" }),
      fetch(`${baseUrl}/api/organization/users/admin-2/deactivate`, { method: "POST" })
    ]);
    const statuses = results.map(response => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(state.activeAdminsCount).toBe(1);
    expect(state.transactionOptions.filter((options: any) => options?.isolationLevel === "Serializable")).toHaveLength(2);
  });

  it("Scenario 10: supports role compare, copy-from, restore-defaults, prevents self-escalation and in-use role deletion", async () => {
    // Compare two roles
    const cmpRes = await fetch(`${baseUrl}/api/rbac/roles/compare?roleA=custom-role-1&roleB=custom-role-2`);
    expect(cmpRes.status).toBe(200);
    const cmpBody = await cmpRes.json();
    expect(cmpBody.data.inBoth.map((p: any) => p.key)).toEqual(["sales.invoice.view"]);
    expect(cmpBody.data.onlyInB.map((p: any) => p.key)).toEqual(["sales.invoice.create"]);

    // Copy permissions from CASHIER into custom-role-1
    const copyRes = await fetch(`${baseUrl}/api/rbac/roles/custom-role-1/copy-from`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRoleId: "sys-role-cashier" })
    });
    expect(copyRes.status).toBe(200);
    expect(mocks.updateRole).toHaveBeenCalled();

    // Restore role defaults
    const restoreRoleRes = await fetch(`${baseUrl}/api/rbac/roles/custom-role-1/restore-defaults`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ templateRoleName: "CASHIER" })
    });
    expect(restoreRoleRes.status).toBe(200);

    // Restore user defaults (clears overrides)
    state.targetMembershipRole = "CASHIER";
    const restoreUserRes = await fetch(`${baseUrl}/api/rbac/users/user-sales/restore-defaults`, { method: "POST" });
    expect(restoreUserRes.status).toBe(200);
    expect(mocks.overrideDeleteMany).toHaveBeenCalledTimes(1);

    // Self-escalation blocked
    const selfEscRes = await fetch(`${baseUrl}/api/rbac/users/admin-1/overrides`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permissionKey: "sales.invoice.delete", effect: "ALLOW" })
    });
    expect(selfEscRes.status).toBe(403);

    // Deleting an in-use role is blocked
    state.userRolesCount = 2;
    const delInUseRes = await fetch(`${baseUrl}/api/rbac/roles/custom-role-1`, { method: "DELETE" });
    expect(delInUseRes.status).toBe(400);
  });

  it("Scenario 11: admin retains full access and can read immutable audit logs (no DELETE/PUT route)", async () => {
    // The password-reset target is a regular employee, not a TENANT_ADMIN.
    state.targetMembershipRole = "CASHIER";
    const res = await fetch(`${baseUrl}/api/organization/users/user-sales/password`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newPassword: "AdminChecked123" })
    });
    expect(res.status).toBe(200);

    const logsRes = await fetch(`${baseUrl}/api/organization/audit-logs`);
    expect(logsRes.status).toBe(200);
    const logsBody = await logsRes.json();
    expect(logsBody.data.length).toBeGreaterThan(0);

    const deleteLogsRes = await fetch(`${baseUrl}/api/organization/audit-logs`, { method: "DELETE" });
    expect(deleteLogsRes.status).toBe(404);
  });
});
