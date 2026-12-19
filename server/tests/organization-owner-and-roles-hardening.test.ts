import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actorRole: "TENANT_ADMIN", actorId: "actor-1", membershipRole: "CASHIER",
  targetPermissions: ["sales.invoice.view"] as string[], actorPermissions: ["sales.invoice.view"] as string[],
  currentRoleIds: ["role-old"] as string[], activeOwnerCount: 1, activeElevatedCount: 1, commits: 0
}));
const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), can: vi.fn(), getUserRoles: vi.fn(), getUserPermissionOverrides: vi.fn(),
  getRoleById: vi.fn(), assignUserRoles: vi.fn(), invalidateUserCache: vi.fn(),
  getTenantPermissions: vi.fn(), audit: vi.fn()
}));
const { GrantCeilingError } = vi.hoisted(() => {
  class GrantCeilingError extends Error {
    readonly statusCode: number;
    readonly code: string;
    readonly missingPermissions?: string[];
    constructor(statusCode: number, code: string, message: string, missingPermissions?: string[]) {
      super(message);
      this.name = "GrantCeilingError";
      this.statusCode = statusCode;
      this.code = code;
      this.missingPermissions = missingPermissions;
    }
  }
  return { GrantCeilingError };
});
vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { userId: state.actorId, username: "actor", role: state.actorRole, tenantId: "tenant-1", branchId: "branch-1" }; next();
  }
}));
vi.mock("../middleware/tenant.middleware.js", () => ({ tenantContextMiddleware: (req: any, _res: any, next: () => void) => { req.tenantId = "tenant-1"; next(); } }));
vi.mock("../middleware/permission.middleware.js", () => ({ requirePermission: () => (_req: any, _res: any, next: () => void) => next() }));
vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: () => true,
    user: {
      findFirst: vi.fn(async ({ where }: any) => ({ id: where.id, username: "employee", _count: { tenantUsers: 1 },
        tenantUsers: [{ role: state.membershipRole, isActive: true }], branchUsers: [{ branchId: "branch-1", isDefault: true }] })),
      updateMany: vi.fn(async () => ({ count: 1 }))
    },
    branch: { findFirst: vi.fn(async ({ where }: any) => ({ id: where.id })) },
    tenantUser: {}, branchUser: {}, userPermissionOverride: {},
    $transaction: (callback: (tx: any) => Promise<any>, options?: any) => mocks.transaction(callback, options),
    auditLog: { findMany: vi.fn(async () => []), create: vi.fn(async () => ({ id: "audit-1" })) }
  }
}));
vi.mock("../services/rbac/permission.service.js", () => ({
  PermissionService: { getTenantPermissions: mocks.getTenantPermissions, invalidateUserCache: mocks.invalidateUserCache, invalidateTenantCache: vi.fn() }
}));
vi.mock("../services/rbac/role.service.js", () => ({
  RoleService: { getUserRoles: mocks.getUserRoles, getUserPermissionOverrides: mocks.getUserPermissionOverrides,
    getRoleById: mocks.getRoleById, assignUserRoles: mocks.assignUserRoles }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can,
    getUserEffectivePermissions: async (_tenantId: string, _userId: string, _role: any, _branchId: any, options: any) => new Set(options.tx.data.targetPermissions) }
}));
vi.mock("../services/rbac/grant-ceiling.service.js", () => ({
  GrantCeilingError,
  GrantCeilingService: {
    assertActorCanManageTarget: async (actor: any, targetId: string, targetRole: string) => {
      if (actor.userId === targetId) throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "Self targeting is forbidden.");
      if (targetRole === "OWNER" && !["OWNER", "PLATFORM_OWNER"].includes(String(actor.role).toUpperCase())) {
        throw new GrantCeilingError(403, "ROLE_HIERARCHY_FORBIDDEN", "Cannot manage OWNER.");
      }
    },
    assertNoPrivilegeGainAboveActor: async (_actor: any, _targetId: string, _tenantId: string, before: Set<string>, after: Set<string>) => {
      const gained = [...after].filter((permission) => !before.has(permission));
      const missing = gained.filter((permission) => !state.actorPermissions.includes(permission));
      if (missing.length) throw new GrantCeilingError(403, "GRANT_CEILING_EXCEEDED", "Grant ceiling exceeded.", missing);
    }
  }
}));
vi.mock("../services/rbac/rbac-audit.helper.js", () => ({ recordRbacAuditLog: mocks.audit }));
vi.mock("../modules/saas/saas.service.js", () => ({ SaasService: { getTenantPlanLimits: vi.fn() } }));
import organizationRouter from "../routes/organization.routes.js";

