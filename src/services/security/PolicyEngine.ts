import { UserRole, Permission } from '@/types';
import { can as canonicalCan, normalizeRole, ROLE_PERMISSIONS as CANONICAL_PERMS } from '@/utils/permissions';

export class PolicyEngine {
  static can(role: UserRole | string, permission: Permission | string, trustedPermissions?: string[], permissionsLoaded = false): boolean {
    void role;
    return canonicalCan(permission, trustedPermissions, permissionsLoaded);
  }

  static getPermissions(role: UserRole | string): Permission[] {
    const norm = normalizeRole(role);
    return (CANONICAL_PERMS[norm] || []) as Permission[];
  }
}

