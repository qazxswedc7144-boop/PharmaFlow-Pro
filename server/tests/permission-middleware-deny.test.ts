import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ can: vi.fn() }));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can },
}));

import { requirePermission, requireTenantPermission, requireLockTypePermission, requireAuthenticatedBranchPermission, requireInvoiceTypePermission, requireBodyBranchPermission } from "../middleware/permission.middleware.js";
import { authorizeInvoiceTypePermission } from "../services/rbac/route-permission.authorizer.js";

function response() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

describe("requirePermission branch scope and individual DENY", () => {
  beforeEach(() => vi.clearAllMocks());

  it("fails closed when the authoritative service denies the user's permission", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "TENANT_ADMIN", tenantId: "tenant-1", branchId: "branch-1" },
      headers: {},
      query: {},
      params: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("inventory.adjust")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-1" }),
      "inventory.adjust",
      { tenantId: "tenant-1", branchId: "branch-1" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("keeps a multi-branch user's authorization bound to the authenticated session branch despite body, query, or header overrides", async () => {
    // This user is assumed to have active BranchUser memberships in both branches.
    // The authorization mock allows the requested permission in either branch;
    // the middleware must still evaluate only the branch signed into the session.
    mocks.can.mockResolvedValue(true);
    const req: any = {
      user: { userId: "multi-branch-user", username: "u", role: "ACCOUNTANT", tenantId: "tenant-1", branchId: "branch-session-a" },
      headers: { "x-branch-id": "branch-member-b" },
      query: { branchId: "branch-member-b", originBranchId: "branch-member-b" },
      params: {},
      body: { branchId: "branch-member-b" },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("accounting.journal.post")(req, res, next);

    expect(mocks.can).toHaveBeenCalledOnce();
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "multi-branch-user", tenantId: "tenant-1", branchId: "branch-session-a" }),
      "accounting.journal.post",
      { tenantId: "tenant-1", branchId: "branch-session-a" },
    );
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("keeps tenant-wide permission checks independent of the active/requested branch", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "TENANT_ADMIN", tenantId: "tenant-1", branchId: "branch-active" },
      headers: { "x-branch-id": "branch-attacker" },
      query: { branchId: "branch-query" },
      params: {},
      body: { branchId: "branch-body" },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requireTenantPermission("accounting.periods.manage")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: null }),
      "accounting.periods.manage",
      { tenantId: "tenant-1", branchId: null },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ["SALE", "sales.invoice.create"],
    ["PURCHASE", "purchases.invoice.create"]
  ])("checks the exact invoice create permission for %s", async (type, permission) => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "TENANT_ADMIN", tenantId: "tenant-1", branchId: "branch-session" },
      headers: {},
      query: {},
      params: {},
      body: { type },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requireInvoiceTypePermission("create")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-session" }),
      permission,
      { tenantId: "tenant-1", branchId: "branch-session" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("checks invoice approval against the invoice's own branch and purchase permission", async () => {
    mocks.can.mockResolvedValue(false);
    const decision = await authorizeInvoiceTypePermission(
      { userId: "user-1", username: "u", role: "ACCOUNTANT", tenantId: "tenant-1" },
      "PURCHASE",
      "approve",
      "invoice-branch-b"
    );

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "invoice-branch-b" }),
      "purchases.invoice.approve",
      { tenantId: "tenant-1", branchId: "invoice-branch-b" },
    );
    expect(decision).toEqual({ allowed: false, permission: "purchases.invoice.approve" });
  });

  it("rejects unknown invoice types without falling back to a role allowlist", async () => {
    const req: any = {
      user: { userId: "user-1", username: "u", role: "TENANT_ADMIN", tenantId: "tenant-1", branchId: "branch-session" },
      headers: {},
      query: {},
      params: {},
      body: { type: "UNRECOGNIZED" },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requireInvoiceTypePermission("create")(req, res, next);

    expect(mocks.can).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("binds replication trigger authorization to body branch, not a forged header", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "TENANT_ADMIN", tenantId: "tenant-1", branchId: "branch-session" },
      headers: { "x-branch-id": "branch-forged" },
      query: { branchId: "branch-query-forged" },
      params: {},
      body: { branchId: "branch-origin" },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requireBodyBranchPermission("sync.trigger")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-origin" }),
      "sync.trigger",
      { tenantId: "tenant-1", branchId: "branch-origin" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it.each(["sync.all_branches", "reports.financial.view"])(
    "fails closed on tenant-wide DENY for %s",
    async (permission) => {
      mocks.can.mockResolvedValue(false);
      const req: any = {
        user: { userId: "user-1", username: "u", role: "TENANT_ADMIN", tenantId: "tenant-1", branchId: "branch-active" },
        headers: {},
        query: {},
        params: {},
        body: {},
        ip: "127.0.0.1",
      };
      const res = response();
      const next = vi.fn();

      await requireTenantPermission(permission)(req, res, next);

      expect(mocks.can).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: "tenant-1", branchId: null }),
        permission,
        { tenantId: "tenant-1", branchId: null },
      );
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  );

  it("binds journal posting to the authenticated branch, ignoring client branch overrides", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "ACCOUNTANT", tenantId: "tenant-1", branchId: "branch-session" },
      headers: { "x-branch-id": "branch-forged" },
      query: {},
      params: {},
      body: { branchId: "branch-body-forged" },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requireAuthenticatedBranchPermission("accounting.journal.post")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-session" }),
      "accounting.journal.post",
      { tenantId: "tenant-1", branchId: "branch-session" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("checks lock permission against the exact target branch and fails closed on DENY", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "INVENTORY_MANAGER", tenantId: "tenant-1", branchId: "branch-a" },
      headers: {},
      query: {},
      params: {},
      body: { branchId: "branch-b", lockType: "INVENTORY" },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requireLockTypePermission()(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-b" }),
      "inventory.adjust",
      { tenantId: "tenant-1", branchId: "branch-b" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects unknown lock types without consulting a broad role fallback", async () => {
    const req: any = {
      user: { userId: "user-1", username: "u", role: "TENANT_ADMIN", tenantId: "tenant-1", branchId: "branch-a" },
      headers: {},
      query: {},
      params: {},
      body: { branchId: "branch-a", lockType: "GENERIC" },
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requireLockTypePermission()(req, res, next);

    expect(mocks.can).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("does not let originBranchId override the authenticated branch for generic sync.view permission checks", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "ACCOUNTANT", tenantId: "tenant-1", branchId: "branch-session" },
      headers: {},
      query: { originBranchId: "branch-origin" },
      params: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("sync.view")(req, res, next);

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-session" }),
      "sync.view",
      { tenantId: "tenant-1", branchId: "branch-session" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
