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

describe("tenant owner membership role isolation", () => {
  it("uses TenantUser OWNER without promoting the global platform role", () => {
    expect(resolveAuthenticatedRole("TENANT_ADMIN", "OWNER", 1)).toBe("OWNER");
  });
  it("rejects platform roles stored as tenant membership roles", () => {
    expect(resolveAuthenticatedRole("TENANT_ADMIN", "PLATFORM_OWNER", 1)).toBeNull();
    expect(resolveAuthenticatedRole("TENANT_ADMIN", "SUPER_ADMIN", 1)).toBeNull();
  });
});
