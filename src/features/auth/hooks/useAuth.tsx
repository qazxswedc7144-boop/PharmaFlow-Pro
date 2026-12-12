import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import posthog from 'posthog-js';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { configurationService } from '@/services/config/configurationService';
import { useAuthStore } from '@/store/authStore';
import { isAuthRequestContextCurrent } from '@/features/auth/utils/authContextRequestGuard';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { User } from '@/types/auth.types';
import { db, upgradeOwnLegacyPassword } from '@/core/db';
import { hashLocalPassword, verifyLocalPassword } from '@features/auth/services/localPasswordService';
import { cleanupLegacyLocalSyncRecords } from '@features/sync/legacySyncCleanup';
import { appLockService } from '@/services/AppLockService';

interface AuthContextType {
  user: User | null;
  profile: {
    id: string;
    name: string;
    role: string;
    email: string;
    tenantId: string | null;
  } | null;
  accessToken: string | null;
  refreshTokenState: string | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<{ user: User; accessToken: string }>;
  logout: () => Promise<void>;
  refreshToken: () => Promise<string>;
  signInWithEmail: () => Promise<{ data: { user: null }; error: null }>;
  refreshProfile: () => Promise<void>;
  signOut: () => Promise<void>;
  authenticationEnabled: boolean;
  setAuthenticationEnabled: (enabled: boolean) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AUTHENTICATION_CONFIG_KEY = 'system.auth_enabled';

export function shouldRejectAuthenticationDisable(requestedEnabled: boolean): boolean {
  return import.meta.env.PROD && !requestedEnabled;
}

const BYPASS_USER: User = {
  id: "local-admin",
  user_id: "local-admin",
  Role: "Admin",
  User_Name: "Administrator",
  User_Email: "admin@admin.com",
  tenant_id: "local-tenant-01",
  Is_Active: true
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authenticationEnabled, setAuthenticationEnabledState] = useState<boolean>(() => {
    return TokenProvider.resolveAuthenticationEnabled(TokenProvider.isAuthEnabled());
  });

  const [user, setUser] = useState<User | null>(() => {
    if (!TokenProvider.isAuthEnabled()) {
      return BYPASS_USER;
    }
    return TokenProvider.getCurrentSession().user;
  });

  const [accessToken, setAccessToken] = useState<string | null>(() => {
    if (!TokenProvider.isAuthEnabled()) {
      return 'local-admin-token';
    }
    return TokenProvider.getAccessToken();
  });

  const [refreshTokenState, setRefreshTokenState] = useState<string | null>(() => {
    if (!TokenProvider.isAuthEnabled()) {
      return 'local-admin-refresh-token';
    }
    return TokenProvider.getRefreshToken();
  });

  const [loading, setLoading] = useState(false);
  const activeTenantId = useAuthStore((state) => state.tenantId);
  const activeBranchId = useAuthStore((state) => state.branchId);

  // Sync state when authStore changes
  useEffect(() => {
    const unsubscribe = useAuthStore.subscribe(() => {
      if (TokenProvider.isAuthEnabled()) {
        const session = TokenProvider.getCurrentSession();
        setUser(session.user);
        setAccessToken(session.token);
        setRefreshTokenState(session.refreshToken);
      }
    });
    return () => unsubscribe();
  }, []);

  // Remove stale local bypass artifacts before synchronizing persisted configuration.
  useEffect(() => {
    TokenProvider.clearLocalBypassArtifacts();
  }, []);

  // Load and sync authenticationEnabled status from configurationService on mount
  useEffect(() => {
    const syncConfig = async () => {
      try {
        const isEnabled = await configurationService.get<boolean>(AUTHENTICATION_CONFIG_KEY);
        if (import.meta.env.PROD) {
          // Never allow persisted tenant/device settings to disable production authentication.
          setAuthenticationEnabledState(TokenProvider.resolveAuthenticationEnabled(false));
          configurationService.set('pharmaflow_auth_enabled', 'true').catch(() => {});
          if (isEnabled !== true) {
            configurationService.set(AUTHENTICATION_CONFIG_KEY, true).catch(() => {});
          }
          TokenProvider.clearLocalBypassArtifacts();
          return;
        }

        if (isEnabled !== undefined && isEnabled !== null) {
          setAuthenticationEnabledState(isEnabled);
          configurationService.set('pharmaflow_auth_enabled', isEnabled ? 'true' : 'false').catch(() => {});
          if (!isEnabled) {
            setUser(BYPASS_USER);
            setAccessToken('local-admin-token');
            setRefreshTokenState('local-admin-refresh-token');
            TokenProvider.setSession(BYPASS_USER, 'local-admin-token', 'local-admin-refresh-token');
          }
        }
      } catch (e) {
        console.error("Failed to load authenticationEnabled from configurationService:", e);
      }
    };
    syncConfig();
  }, []);

