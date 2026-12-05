import { describe, expect, it } from "vitest";
import { resolveAuthenticatedRole } from "../services/auth/tenant-session-role.js";

describe("resolveAuthenticatedRole", () => {
  it("uses the selected TenantUser role instead of the global tenant role", () => {
    expect(resolveAuthenticatedRole("ADMIN", "ACCOUNTANT", 2)).toBe("ACCOUNTANT");
  });

  it("preserves the legacy STAFF rule only for a single active membership", () => {
    expect(resolveAuthenticatedRole("ADMIN", "STAFF", 1)).toBe("ADMIN");
    expect(resolveAuthenticatedRole("ADMIN", "STAFF", 2)).toBe("STAFF");
  });

  it("does not accept a platform role as a tenant membership role", () => {
    expect(resolveAuthenticatedRole("ADMIN", "PLATFORM_OWNER", 1)).toBeNull();
    expect(resolveAuthenticatedRole("ADMIN", "SUPER_ADMIN", 1)).toBeNull();
  });

  it("keeps global platform authority distinct from tenant membership role", () => {
    expect(resolveAuthenticatedRole("PLATFORM_OWNER", "ACCOUNTANT", 1)).toBe("PLATFORM_OWNER");
  });

  it("fails closed when the tenant membership role is missing", () => {
    expect(resolveAuthenticatedRole("ADMIN", null, 1)).toBeNull();
  });
});
