import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  tenantUserFindUnique: vi.fn(),
  tenantUserCount: vi.fn(),
  tenantUserFindFirst: vi.fn(),
  branchCount: vi.fn(),
  branchFindFirst: vi.fn(),
  branchUserFindFirst: vi.fn(),
}));

const audit = vi.hoisted(() => ({
  log: vi.fn().mockResolvedValue(undefined),
  logFailedAuth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../../../server/database/prisma.js", () => ({
  prisma: {
    user: { findUnique: db.userFindUnique },
    tenantUser: {
      findUnique: db.tenantUserFindUnique,
      count: db.tenantUserCount,
      findFirst: db.tenantUserFindFirst,
    },
    branch: {
      count: db.branchCount,
      findFirst: db.branchFindFirst,
    },
    branchUser: { findFirst: db.branchUserFindFirst },
  },
}));

vi.mock("../audit/audit.service.js", () => ({
  AuditService: audit,
}));

import { AuthorizationService } from "../../../../../server/services/rbac/authorization.service.js";
import { requirePermission } from "./auth.middleware.js";

function response() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

describe("V1 branch target enforcement through the real AuthorizationService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.userFindUnique.mockResolvedValue({
      id: "cashier-1",
      role: "CASHIER",
      isActive: true,
      version: 1,
      updatedAt: new Date("2026-12-01T00:00:00.000Z"),
    });
    db.tenantUserFindUnique.mockResolvedValue({
      role: "CASHIER",
      isActive: true,
      updatedAt: new Date("2026-12-01T00:00:00.000Z"),
    });
    db.tenantUserCount.mockResolvedValue(2);
    db.tenantUserFindFirst.mockResolvedValue({ userId: "tenant-owner", role: "ADMIN" });
    db.branchCount.mockResolvedValue(2);
    db.branchFindFirst.mockResolvedValue({ id: "branch-2" });
    db.branchUserFindFirst.mockResolvedValue(null);
  });

  it("returns HTTP 403 when a CASHIER requests a branch without BranchUser membership", async () => {
    const canSpy = vi.spyOn(AuthorizationService, "can");
    const req: any = {
      user: {
        userId: "cashier-1",
        username: "cashier",
        role: "CASHIER",
        tenantId: "tenant-1",
        branchId: "branch-1",
      },
      headers: { "x-branch-id": "branch-2" },
      params: {},
      query: {},
      body: {},
      ip: "127.0.0.1",
    };
    const res = response();
    const next = vi.fn();

    await requirePermission("sales.invoice.create")(req, res, next);

    expect(canSpy).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "cashier-1", tenantId: "tenant-1", branchId: "branch-1" }),
      "sales.invoice.create",
      { tenantId: "tenant-1", branchId: "branch-2" }
    );
    expect(db.branchUserFindFirst).toHaveBeenCalledWith({
      where: { userId: "cashier-1", tenantId: "tenant-1", branchId: "branch-2" },
      select: { updatedAt: true },
    });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: "FORBIDDEN" }));
    expect(next).not.toHaveBeenCalled();
  });
});
