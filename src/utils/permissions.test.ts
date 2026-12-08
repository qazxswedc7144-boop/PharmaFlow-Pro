import { describe, expect, it } from "vitest";
import { canWithEffectivePermissions } from "./permissions";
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