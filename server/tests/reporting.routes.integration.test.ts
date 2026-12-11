import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface TestUserState {
  userId: string;
  username: string;
  role: string;
  tenantId: string;
  branchId: string;
  allowedBranches: string[];
  rolePermissions: string[];
  overrides: Array<{ key: string; effect: "ALLOW" | "DENY" }>;
}

const state = vi.hoisted(() => ({
  actor: {
    userId: "user-1",
    username: "acc_a",
    role: "CASHIER",
    tenantId: "TENANT-A",
    branchId: "branch-a",
    allowedBranches: ["branch-a"],
    rolePermissions: ["reports.view", "reports.financial.view"],
    overrides: []
  } as TestUserState,
  builtRequests: [] as any[],
  exportRequests: [] as any[],
  auditLogs: [] as any[]
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = {
      userId: state.actor.userId,
      id: state.actor.userId,
      username: state.actor.username,
      role: state.actor.role,
      tenantId: state.actor.tenantId,
      branchId: state.actor.branchId
    };
    next();
  }
}));

vi.mock("../middleware/tenant.middleware.js", () => ({
  tenantContextMiddleware: (req: any, _res: any, next: () => void) => {
    req.tenantId = state.actor.tenantId;
    next();
  }
}));

vi.mock("../middleware/subscription.middleware.js", () => ({
  subscriptionGuard: (_req: any, _res: any, next: () => void) => next()
}));

vi.mock("../services/rbac/rbac-audit.helper.js", () => ({
  recordRbacAuditLog: async (entry: any) => {
    state.auditLogs.push(entry);
  }
}));

vi.mock("../database/prisma.js", () => {
  const fixedDate = new Date("2026-01-01T00:00:00.000Z");
  return {
    prisma: {
      isConnected: () => true,
      user: {
        findUnique: async ({ where }: any) => {
          if (where?.id !== state.actor.userId) return null;
          return {
            id: state.actor.userId,
            username: state.actor.username,
            role: state.actor.role,
            isActive: true,
            version: 1,
            updatedAt: fixedDate
          };
        }
      },
      tenantUser: {
        findUnique: async ({ where }: any) => {
          const key = where?.tenantId_userId;
          if (key?.userId === state.actor.userId && key?.tenantId === state.actor.tenantId) {
            return { role: state.actor.role, isActive: true, updatedAt: fixedDate };
          }
          return null;
        },
        findFirst: async ({ where, orderBy }: any) => {
          if (orderBy?.createdAt === "asc") {
            // Primary owner is a different user so actor is evaluated strictly by role + overrides
            return { userId: "owner-0", role: "OWNER" };
          }
          if (where?.userId === state.actor.userId && where?.tenantId === state.actor.tenantId) {
            return {
              userId: state.actor.userId,
              tenantId: state.actor.tenantId,
              role: state.actor.role,
              isActive: true,
              updatedAt: fixedDate,
              tenant: { isActive: true }
            };
          }
          return null;
        },
        count: async () => 5
      },
      branch: {
        count: async () => 2,
        findFirst: async ({ where }: any) => {
          if (where?.tenantId === state.actor.tenantId && (where?.id === "branch-a" || where?.id === "branch-b")) return { id: where.id };
          return null;
        },
        findMany: async ({ where }: any) => [
          {id:"branch-a",name:"Branch A",code:"A",tenantId:"TENANT-A",isActive:true,deletedAt:null},
          {id:"branch-b",name:"Branch B",code:"B",tenantId:"TENANT-A",isActive:true,deletedAt:null},
          {id:"branch-x",name:"Tenant B Branch",code:"X",tenantId:"TENANT-B",isActive:true,deletedAt:null}
        ].filter(row=>row.tenantId===where.tenantId&&(!where.id||row.id===where.id)&&row.isActive===where.isActive&&row.deletedAt===where.deletedAt).map(({id,name,code})=>({id,name,code}))
      },
      branchUser: {
        findFirst: async ({ where }: any) => {
          if (
            where?.userId === state.actor.userId &&
            where?.tenantId === state.actor.tenantId &&
            state.actor.allowedBranches.includes(where?.branchId)
          ) {
            return { updatedAt: fixedDate };
          }
          return null;
        }
      },
      userRole: {
        findMany: async () => [
          {
            role: {
              id: "custom-report-role",
              name: "CUSTOM_REPORT_ROLE",
              tenantId: state.actor.tenantId,
              isSystemRole: false,
              permissions: state.actor.rolePermissions.map((key) => ({
                permission: { key }
              }))
            }
          }
        ]
      },
      userPermissionOverride: {
        findMany: async () =>
          state.actor.overrides.map((o) => ({
            effect: o.effect,
            permission: { key: o.key }
          }))
      }
    }
  };
});

