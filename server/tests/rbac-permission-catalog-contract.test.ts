import { describe, expect, it } from "vitest";
import { PermissionService, SYSTEM_ROLE_PERMISSIONS } from "../services/rbac/permission.service.js";
import { can, resolveCanonicalPermission, ROLE_PERMISSIONS } from "../../src/utils/permissions";

describe("unified RBAC permission catalog contract", () => {
  const tenantKeys = PermissionService.getTenantPermissions().map(({ key }) => key);

  it("registers all approved canonical additions", () => {
    for (const key of [
      "inventory.adjust",
      "accounting.voucher.update",
      "archive.view",
      "settings.system.manage",
      "branches.create",
      "branches.update",
      "branches.transfer",
      "branches.report",
      "partners.directory.view",
      "partners.customer.view",
      "partners.customer.create",
      "partners.customer.update",
      "partners.customer.delete",
      "partners.supplier.view",
      "partners.supplier.create",
      "partners.supplier.update",
      "partners.supplier.delete",
      "partners.partner.view",
      "partners.partner.create",
      "partners.partner.update",
      "partners.partner.delete",
      "users.branch.assign",
      "purchases.invoice.update",
      "purchases.return.create",
      "inventory.return.cost.override"
    ]) {
      expect(tenantKeys, `missing canonical permission: ${key}`).toContain(key);
    }
  });

  it("registers the exceptional FIFO cost override without granting it by default", () => {
    expect(PermissionService.getAllPermissions().map(({ key }) => key)).toContain("inventory.return.cost.override");
    expect(tenantKeys).toContain("inventory.return.cost.override");
    for (const permissions of Object.values(SYSTEM_ROLE_PERMISSIONS)) {
      expect(permissions).not.toContain("inventory.return.cost.override");
    }
    for (const permissions of Object.values(ROLE_PERMISSIONS)) {
      expect(permissions).not.toContain("inventory.return.cost.override");
    }
  });

  it("keeps frontend fallback role grants identical to server role grants", () => {
    const pairs: Array<[string, string]> = [
      ["admin", "ADMIN"],
      ["accountant", "ACCOUNTANT"],
      ["inventory_manager", "INVENTORY_MANAGER"],
      ["pharmacist", "PHARMACIST"],
      ["cashier", "CASHIER"],
      ["auditor", "AUDITOR"]
    ];
    for (const [frontendRole, serverRole] of pairs) {
      expect([...ROLE_PERMISSIONS[frontendRole]].sort()).toEqual(
        [...SYSTEM_ROLE_PERMISSIONS[serverRole]].sort()
      );
    }
    expect([...ROLE_PERMISSIONS.tenant_admin].sort()).toEqual(
      tenantKeys.filter((key) => key !== "inventory.return.cost.override").sort()
    );
  });

  it("returns the complete tenant permission catalog without a 20-item UI cap", () => {
    expect(tenantKeys.length).toBeGreaterThan(20);
    expect(new Set(tenantKeys).size).toBe(tenantKeys.length);
  });

  it("does not expose platform or emergency permissions in the tenant catalog", () => {
    expect(tenantKeys.some((key) => key.startsWith("platform."))).toBe(false);
    expect(tenantKeys).not.toContain("system.admin_reset");
  });

  it("keeps the FIFO cost override permission out of every default role grant", () => {
    for (const permissions of Object.values(SYSTEM_ROLE_PERMISSIONS)) {
      expect(permissions).not.toContain("inventory.return.cost.override");
    }
    for (const permissions of Object.values(ROLE_PERMISSIONS)) {
      expect(permissions).not.toContain("inventory.return.cost.override");
    }
  });

  it("keeps tenant role grants free of wildcards and platform permissions", () => {
    for (const [role, permissions] of Object.entries(SYSTEM_ROLE_PERMISSIONS)) {
      if (role === "PLATFORM_OWNER") {
        expect(permissions).toEqual([]);
        continue;
      }
      expect(permissions).not.toContain("*");
      expect(permissions.some((key) => key.startsWith("platform."))).toBe(false);
      expect(permissions).not.toContain("system.admin_reset");
    }
  });

  it("normalizes inventory adjustment only toward the canonical key", () => {
    expect(resolveCanonicalPermission("inventory.adjust")).toBe("inventory.adjust");
    expect(resolveCanonicalPermission("stock.adjust")).toBe("inventory.adjust");
    expect(resolveCanonicalPermission("inventory.stock.adjust")).toBe("inventory.adjust");
  });

  it("downgrades legacy broad partner and branch aliases to read-only", () => {
    expect(resolveCanonicalPermission("partners.create")).toBe("partners.legacy.write");
    expect(resolveCanonicalPermission("partners.manage")).toBe("partners.legacy.write");
    expect(resolveCanonicalPermission("branches.manage")).toBe("branches.legacy.manage");
    expect(can("admin", "partners.create")).toBe(false);
    expect(can("admin", "branches.manage")).toBe(false);
  });

  it("does not retain the rejected broad users.manage permission", () => {
    expect(resolveCanonicalPermission("user.manage")).toBe("user.manage");
    expect(can("admin", "users.manage")).toBe(false);
  });

  it("maps PURCHASE:UPDATE sync operations strictly to purchases.invoice.update", async () => {
    const { SyncProcessorService } = await import("../modules/sync/sync-processor.service.js");
    const permMap = (SyncProcessorService as any).PERMISSION_BY_ENTITY_OPERATION as Record<string, string>;
    expect(permMap["PURCHASE:UPDATE"]).toBe("purchases.invoice.update");
    expect(resolveCanonicalPermission("purchases.edit")).toBe("purchases.invoice.update");
    expect(tenantKeys).toContain("purchases.invoice.update");
  });

  it("maps the legacy partner navigation alias to directory read access only", () => {
    expect(resolveCanonicalPermission("MANAGE_PARTNERS")).toBe("partners.directory.view");
    expect(can("admin", "partners.directory.view")).toBe(true);
  });
});
