import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { User } from '@/types';
import { canWithEffectivePermissions } from '@/utils/permissions';

export interface TenantAuthContext {
  tenantId?: string | null;
  branchId?: string | null;
  roles?: string[];
  permissions?: string[];
  subscriptionPlan?: string | null;
}

interface AuthState {
  user: User | null;
  token: string | null;
  refreshToken: string | null;
  tenantId: string | null;
  branchId: string | null;
  roles: string[];
  permissions: string[];
  permissionsLoaded: boolean;
  activeBranchIds: string[];
  branchContextLoaded: boolean;
  subscriptionPlan: string | null;
  isAuthenticated: boolean;

  setUser: (user: User | null) => void;
  setTenantContext: (context: TenantAuthContext) => void;
  login: (
    user: User,
    token: string,
    context?: TenantAuthContext,
    refreshToken?: string | null
  ) => void;
  setTokens: (accessToken: string | null, refreshToken?: string | null) => void;
  setServerPermissions: (permissions: string[], loaded?: boolean) => void;
  setActiveBranches: (branchIds: string[], loaded?: boolean) => void;
  logout: () => void;
  hasPermission: (permission: string) => boolean;
  hasAnyPermission: (permissions: string[]) => boolean;
  canAccessBranch: (targetBranchId?: string | null) => boolean;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      refreshToken: null,
      tenantId: null,
      branchId: null,
      roles: [],
      permissions: [],
      permissionsLoaded: false,
      activeBranchIds: [],
      branchContextLoaded: false,
      subscriptionPlan: null,
      isAuthenticated: false,

      setUser: (user) => set((state) => ({
        user,
        tenantId: user?.tenantId || user?.tenant_id || null,
        branchId: user?.branchId || user?.branch_id || null,
        roles: user
          ? ((user as any)?.roles || (user.role ? [user.role] : []))
          : [],
        permissions: [],
        permissionsLoaded: false,
        activeBranchIds: [],
        branchContextLoaded: false,
        subscriptionPlan: user?.subscriptionPlan || null,
        isAuthenticated: user ? state.isAuthenticated : false
      })),

      setTenantContext: (ctx) => set((state) => {
        const tenantId =
          ctx.tenantId !== undefined ? ctx.tenantId : state.tenantId;
        const branchId =
          ctx.branchId !== undefined ? ctx.branchId : state.branchId;

        const tenantChanged = tenantId !== state.tenantId;
        const branchChanged = branchId !== state.branchId;
        const contextChanged = tenantChanged || branchChanged;

        return {
          tenantId,
          branchId,
          roles: ctx.roles !== undefined
            ? ctx.roles
            : (tenantChanged ? [] : state.roles),
          permissions: contextChanged ? [] : state.permissions,
          permissionsLoaded: contextChanged ? false : state.permissionsLoaded,
          activeBranchIds: contextChanged ? [] : state.activeBranchIds,
          branchContextLoaded: contextChanged ? false : state.branchContextLoaded,
          subscriptionPlan: ctx.subscriptionPlan !== undefined
            ? ctx.subscriptionPlan
            : (tenantChanged ? null : state.subscriptionPlan)
        };
      }),

      login: (user, token, context, refreshToken) => set((state) => ({
        user,
        token,
        refreshToken: refreshToken !== undefined
          ? refreshToken
          : state.refreshToken,
        tenantId: context?.tenantId ?? user?.tenantId ?? user?.tenant_id ?? null,
        branchId: context?.branchId ?? user?.branchId ?? user?.branch_id ?? null,
        roles: context?.roles ??
          (user as any)?.roles ??
          (user?.role ? [user.role] : ['CASHIER']),
        permissions: [],
        permissionsLoaded: false,
        activeBranchIds: [],
        branchContextLoaded: false,
        subscriptionPlan:
          context?.subscriptionPlan ?? user?.subscriptionPlan ?? 'ENTERPRISE',
        isAuthenticated: true
      })),

      setServerPermissions: (permissions, loaded = true) => set({
        permissions: Array.isArray(permissions)
          ? permissions.filter(
              (key) =>
                typeof key === 'string' &&
                key.trim().length > 0 &&
                key !== '*'
            )
          : [],
        permissionsLoaded: loaded
      }),

      setActiveBranches: (branchIds, loaded = true) => set({
        activeBranchIds: Array.isArray(branchIds)
          ? [...new Set(
              branchIds.filter(
                (id) => typeof id === 'string' && id.trim().length > 0
              )
            )]
          : [],
        branchContextLoaded: loaded
      }),

      setTokens: (accessToken, refreshToken) => set((state) => ({
        token: accessToken,
        refreshToken: refreshToken !== undefined
          ? refreshToken
          : state.refreshToken,
        isAuthenticated: !!accessToken
      })),

      logout: () => set({
        user: null,
        token: null,
        refreshToken: null,
        tenantId: null,
        branchId: null,
        roles: [],
        permissions: [],
        permissionsLoaded: false,
        activeBranchIds: [],
        branchContextLoaded: false,
        subscriptionPlan: null,
        isAuthenticated: false
      }),

      hasPermission: (permission) => {
        const state = get();
        return canWithEffectivePermissions(
          permission,
          state.permissions,
          state.permissionsLoaded
        );
      },

      hasAnyPermission: (permissions) => {
        const state = get();
        return Array.isArray(permissions) &&
          permissions.some((permission) =>
            canWithEffectivePermissions(
              permission,
              state.permissions,
              state.permissionsLoaded
            )
          );
      },

      canAccessBranch: (targetBranchId) => {
        const state = get();
        if (!targetBranchId || !state.branchId || !state.branchContextLoaded) {
          return false;
        }
        return (
          state.branchId === targetBranchId &&
          state.activeBranchIds.includes(targetBranchId)
        );
      }
    }),
    {
      name: 'pharma-auth-storage',
      version: 3,
      partialize: (state) => ({
        ...state,
        permissions: [],
        permissionsLoaded: false,
        activeBranchIds: [],
        branchContextLoaded: false
      }),
      migrate: (persisted: any) => ({
        ...persisted,
        permissions: [],
        permissionsLoaded: false,
        activeBranchIds: [],
        branchContextLoaded: false
      })
    }
  )
);