  useEffect(() => {
    let cancelled = false;

    const requestContext = {
      tenantId: activeTenantId,
      branchId: activeBranchId,
      token: accessToken,
    };

    const isCurrentContext = () => {
      return isAuthRequestContextCurrent(
        useAuthStore.getState(),
        requestContext,
        cancelled
      );
    };

    const loadTrustedAuthorizationContext = async () => {
      const currentUser = user as any;
      const userId = currentUser?.id || currentUser?.user_id;
      const offlineOnly =
        Boolean(currentUser?.offlineOnly) ||
        Boolean(accessToken?.startsWith('offline-local-'));

      useAuthStore.getState().setServerPermissions([], false);
      useAuthStore.getState().setActiveBranches([], false);

      if (
        !authenticationEnabled ||
        !userId ||
        !accessToken ||
        offlineOnly ||
        accessToken === 'local-admin-token'
      ) {
        if (isCurrentContext()) {
          useAuthStore.getState().setServerPermissions([], true);
          useAuthStore.getState().setActiveBranches([], true);
        }
        return;
      }

      let verifiedBranchId: string;
      let verifiedBranchIds: string[];
      try {
        // Resolve the branch from the authenticated server session. Do not
        // infer membership from an unverified tenant-wide branch listing.
        const branchResponse: any = await unifiedTransport.get(
          '/api/auth/branch-context'
        );
        const branch = branchResponse?.data;

        if (
          !branch ||
          typeof branch.id !== 'string' ||
          branch.id.length === 0 ||
          branch.isActive !== true
        ) {
          throw new Error('INVALID_VERIFIED_BRANCH_CONTEXT');
        }

        if (!isCurrentContext()) return;

        verifiedBranchId = branch.id;
        if (activeBranchId !== verifiedBranchId) {
          // The server may reconcile one stale branch selection only when
          // exactly one active membership exists. Update context and reload.
          useAuthStore.getState().setTenantContext({ branchId: verifiedBranchId });
          return;
        }

        const branchListResponse: any = await unifiedTransport.get(
          '/api/auth/branches'
        );
        const branchList = branchListResponse?.data;
        if (!Array.isArray(branchList)) {
          throw new Error('INVALID_ASSIGNED_BRANCH_LIST');
        }
        verifiedBranchIds = branchList
          .map((branch: any) => branch?.id)
          .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
        if (!verifiedBranchIds.includes(verifiedBranchId)) {
          throw new Error('VERIFIED_BRANCH_NOT_IN_ASSIGNED_BRANCH_LIST');
        }
      } catch (error) {
        console.warn(
          '[Auth] Verified branch context unavailable; access remains closed:',
          error
        );

        if (isCurrentContext()) {
          useAuthStore.getState().setServerPermissions([], true);
          useAuthStore.getState().setActiveBranches([], true);
        }
        return;
      }

      try {
        const effectivePermissionsUrl =
          '/api/rbac/users/' +
          encodeURIComponent(String(userId)) +
          '/effective-permissions?branchId=' +
          encodeURIComponent(verifiedBranchId);
        const response: any = await unifiedTransport.get(effectivePermissionsUrl);
        const effectivePermissions = response?.data?.effectivePermissions;

        if (!Array.isArray(effectivePermissions)) {
          throw new Error('INVALID_EFFECTIVE_PERMISSION_PAYLOAD');
        }

        if (!isCurrentContext()) return;

        useAuthStore.getState().setServerPermissions(effectivePermissions, true);
        // Only the branch returned by the authenticated branch-context
        // endpoint is considered locally accessible in this session.
        useAuthStore.getState().setActiveBranches(verifiedBranchIds, true);
      } catch (error) {
        console.warn(
          '[Auth] Effective permissions unavailable; access remains closed:',
          error
        );

        if (isCurrentContext()) {
          useAuthStore.getState().setServerPermissions([], true);
          useAuthStore.getState().setActiveBranches([], true);
        }
      }
    };

    void loadTrustedAuthorizationContext();

    return () => {
      cancelled = true;
    };
  }, [
    user?.id,
    (user as any)?.user_id,
    user?.tenantId,
    user?.tenant_id,
    activeTenantId,
    activeBranchId,
    accessToken,
    authenticationEnabled,
  ]);

