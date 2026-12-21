import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
  can: vi.fn(),
  log: vi.fn().mockResolvedValue(undefined),
  logFailedAuth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./auth.service.js", () => ({
  AuthService: { verifyAccessToken: mocks.verifyAccessToken },
}));
vi.mock("../audit/audit.service.js", () => ({
  AuditService: { log: mocks.log, logFailedAuth: mocks.logFailedAuth },
}));
vi.mock("../../../../../server/services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can },
}));

import { authMiddleware, requirePermission } from "./auth.middleware.js";

function response() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

describe("V1 authorization delegates to persisted AuthorizationService", () => {
  beforeEach(() => vi.clearAllMocks());

  it("authenticates the tenant and branch claims from the signed token", async () => {
    mocks.verifyAccessToken.mockReturnValue({
      userId: "user-1",
      username: "user",
      role: "CASHIER",
      tenantId: "tenant-1",
      branchId: "branch-1",
    });
    const req: any = { headers: { authorization: "Bearer signed-token" }, ip: "127.0.0.1" };
    const res = response();
    const next = vi.fn();

    await authMiddleware(req, res, next);

    expect(req.user).toMatchObject({
      userId: "user-1",
      role: "CASHIER",
      tenantId: "tenant-1",
      branchId: "branch-1",
    });
    expect(next).toHaveBeenCalledOnce();
  });

  it("denies when AuthorizationService applies an individual DENY override", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "user", role: "ADMIN", tenantId: "tenant-1", branchId: "branch-1" },
      headers: {},
      params: {},
      query: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("sales.invoice.create")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-1" }),
      "sales.invoice.create",
      { tenantId: "tenant-1", branchId: "branch-1" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("keeps the JWT branch on userContext while evaluating a distinct requested target branch", async () => {
    mocks.can.mockResolvedValue(true);
    const req: any = {
      user: { userId: "cashier-1", username: "cashier", role: "CASHIER", tenantId: "tenant-1", branchId: "branch-1" },
      headers: { "x-branch-id": "branch-2" },
      params: {},
      query: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("sales.invoice.create")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "cashier-1", tenantId: "tenant-1", branchId: "branch-1" }),
      "sales.invoice.create",
      { tenantId: "tenant-1", branchId: "branch-2" }
    );
    expect(next).toHaveBeenCalledOnce();

    mocks.can.mockClear();
    const blankBranchReq: any = {
      user: { userId: "cashier-1", username: "cashier", role: "CASHIER", tenantId: "tenant-1", branchId: "branch-1" },
      headers: { "x-branch-id": "   " },
      params: {},
      query: {},
      body: {},
      ip: "127.0.0.1",
    };
    const blankRes = response();
    const blankNext = vi.fn();

    await requirePermission("sales.invoice.create")(blankBranchReq, blankRes, blankNext);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: "branch-1" }),
      "sales.invoice.create",
      { tenantId: "tenant-1", branchId: "branch-1" }
    );
    expect(blankNext).toHaveBeenCalledOnce();
  });

  it("normalizes duplicate comma-coalesced branch headers and keeps the JWT branch as user identity", async () => {
    mocks.can.mockResolvedValue(true);
    const req: any = {
      user: { userId: "cashier-1", username: "cashier", role: "CASHIER", tenantId: "tenant-1", branchId: "branch-1" },
      headers: { "x-branch-id": "branch-1, branch-1" },
      params: {},
      query: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("sales.invoice.create")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "cashier-1", tenantId: "tenant-1", branchId: "branch-1" }),
      "sales.invoice.create",
      { tenantId: "tenant-1", branchId: "branch-1" }
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("supports array-valued duplicate branch headers and passes one target branch only", async () => {
    mocks.can.mockResolvedValue(true);
    const req: any = {
      user: { userId: "cashier-1", username: "cashier", role: "CASHIER", tenantId: "tenant-1", branchId: "branch-1" },
      headers: { "x-branch-id": ["branch-2", "branch-2"] },
      params: {},
      query: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("sales.invoice.create")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: "branch-1" }),
      "sales.invoice.create",
      { tenantId: "tenant-1", branchId: "branch-2" }
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it.each(["branch-1, branch-2", "branch-1, ", ", branch-1", ",", "branch-1,,branch-1"])(
    "rejects conflicting or malformed branch header %s before authorization",
    async (headerValue) => {
      mocks.can.mockResolvedValue(true);
      const req: any = {
        user: { userId: "cashier-1", username: "cashier", role: "CASHIER", tenantId: "tenant-1", branchId: "branch-1" },
        headers: { "x-branch-id": headerValue },
        params: {},
        query: {},
        body: {},
        ip: "127.0.0.1",
      };
      const res = response();
      const next = vi.fn();

      await requirePermission("sales.invoice.create")(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "BRANCH_CONTEXT_MISMATCH",
        errorCode: "BRANCH_ACCESS_DENIED"
      });
      expect(mocks.can).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    }
  );

  it("fails closed when authorization verification throws", async () => {
    mocks.can.mockRejectedValue(new Error("membership lookup failed"));
    const req: any = {
      user: { userId: "user-1", username: "user", role: "TENANT_ADMIN", tenantId: "tenant-1" },
      headers: {},
      params: {},
      query: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("accounting.journal.post")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
