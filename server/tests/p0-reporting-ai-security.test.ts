import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actor: {
    userId: "user-1",
    username: "staff1",
    role: "PHARMACIST",
    tenantId: "TENANT-1",
    branchId: "branch-1"
  },
  effectivePerms: new Map<string, Set<string>>(),
  allowedBranches: new Map<string, string[]>(),
  builtRequests: [] as any[],
  exportRequests: [] as any[],
  auditLogs: [] as any[]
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

vi.mock("../middleware/subscription.middleware.js", () => ({
  subscriptionGuard: (_req: any, _res: any, next: () => void) => next()
}));

vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: {
    can: async (user: any, permission: string, scope?: { tenantId?: string; branchId?: string | null }) => {
      if (scope?.branchId) {
        const branches = state.allowedBranches.get(user.userId) || [];
        if (!branches.includes(scope.branchId)) return false;
      }
      const perms = state.effectivePerms.get(user.userId);
      return Boolean(perms && perms.has(permission));
    },
    canAny: async (user: any, permissions: string[], scope?: { tenantId?: string; branchId?: string | null }) => {
      if (scope?.branchId) {
        const branches = state.allowedBranches.get(user.userId) || [];
        if (!branches.includes(scope.branchId)) return false;
      }
      const perms = state.effectivePerms.get(user.userId);
      return Boolean(perms && permissions.some((p) => perms.has(p)));
    }
  }
}));

vi.mock("../services/rbac/rbac-audit.helper.js", () => ({
  recordRbacAuditLog: async (entry: any) => {
    state.auditLogs.push(entry);
  }
}));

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
        return {
          contentType: "text/csv",
          filename: "report.csv",
          content: "ok"
        };
      }
    }
  };
});

import { reportingRouter } from "../routes/reporting.routes.js";
import { aiRouter } from "../routes/ai.routes.js";

function startServer() {
  const app = express();
  app.use(express.json());
  app.use("/api/reports", reportingRouter);
  app.use("/api/ai", aiRouter);
  return app.listen(0);
}

describe("P0 Security Hardening: Granular Reports, Cross-Branch IDOR & AI Routes", () => {
  let server: ReturnType<typeof startServer>;
  let baseUrl = "";

  beforeEach(() => {
    state.builtRequests = [];
    state.exportRequests = [];
    state.auditLogs = [];
    state.effectivePerms = new Map([
      ["pharmacist-1", new Set(["reports.view", "inventory.product.view"])],
      ["accountant-single", new Set(["reports.view", "reports.financial.view", "reports.export"])],
      ["accountant-multi", new Set(["reports.view", "reports.financial.view", "reports.branch.view", "reports.export"])],
      ["cashier-1", new Set(["sales.pos.access"])],
      ["ai-basic", new Set(["api.access"])],
      ["ai-admin", new Set(["api.access", "settings.update"])]
    ]);
    state.allowedBranches = new Map([
      ["pharmacist-1", ["branch-1"]],
      ["accountant-single", ["branch-1"]],
      ["accountant-multi", ["branch-1"]],
      ["cashier-1", ["branch-1"]],
      ["ai-basic", ["branch-1"]],
      ["ai-admin", ["branch-1"]]
    ]);

    server = startServer();
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("blocks a user with only coarse reports.view from sensitive financial reports (balance-sheet, profit-loss)", async () => {
    state.actor = {
      userId: "pharmacist-1",
      username: "pharm1",
      role: "PHARMACIST",
      tenantId: "TENANT-1",
      branchId: "branch-1"
    };

    const bsRes = await fetch(`${baseUrl}/api/reports/balance-sheet`);
    expect(bsRes.status).toBe(403);
    const bsBody = await bsRes.json();
    expect(bsBody.error).toBe("PERMISSION_DENIED");

    const plRes = await fetch(`${baseUrl}/api/reports/profit-loss`);
    expect(plRes.status).toBe(403);

    // Dashboard KPIs only requires reports.view -> allowed and pinned to branch-1
    const kpiRes = await fetch(`${baseUrl}/api/reports/dashboard-kpis`);
    expect(kpiRes.status).toBe(200);
    expect(state.builtRequests[0].filters.branchId).toBe("branch-1");
  });

  it("prevents Cross-Branch IDOR on reports and pins omitted branchId to the user's session branch", async () => {
    state.actor = {
      userId: "accountant-single",
      username: "acc1",
      role: "ACCOUNTANT",
      tenantId: "TENANT-1",
      branchId: "branch-1"
    };

    // Requesting another branch -> 403 BRANCH_ACCESS_DENIED
    const idorRes = await fetch(`${baseUrl}/api/reports/balance-sheet?branchId=branch-2`);
    expect(idorRes.status).toBe(403);
    const idorBody = await idorRes.json();
    expect(idorBody.error).toBe("BRANCH_ACCESS_DENIED");
    expect(state.auditLogs.some((l) => l.entity === "AccessDenied" && l.entityId === "reports.branch.view")).toBe(true);

    // Omitting branchId -> automatically pinned to authenticated branch-1
    const pinnedRes = await fetch(`${baseUrl}/api/reports/balance-sheet`);
    expect(pinnedRes.status).toBe(200);
    expect(state.builtRequests).toHaveLength(1);
    expect(state.builtRequests[0].filters.branchId).toBe("branch-1");

    // Export with foreign branchId -> also blocked 403
    const exportIdorRes = await fetch(`${baseUrl}/api/reports/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reportType: "balance-sheet", format: "csv", filters: { branchId: "branch-2" } })
    });
    expect(exportIdorRes.status).toBe(403);
  });

  it("allows users with reports.branch.view to query another branch or all branches", async () => {
    state.actor = {
      userId: "accountant-multi",
      username: "acc_hq",
      role: "ACCOUNTANT",
      tenantId: "TENANT-1",
      branchId: "branch-1"
    };

    const otherBranchRes = await fetch(`${baseUrl}/api/reports/profit-loss?branchId=branch-2`);
    expect(otherBranchRes.status).toBe(200);
    expect(state.builtRequests[0].filters.branchId).toBe("branch-2");

    const allBranchesRes = await fetch(`${baseUrl}/api/reports/profit-loss`);
    expect(allBranchesRes.status).toBe(200);
    expect(state.builtRequests[1].filters.branchId).toBeNull();
  });

  it("protects AI routes with api.access and restricts /test-key to settings.update or api.keys.manage", async () => {
    // Cashier without api.access -> 403 on generate-content
    state.actor = {
      userId: "cashier-1",
      username: "cash1",
      role: "CASHIER",
      tenantId: "TENANT-1",
      branchId: "branch-1"
    };
    const noApiRes = await fetch(`${baseUrl}/api/ai/generate-content`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: "hi" })
    });
    expect(noApiRes.status).toBe(403);

    // Basic AI user with api.access only -> 403 on /test-key
    state.actor = {
      userId: "ai-basic",
      username: "basic1",
      role: "PHARMACIST",
      tenantId: "TENANT-1",
      branchId: "branch-1"
    };
    const basicTestKeyRes = await fetch(`${baseUrl}/api/ai/test-key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(basicTestKeyRes.status).toBe(403);

    // Admin with api.access + settings.update -> passes permission guard (reaches validation 400 when key omitted)
    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      state.actor = {
        userId: "ai-admin",
        username: "admin1",
        role: "ADMIN",
        tenantId: "TENANT-1",
        branchId: "branch-1"
      };
      const adminTestKeyRes = await fetch(`${baseUrl}/api/ai/test-key`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(adminTestKeyRes.status).toBe(400);
    } finally {
      if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    }
  });
});