describe("organization OWNER and grant-ceiling hardening", () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  const roleCatalog: Record<string, any> = {
    "role-old": { id: "role-old", name: "CASHIER", isSystemRole: true, tenantId: null, permissions: ["sales.invoice.view"] },
    "role-cashier": { id: "role-cashier", name: "CASHIER", isSystemRole: true, tenantId: null, permissions: ["sales.invoice.view"] },
    "role-admin": { id: "role-admin", name: "ADMIN", isSystemRole: true, tenantId: null, permissions: ["sales.invoice.view", "sales.invoice.delete"] },
    "role-owner": { id: "role-owner", name: "OWNER", isSystemRole: true, tenantId: null, permissions: ["sales.invoice.view"] }
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    state.actorRole = "TENANT_ADMIN"; state.actorId = "actor-1"; state.membershipRole = "CASHIER";
    state.targetPermissions = ["sales.invoice.view"]; state.actorPermissions = ["sales.invoice.view"];
    state.currentRoleIds = ["role-old"]; state.activeOwnerCount = 1; state.activeElevatedCount = 1; state.commits = 0;
    mocks.can.mockResolvedValue(true);
    mocks.getTenantPermissions.mockReturnValue([{ key: "sales.invoice.view" }, { key: "sales.invoice.delete" }]);
    mocks.getUserRoles.mockImplementation(async () => state.currentRoleIds.map((roleId) => ({
      roleId, roleName: roleCatalog[roleId]?.name || "CASHIER", branchId: "branch-1"
    })));
    mocks.getUserPermissionOverrides.mockResolvedValue([]);
    mocks.getRoleById.mockImplementation(async (roleId: string) => roleCatalog[roleId] || null);
    mocks.assignUserRoles.mockImplementation(async (_tenantId: string, _userId: string, roleIds: string[], _branchId: string, tx: any) => {
      const selected = roleIds.map((roleId) => roleCatalog[roleId]).filter(Boolean);
      const systemRole = selected.find((role) => role.isSystemRole);
      if (systemRole) tx.data.membershipRole = systemRole.name;
      tx.data.targetPermissions = [...new Set(selected.flatMap((role) => role.permissions || []))];
    });
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => {
      const data = { membershipRole: state.membershipRole, targetPermissions: [...state.targetPermissions], isActive: true };
      const tx = {
        data,
        user: { findFirst: async ({ where }: any) => ({ id: where.id, username: "employee", _count: { tenantUsers: 1 } }),
          updateMany: async () => ({ count: 1 }) },
        tenantUser: {
          findFirst: async () => ({ role: data.membershipRole, isActive: data.isActive }),
          count: async ({ where }: any) => where.role === "OWNER" ? state.activeOwnerCount : state.activeElevatedCount,
          updateMany: async ({ data: update }: any) => { if (typeof update.isActive === "boolean") data.isActive = update.isActive; return { count: 1 }; }
        },
        branch: { findFirst: async ({ where }: any) => ({ id: where.id }) },
        branchUser: { findFirst: async () => ({ branchId: "branch-1" }), deleteMany: async () => ({ count: 1 }), create: async () => ({}) },
        permission: { upsert: async () => ({ id: "permission-view" }) },
        userPermissionOverride: { deleteMany: async () => ({ count: 0 }), create: async () => ({}) },
        auditLog: { create: async () => ({ id: "audit-tx" }) }
      };
      const result = await callback(tx);
      state.membershipRole = data.membershipRole; state.targetPermissions = data.targetPermissions; state.commits += 1;
      return result;
    });
    const app = express(); app.use(express.json()); app.use("/api/organization", organizationRouter);
    server = app.listen(0); await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server!.address(); if (!address || typeof address === "string") throw new Error("Test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}/api/organization`;
  });
  afterEach(async () => { if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve())); server = undefined; });
  async function call(method: string, path: string, body?: any) {
    return fetch(baseUrl + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  it("rejects self-targeting in POST /users/:id/roles", async () => {
    state.actorId = "employee-1";
    const response = await call("POST", "/users/employee-1/roles", { roleIds: ["role-admin"], branchId: "branch-1" });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("SELF_ESCALATION_FORBIDDEN"); expect(state.commits).toBe(0);
  });
  it("rolls back an unauthorized permission grant in POST /users/:id/roles", async () => {
    const response = await call("POST", "/users/employee-1/roles", { roleIds: ["role-admin"], branchId: "branch-1" });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("GRANT_CEILING_EXCEEDED");
    expect(body.missingPermissions).toEqual(["sales.invoice.delete"]); expect(state.targetPermissions).toEqual(["sales.invoice.view"]); expect(state.commits).toBe(0);
  });
  it("rolls back an unauthorized permission grant in PUT /users/:id/manage", async () => {
    const response = await call("PUT", "/users/employee-1/manage", { username: "employee", isActive: true, roleIds: ["role-admin"], branchId: "branch-1" });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("GRANT_CEILING_EXCEEDED");
    expect(body.missingPermissions).toEqual(["sales.invoice.delete"]); expect(state.targetPermissions).toEqual(["sales.invoice.view"]); expect(state.commits).toBe(0);
  });
  it.each(["TENANT_ADMIN", "ADMIN"])("blocks %s from modifying an OWNER profile", async (actorRole) => {
    state.actorRole = actorRole; state.membershipRole = "OWNER";
    const response = await call("PUT", "/users/employee-1/profile", { username: "owner-renamed" });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("ROLE_HIERARCHY_FORBIDDEN"); expect(state.commits).toBe(0);
  });
  it.each(["TENANT_ADMIN", "ADMIN"])("blocks %s from deactivating an OWNER", async (actorRole) => {
    state.actorRole = actorRole; state.membershipRole = "OWNER";
    const response = await call("POST", "/users/employee-1/deactivate", {});
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("ROLE_HIERARCHY_FORBIDDEN"); expect(state.commits).toBe(0);
  });
  it.each(["TENANT_ADMIN", "ADMIN"])("blocks %s from changing OWNER status", async (actorRole) => {
    state.actorRole = actorRole; state.membershipRole = "OWNER";
    const response = await call("PUT", "/users/employee-1/status", { isActive: false });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("ROLE_HIERARCHY_FORBIDDEN"); expect(state.commits).toBe(0);
  });
  it.each(["TENANT_ADMIN", "ADMIN"])("blocks %s from downgrading OWNER through roles endpoint", async (actorRole) => {
    state.actorRole = actorRole; state.membershipRole = "OWNER";
    const response = await call("POST", "/users/employee-1/roles", { roleIds: ["role-cashier"], branchId: "branch-1" });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("ROLE_HIERARCHY_FORBIDDEN"); expect(state.commits).toBe(0);
  });
  it.each(["TENANT_ADMIN", "ADMIN"])("blocks %s from changing OWNER branch", async (actorRole) => {
    state.actorRole = actorRole; state.membershipRole = "OWNER";
    const response = await call("PUT", "/users/employee-1/branch", { branchId: "branch-2" });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("ROLE_HIERARCHY_FORBIDDEN"); expect(state.commits).toBe(0);
  });
  it.each(["TENANT_ADMIN", "ADMIN"])("blocks %s from managing OWNER via unified endpoint", async (actorRole) => {
    state.actorRole = actorRole; state.membershipRole = "OWNER";
    const response = await call("PUT", "/users/employee-1/manage", { username: "employee", isActive: true, roleIds: ["role-owner"], branchId: "branch-1" });
    const body = await response.json(); expect(response.status).toBe(403); expect(body.code).toBe("ROLE_HIERARCHY_FORBIDDEN"); expect(state.commits).toBe(0);
  });
  it("protects the last active OWNER from deactivation inside the transaction", async () => {
    state.actorRole = "OWNER"; state.membershipRole = "OWNER";
    const response = await call("PUT", "/users/employee-1/status", { isActive: false });
    const body = await response.json(); expect(response.status).toBe(409); expect(body.code).toBe("LAST_ACTIVE_OWNER_PROTECTED"); expect(state.commits).toBe(0);
  });
  it("protects the last active OWNER from role downgrade inside the transaction", async () => {
    state.actorRole = "OWNER"; state.membershipRole = "OWNER";
    const response = await call("POST", "/users/employee-1/roles", { roleIds: ["role-cashier"], branchId: "branch-1" });
    const body = await response.json(); expect(response.status).toBe(409); expect(body.code).toBe("LAST_ACTIVE_OWNER_PROTECTED"); expect(state.commits).toBe(0);
  });
});
