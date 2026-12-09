// src/services/saas/subscriptionStatusProvider.tsx
import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { 
  SubscriptionEntitlementService, 
  SubscriptionEntitlement 
} from './subscriptionEntitlementService';
import { getCurrentUserSession } from '@/core/db';
import { useAuthStore } from '@/store/authStore';

export function resolveAuthenticatedEntitlementTenantId(
  authState: {
    isAuthenticated?: boolean;
    token?: string | null;
    tenantId?: string | null;
    user?: any;
  },
  session?: { tenantId?: string | null } | null
): string | null {
  const user = authState?.user;
  const isUserActive = user && user.Is_Active !== false && user.isActive !== false;
  const hasSession = Boolean((authState?.isAuthenticated || authState?.token) && isUserActive);
  if (!hasSession) {
    return null;
  }

  const rawTenantId =
    authState?.tenantId ||
    user?.tenantId ||
    user?.tenant_id ||
    session?.tenantId ||
    '';

  const normalized = typeof rawTenantId === 'string' ? rawTenantId.trim() : '';
  return normalized || null;
}

interface SubscriptionContextType {
  entitlement: SubscriptionEntitlement | null;
  loading: boolean;
  refresh: () => Promise<void>;
  isFeatureAllowed: (feature: 'VIEW_DATA' | 'VIEW_REPORTS' | 'EXPORT_DATA' | 'MANAGE_ACCOUNT' | 'VIEW_INVOICES' | 'CREATE_TRANSACTION' | 'SETTINGS_VIEW') => boolean;
}

const SubscriptionContext = createContext<SubscriptionContextType>({
  entitlement: null,
  loading: true,
  refresh: async () => {},
  isFeatureAllowed: () => true
});

export const SubscriptionStatusProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [entitlement, setEntitlement] = useState<SubscriptionEntitlement | null>(null);
  const [loading, setLoading] = useState(true);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const token = useAuthStore((state) => state.token);
  const storeTenantId = useAuthStore((state) => state.tenantId);
  const user = useAuthStore((state) => state.user);

  const activeTenantId = useMemo(
    () =>
      resolveAuthenticatedEntitlementTenantId(
        { isAuthenticated, token, tenantId: storeTenantId, user },
        getCurrentUserSession()
      ),
    [isAuthenticated, token, storeTenantId, user]
  );

  const refresh = useCallback(async () => {
    const liveTenantId = resolveAuthenticatedEntitlementTenantId(
      useAuthStore.getState(),
      getCurrentUserSession()
    );
    if (!liveTenantId) {
      setEntitlement(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const ent = await SubscriptionEntitlementService.getAuthoritativeEntitlement(liveTenantId);
      setEntitlement(ent);
    } catch (e) {
      console.warn('[SubscriptionContext] Error loading entitlement:', e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();

    const handleUpdate = () => {
      void refresh();
    };

    window.addEventListener('saas-usage-updated', handleUpdate);
    window.addEventListener('storage', handleUpdate);

    return () => {
      window.removeEventListener('saas-usage-updated', handleUpdate);
      window.removeEventListener('storage', handleUpdate);
    };
  }, [refresh, activeTenantId]);

  const isFeatureAllowed = useCallback((feature: 'VIEW_DATA' | 'VIEW_REPORTS' | 'EXPORT_DATA' | 'MANAGE_ACCOUNT' | 'VIEW_INVOICES' | 'CREATE_TRANSACTION' | 'SETTINGS_VIEW') => {
    if (!entitlement) return true;
    const readOnlyFeatures = ['VIEW_DATA', 'VIEW_REPORTS', 'EXPORT_DATA', 'MANAGE_ACCOUNT', 'VIEW_INVOICES', 'SETTINGS_VIEW'];
    if (readOnlyFeatures.includes(feature)) return true;
    return !entitlement.isBlocked;
  }, [entitlement]);

  const value = useMemo(() => ({
    entitlement,
    loading,
    refresh,
    isFeatureAllowed
  }), [entitlement, loading, refresh, isFeatureAllowed]);

  return (
    <SubscriptionContext.Provider value={value}>
      {children}
    </SubscriptionContext.Provider>
  );
};

export const useSubscription = () => {
  return useContext(SubscriptionContext);
};