vi.mock("../services/reporting/report-builder.service.js", async () => {
  const actual = await vi.importActual<typeof import("../services/reporting/report-builder.service.js")>(
    "../services/reporting/report-builder.service.js"
  );
  return {
    ReportBuilderService: {
      REPORT_PERMISSIONS: actual.ReportBuilderService.REPORT_PERMISSIONS,
      getRequiredPermissions: actual.ReportBuilderService.getRequiredPermissions.bind(actual.ReportBuilderService),
      validatePermissions: actual.ReportBuilderService.validatePermissions.bind(actual.ReportBuilderService),
      buildReport: async (req: any) => {
        state.builtRequests.push(req);
        return { reportType: req.reportType, branchId: req.filters?.branchId ?? null };
      },
      exportReport: async (req: any) => {
        state.exportRequests.push(req);
        return { contentType: "text/csv", filename: "report.csv", content: "col1\nval1" };
      }
    }
  };
});

// Uses REAL AuthorizationService, REAL authorization.policy.ts, REAL requirePermission middleware, and REAL reportingRouter
import { PermissionService } from "../services/rbac/permission.service.js";
import { reportingRouter } from "../routes/reporting.routes.js";

function startServer() {
  const app = express();
  app.use(express.json());
  app.use("/api/reports", reportingRouter);
  return app.listen(0);
}

