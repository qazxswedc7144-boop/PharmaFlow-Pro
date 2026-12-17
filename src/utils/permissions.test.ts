import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenProvider } from "@/services/auth/tokenProvider";
import { shouldRejectAuthenticationDisable } from "@/features/auth/hooks/useAuth";
import { getSubscriptionDisplayState, isVerifiedSubscriptionPayload } from "@/features/saas/pages/SaaSModule";
import { shouldShowSaaSPortalLink } from "@/layouts/SidebarMenu";
import { canWithEffectivePermissions, isPlatformOwnerUser, normalizeRole } from "./permissions";
import { resolveServerEffectivePermissionsPayload } from "@/features/settings/components/tabs/UsersTab";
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

describe("server effective permissions response parsing", () => {
  it("accepts the current nested and direct effectivePermissions response contracts", () => {
    expect(resolveServerEffectivePermissionsPayload({
      success: true,
      data: { userId: "u1", effectivePermissions: ["sales.create", "users.view"] }
    })).toEqual({ ok: true, keys: ["sales.create", "users.view"] });
    expect(resolveServerEffectivePermissionsPayload({
      effectivePermissions: ["users.view"]
    })).toEqual({ ok: true, keys: ["users.view"] });
  });

  it("preserves legacy array response shapes and filters non-string keys", () => {
    expect(resolveServerEffectivePermissionsPayload({ data: ["sales.create", 7, null, "users.view"] }))
      .toEqual({ ok: true, keys: ["sales.create", "users.view"] });
    expect(resolveServerEffectivePermissionsPayload({ permissions: ["users.view", false] }))
      .toEqual({ ok: true, keys: ["users.view"] });
  });

  it.each([null, {}, { data: {} }, { data: { effectivePermissions: "users.view" } }, { effectivePermissions: {} }])(
    "fails closed for invalid or missing permission arrays: %j",
    (payload) => {
      expect(resolveServerEffectivePermissionsPayload(payload)).toEqual({ ok: false, keys: [] });
    }
  );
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


describe("production authentication enforcement", () => {
  const storageValues = new Map<string, string>();
  const storage = {
    getItem: (key: string) => storageValues.get(key) ?? null,
    setItem: (key: string, value: string) => { storageValues.set(key, String(value)); },
    removeItem: (key: string) => { storageValues.delete(key); },
    clear: () => storageValues.clear(),
    key: (index: number) => Array.from(storageValues.keys())[index] ?? null,
    get length() { return storageValues.size; },
  };

  beforeEach(() => {
    storageValues.clear();
    vi.stubEnv("PROD", true);
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("keeps authentication enabled when localStorage says false", () => {
    localStorage.setItem("pharmaflow_auth_enabled", "false");
    expect(TokenProvider.isAuthEnabled()).toBe(true);
  });

  it("forces production authentication policy to true even for a false request", () => {
    expect(TokenProvider.resolveAuthenticationEnabled(false)).toBe(true);
  });

  it("rejects setAuthenticationEnabled(false) in production", () => {
    expect(shouldRejectAuthenticationDisable(false)).toBe(true);
    expect(shouldRejectAuthenticationDisable(true)).toBe(false);
  });

  it("does not expose local bypass access or refresh tokens in production", () => {
    localStorage.setItem("pharmaflow_token", "local-admin-token");
    localStorage.setItem("pharmaflow_refresh_token", "local-admin-refresh-token");
    expect(TokenProvider.getAccessToken()).not.toBe("local-admin-token");
    expect(TokenProvider.getRefreshToken()).not.toBe("local-admin-refresh-token");
  });

  it("rejects local bypass identities and tokens from production login or refresh responses", () => {
    expect(TokenProvider.isProductionLocalBypass({ id: "local-admin" }, "ey.valid.jwt", "refresh-valid")).toBe(true);
    expect(TokenProvider.isProductionLocalBypass({ id: "user-1" }, "local-admin-token", "refresh-valid")).toBe(true);
    expect(TokenProvider.isProductionLocalBypass({ id: "user-1" }, "ey.valid.jwt", "local-admin-refresh-token")).toBe(true);
    expect(TokenProvider.isProductionLocalBypass({ id: "user-1" }, "ey.valid.jwt", "refresh-valid")).toBe(false);
  });

  it("cleans local bypass artifacts while preserving valid JWT session data", () => {
    localStorage.setItem("pharmaflow_auth_enabled", "false");
    localStorage.setItem("pharmaflow_token", "ey.valid.jwt");
    localStorage.setItem("pharmaflow_refresh_token", "refresh-valid");
    localStorage.setItem("pharmaflow_user", JSON.stringify({ id: "user-1", role: "TENANT_ADMIN" }));
    localStorage.setItem("pf_enterprise_auth", JSON.stringify({ accessToken: "ey.valid.jwt", refreshToken: "refresh-valid", user: { id: "user-1" } }));
    TokenProvider.clearLocalBypassArtifacts();
    expect(localStorage.getItem("pharmaflow_auth_enabled")).toBe("true");
    expect(localStorage.getItem("pharmaflow_token")).toBe("ey.valid.jwt");
    expect(localStorage.getItem("pharmaflow_refresh_token")).toBe("refresh-valid");
    expect(localStorage.getItem("pharmaflow_user")).toContain("user-1");
    expect(localStorage.getItem("pf_enterprise_auth")).toContain("ey.valid.jwt");
  });

  it("removes legacy local administrator credentials and identity", () => {
    localStorage.setItem("pharmaflow_token", "local-admin-token");
    localStorage.setItem("pharmaflow_refresh_token", "local-admin-refresh-token");
    localStorage.setItem("pharmaflow_user", JSON.stringify({ id: "local-admin" }));
    localStorage.setItem("pf_enterprise_auth", JSON.stringify({ accessToken: "local-admin-token", refreshToken: "local-admin-refresh-token", user: { id: "local-admin" } }));
    TokenProvider.clearLocalBypassArtifacts();
    expect(localStorage.getItem("pharmaflow_token")).toBeNull();
    expect(localStorage.getItem("pharmaflow_refresh_token")).toBeNull();
    expect(localStorage.getItem("pharmaflow_user")).toBeNull();
    expect(localStorage.getItem("pf_enterprise_auth")).toBeNull();
  });

  it("preserves development authentication configuration outside production", () => {
    vi.stubEnv("PROD", false);
    expect(TokenProvider.resolveAuthenticationEnabled(false)).toBe(false);
  });
});

describe("SaaS portal sidebar visibility", () => {
  it("shows the portal only for a platform owner", () => {
    expect(shouldShowSaaSPortalLink({ role: "PLATFORM_OWNER" })).toBe(true);
    expect(shouldShowSaaSPortalLink({ Role: "PLATFORM_OWNER" })).toBe(true);
  });

  it.each([{ role: "TENANT_ADMIN" }, { role: "BRANCH_MANAGER" }, { role: "CASHIER" }, { role: undefined }, null, {}])(
    "hides the portal for non-platform or missing profiles",
    (profile) => expect(shouldShowSaaSPortalLink(profile)).toBe(false)
  );
});

describe("SaaS subscription payload verification", () => {
  it("accepts complete server-verified subscription data", () => {
    expect(isVerifiedSubscriptionPayload({
      success: true,
      data: { subscriptionStatus: "ACTIVE", plan: "BUSINESS", currentUsage: 12, transactionLimit: 5000, allowed: true, isBlocked: false },
    })).toBe(true);
  });

  it.each([null, { success: false, data: {} }, { success: true, data: { plan: "BUSINESS" } }])(
    "rejects missing or incomplete subscription payloads",
    (payload) => expect(isVerifiedSubscriptionPayload(payload)).toBe(false)
  );
});


describe("SaaS subscription display states", () => {
  it.each([
    [{ loading: true, error: "", empty: false, data: null }, "loading"],
    [{ loading: false, error: "service unavailable", empty: false, data: null }, "error"],
    [{ loading: false, error: "", empty: true, data: null }, "empty"],
    [{ loading: false, error: "", empty: false, data: null }, "unverified"],
    [{ loading: false, error: "", empty: false, data: { subscriptionStatus: "ACTIVE" } }, "success"],
  ] as const)("classifies subscription display state safely", (input, expected) => {
    expect(getSubscriptionDisplayState(input)).toBe(expected);
  });
});
