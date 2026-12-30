import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actorRole: "TENANT_ADMIN", actorId: "actor-1", membershipRole: "CASHIER", dbRole: "USER", auditFail: false,
  targetPermissions: ["sales.invoice.view"] as string[], baseTargetPermissions: ["sales.invoice.view"] as string[],
  actorPermissions: ["sales.invoice.view"] as string[], currentRoleIds: ["role-old"] as string[], activeOwnerCount: 1, activeElevatedCount: 1,
  overrides: [] as Array<{ permissionKey: string; effect: string }>, auditLogs: [] as any[], commits: 0
}));
const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), can: vi.fn(), canAssignUserToBranch: vi.fn(), getUserRoles: vi.fn(), getUserPermissionOverrides: vi.fn(),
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
  AuthorizationService: { can: mocks.can, canAssignUserToBranch: mocks.canAssignUserToBranch,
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
    isOwnerSelfOperationalPermissionAllowed: (key: string) => ["sales.invoice.view", "sales.invoice.create", "sales.invoice.update"].includes(key),
    assertActorCanManageSelfOperationalPermissions: async (_actor: any, _tenantId: string, keys: string[], tx: any, allowRecoveryKeys = false) => {
      const user = await tx.user.findUnique({ where: { id: state.actorId } });
      const membership = await tx.tenantUser.findUnique({ where: { tenantId_userId: { tenantId: "tenant-1", userId: state.actorId } } });
      if (!user?.isActive || !membership?.isActive ||
        (String(user.role).toUpperCase() !== "PLATFORM_OWNER" && String(membership.role).toUpperCase() !== "OWNER")) {
        throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "Only active OWNER/PLATFORM_OWNER.");
      }
      const allowed = new Set(["sales.invoice.view", "sales.invoice.create", "sales.invoice.update"]);
      if (allowRecoveryKeys) { allowed.add("users.permissions.override"); allowed.add("users.roles.manage"); }
      const invalid = keys.filter((key) => !allowed.has(key) || key === "*" || key.startsWith("platform."));
      if (invalid.length) throw new GrantCeilingError(403, "SELF_PERMISSION_KEY_FORBIDDEN", "Self key is restricted.", invalid);
      await tx.$queryRawUnsafe("SELECT tenant lock");
    },
    assertLastActiveOwnerRecoveryPermissions: async (_tenantId: string, _targetId: string, after: Set<string>) => {
      if (state.membershipRole === "OWNER" && state.activeOwnerCount <= 1 &&
        (!after.has("users.permissions.override") || !after.has("users.roles.manage"))) {
        throw new GrantCeilingError(409, "LAST_ACTIVE_OWNER_PROTECTED", "Last owner recovery permissions protected.");
      }
    },
    assertNoPrivilegeGainAboveActor: async (_actor: any, _targetId: string, _tenantId: string, before: Set<string>, after: Set<string>) => {
      const gained = [...after].filter((permission) => !before.has(permission));
      const missing = gained.filter((permission) => !state.actorPermissions.includes(permission));
      if (missing.length) throw new GrantCeilingError(403, "GRANT_CEILING_EXCEEDED", "Grant ceiling exceeded.", missing);
    }
  }
}));
vi.mock("../services/rbac/rbac-audit.helper.js", () => ({
  recordRbacAuditLog: async (input: any, tx?: any) => { if (tx) await tx.auditLog.create({ data: input }); else mocks.audit(input); }
}));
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
    state.actorRole = "TENANT_ADMIN"; state.actorId = "actor-1"; state.membershipRole = "CASHIER"; state.dbRole = "USER"; state.auditFail = false;
    state.targetPermissions = ["sales.invoice.view"]; state.baseTargetPermissions = ["sales.invoice.view"]; state.actorPermissions = ["sales.invoice.view"];
    state.currentRoleIds = ["role-old"]; state.activeOwnerCount = 1; state.activeElevatedCount = 1; state.commits = 0; state.overrides = []; state.auditLogs = [];
    mocks.can.mockResolvedValue(true);
    mocks.canAssignUserToBranch.mockResolvedValue(true);
    mocks.getTenantPermissions.mockReturnValue([
      { key: "sales.invoice.view" }, { key: "sales.invoice.create" }, { key: "sales.invoice.delete" },
      { key: "accounting.periods.manage" }, { key: "users.permissions.override" }, { key: "users.roles.manage" }
    ]);
    mocks.getUserRoles.mockImplementation(async () => state.currentRoleIds.map((roleId) => ({
      roleId, roleName: roleCatalog[roleId]?.name || "CASHIER", branchId: "branch-1"
    })));
    mocks.getUserPermissionOverrides.mockImplementation(async (_tenantId: string, userId: string, tx?: any) =>
      (tx?.data.overrides || state.overrides).map((item: any) => ({ ...item }))
    );
    mocks.audit.mockImplementation(async (input: any, tx?: any) => {
      if (tx) await tx.auditLog.create({ data: input });
    });
    mocks.getRoleById.mockImplementation(async (roleId: string) => roleCatalog[roleId] || null);
    mocks.assignUserRoles.mockImplementation(async (_tenantId: string, _userId: string, roleIds: string[], _branchId: string, tx: any) => {
      const selected = roleIds.map((roleId) => roleCatalog[roleId]).filter(Boolean);
      const systemRole = selected.find((role) => role.isSystemRole);
      if (systemRole) tx.data.membershipRole = systemRole.name;
      tx.data.targetPermissions = [...new Set(selected.flatMap((role) => role.permissions || []))];
    });
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>, options?: any) => {
      const data = { membershipRole: state.membershipRole, targetPermissions: [...state.targetPermissions], isActive: true,
        overrides: state.overrides.map((item: any) => ({ ...item })), auditLogs: [...state.auditLogs] };
      const tx = {
        data, $queryRawUnsafe: async () => [],
        user: {
          findFirst: async ({ where }: any) => ({ id: where.id, username: "employee", _count: { tenantUsers: 1 } }),
          findUnique: async ({ where }: any) => ({ id: where.id, role: state.dbRole, isActive: true }),
          updateMany: async () => ({ count: 1 })
        },
        tenantUser: {
          findFirst: async () => ({ role: data.membershipRole, isActive: data.isActive }),
          findUnique: async () => ({ role: data.membershipRole, isActive: data.isActive }),
          findMany: async () => Array.from({ length: state.activeOwnerCount }, (_, index) => ({ userId: index === 0 ? state.actorId : `owner-${index + 1}` })),
          count: async ({ where }: any) => where.role === "OWNER" ? state.activeOwnerCount : state.activeElevatedCount,
          updateMany: async ({ data: update }: any) => { if (typeof update.isActive === "boolean") data.isActive = update.isActive; return { count: 1 }; }
        },
        branch: { findFirst: async ({ where }: any) => ({ id: where.id }) },
        branchUser: { findFirst: async () => ({ branchId: "branch-1" }), deleteMany: async () => ({ count: 1 }), create: async () => ({}) },
        permission: { upsert: async ({ where }: any) => ({ id: where.key, key: where.key }) },
        userPermissionOverride: {
          deleteMany: async () => { data.targetPermissions = [...state.baseTargetPermissions]; data.overrides = []; return { count: 0 }; },
          create: async ({ data: entry }: any) => {
            if (entry.effect === "ALLOW") data.targetPermissions = [...new Set([...data.targetPermissions, entry.permissionId])];
            else data.targetPermissions = data.targetPermissions.filter((key: string) => key !== entry.permissionId);
            data.overrides.push({ permissionKey: entry.permissionId, effect: entry.effect }); return {};
          },
          upsert: async ({ create, update }: any) => {
            const effect = create.effect || update.effect;
            if (effect === "ALLOW") data.targetPermissions = [...new Set([...data.targetPermissions, create.permissionId])];
            else data.targetPermissions = data.targetPermissions.filter((key: string) => key !== create.permissionId);
            return {};
          }
        },
        auditLog: { create: async ({ data: entry }: any) => {
          if (state.auditFail) throw new Error("AUDIT_WRITE_FAILED");
          data.auditLogs.push(entry); return { id: "audit-tx" };
        } }
      };
      const result = await callback(tx);
      state.membershipRole = data.membershipRole; state.targetPermissions = data.targetPermissions;
      state.overrides = data.overrides; state.auditLogs = data.auditLogs; state.commits += 1; return result;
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
  it("allows OWNER self operational ALLOW through the unified manage endpoint and audits inside the transaction", async () => {
    state.actorRole = "OWNER"; state.actorId = "actor-1"; state.membershipRole = "OWNER";
    state.currentRoleIds = ["role-owner"];
    state.targetPermissions = ["users.permissions.override", "users.roles.manage"];
    state.actorPermissions = [...state.targetPermissions];
    const response = await call("PUT", "/users/actor-1/manage", {
      username: "employee", isActive: true, roleIds: ["role-owner"], branchId: "branch-1",
      overrides: { "sales.invoice.view": "ALLOW" }
    });
    const responseDetails = await response.clone().json();
    expect(response.status, JSON.stringify(responseDetails)).toBe(200);
    expect(state.targetPermissions).toContain("sales.invoice.view");
    expect(state.auditLogs).toHaveLength(1);
    expect(state.commits).toBe(1);
  });

  it("allows OWNER self operational DENY while preserving recovery permissions", async () => {
    state.actorRole = "OWNER"; state.actorId = "actor-1"; state.membershipRole = "OWNER";
    state.currentRoleIds = ["role-owner"];
    state.targetPermissions = ["sales.invoice.view", "users.permissions.override", "users.roles.manage"];
    state.actorPermissions = [...state.targetPermissions];
    const response = await call("PUT", "/users/actor-1/manage", {
      username: "employee", isActive: true, roleIds: ["role-owner"], branchId: "branch-1",
      overrides: { "sales.invoice.view": "DENY" }
    });
    const responseDetails = await response.clone().json();
    expect(response.status, JSON.stringify(responseDetails)).toBe(200);
    expect(state.targetPermissions).not.toContain("sales.invoice.view");
    expect(state.targetPermissions).toContain("users.permissions.override");
    expect(state.targetPermissions).toContain("users.roles.manage");
    expect(state.commits).toBe(1);
  });

  it.each(["TENANT_ADMIN", "CASHIER", "PHARMACIST"])("rejects %s self permission overrides", async (role) => {
    state.actorRole = role; state.actorId = "actor-1"; state.membershipRole = role;
    state.currentRoleIds = ["role-old"];
    const response = await call("PUT", "/users/actor-1/manage", {
      username: "employee", isActive: true, roleIds: ["role-old"], branchId: "branch-1",
      overrides: { "sales.invoice.view": "DENY" }
    });
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("SELF_ESCALATION_FORBIDDEN");
    expect(state.commits).toBe(0);
  });

  it("never allows OWNER to change their own role or deactivate their own membership", async () => {
    state.actorRole = "OWNER"; state.actorId = "actor-1"; state.membershipRole = "OWNER";
    state.currentRoleIds = ["role-owner"];
    const roleChange = await call("PUT", "/users/actor-1/manage", {
      username: "employee", isActive: true, roleIds: ["role-old"], branchId: "branch-1"
    });
    expect(roleChange.status).toBe(403);
    expect((await roleChange.json()).code).toBe("SELF_ESCALATION_FORBIDDEN");
    const deactivate = await call("PUT", "/users/actor-1/manage", {
      username: "employee", isActive: false, roleIds: ["role-owner"], branchId: "branch-1"
    });
    expect(deactivate.status).toBe(403);
    expect((await deactivate.json()).code).toBe("SELF_ESCALATION_FORBIDDEN");
    expect(state.commits).toBe(0);
  });

  it.each(["users.permissions.override", "users.roles.manage"])("returns LAST_ACTIVE_OWNER_PROTECTED when the last OWNER attempts to deny %s", async (permissionKey) => {
    state.actorRole = "OWNER"; state.actorId = "actor-1"; state.membershipRole = "OWNER";
    state.currentRoleIds = ["role-owner"];
    state.targetPermissions = ["sales.invoice.view", "users.permissions.override", "users.roles.manage"];
    const response = await call("PUT", "/users/actor-1/manage", {
      username: "employee", isActive: true, roleIds: ["role-owner"], branchId: "branch-1",
      overrides: { [permissionKey]: "DENY" }
    });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("LAST_ACTIVE_OWNER_PROTECTED");
    expect(state.commits).toBe(0);
  });

  it("rolls back OWNER self permission changes when transactional audit insertion fails", async () => {
    state.actorRole = "OWNER"; state.actorId = "actor-1"; state.membershipRole = "OWNER";
    state.currentRoleIds = ["role-owner"];
    state.targetPermissions = ["users.permissions.override", "users.roles.manage"];
    state.auditFail = true;
    const response = await call("PUT", "/users/actor-1/manage", {
      username: "employee", isActive: true, roleIds: ["role-owner"], branchId: "branch-1",
      overrides: { "sales.invoice.view": "ALLOW" }
    });
    expect(response.status).toBe(500);
    expect(state.targetPermissions).not.toContain("sales.invoice.view");
    expect(state.commits).toBe(0);
  });

  it("keeps Grant Ceiling in force when OWNER changes another user's permissions", async () => {
    state.actorRole = "OWNER"; state.actorId = "actor-1"; state.membershipRole = "OWNER";
    state.actorPermissions = ["sales.invoice.view", "users.permissions.override"];
    state.targetPermissions = ["sales.invoice.view"];
    const response = await call("PUT", "/users/employee-1/manage", {
      username: "employee", isActive: true, roleIds: ["role-old"], branchId: "branch-1",
      overrides: { "sales.invoice.delete": "ALLOW" }
    });
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("GRANT_CEILING_EXCEEDED");
    expect(state.targetPermissions).not.toContain("sales.invoice.delete");
    expect(state.commits).toBe(0);
  });

});
