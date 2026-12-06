import React, { useEffect } from 'react';
import { Permission } from '@/types';
import { useAuth } from '@features/auth/hooks/useAuth';
import { useAuthStore } from '@/store/authStore';
import LoginPage from '@features/auth/pages/LoginPage';
import { useUIStore } from '@/store/useUIStore';

interface ProtectedRouteProps {
  children: React.ReactNode;
  permission?: Permission;
}

/** Shared route gate. Unauthorized content is never rendered; denial is a toast. */
export const ProtectedRoute: React.FC<ProtectedRouteProps> = ({ children, permission }) => {
  const { user, accessToken, loading } = useAuth();
  const permissionsLoaded = useAuthStore((state) => state.permissionsLoaded);
  const hasEffectivePermission = useAuthStore((state) => state.hasPermission);
  const addToast = useUIStore((state) => state.addToast);
  const authenticated = !!(user && accessToken && user.Is_Active !== false);
  const permitted = !permission || (permissionsLoaded && hasEffectivePermission(permission));

  useEffect(() => {
    if (loading || !authenticated || !permissionsLoaded || permitted) return;
    addToast('لا توجد صلاحية', 'error');
    window.history.replaceState(null, '', '#/dashboard');
  }, [loading, authenticated, permissionsLoaded, permitted, addToast]);

  if (loading || (permission && !permissionsLoaded)) return null;
  if (!authenticated) return <LoginPage onSuccess={() => { window.location.hash = '#/dashboard'; }} />;
  if (!permitted) return null;
  return <>{children}</>;
};

export default ProtectedRoute;
