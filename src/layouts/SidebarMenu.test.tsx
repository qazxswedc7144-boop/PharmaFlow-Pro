import { describe, expect, it } from 'vitest';
import { shouldShowSaaSPortalLink } from './SidebarMenu';

describe('SaaS sidebar entry visibility', () => {
  it('shows the SaaS portal only for PLATFORM_OWNER profiles', () => {
    expect(shouldShowSaaSPortalLink({ role: 'PLATFORM_OWNER' })).toBe(true);
    expect(shouldShowSaaSPortalLink({ Role: 'PLATFORM_OWNER' })).toBe(true);
  });

  it.each([
    { role: 'TENANT_ADMIN' },
    { role: 'BRANCH_MANAGER' },
    { role: 'CASHIER' },
    { role: undefined },
    null,
    {},
  ])('hides the SaaS portal for non-platform or untrusted profiles', (profile) => {
    expect(shouldShowSaaSPortalLink(profile)).toBe(false);
  });
});
