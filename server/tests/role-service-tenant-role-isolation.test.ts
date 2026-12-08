import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  customRoleFindMany: vi.fn(),
  tenantUserUpdate: vi.fn(),
  userRoleDeleteMany: vi.fn(),
  userRoleCreate: vi.fn(),
  transaction: vi.fn(),
  invalidateUserCache: vi.fn()
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: () => true,
    customRole: { findMany: mocks.customRoleFindMany },
    tenantUser: { update: mocks.tenantUserUpdate },
    userRole: { deleteMany: mocks.userRoleDeleteMany, create: mocks.userRoleCreate },
    $transaction: mocks.transaction
  }
}));

vi.mock("../services/rbac/permission.service.js", () => ({
  SYSTEM_ROLE_PERMISSIONS: { CASHIER: ["sales.invoice.create"] },
  PermissionService: { invalidateUserCache: mocks.invalidateUserCache }
}));

import { RoleService } from "../services/rbac/role.service.js";

describe("tenant-scoped role assignment", () => {
  it("uses the caller transaction and never writes the global User.role", async () => {
    mocks.customRoleFindMany.mockResolvedValue([]);
    const tx = {
      tenantUser: { update: mocks.tenantUserUpdate },
      userRole: { deleteMany: mocks.userRoleDeleteMany, create: mocks.userRoleCreate }
    };

    await RoleService.assignUserRoles(
      "tenant-a",
      "user-a",
      ["sys-role-cashier"],
      "branch-a",
      tx
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.tenantUserUpdate).toHaveBeenCalledWith({
      where: { tenantId_userId: { tenantId: "tenant-a", userId: "user-a" } },
      data: { role: "CASHIER" }
    });
    expect(mocks.userRoleDeleteMany).toHaveBeenCalledWith({
      where: { userId: "user-a", tenantId: "tenant-a" }
    });
    expect(mocks.userRoleCreate).not.toHaveBeenCalled();
    expect(mocks.invalidateUserCache).not.toHaveBeenCalled();
    expect(tx).not.toHaveProperty("user");
  });
});
