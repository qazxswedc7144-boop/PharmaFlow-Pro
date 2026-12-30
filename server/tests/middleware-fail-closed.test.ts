import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  tenantFindUnique: vi.fn(),
  branchFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  tenantUserFindUnique: vi.fn(),
  isConnected: vi.fn(),
  checkSubscriptionLimit: vi.fn(),
  runWithTenantContext: vi.fn((_context: unknown, callback: () => void) => callback())
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: mocks.isConnected,
    tenant: { findUnique: mocks.tenantFindUnique },
    branch: { findFirst: mocks.branchFindFirst },
    user: { findUnique: mocks.userFindUnique },
    tenantUser: { findUnique: mocks.tenantUserFindUnique }
  }
}));

vi.mock("../context/tenantContext.js", () => ({
  runWithTenantContext: mocks.runWithTenantContext
}));

vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: { checkSubscriptionLimit: mocks.checkSubscriptionLimit }
}));

import jwt from "jsonwebtoken";
import { getJwtSecret } from "../security/jwtSecrets.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";

function makeResponse() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

describe("P0 middleware fail-closed behavior", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isConnected.mockReturnValue(true);
  });

  const makeToken = (claims: Record<string, unknown>) =>
    jwt.sign(claims, getJwtSecret(), { algorithm: "HS256" });

  const makeTenantAvailable = () => {
    mocks.tenantFindUnique.mockResolvedValue({
      id: "tenant-A",
      name: "Tenant A",
      isActive: true,
      subscriptions: []
    });
  };

  it("rejects x-tenant-id without a verified JWT or authenticated request user", async () => {
    const req: any = { headers: { "x-tenant-id": "tenant-A" }, body: {} };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: "TENANT_UNAVAILABLE" });
    expect(mocks.tenantFindUnique).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a Tenant A JWT when x-tenant-id or body.tenantId attempts Tenant B", async () => {
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });

    for (const req of [
      { headers: { authorization: `Bearer ${token}`, "x-tenant-id": "tenant-B" }, body: {} },
      { headers: { authorization: `Bearer ${token}` }, body: { tenantId: "tenant-B" } }
    ]) {
      const res = makeResponse();
      const next = vi.fn();
      await tenantContextMiddleware(req as any, res, next);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: "TENANT_CONTEXT_MISMATCH" });
      expect(next).not.toHaveBeenCalled();
    }
    expect(mocks.tenantFindUnique).not.toHaveBeenCalled();
  });

  it("accepts a matching tenant header and preserves the JWT branch context", async () => {
    makeTenantAvailable();
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": "tenant-A" },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(req.tenantContext).toMatchObject({ tenantId: "tenant-A", branchId: "branch-1", userId: "user-A", role: "CASHIER" });
    expect(mocks.runWithTenantContext).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-A", branchId: "branch-1" }),
      expect.any(Function)
    );
  });

  it("treats whitespace-only tenant and branch headers without commas as absent", async () => {
    makeTenantAvailable();
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const req: any = {
      headers: {
        authorization: `Bearer ${token}`,
        "x-tenant-id": "   ",
        "x-branch-id": "  "
      },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(req.tenantContext).toMatchObject({ tenantId: "tenant-A", branchId: "branch-1" });
    expect(next).toHaveBeenCalledOnce();
  });

  it("accepts duplicate x-tenant-id values when every value matches the verified tenant", async () => {
    makeTenantAvailable();
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": "tenant-A, tenant-A" },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(req.tenantContext).toMatchObject({ tenantId: "tenant-A", branchId: "branch-1" });
  });

  it("rejects conflicting comma-coalesced tenant identifiers without calling next", async () => {
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": "tenant-A, tenant-B" },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "TENANT_CONTEXT_MISMATCH" });
    expect(next).not.toHaveBeenCalled();
  });

  it.each(["tenant-A, ", ", tenant-A", ",", "tenant-A,,tenant-A"])("rejects malformed x-tenant-id value %s", async (headerValue) => {
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": headerValue },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "TENANT_CONTEXT_MISMATCH" });
    expect(next).not.toHaveBeenCalled();
  });

  it("prevents a branch-scoped CASHIER from replacing the trusted branch through x-branch-id or body.branchId", async () => {
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const requests = [
      {
        headers: { authorization: `Bearer ${token}`, "x-branch-id": "branch-2" },
        body: {}
      },
      {
        headers: { authorization: "Bearer " + token },
        body: { branchId: "branch-2" }
      }
    ];

    for (const req of requests) {
      const res = makeResponse();
      const next = vi.fn();
      await tenantContextMiddleware(req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "BRANCH_CONTEXT_MISMATCH",
        errorCode: "BRANCH_ACCESS_DENIED",
        message: "تم رفض الطلب لأن سياق الفرع لا يطابق الفرع الموثق أو لأن الوصول إلى الفرع غير مصرح به."
      });
      expect(next).not.toHaveBeenCalled();
    }
    expect(mocks.tenantFindUnique).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT"])("allows TENANT_ADMIN to pass a destination body.branchId through tenant middleware on %s without changing the actor branch context", async (method) => {
    makeTenantAvailable();
    const token = makeToken({ userId: "admin-A", username: "admin", role: "TENANT_ADMIN", tenantId: "tenant-A", branchId: "branch-main" });
    const requestPath = method === "POST"
      ? "/api/organization/users"
      : "/api/organization/users/user-target/manage";
    const req: any = {
      method,
      originalUrl: requestPath,
      url: requestPath,
      headers: { authorization: `Bearer ${token}` },
      body: { branchId: "branch-taiz" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(req.tenantContext).toMatchObject({
      tenantId: "tenant-A",
      branchId: "branch-main",
      userId: "admin-A",
      role: "TENANT_ADMIN"
    });
    // The destination is deliberately not promoted to the actor's tenant context;
    // organization.routes.ts remains responsible for its authorization and DB validation.
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT"])("keeps an ordinary actor's session branch fixed while passing body.branchId as a destination on %s", async (method) => {
    makeTenantAvailable();
    const token = makeToken({ userId: "staff-A", username: "staff", role: "PHARMACIST", tenantId: "tenant-A", branchId: "branch-main" });
    const requestPath = method === "POST"
      ? "/api/organization/users"
      : "/api/organization/users/user-target/manage";
    const req: any = {
      method,
      originalUrl: requestPath,
      url: requestPath,
      headers: { authorization: `Bearer ${token}` },
      body: { branchId: "branch-taiz" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    // body.branchId is only a destination here. The downstream route still
    // returns 403 when canAssignUserToBranch denies this ordinary actor.
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(req.tenantContext).toMatchObject({ tenantId: "tenant-A", branchId: "branch-main" });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT"])("returns 403 for an unauthorized ordinary actor after the real tenant middleware passes the destination to authorization on %s", async (method) => {
    makeTenantAvailable();
    mocks.userFindUnique.mockResolvedValue({ isActive: true });
    mocks.tenantUserFindUnique.mockResolvedValue({ role: "PHARMACIST", isActive: true });
    const canSpy = vi.spyOn(AuthorizationService, "can").mockResolvedValue(false);
    const token = makeToken({ userId: "staff-A", username: "staff", role: "PHARMACIST", tenantId: "tenant-A", branchId: "branch-main" });
    const requestPath = method === "POST"
      ? "/api/organization/users"
      : "/api/organization/users/user-target/manage";
    const req: any = {
      method,
      originalUrl: requestPath,
      url: requestPath,
      headers: { authorization: `Bearer ${token}` },
      body: { branchId: "branch-taiz" }
    };
    const res = makeResponse();
    let authorizationResult: Promise<boolean> | undefined;
    const next = vi.fn(() => {
      authorizationResult = AuthorizationService.canAssignUserToBranch(
        { userId: "staff-A", tenantId: "tenant-A", role: "PHARMACIST" } as any,
        "tenant-A"
      ).then((allowed) => {
        if (!allowed) res.status(403).json({
          success: false,
          error: "BRANCH_ACCESS_DENIED",
          message: "لا تملك صلاحية تعيين موظف على فرع آخر."
        });
        return allowed;
      });
    });

    await tenantContextMiddleware(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(await authorizationResult).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: "BRANCH_ACCESS_DENIED",
      message: "لا تملك صلاحية تعيين موظف على فرع آخر."
    }));
    canSpy.mockRestore();
  });

  it.each(["x-branch-id", "branch-id"])("still rejects an ordinary user's spoofed %s header on employee-management endpoints", async (headerName) => {
    const token = makeToken({ userId: "staff-A", username: "staff", role: "PHARMACIST", tenantId: "tenant-A", branchId: "branch-main" });
    const req: any = {
      method: "POST",
      originalUrl: "/api/organization/users",
      url: "/api/organization/users",
      headers: { authorization: `Bearer ${token}`, [headerName]: "branch-taiz" },
      body: { branchId: "branch-taiz" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: "BRANCH_CONTEXT_MISMATCH",
      errorCode: "BRANCH_ACCESS_DENIED",
      message: expect.any(String)
    }));
    expect(next).not.toHaveBeenCalled();
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT"])("rejects foreign tenant header or body context on employee-management %s even when body.branchId is a destination", async (method) => {
    const token = makeToken({ userId: "admin-A", username: "admin", role: "TENANT_ADMIN", tenantId: "tenant-A", branchId: "branch-main" });
    const requestPath = method === "POST"
      ? "/api/organization/users"
      : "/api/organization/users/user-target/manage";
    const requests = [
      {
        method, originalUrl: requestPath, url: requestPath,
        headers: { authorization: `Bearer ${token}`, "x-tenant-id": "tenant-B" },
        body: { branchId: "branch-taiz" }
      },
      {
        method, originalUrl: requestPath, url: requestPath,
        headers: { authorization: `Bearer ${token}` },
        body: { branchId: "branch-taiz", tenantId: "tenant-B" }
      }
    ];

    for (const req of requests) {
      const res = makeResponse();
      const next = vi.fn();
      await tenantContextMiddleware(req as any, res, next);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: "TENANT_CONTEXT_MISMATCH" });
      expect(next).not.toHaveBeenCalled();
    }
    expect(mocks.tenantFindUnique).not.toHaveBeenCalled();
  });

  it.each(["x-branch-id", "branch-id"])("keeps %s tenant validation for an elevated actor instead of treating the header as a destination", async (headerName) => {
    const token = makeToken({ userId: "admin-A", username: "admin", role: "TENANT_ADMIN", tenantId: "tenant-A", branchId: "branch-main" });
    mocks.branchFindFirst.mockResolvedValue(null);
    const req: any = {
      method: "POST",
      originalUrl: "/api/organization/users",
      url: "/api/organization/users",
      headers: { authorization: `Bearer ${token}`, [headerName]: "branch-from-tenant-B" },
      body: { branchId: "branch-taiz" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(mocks.branchFindFirst).toHaveBeenCalledWith({
      where: { id: "branch-from-tenant-B", tenantId: "tenant-A", isActive: true },
      select: { id: true }
    });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: "BRANCH_CONTEXT_MISMATCH",
      errorCode: "BRANCH_ACCESS_DENIED",
      message: expect.any(String)
    }));
    expect(next).not.toHaveBeenCalled();
  });

  it("accepts duplicate x-branch-id values for an active branch in the same tenant", async () => {
    makeTenantAvailable();
    mocks.branchFindFirst.mockResolvedValue({ id: "branch-2" });
    const token = makeToken({ userId: "admin-A", username: "admin", role: "ADMIN", tenantId: "tenant-A", branchId: null });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-branch-id": "branch-2, branch-2" },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(mocks.branchFindFirst).toHaveBeenCalledWith({
      where: { id: "branch-2", tenantId: "tenant-A", isActive: true },
      select: { id: true }
    });
    expect(req.tenantContext).toMatchObject({ tenantId: "tenant-A", branchId: "branch-2" });
    expect(next).toHaveBeenCalledOnce();
  });

  it("rejects conflicting comma-coalesced branch identifiers without calling next", async () => {
    const token = makeToken({ userId: "admin-A", username: "admin", role: "ADMIN", tenantId: "tenant-A", branchId: null });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-branch-id": "branch-1, branch-2" },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "BRANCH_CONTEXT_MISMATCH",
      errorCode: "BRANCH_ACCESS_DENIED",
      message: "تم رفض الطلب لأن سياق الفرع لا يطابق الفرع الموثق أو لأن الوصول إلى الفرع غير مصرح به."
    });
    expect(next).not.toHaveBeenCalled();
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it.each(["branch-1, ", ", branch-1", ",", "branch-1,,branch-1"])("rejects malformed x-branch-id value %s", async (headerValue) => {
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-branch-id": headerValue },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "BRANCH_CONTEXT_MISMATCH",
      errorCode: "BRANCH_ACCESS_DENIED",
      message: "تم رفض الطلب لأن سياق الفرع لا يطابق الفرع الموثق أو لأن الوصول إلى الفرع غير مصرح به."
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("keeps JWT branch context fixed for sync push and defers the envelope target to SyncProcessorService", async () => {
    makeTenantAvailable();
    const token = makeToken({ userId: "user-A", username: "cashier", role: "CASHIER", tenantId: "tenant-A", branchId: "branch-1" });
    const req: any = {
      method: "POST",
      originalUrl: "/api/v1/sync/push",
      headers: { authorization: `Bearer ${token}` },
      body: { branchId: "branch-2" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(req.tenantContext).toMatchObject({ tenantId: "tenant-A", branchId: "branch-1" });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it("allows an organization-wide ADMIN without a fixed JWT branch to select an active branch in the same tenant", async () => {
    makeTenantAvailable();
    mocks.branchFindFirst.mockResolvedValue({ id: "branch-2" });
    const token = makeToken({ userId: "admin-A", username: "admin", role: "ADMIN", tenantId: "tenant-A", branchId: null });
    const req: any = {
      headers: { authorization: `Bearer ${token}`, "x-branch-id": "branch-2" },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(mocks.branchFindFirst).toHaveBeenCalledWith({
      where: { id: "branch-2", tenantId: "tenant-A", isActive: true },
      select: { id: true }
    });
    expect(req.tenantContext).toMatchObject({ tenantId: "tenant-A", branchId: "branch-2" });
    expect(next).toHaveBeenCalledOnce();
  });

  it("returns 503 and never calls next when the tenant database lookup fails", async () => {
    mocks.tenantFindUnique.mockRejectedValue(new Error("database unavailable"));
    const req: any = {
      headers: {},
      body: {},
      user: { tenantId: "tenant-1", userId: "user-1", username: "admin", role: "ADMIN" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: "TENANT_UNAVAILABLE" });
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 503 and never calls next when the tenant database is disconnected", async () => {
    mocks.isConnected.mockReturnValue(false);
    const req: any = {
      headers: {},
      body: {},
      user: { tenantId: "tenant-1", userId: "user-1", username: "admin", role: "ADMIN" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await tenantContextMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: "TENANT_UNAVAILABLE" });
    expect(next).not.toHaveBeenCalled();
    expect(mocks.tenantFindUnique).not.toHaveBeenCalled();
  });

  it("returns 503 and never calls next when subscription verification throws", async () => {
    mocks.checkSubscriptionLimit.mockRejectedValue(new Error("subscription store unavailable"));
    const req: any = {
      method: "POST",
      path: "/purchases",
      headers: {},
      user: { tenantId: "tenant-1" }
    };
    const res = makeResponse();
    const next = vi.fn();

    await subscriptionGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: "SUBSCRIPTION_UNAVAILABLE" });
    expect(next).not.toHaveBeenCalled();
  });

  it("does not bypass subscription verification when tenant context is missing", async () => {
    const req: any = { method: "POST", path: "/purchases", headers: {}, user: undefined };
    const res = makeResponse();
    const next = vi.fn();

    await subscriptionGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: "SUBSCRIPTION_UNAVAILABLE" });
    expect(next).not.toHaveBeenCalled();
    expect(mocks.checkSubscriptionLimit).not.toHaveBeenCalled();
  });
});
