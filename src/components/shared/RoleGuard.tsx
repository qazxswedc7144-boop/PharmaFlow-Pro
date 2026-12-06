import React, { useEffect } from 'react';
import { Permission } from '@/types';
import { useAuth } from '@features/auth/hooks/useAuth';
import { useAuthStore } from '@/store/authStore';
import { useUIStore } from '@/store/useUIStore';

interface RoleGuardProps {
  children: React.ReactNode;
  permission?: Permission;
  fallback?: React.ReactNode;
  hideOnFailure?: boolean;
}

/** Permission guard that never renders a denial page or protected child on failure. */
const RoleGuard: React.FC<RoleGuardProps> = ({ children, permission }) => {
  const { loading } = useAuth();
  const permissionsLoaded = useAuthStore((state) => state.permissionsLoaded);
  const hasEffectivePermission = useAuthStore((state) => state.hasPermission);
  const addToast = useUIStore((state) => state.addToast);
  const permitted = !permission || (permissionsLoaded && hasEffectivePermission(permission));

  useEffect(() => {
    if (loading || !permissionsLoaded || permitted) return;
    addToast('لا توجد صلاحية', 'error');
    window.history.replaceState(null, '', '#/dashboard');
  }, [loading, permissionsLoaded, permitted, addToast]);

  if (loading || (permission && !permissionsLoaded) || !permitted) return null;
  return <>{children}</>;
};

export default RoleGuard;
