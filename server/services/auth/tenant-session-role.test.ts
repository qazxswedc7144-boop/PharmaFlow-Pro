import { describe, expect, it } from "vitest";
import { resolveAuthenticatedRole } from "./tenant-session-role.js";
describe("tenant role resolution — default deny", () => {
  it("does not inherit the CASHIER database default for an unassigned membership", () => {
    expect(resolveAuthenticatedRole("CASHIER", "NO_ACCESS", 1)).toBe("NO_ACCESS");
  });
  it("preserves explicit STAFF inheritance for assigned legacy accounts", () => {
    expect(resolveAuthenticatedRole("CASHIER", "STAFF", 1)).toBe("CASHIER");
  });
  it("does not inherit ADMIN for an unassigned membership", () => {
    expect(resolveAuthenticatedRole("ADMIN", "UNASSIGNED", 1)).toBe("NO_ACCESS");
  });
});