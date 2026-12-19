import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { TokenProvider } from './tokenProvider';
import { createSubscriptionBlockadeLogoutHandler } from '../../features/saas/components/SubscriptionWidgets';

const authState = vi.hoisted(() => {
  const state: any = {
    user: null,
    token: null,
    refreshToken: null,
    tenantId: null,
    branchId: null,
    roles: [],
    permissions: [],
    subscriptionPlan: null,
    isAuthenticated: false,
    login: vi.fn((user: any, token: string, context?: any, refreshToken?: string | null) => {
      Object.assign(state, {
        user, token, refreshToken: refreshToken ?? null,
        tenantId: context?.tenantId ?? user?.tenantId ?? user?.tenant_id ?? null,
        branchId: context?.branchId ?? user?.branchId ?? user?.branch_id ?? null,
        isAuthenticated: true
      });
    }),
    logout: vi.fn(() => Object.assign(state, {
      user: null, token: null, refreshToken: null, tenantId: null, branchId: null,
      roles: [], permissions: [], subscriptionPlan: null, isAuthenticated: false
    }))
  };
  const hook: any = (selector?: (value: any) => unknown) => selector ? selector(state) : state;
  hook.getState = () => state;
  return { state, hook };
});

vi.mock('@/store/authStore', () => ({ useAuthStore: authState.hook }));

const storageValues = new Map<string, string>();
const memoryStorage = {
  getItem: (key: string) => storageValues.get(key) ?? null,
  setItem: (key: string, value: string) => { storageValues.set(key, String(value)); },
  removeItem: (key: string) => { storageValues.delete(key); },
  clear: () => storageValues.clear()
};

const resetState = () => {
  Object.assign(authState.state, {
    user: null, token: null, refreshToken: null, tenantId: null, branchId: null,
    roles: [], permissions: [], subscriptionPlan: null, isAuthenticated: false
  });
  authState.state.login.mockClear();
  authState.state.logout.mockClear();
  storageValues.clear();
};

