import type { PermissionDefinition } from '../types';
import { isProtectedPermissionKey } from './permissionMatrix.service';

export function filterRolePermissions(permissions: PermissionDefinition[], searchQuery: string): PermissionDefinition[] {
  const query = searchQuery.trim().toLocaleLowerCase();
  return permissions.filter((permission) =>
    !isProtectedPermissionKey(permission.key) &&
    (!query || [permission.key, permission.description, permission.module, permission.action]
      .some((value) => String(value || '').toLocaleLowerCase().includes(query))),
  );
}
