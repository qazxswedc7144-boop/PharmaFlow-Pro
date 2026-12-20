// src/services/auth/tokenProvider.ts
import { useAuthStore } from '@/store/authStore';
import { User, AuthSession, AuthHeaders, TenantAuthContext } from '@/types/auth.types';

export class TokenProvider {
  private static refreshPromise: Promise<string> | null = null;
  private static refreshAbortController: AbortController | null = null;
  private static sessionEpoch = 0;
  private static logoutPromise: Promise<void> | null = null;

  /**
   * Retrieves active access token from the canonical authStore (with storage fallback)
   */
  public static getAccessToken(): string | null {
    const storeToken = useAuthStore.getState().token;
    if (storeToken) {
      if (import.meta.env.PROD && storeToken.startsWith('local-')) return null;
      return storeToken;
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem('pharmaflow_token');
        return import.meta.env.PROD && stored?.startsWith('local-') ? null : stored;
      }
    } catch {
      // Storage may be blocked; never infer a session from inaccessible persisted data.
    }
    return null;
  }

  /**
   * Retrieves active refresh token
   */
  public static getRefreshToken(): string | null {
    const storeRefresh = useAuthStore.getState().refreshToken;
    if (storeRefresh) {
      if (import.meta.env.PROD && storeRefresh.startsWith('local-')) return null;
      return storeRefresh;
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem('pharmaflow_refresh_token');
        return import.meta.env.PROD && stored?.startsWith('local-') ? null : stored;
      }
    } catch {
      // Storage may be blocked; never infer a refresh credential from inaccessible data.
    }
    return null;
  }

  /** Detect local bypass credentials that must never represent a production session. */
  public static isProductionLocalBypass(
    user: unknown,
    accessToken?: string | null,
    refreshToken?: string | null
  ): boolean {
    const candidate = user as { id?: string; user_id?: string } | null;
    const userId = candidate?.id || candidate?.user_id;
    return import.meta.env.PROD && (
      userId === 'local-admin' ||
      Boolean(accessToken?.startsWith('local-')) ||
      Boolean(refreshToken?.startsWith('local-'))
    );
  }

  /** Production builds must never honor a request to disable authentication. */
  public static resolveAuthenticationEnabled(requested: boolean): boolean {
    return import.meta.env.PROD ? true : requested;
  }

  /**
   * Checks whether auth is explicitly enabled or in local bypass mode
   */
  public static isAuthEnabled(): boolean {
    // Production authentication is mandatory and cannot be disabled by browser storage.
    if (import.meta.env.PROD) return this.resolveAuthenticationEnabled(false);
    try {
      if (typeof localStorage === 'undefined') return true;
      const stored = localStorage.getItem('pharmaflow_auth_enabled');
      if (stored === null) return true;
      return stored === 'true';
    } catch {
      // If storage is blocked, authentication stays enabled (fail closed).
      return true;
    }
  }

  /**
   * Remove only legacy local-bypass artifacts in production. Valid JWT sessions
   * are preserved unless the canonical auth store itself contains a bypass user/token.
   */
  public static clearLocalBypassArtifacts(): void {
    if (!import.meta.env.PROD || typeof localStorage === 'undefined') return;

    const state = useAuthStore.getState();
    const stateUserId = (state.user as any)?.id || (state.user as any)?.user_id;
    const stateHasBypass = stateUserId === 'local-admin' ||
      state.token === 'local-admin-token' || Boolean(state.token?.startsWith('local-')) ||
      state.refreshToken === 'local-admin-refresh-token' || Boolean(state.refreshToken?.startsWith('local-'));

    if (stateHasBypass) {
      this.clearSession();
      try {
        localStorage.setItem('pharmaflow_auth_enabled', 'true');
      } catch {
        // Authentication remains enforced by the production runtime regardless of storage availability.
      }
      return;
    }

    try {
      const access = localStorage.getItem('pharmaflow_token');
      const refresh = localStorage.getItem('pharmaflow_refresh_token');
      if (access?.startsWith('local-')) localStorage.removeItem('pharmaflow_token');
      if (refresh?.startsWith('local-')) localStorage.removeItem('pharmaflow_refresh_token');

      const storedUser = localStorage.getItem('pharmaflow_user');
      let hasBypassUser = false;
      if (storedUser) {
        try {
          const parsed = JSON.parse(storedUser);
          hasBypassUser = parsed?.id === 'local-admin' || parsed?.user_id === 'local-admin';
        } catch {
          // Do not delete an unparseable user record solely because it is unparseable.
        }
      }
      if (hasBypassUser) localStorage.removeItem('pharmaflow_user');

      const legacyAuth = localStorage.getItem('pf_enterprise_auth');
      if (legacyAuth) {
        try {
          const parsed = JSON.parse(legacyAuth);
          const legacyUserId = parsed?.user?.id || parsed?.user?.user_id;
          const hasLegacyBypass = parsed?.accessToken === 'local-admin-token' ||
            parsed?.refreshToken === 'local-admin-refresh-token' ||
            legacyUserId === 'local-admin';
          if (hasLegacyBypass) localStorage.removeItem('pf_enterprise_auth');
        } catch {
          // Preserve unrelated legacy data when its format cannot be verified.
        }
      }

      localStorage.setItem('pharmaflow_auth_enabled', 'true');
    } catch (error) {
      console.warn('[TokenProvider] Failed to clean legacy local bypass artifacts:', error);
    }
  }

  /**
   * Returns current consolidated authentication session
   */
  public static getCurrentSession(): AuthSession {
    const state = useAuthStore.getState();
    const rawToken = state.token || this.getAccessToken();
    const rawRefreshToken = state.refreshToken || this.getRefreshToken();
    const rawUserId = (state.user as any)?.id || (state.user as any)?.user_id;
    const hasProductionBypass = import.meta.env.PROD && (
      rawUserId === 'local-admin' ||
      Boolean(rawToken?.startsWith('local-')) ||
      Boolean(rawRefreshToken?.startsWith('local-'))
    );
    return {
      user: hasProductionBypass ? null : state.user,
      token: hasProductionBypass ? null : rawToken,
      refreshToken: hasProductionBypass ? null : rawRefreshToken,
      tenantId: state.tenantId,
      branchId: state.branchId,
      roles: state.roles,
      permissions: state.permissions,
      subscriptionPlan: state.subscriptionPlan,
      isAuthenticated: hasProductionBypass ? false : state.isAuthenticated,
      isOfflineSession: (typeof navigator !== 'undefined' ? !navigator.onLine : false) || !!(state.user as any)?.offlineOnly
    };
  }

  /**
   * Generates authorization headers for network transports
   */
  public static getAuthHeaders(): AuthHeaders {
    const session = this.getCurrentSession();
    const headers: AuthHeaders = {};

    const offlineOnly = !!(session.user as any)?.offlineOnly;
    if (session.token && !offlineOnly) {
      headers.Authorization = `Bearer ${session.token}`;
    }
    if (!offlineOnly && session.tenantId) {
      headers['x-tenant-id'] = session.tenantId;
    }
    if (!offlineOnly && session.branchId) {
      headers['x-branch-id'] = session.branchId;
    }

    return headers;
  }

  /**
   * Evaluates authentication state
   */
  public static isAuthenticated(): boolean {
    const session = this.getCurrentSession();
    return session.isAuthenticated && !!session.token;
  }

  /**
   * Synchronizes legacy storage keys for backward compatibility
   */
  public static syncLegacyStorageKeys(user: User | null, token: string | null, refreshToken?: string | null): void {
    if (typeof localStorage === 'undefined') return;

    try {
      if (token) {
        localStorage.setItem('pharmaflow_token', token);
      } else {
        localStorage.removeItem('pharmaflow_token');
      }

      if (refreshToken) {
        localStorage.setItem('pharmaflow_refresh_token', refreshToken);
      } else if (refreshToken === null) {
        localStorage.removeItem('pharmaflow_refresh_token');
      }

      if (user) {
        localStorage.setItem('pharmaflow_user', JSON.stringify(user));
        // Sync pf_enterprise_auth for packages/shared/auth-client compatibility
        localStorage.setItem('pf_enterprise_auth', JSON.stringify({
          accessToken: token,
          refreshToken: refreshToken || null,
          user: {
            id: user.id || (user as any).user_id || '',
            username: user.username || (user as any).User_Name || '',
            role: user.role || (user as any).Role || 'CASHIER'
          }
        }));
      } else {
        localStorage.removeItem('pharmaflow_user');
        localStorage.removeItem('pf_enterprise_auth');
      }
    } catch (e) {
      console.warn('[TokenProvider] Failed syncing legacy storage keys:', e);
    }
  }

  /**
   * Atomically updates session in authStore & legacy storage
   */
  public static setSession(
    user: User | null, 
    accessToken: string | null, 
    refreshTokenOrContext?: string | TenantAuthContext | null, 
    context?: TenantAuthContext
  ): void {
    let refreshToken: string | null = null;
    let tenantContext: TenantAuthContext | undefined = context;

    if (typeof refreshTokenOrContext === 'string') {
      refreshToken = refreshTokenOrContext;
    } else if (refreshTokenOrContext && typeof refreshTokenOrContext === 'object') {
      tenantContext = refreshTokenOrContext;
    }

    if (this.isProductionLocalBypass(user, accessToken, refreshToken)) {
      this.clearLocalBypassArtifacts();
      return;
    }

    if (user && accessToken) {
      // A newly established session invalidates every refresh request started by an older session.
      this.sessionEpoch += 1;
      this.refreshAbortController?.abort();
      this.refreshAbortController = null;
      this.refreshPromise = null;
      this.logoutPromise = null;
      useAuthStore.getState().login(user, accessToken, tenantContext, refreshToken);
      this.syncLegacyStorageKeys(user, accessToken, refreshToken);
    } else {
      this.clearSession();
    }
  }

  /**
   * Single-Flight Token Refresh
   * Coalesces concurrent 401s into a single refresh HTTP request
   */
  public static async refreshAccessToken(): Promise<string> {
    if (this.refreshPromise) return this.refreshPromise;

    const requestEpoch = this.sessionEpoch;
    const currentRefresh = this.getRefreshToken();
    if (!currentRefresh) {
      const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
      if (isOffline) return this.getAccessToken() || '';
      await this.logout({ revokeOnServer: false });
      throw new Error('NO_REFRESH_TOKEN');
    }

    const controller = new AbortController();
    this.refreshAbortController = controller;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let request!: Promise<string>;

    request = (async () => {
      try {
        timeoutId = setTimeout(() => controller.abort(), 10000);
        const session = this.getCurrentSession();
        const response = await fetch('/api/auth/refresh', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(session.tenantId ? { 'X-Tenant-ID': session.tenantId } : {}),
            ...(session.branchId ? { 'X-Branch-ID': session.branchId } : {})
          },
          body: JSON.stringify({ refreshToken: currentRefresh }),
          signal: controller.signal
        });

        const data = (await response.json().catch(() => ({}))) || {};
        // Never allow a late refresh response to resurrect a logged-out or replaced session.
        if (requestEpoch !== this.sessionEpoch || controller.signal.aborted) {
          throw new Error('STALE_REFRESH_RESPONSE');
        }

        const newAccess = data.accessToken || data.token;
        const newRefresh = data.refreshToken || currentRefresh;
        const newUser = data.user || useAuthStore.getState().user;

        if (!response.ok || !newAccess || this.isProductionLocalBypass(newUser, newAccess, newRefresh)) {
          throw new Error('INVALID_REFRESH_PAYLOAD');
        }

        if (requestEpoch !== this.sessionEpoch || controller.signal.aborted) {
          throw new Error('STALE_REFRESH_RESPONSE');
        }

        this.refreshAbortController = null;
        this.setSession(newUser, newAccess, newRefresh);
        return newAccess;
      } catch (err: any) {
        if (requestEpoch !== this.sessionEpoch || err?.message === 'STALE_REFRESH_RESPONSE') {
          throw new Error('STALE_REFRESH_RESPONSE');
        }

        const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
        const isNetworkErr = err?.name === 'AbortError' ||
          err?.message?.includes('Network Error') ||
          err?.message?.includes('Failed to fetch');

        if (isOffline || isNetworkErr) {
          console.warn('[TokenProvider] Network unavailable during refresh. Preserving the current session.');
          return this.getAccessToken() || '';
        }

        import('@/core/observability/observabilityService').then(({ observabilityService }) => {
          observabilityService.recordError(err, { feature: 'AUTH' }, 'AUTH', 'WARNING').catch(() => {});
        });

        console.error('[TokenProvider] Refresh token rejected by server:', err?.message || err);
        await this.logout({ revokeOnServer: false });
        throw new Error('AUTH_EXPIRED');
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        if (this.refreshAbortController === controller) this.refreshAbortController = null;
        if (this.refreshPromise === request) this.refreshPromise = null;
      }
    })();

    this.refreshPromise = request;
    return request;
  }

  /**
   * Central Logout
   * Terminates active server session if online, clears authStore & token storage.
   * DOES NOT clear or delete local Dexie business data (Invoices, Customers, Stock).
   */
  public static logout(options?: { revokeOnServer?: boolean }): Promise<void> {
    if (this.logoutPromise) return this.logoutPromise;

    const revokeOnServer = options?.revokeOnServer !== false;
    const currentRefresh = this.getRefreshToken();
    const authHeaders = this.getAuthHeaders();

    // Clear local authority immediately; server revocation is best-effort and must not delay logout.
    this.clearSession();

    let logoutRequest!: Promise<void>;
    logoutRequest = (async () => {
      if (revokeOnServer && currentRefresh && typeof navigator !== 'undefined' && navigator.onLine) {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 5000);
          try {
            await fetch('/api/auth/logout', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...authHeaders
              },
              body: JSON.stringify({ refreshToken: currentRefresh }),
              signal: controller.signal
            }).catch(() => {});
          } finally {
            clearTimeout(timeoutId);
          }
        } catch {
          // Local logout remains authoritative if the server cannot be reached.
        }
      }
    })().finally(() => {
      if (this.logoutPromise === logoutRequest) this.logoutPromise = null;
    });

    this.logoutPromise = logoutRequest;
    return logoutRequest;
  }

  /**
   * Clears in-memory and persisted auth state only.
   * Business data in Dexie / IndexedDB is intentionally never touched.
   */
  public static clearSession(): void {
    this.sessionEpoch += 1;
    this.refreshAbortController?.abort();
    this.refreshAbortController = null;
    this.refreshPromise = null;

    try {
      useAuthStore.getState().logout();
    } catch (error) {
      console.warn('[TokenProvider] Auth store logout encountered a storage error:', error);
    }

    try {
      this.syncLegacyStorageKeys(null, null, null);
    } catch (error) {
      console.warn('[TokenProvider] Could not clear legacy auth keys:', error);
    }

    // Zustand persist writes this key during logout; remove it explicitly afterwards.
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('pharma-auth-storage');
      }
    } catch (error) {
      console.warn('[TokenProvider] Could not remove persisted auth storage:', error);
    }
  }

}