beforeEach(() => {
  resetState();
  vi.stubGlobal('localStorage', memoryStorage);
  vi.stubGlobal('navigator', { onLine: false });
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TokenProvider logout reset', () => {
  it('clears every legacy and Zustand auth key and makes the session unauthenticated', () => {
    TokenProvider.setSession(
      { id: 'manager-1', role: 'OWNER' } as any,
      'access-manager',
      'refresh-manager'
    );

    expect(TokenProvider.isAuthenticated()).toBe(true);
    storageValues.set('pharma-auth-storage', JSON.stringify({ state: { token: 'persisted-access' } }));
    for (const key of [
      'pharmaflow_token', 'pharmaflow_refresh_token', 'pharmaflow_user',
      'pf_enterprise_auth', 'pharma-auth-storage'
    ]) expect(storageValues.has(key)).toBe(true);

    TokenProvider.clearSession();

    for (const key of [
      'pharmaflow_token', 'pharmaflow_refresh_token', 'pharmaflow_user',
      'pf_enterprise_auth', 'pharma-auth-storage'
    ]) expect(storageValues.has(key)).toBe(false);
    expect(authState.state.isAuthenticated).toBe(false);
    expect(TokenProvider.isAuthenticated()).toBe(false);
  });

  it('does not restore a session when refresh resolves after logout', async () => {
    TokenProvider.setSession(
      { id: 'employee-1', role: 'CASHIER' } as any,
      'old-access',
      'old-refresh'
    );

    let resolveFetch!: (value: any) => void;
    vi.mocked(fetch).mockImplementation(() => new Promise((resolve) => {
      resolveFetch = resolve;
    }) as any);

    authState.state.login.mockClear();
    const refresh = TokenProvider.refreshAccessToken();
    await TokenProvider.logout({ revokeOnServer: false });

    resolveFetch({
      ok: true,
      json: async () => ({
        accessToken: 'late-access',
        refreshToken: 'late-refresh',
        user: { id: 'employee-1', role: 'CASHIER' }
      })
    });

    await expect(refresh).rejects.toThrow('STALE_REFRESH_RESPONSE');
    expect(authState.state.login).not.toHaveBeenCalled();
    expect(TokenProvider.isAuthenticated()).toBe(false);
    expect(storageValues.has('pharma-auth-storage')).toBe(false);
  });

  it('does not let an old refresh overwrite a newly established session', async () => {
    TokenProvider.setSession({ id: 'employee-old', role: 'CASHIER' } as any, 'old-access', 'old-refresh');
    let resolveFetch!: (value: any) => void;
    vi.mocked(fetch).mockImplementation(() => new Promise((resolve) => {
      resolveFetch = resolve;
    }) as any);

    const refresh = TokenProvider.refreshAccessToken();
    TokenProvider.setSession({ id: 'manager-new', role: 'OWNER' } as any, 'new-access', 'new-refresh');
    resolveFetch({
      ok: true,
      json: async () => ({
        accessToken: 'stale-access',
        refreshToken: 'stale-refresh',
        user: { id: 'employee-old', role: 'CASHIER' }
      })
    });

    await expect(refresh).rejects.toThrow('STALE_REFRESH_RESPONSE');
    expect(authState.state.user.id).toBe('manager-new');
    expect(authState.state.token).toBe('new-access');
    expect(TokenProvider.getRefreshToken()).toBe('new-refresh');
  });

  it.each([
    { label: 'manager', role: 'OWNER' },
    { label: 'employee', role: 'CASHIER' }
  ])('logs out a $label session identically', async ({ role }) => {
    TokenProvider.setSession({ id: 'user-1', role } as any, 'access', 'refresh');
    await TokenProvider.logout({ revokeOnServer: false });
    expect(authState.state.isAuthenticated).toBe(false);
    expect(authState.state.user).toBeNull();
    expect(TokenProvider.isAuthenticated()).toBe(false);
  });

  it('keeps authentication enabled when localStorage reads throw', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage blocked'); },
      setItem: () => { throw new Error('storage blocked'); },
      removeItem: () => { throw new Error('storage blocked'); }
    });
    expect(() => TokenProvider.isAuthEnabled()).not.toThrow();
    expect(TokenProvider.isAuthEnabled()).toBe(true);
  });

  it('coalesces concurrent logout calls into one server revocation request', async () => {
    TokenProvider.setSession({ id: 'manager-2', role: 'OWNER' } as any, 'access', 'refresh');
    vi.stubGlobal('navigator', { onLine: true });
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    await Promise.all([
      TokenProvider.logout(),
      TokenProvider.logout()
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(TokenProvider.isAuthenticated()).toBe(false);
  });

  it('remains logged out when persisted storage is unavailable or throws', () => {
    TokenProvider.setSession({ id: 'employee-2', role: 'CASHIER' } as any, 'access', 'refresh');
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage blocked'); },
      setItem: () => { throw new Error('storage blocked'); },
      removeItem: () => { throw new Error('storage blocked'); }
    });

    expect(() => TokenProvider.clearSession()).not.toThrow();
    expect(authState.state.isAuthenticated).toBe(false);
    expect(TokenProvider.isAuthenticated()).toBe(false);
  });

  it('does not recreate a session when auth storage is absent', () => {
    TokenProvider.setSession({ id: 'employee-3', role: 'CASHIER' } as any, 'access', 'refresh');
    TokenProvider.clearSession();
    storageValues.delete('pharma-auth-storage');

    expect(TokenProvider.getCurrentSession().user).toBeNull();
    expect(TokenProvider.getAccessToken()).toBeNull();
    expect(TokenProvider.isAuthenticated()).toBe(false);
  });

  it('keeps Dexie business data outside the logout implementation', () => {
    const source = readFileSync(new URL('./tokenProvider.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bdb\.(?:delete|deleteDatabase|close|sales|purchases|customers|suppliers|products|stock)\b/);
    expect(source).toContain('Business data in Dexie / IndexedDB is intentionally never touched.');
  });

  it('calls the supplied blockade onLogout callback exactly once', async () => {
    const onLogout = vi.fn();
    const handler = createSubscriptionBlockadeLogoutHandler(onLogout);
    handler();
    handler();
    await vi.waitFor(() => expect(onLogout).toHaveBeenCalledOnce());
  });

  it('uses only the fallback logout when no parent callback is supplied', async () => {
    const fallbackLogout = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { location: { hash: '#/blocked' } });
    const handler = createSubscriptionBlockadeLogoutHandler(undefined, fallbackLogout);
    handler();
    handler();
    await vi.waitFor(() => expect(fallbackLogout).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect((window as any).location.hash).toBe('#/login'));
  });

  it('provides a single visible blockade logout action and routes through the parent callback when supplied', () => {
    const widget = readFileSync(
      new URL('../../features/saas/components/SubscriptionWidgets.tsx', import.meta.url),
      'utf8'
    );
    const app = readFileSync(new URL('../../app/App.tsx', import.meta.url), 'utf8');
    expect(widget).toContain('تسجيل الخروج والعودة لصفحة الدخول');
    expect(widget).toContain('if (onLogout)');
    expect(widget).toContain('return;');
    expect(widget).toContain('TokenProvider.logout()');
    expect(app).toContain('onLogout={handleSubscriptionLogout}');
    expect(app).toContain("window.location.hash = '#/login'");
  });

  it('checks authentication before rendering subscription and onboarding gates', () => {
    const app = readFileSync(new URL('../../app/App.tsx', import.meta.url), 'utf8');
    const authGuard = app.indexOf('if (!TokenProvider.isAuthenticated() || !user || !accessToken');
    const saasGate = app.indexOf('<SubscriptionOnboardingModal');
    expect(authGuard).toBeGreaterThan(-1);
    expect(saasGate).toBeGreaterThan(authGuard);
    expect(app).toContain('if (loading || !isReady)');
  });
});