describe("reporting.routes.ts real-RBAC integration (DENY precedence, OR semantics, IDOR, branch pinning, read-only)", () => {
  let server: ReturnType<typeof startServer>;
  let baseUrl = "";

  beforeEach(async () => {
    state.builtRequests = [];
    state.exportRequests = [];
    state.auditLogs = [];
    PermissionService.invalidateUserCache("TENANT-A", "user-1");

    state.actor = {
      userId: "user-1",
      username: "acc_a",
      role: "CASHIER",
      tenantId: "TENANT-A",
      branchId: "branch-a",
      allowedBranches: ["branch-a"],
      rolePermissions: ["reports.view", "reports.financial.view"],
      overrides: []
    };

    server = startServer();
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("1) enforces DENY precedence over role ALLOW on the same permission key", async () => {
    // Role grants reports.financial.view, explicit user override DENYs it -> 403
    state.actor.overrides = [{ key: "reports.financial.view", effect: "DENY" }];

    const res = await fetch(`${baseUrl}/api/reports/balance-sheet?branchId=branch-a`);
    const body = await res.json() as any;
    expect(res.status).toBe(403);
    expect(body.error).toBe("PERMISSION_DENIED");
    expect(state.builtRequests).toHaveLength(0);
  });

  it("2) preserves OR semantics in canAny([A, B]) when A is DENY and alternative B is ALLOW", async () => {
    // balance-sheet requires any of ["reports.balance_sheet.view", "reports.financial.view"]
    state.actor.overrides = [
      { key: "reports.financial.view", effect: "DENY" },
      { key: "reports.balance_sheet.view", effect: "ALLOW" }
    ];

    const res = await fetch(`${baseUrl}/api/reports/balance-sheet?branchId=branch-a`);
    expect(res.status).toBe(200);
    expect(state.builtRequests).toHaveLength(1);
    expect(state.builtRequests[0].filters.branchId).toBe("branch-a");
  });

  it("3) blocks cross-branch IDOR when a branch-a user requests branch-b without cross-branch permission", async () => {
    const res = await fetch(`${baseUrl}/api/reports/balance-sheet?branchId=branch-b`);
    const body = await res.json() as any;
    expect(res.status).toBe(403);
    expect(body.error).toBe("BRANCH_ACCESS_DENIED");
    expect(state.builtRequests).toHaveLength(0);
  });

  it("4) allows the authorized branch and ensures effective scope never exceeds it", async () => {
    const res = await fetch(`${baseUrl}/api/reports/balance-sheet?branchId=branch-a`);
    expect(res.status).toBe(200);
    expect(state.builtRequests).toHaveLength(1);
    expect(state.builtRequests[0].filters.branchId).toBe("branch-a");
    expect(state.builtRequests[0].branchId).toBe("branch-a");
  });

  it("5) pins omitted branchId to the session branch for a single-branch user (never tenant-wide)", async () => {
    const res = await fetch(`${baseUrl}/api/reports/balance-sheet`);
    expect(res.status).toBe(200);
    expect(state.builtRequests).toHaveLength(1);
    expect(state.builtRequests[0].filters.branchId).toBe("branch-a");
  });

  it("7) returns only the authenticated user's branch for a non-admin actor", async () => {
    const res=await fetch(`${baseUrl}/api/reports/branches`);
    const body=await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.data).toEqual([{id:"branch-a",name:"Branch A",code:"A"}]);
  });

  it("8) lists only active non-deleted branches in the authenticated tenant for an owner", async () => {
    state.actor.role="OWNER";
    const res=await fetch(`${baseUrl}/api/reports/branches`);
    const body=await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.data.map((branch:any)=>branch.id)).toEqual(["branch-a","branch-b"]);
    expect(body.data.some((branch:any)=>branch.id==="branch-x")).toBe(false);
  });

  it("9) DENY on cross-branch permissions overrides TENANT_ADMIN role grants and pins branch listing", async () => {
    state.actor.role="TENANT_ADMIN";
    state.actor.rolePermissions=[
      "reports.view",
      "reports.financial.view",
      "reports.branch.view",
      "branches.report"
    ];
    state.actor.overrides=[
      {key:"reports.branch.view",effect:"DENY"},
      {key:"branches.report",effect:"DENY"}
    ];
    PermissionService.invalidateUserCache("TENANT-A","user-1");

    const scopedRes=await fetch(`${baseUrl}/api/reports/branches`);
    const scopedBody=await scopedRes.json() as any;
    expect(scopedRes.status).toBe(200);
    expect(scopedBody.data).toEqual([{id:"branch-a",name:"Branch A",code:"A"}]);

    state.actor.branchId="";
    PermissionService.invalidateUserCache("TENANT-A","user-1");
    const missingBranchRes=await fetch(`${baseUrl}/api/reports/branches`);
    const missingBranchBody=await missingBranchRes.json() as any;
    expect(missingBranchRes.status).toBe(403);
    expect(missingBranchBody.error).toBe("AUTHENTICATED_BRANCH_REQUIRED");
  });

  it("6) enforces read-only view vs export/cache-clear permissions separately", async () => {
    // Actor has reports.view + reports.financial.view, but NO reports.export
    const getRes = await fetch(`${baseUrl}/api/reports/balance-sheet?branchId=branch-a`);
    expect(getRes.status).toBe(200);

    const exportRes = await fetch(`${baseUrl}/api/reports/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reportType: "balance-sheet", format: "csv", filters: { branchId: "branch-a" } })
    });
    expect(exportRes.status).toBe(403);
    expect(state.exportRequests).toHaveLength(0);

    const cacheRes = await fetch(`${baseUrl}/api/reports/cache/clear`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reportType: "balance-sheet" })
    });
    expect(cacheRes.status).toBe(403);
  });
});