  // PostHog identity: identify when a real authenticated user is known, reset when they go away.
  const identifiedUserIdRef = useRef<string | null>(null);
  const identityUserId = user?.id || (user as any)?.user_id || null;
  useEffect(() => {
    if (!posthog.__loaded) return;
    const isRealUser =
      Boolean(identityUserId) &&
      authenticationEnabled &&
      accessToken !== 'local-admin-token' &&
      identityUserId !== BYPASS_USER.id;

    if (isRealUser && user) {
      const distinctId = String(identityUserId);
      if (identifiedUserIdRef.current === distinctId) return;
      if (identifiedUserIdRef.current) posthog.reset();
      posthog.identify(distinctId, {
        email: user.User_Email || user.email || undefined,
        name: user.User_Name || user.fullName || user.username || undefined,
        role: user.Role || user.role || undefined,
        tenant_id: user.tenant_id || user.tenantId || undefined,
      });
      identifiedUserIdRef.current = distinctId;
    } else if (identifiedUserIdRef.current) {
      posthog.reset();
      identifiedUserIdRef.current = null;
    }
  }, [identityUserId, authenticationEnabled, accessToken]);

  const logout = useCallback(async () => {
    appLockService.clearPasswordCredential();
    setLoading(true);
    try {
      await TokenProvider.logout({ revokeOnServer: TokenProvider.isAuthEnabled() });
    } finally {
      setAccessToken(null);
      setRefreshTokenState(null);
      setUser(null);
      setLoading(false);
    }
  }, []);

  const refreshToken = useCallback(async (): Promise<string> => {
    try {
      const newAccess = await TokenProvider.refreshAccessToken();
      const session = TokenProvider.getCurrentSession();
      setAccessToken(newAccess);
      setRefreshTokenState(session.refreshToken);
      setUser(session.user);
      return newAccess;
    } catch (err) {
      await logout();
      throw err;
    }
  }, [logout]);

