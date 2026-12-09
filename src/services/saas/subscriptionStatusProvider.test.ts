import { describe, expect, it, vi } from 'vitest';

vi.mock('./subscriptionEntitlementService', () => ({
  SubscriptionEntitlementService: {
    getAuthoritativeEntitlement: vi.fn(),
  },
}));

import { resolveAuthenticatedEntitlementTenantId } from './subscriptionStatusProvider';

describe('resolveAuthenticatedEntitlementTenantId', () => {
  it('returns null when unauthenticated or logged out even if stale session tenantId exists', () => {
    expect(
      resolveAuthenticatedEntitlementTenantId(
        { isAuthenticated: false, token: null, tenantId: null, user: null },
        { tenantId: 'tenant-1' }
      )
    ).toBeNull();
  });

  it('returns null when authenticated user is inactive or missing tenantId', () => {
    expect(
      resolveAuthenticatedEntitlementTenantId(
        {
          isAuthenticated: true,
          token: 'jwt-token',
          tenantId: null,
          user: { id: 'u1', Is_Active: true },
        },
        null
      )
    ).toBeNull();

    expect(
      resolveAuthenticatedEntitlementTenantId(
        {
          isAuthenticated: true,
          token: 'jwt-token',
          tenantId: 'tenant-1',
          user: { id: 'u1', Is_Active: false },
        },
        null
      )
    ).toBeNull();
  });

  it('returns the resolved tenantId when an active authenticated session exists', () => {
    expect(
      resolveAuthenticatedEntitlementTenantId(
        {
          isAuthenticated: true,
          token: 'jwt-token',
          tenantId: 'tenant-1',
          user: { id: 'u1', Is_Active: true },
        },
        null
      )
    ).toBe('tenant-1');

    expect(
      resolveAuthenticatedEntitlementTenantId(
        {
          isAuthenticated: false,
          token: 'jwt-token',
          tenantId: null,
          user: { id: 'u1', tenant_id: 'tenant-legacy', isActive: true },
        },
        null
      )
    ).toBe('tenant-legacy');
  });
});
