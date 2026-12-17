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


import { readFileSync } from 'node:fs';
import {
  buildEffectivePermissionsUrl,
  evaluateBranchAccessPolicy,
  parseEffectivePermissionsResponse
} from '@/features/organization/utils/branchSecurityPolicy';

describe('Branch security policy diagnostic contract', () => {
  const branches = [
    { id: 'branch-a', name: 'الفرع الأول', isActive: true },
    { id: 'branch-b', name: 'الفرع الثاني', isActive: true },
    { id: 'branch-off', name: 'فرع متوقف', isActive: false }
  ];
  const activeUser = {
    id: 'user-a',
    isActive: true,
    accountIsActive: true,
    branchId: 'branch-a',
    branchName: 'الفرع الأول'
  };

  it('builds an encoded branch-scoped effective-permissions URL only for a real tenant branch', () => {
    expect(buildEffectivePermissionsUrl('user/1', 'branch &1', [
      { id: 'branch &1', name: 'فرع حقيقي', isActive: true }
    ])).toBe('/api/rbac/users/user%2F1/effective-permissions?branchId=branch%20%261');
    expect(buildEffectivePermissionsUrl('user-a', '__EXTERNAL_BRANCH_TEST__', branches)).toBeNull();
    expect(buildEffectivePermissionsUrl('user-a', 'unknown', branches)).toBeNull();
  });

  it('accepts the official server response and preserves an authoritative empty array', () => {
    expect(parseEffectivePermissionsResponse({
      success: true,
      data: { effectivePermissions: ['sales.invoice.create', 'users.view'] }
    })).toEqual(['sales.invoice.create', 'users.view']);
    expect(parseEffectivePermissionsResponse({
      success: true,
      data: { effectivePermissions: [] }
    })).toEqual([]);
  });

  it.each([
    null,
    'invalid',
    [],
    {},
    { success: false, data: { effectivePermissions: ['users.view'] } },
    { success: true, data: {} },
    { success: true, data: { effectivePermissions: 'users.view' } },
    { success: true, data: { effectivePermissions: ['users.view', 7] } },
    { success: true, data: { effectivePermissions: ['users.view', ''] } }
  ])('rejects malformed or unsuccessful effective-permissions payloads: %j', (payload) => {
    expect(parseEffectivePermissionsResponse(payload)).toBeNull();
  });

  const evaluate = (overrides: Partial<Parameters<typeof evaluateBranchAccessPolicy>[0]> = {}) =>
    evaluateBranchAccessPolicy({
      user: activeUser,
      targetBranchId: 'branch-a',
      tenantBranches: branches,
      actionKey: 'sales.invoice.create',
      effectivePermissions: ['sales.invoice.create'],
      ...overrides
    });

  it('denies missing and inactive users', () => {
    expect(evaluate({ user: null }).allowed).toBe(false);
    expect(evaluate({
      user: { ...activeUser, isActive: false }
    })).toMatchObject({ allowed: false });
    expect(evaluate({
      user: { ...activeUser, accountIsActive: false }
    })).toMatchObject({ allowed: false });
  });

  it('fails closed when effective permissions are unavailable after network or HTTP failure', () => {
    expect(evaluate({ effectivePermissions: null })).toMatchObject({ allowed: false });
  });

  it('treats an empty server permission array as an authoritative denial', () => {
    expect(evaluate({ effectivePermissions: [] })).toMatchObject({ allowed: false });
  });

  it('does not allow wildcard permissions to bypass exact permission membership', () => {
    expect(evaluate({ effectivePermissions: ['*'] })).toMatchObject({ allowed: false });
  });

  it('denies a cashier-like user requesting users.roles.manage inside their own branch', () => {
    expect(evaluate({
      actionKey: 'users.roles.manage',
      effectivePermissions: ['sales.invoice.create', 'sales.pos.access']
    })).toMatchObject({ allowed: false });
  });

  it('denies a user assigned to another branch even if the requested action appears in permissions', () => {
    expect(evaluate({
      targetBranchId: 'branch-b',
      effectivePermissions: ['sales.invoice.create']
    })).toMatchObject({ allowed: false });
  });

  it('denies unknown and synthetic external branches for every role', () => {
    expect(evaluate({
      user: { ...activeUser, role: 'TENANT_ADMIN' } as any,
      targetBranchId: '__EXTERNAL_BRANCH_TEST__'
    })).toMatchObject({ allowed: false });
    expect(evaluate({
      user: { ...activeUser, role: 'TENANT_ADMIN' } as any,
      targetBranchId: 'not-a-tenant-branch'
    })).toMatchObject({ allowed: false });
  });

  it('denies inactive target branches', () => {
    expect(evaluate({
      targetBranchId: 'branch-off',
      user: { ...activeUser, branchId: 'branch-off' }
    })).toMatchObject({ allowed: false });
  });

  it('allows only an active, in-scope user with the exact server-computed permission', () => {
    expect(evaluate()).toMatchObject({ allowed: true });
    expect(evaluate().reason).toContain('sales.invoice.create');
    expect(evaluate().reason).toContain('الفرع الأول');
  });

  it('keeps the component free of mock branch data and simulated timers', () => {
    const source = readFileSync(new URL('../features/organization/components/BranchSecurityManager.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain('فرع الأمل');
    expect(source).not.toContain('فرع النور');
    expect(source).not.toContain('branch-01');
    expect(source).not.toContain('branch-02');
    expect(source).not.toContain('setTimeout');
    expect(source).toContain('/api/organization/branches');
    expect(source).toContain('/api/organization/users');
    expect(source).toContain('/api/rbac/users/:id/effective-permissions?branchId=');
    expect(source).toContain('أداة محاكاة وتشخيص إرشادية فقط');
    expect(source).toContain('simulationRequestSequenceRef');
    expect(source).toContain('dataRequestSequenceRef');
    expect(source).toContain('__EXTERNAL_BRANCH_TEST__');
  });
});