  const login = useCallback(async (username: string, password: string) => {
    const previousTenantId = TokenProvider.getCurrentSession().tenantId || useAuthStore.getState().tenantId;
    TokenProvider.clearSession();
    appLockService.clearPasswordCredential();
    setUser(null);
    setAccessToken(null);
    setRefreshTokenState(null);
    setLoading(true);
    try {
      const response: any = await unifiedTransport.post('/api/auth/login', { username, password });
      const data = response?.data || response || {};
      const access = data.accessToken || data.token;
      const refresh = data.refreshToken || null;
      const rawUser = data.user;
      if (!access || !rawUser || typeof rawUser !== 'object') throw new Error('INVALID_AUTH_RESPONSE');
      const u = rawUser as any;
      const activeStatus = u.Is_Active ?? u.isActive ?? u.active ?? true;
      const authenticatedUser = {
        ...rawUser,
        Is_Active: activeStatus,
        isActive: activeStatus,
      };

      if (TokenProvider.isProductionLocalBypass(authenticatedUser, access, refresh)) {
        throw new Error('INVALID_AUTH_RESPONSE');
      }
      TokenProvider.setSession(authenticatedUser, access, refresh);
      await appLockService.setPasswordCredential(password);
      cleanupLegacyLocalSyncRecords().catch(error => console.warn('[SYNC CLEANUP] Legacy local cleanup skipped:', error));

      configurationService.set('pharmaflow_auth_enabled', 'true').catch(() => {});
      setAuthenticationEnabledState(true);

      setAccessToken(access);
      setRefreshTokenState(refresh);
      setUser(authenticatedUser);

      return { user: authenticatedUser, accessToken: access };
    } catch (err: any) {
      const networkMessage = String(err?.message || '');
      const isNetworkFailure = !err?.response && !err?.status && (
        (typeof navigator !== 'undefined' && !navigator.onLine) ||
        /network error|failed to fetch|fetch failed|econn|etimedout|timeout/i.test(networkMessage)
      );

      if (isNetworkFailure) {
        try {
          // Local PBKDF2 credentials are an offline-only fallback. They are never
          // sent to the API and cannot be used as an online bearer credential.
          const currentTenantId = previousTenantId || TokenProvider.getCurrentSession().tenantId || useAuthStore.getState().tenantId;
          if (!currentTenantId) {
            throw new Error('OFFLINE_LOGIN_REQUIRES_TENANT: لا توجد مؤسسة محفوظة وآمنة لتسجيل الدخول دون اتصال.');
          }
          const candidates = await db.users
            .where('tenantId').equals(currentTenantId)
            .filter((candidate: any) =>
              candidate?.username === username.trim() &&
              candidate.status !== 'inactive' && candidate.isActive !== false
            )
            .toArray();

          // The lookup is scoped to the previously selected tenant; duplicate
          // usernames within that tenant still fail closed.
          if (candidates.length === 1) {
            const localUser = candidates[0] as any;
            const verified = await verifyLocalPassword(password, localUser.passwordHash, localUser.password);
            if (verified.valid) {
              const {
                password: _legacyPassword,
                passwordHash: _passwordHash,
                ...safeUser
              } = localUser;
              const offlineUser = {
                ...safeUser,
                id: String(localUser.id),
                user_id: String(localUser.id),
                username: localUser.username,
                role: localUser.role || 'NO_ACCESS',
                Role: localUser.role || 'NO_ACCESS',
                tenantId: localUser.tenantId,
                tenant_id: localUser.tenantId,
                branchId: localUser.branchId || localUser.branch || null,
                offlineOnly: true
              } as User;
              const randomBytes = crypto.getRandomValues(new Uint8Array(18));
              const offlineToken = `offline-local-${Array.from(randomBytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
              await appLockService.setPasswordCredential(password);
              TokenProvider.setSession(offlineUser, offlineToken, null, {
                tenantId: String(localUser.tenantId),
                branchId: localUser.branchId || localUser.branch || null
              });
              if (verified.needsUpgrade) {
                try {
                  const upgradedHash = await hashLocalPassword(password);
                  await upgradeOwnLegacyPassword(String(localUser.id), String(localUser.tenantId), password, upgradedHash);
                } catch (upgradeError) {
                  TokenProvider.clearSession();
                  throw upgradeError;
                }
              }
              cleanupLegacyLocalSyncRecords().catch(error => console.warn('[SYNC CLEANUP] Legacy local cleanup skipped:', error));
              setAccessToken(offlineToken);
              setRefreshTokenState(null);
              setUser(offlineUser);
              setAuthenticationEnabledState(true);
              configurationService.set('pharmaflow_auth_enabled', 'true').catch(() => {});
              return { user: offlineUser, accessToken: offlineToken };
            }
          }
        } catch (offlineError) {
          console.warn('[Auth] Offline credential verification failed:', offlineError);
        }
      }

      const msg = err.response?.data?.message || err.message || 'Login failed';
      throw new Error(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  const signInWithEmail = useCallback(async () => {
    return { data: { user: null }, error: null };
  }, []);

  const refreshProfile = useCallback(async () => {}, []);

  const setAuthenticationEnabled = useCallback(async (enabled: boolean) => {
    if (shouldRejectAuthenticationDisable(enabled)) {
      setAuthenticationEnabledState(TokenProvider.resolveAuthenticationEnabled(false));
      configurationService.set('pharmaflow_auth_enabled', 'true').catch(() => {});
      try {
        await configurationService.set(AUTHENTICATION_CONFIG_KEY, true);
      } catch (e) {
        console.error("Failed to enforce production authentication setting:", e);
      }
      TokenProvider.clearLocalBypassArtifacts();
      return;
    }

    configurationService.set('pharmaflow_auth_enabled', enabled ? 'true' : 'false').catch(() => {});
    setAuthenticationEnabledState(enabled);

    try {
      await configurationService.set(AUTHENTICATION_CONFIG_KEY, enabled);
    } catch (e) {
      console.error("Failed to persist authenticationEnabled in configurationService:", e);
    }

    if (!enabled) {
      appLockService.clearPasswordCredential();
      setUser(BYPASS_USER);
      setAccessToken('local-admin-token');
      setRefreshTokenState('local-admin-refresh-token');
      TokenProvider.setSession(BYPASS_USER, 'local-admin-token', 'local-admin-refresh-token');
    } else {
      setUser(null);
      setAccessToken(null);
      setRefreshTokenState(null);
      TokenProvider.clearSession();
    }
  }, []);

  // Derived profile structure for backward compatibility
  const profile = user ? {
    id: user.id || (user as any).user_id || '',
    name: user.User_Name || user.fullName || user.username || (user as any).name || '',
    role: user.Role || user.role || (user as any).Role_Type || 'USER',
    email: user.User_Email || user.email || '',
    tenantId: user.tenant_id || user.tenantId || null
  } : null;

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        accessToken,
        refreshTokenState,
        loading,
        login,
        logout,
        refreshToken,
        signInWithEmail,
        refreshProfile,
        signOut: logout,
        authenticationEnabled,
        setAuthenticationEnabled
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}


