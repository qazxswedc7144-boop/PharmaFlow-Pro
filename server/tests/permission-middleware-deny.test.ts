import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ can: vi.fn() }));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can },
}));

import { requirePermission } from "../middleware/permission.middleware.js";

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

  it("binds replication replay authorization to the requested origin branch", async () => {
    mocks.can.mockResolvedValue(false);
    const req: any = {
      user: { userId: "user-1", username: "u", role: "ACCOUNTANT", tenantId: "tenant-1" },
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
      expect.objectContaining({ userId: "user-1", tenantId: "tenant-1", branchId: "branch-origin" }),
      "sync.view",
      { tenantId: "tenant-1", branchId: "branch-origin" },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
