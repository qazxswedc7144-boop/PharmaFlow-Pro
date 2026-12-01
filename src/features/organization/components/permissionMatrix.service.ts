import type { RoleItem } from '../types';
type RoleUpdateTransport = { put: (url: string, body: Record<string, unknown>) => Promise<unknown> };
export const isProtectedPermissionKey = (key: string): boolean => key === '*' || key.startsWith('platform.') || key === 'system.admin_reset';
export async function saveRolePermissions(role: RoleItem, permissionKeys: string[], assignablePermissionKeys: string[], transport: RoleUpdateTransport): Promise<void> {
  if (role.isSystemRole) throw new Error('SYSTEM_ROLE_PROTECTED');
  if (!Array.isArray(permissionKeys) || !Array.isArray(assignablePermissionKeys)) throw new Error('INVALID_PERMISSION_SELECTION');
  const assignable = new Set(assignablePermissionKeys);
  const uniqueKeys = Array.from(new Set(permissionKeys));
  if (uniqueKeys.some((key) => typeof key !== 'string' || isProtectedPermissionKey(key) || !assignable.has(key))) throw new Error('PERMISSION_NOT_ASSIGNABLE');
  await transport.put(`/api/rbac/roles/${encodeURIComponent(role.id)}`, { name: role.name, description: role.description || '', permissions: uniqueKeys });
}
