import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  tenantUserFindFirst: vi.fn(),
  tenantUserCount: vi.fn(),
  branchFindFirst: vi.fn(),
  branchUserFindFirst: vi.fn(),
  userRoleFindMany: vi.fn(),
  permissionOverrideFindMany: vi.fn(),
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    tenantUser: {
      findFirst: mocks.tenantUserFindFirst,
      count: mocks.tenantUserCount,
    },
    branch: { findFirst: mocks.branchFindFirst },
    branchUser: { findFirst: mocks.branchUserFindFirst },
    userRole: { findMany: mocks.userRoleFindMany },
    userPermissionOverride: { findMany: mocks.permissionOverrideFindMany },
  },
}));

import { AuthorizationService } from "../services/rbac/authorization.service.js";

const scope = { tenantId: "tenant-snapshot", userId: "user-snapshot", branchId: "branch-snapshot" };

function roleWithPermissions(...keys: string[]) {
  return {
    role: {
      tenantId: scope.tenantId,
      name: "Snapshot Test Role",
      permissions: keys.map(key => ({ permission: { key } })),
    },
  };
}

describe("AuthorizationService trusted snapshots", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tenantUserFindFirst.mockResolvedValue({
      role: "CASHIER",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      tenant: { updatedAt: new Date("2026-01-01T00:00:00.000Z") },
      user: { version: 1, role: "CASHIER" },
    });
    mocks.tenantUserCount.mockResolvedValue(1);
    mocks.branchFindFirst.mockResolvedValue({ id: scope.branchId });
    mocks.branchUserFindFirst.mockResolvedValue({ branchId: scope.branchId });
    mocks.userRoleFindMany.mockResolvedValue([]);
    mocks.permissionOverrideFindMany.mockResolvedValue([]);
  });

  it("issues a frozen snapshot bound to verified identity and branch permissions", async () => {
    mocks.userRoleFindMany.mockResolvedValue([
      roleWithPermissions("sync.all_branches", "sales.price.override"),
    ]);
    mocks.permissionOverrideFindMany.mockResolvedValue([
      { effect: "DENY", permission: { key: "sales.price.override" } },
    ]);

    const snapshot = await AuthorizationService.createTrustedAuthorizationSnapshot(
      scope.tenantId,
      scope.userId,
      "UNTRUSTED_ROLE_CLAIM",
      scope.branchId,
      { bypassCache: true },
    );

    expect(snapshot).toMatchObject({
      userId: scope.userId,
      tenantId: scope.tenantId,
      branchId: scope.branchId,
      permissions: expect.arrayContaining(["sync.all_branches"]),
    });
    expect(snapshot.permissions).not.toContain("sales.price.override");
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.permissions)).toBe(true);
    expect(AuthorizationService.hasTrustedSnapshotPermission(snapshot, scope, "sync.all_branches")).toBe(true);
    expect(AuthorizationService.hasTrustedSnapshotPermission(snapshot, scope, "sales.price.override")).toBe(false);
  });

  it("includes sales.price.override when its database-backed grant has no DENY", async () => {
    mocks.userRoleFindMany.mockResolvedValue([roleWithPermissions("sales.price.override")]);
    const snapshot = await AuthorizationService.createTrustedAuthorizationSnapshot(
      scope.tenantId,
      scope.userId,
      undefined,
      scope.branchId,
      { bypassCache: true },
    );
    expect(AuthorizationService.hasTrustedSnapshotPermission(snapshot, scope, "sales.price.override")).toBe(true);
  });

  it.each([
    ["another user", { ...scope, userId: "user-other" }],
    ["another tenant", { ...scope, tenantId: "tenant-other" }],
    ["another branch", { ...scope, branchId: "branch-other" }],
  ])("rejects snapshot reuse for %s", async (_label, mismatchedScope) => {
    const snapshot = await AuthorizationService.createTrustedAuthorizationSnapshot(
      scope.tenantId,
      scope.userId,
      undefined,
      scope.branchId,
      { bypassCache: true },
    );
    expect(() => AuthorizationService.assertTrustedAuthorizationSnapshot(snapshot, mismatchedScope))
      .toThrow("RBAC_AUTHORIZATION_SNAPSHOT_SCOPE_MISMATCH");
  });

  it("rejects a plain Set and preserves the existing effective-permissions Set API", async () => {
    expect(() => AuthorizationService.assertTrustedAuthorizationSnapshot(new Set(["sales.price.override"]), scope))
      .toThrow("RBAC_AUTHORIZATION_SNAPSHOT_INVALID");

    const permissions = await AuthorizationService.getUserEffectivePermissions(
      scope.tenantId,
      scope.userId,
      undefined,
      scope.branchId,
      { bypassCache: true },
    );
    expect(permissions).toBeInstanceOf(Set);
  });

  it("fails closed instead of issuing a snapshot when permission data is unavailable", async () => {
    mocks.userRoleFindMany.mockRejectedValue(new Error("database unavailable"));
    await expect(AuthorizationService.createTrustedAuthorizationSnapshot(
      scope.tenantId,
      scope.userId,
      undefined,
      scope.branchId,
      { bypassCache: true },
    )).rejects.toThrow("RBAC_PERMISSION_DATA_UNAVAILABLE");
  });
});