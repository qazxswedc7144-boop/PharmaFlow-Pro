import { describe, expect, it } from "vitest";
import { canWithEffectivePermissions, isPlatformOwnerUser, normalizeRole } from "./permissions";
describe("effective permissions — default deny", () => {
  it("denies modules when the authoritative permission array is empty", () => {
    for (const key of ["sales.invoice.view", "inventory.product.view", "accounting.journal.view", "reports.view"]) {
      expect(canWithEffectivePermissions(key, [], true)).toBe(false);
    }
  });
  it("denies until the server snapshot has loaded", () => {
    expect(canWithEffectivePermissions("sales.invoice.view", ["sales.invoice.view"], false)).toBe(false);
  });
  it("allows only explicit grants and rejects wildcard grants", () => {
    expect(canWithEffectivePermissions("sales.invoice.view", ["sales.invoice.view"], true)).toBe(true);
    expect(canWithEffectivePermissions("inventory.product.view", ["sales.invoice.view"], true)).toBe(false);
    expect(canWithEffectivePermissions("sales.invoice.view", ["*"], true)).toBe(false);
  });
});

describe("platform owner role normalization", () => {
  it.each([
    [{ role: "PLATFORM_OWNER" }],
    [{ Role: "PLATFORM_OWNER" }],
    [{ Role_Type: "PLATFORM_OWNER" }],
  ])("recognizes platform owner from supported field shape", (user) => {
    expect(isPlatformOwnerUser(user)).toBe(true);
  });

  it("normalizes role values without granting tenant permissions", () => {
    expect(normalizeRole("PLATFORM_OWNER")).toBe("platform_owner");
    expect(isPlatformOwnerUser({ role: "PLATFORM_OWNER" })).toBe(true);
    expect(canWithEffectivePermissions("settings.view", [], true)).toBe(false);
  });

  it.each([
    { role: "TENANT_ADMIN" },
    { role: "BRANCH_MANAGER" },
    { role: "CASHIER" },
    { role: undefined },
    null,
    {},
  ])("does not identify non-platform or missing roles as platform owner", (user) => {
    expect(isPlatformOwnerUser(user)).toBe(false);
  });
});
