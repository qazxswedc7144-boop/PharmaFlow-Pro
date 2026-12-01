import type { TenantUserItem } from '@/features/organization/types';

type OrganizationUsersTransport = {
  get: (url: string) => Promise<{ data?: unknown }>;
};

export async function fetchOrganizationUsers(transport: OrganizationUsersTransport): Promise<TenantUserItem[]> {
  const response = await transport.get('/api/organization/users');
  if (!Array.isArray(response?.data)) {
    throw new Error('INVALID_ORGANIZATION_USERS_RESPONSE');
  }
  return response.data as TenantUserItem[];
}
