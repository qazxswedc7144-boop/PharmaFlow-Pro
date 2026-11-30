
import React from 'react';
import { Permission } from '@/types';
import { useAuth } from '@features/auth/hooks/useAuth';
import { can } from '@/utils/permissions';

interface RoleGuardProps {
  children: React.ReactNode;
  permission?: Permission | string;
  fallback?: React.ReactNode;
  hideOnFailure?: boolean;
}

/**
 * حارس الصلاحيات: يعرض المحتوى فقط إذا كان المستخدم يملك الإذن المطلوب
 */
const RoleGuard: React.FC<RoleGuardProps> = ({ 
  children, 
  permission, 
  fallback,
  hideOnFailure = false 
}) => {
  const { profile, loading } = useAuth();
  
  if (loading || (permission && profile?.permissionsLoaded !== true)) return <div className="flex min-h-[180px] items-center justify-center text-sm text-slate-500">جاري التحقق من الصلاحيات...</div>;

  const hasAccess = permission ? can(permission, profile?.permissions, profile?.permissionsLoaded === true) : true;

  if (!hasAccess) {
    if (hideOnFailure) return null;
    return (
      fallback || (
        <div className="p-8 bg-red-50 border-2 border-red-100 rounded-[32px] text-center space-y-4">
          <div className="text-4xl">🔒</div>
          <h3 className="text-lg font-black text-red-800">وصول مقيد</h3>
          <p className="text-xs text-red-600 font-bold">عذراً، لا تملك الصلاحيات الكافية للوصول لهذا القسم.</p>
        </div>
      )
    );
  }

  return <>{children}</>;
};

export default RoleGuard;
