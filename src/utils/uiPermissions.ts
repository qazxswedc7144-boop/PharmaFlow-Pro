import { useAuthStore } from '@/store/authStore';

/**
 * Reactive UI permission check for operational buttons (create / edit / delete).
 * Fail-closed when authenticated & permissions are loaded; allows offline local-only mode.
 */
export function useUiPermissionCheck(): (permission: string) => boolean {
  const permissionsLoaded = useAuthStore((s) => s.permissionsLoaded);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const hasPermission = useAuthStore((s) => s.hasPermission);

  return (permission: string): boolean => {
    if (permissionsLoaded) return hasPermission(permission);
    return !isAuthenticated;
  };
}
