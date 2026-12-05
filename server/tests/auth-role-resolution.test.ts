import { describe, expect, it } from 'vitest';
import { resolveAuthenticatedRole } from '../services/auth/tenant-session-role.js';

describe('authenticated role resolution', () => {
  it('uses the legacy global role for STAFF only when exactly one membership exists', () => {
    expect(resolveAuthenticatedRole('ADMIN', 'STAFF', 1)).toBe('ADMIN');
    expect(resolveAuthenticatedRole('CASHIER', 'STAFF', 2)).toBe('STAFF');
    expect(resolveAuthenticatedRole('CASHIER', 'STAFF', 3)).toBe('STAFF');
  });

  it('always uses an explicit operational tenant role regardless of membership count', () => {
    expect(resolveAuthenticatedRole('CASHIER', 'ACCOUNTANT', 1)).toBe('ACCOUNTANT');
    expect(resolveAuthenticatedRole('ADMIN', 'ACCOUNTANT', 2)).toBe('ACCOUNTANT');
  });

  it.each(['PLATFORM_OWNER', 'SUPER_ADMIN'])('preserves global %s identity without converting it to a tenant role', (platformRole) => {
    expect(resolveAuthenticatedRole(platformRole, 'TENANT_ADMIN', 1)).toBe(platformRole);
  });

  it('rejects platform-only values stored as a tenant membership role', () => {
    expect(resolveAuthenticatedRole('CASHIER', 'PLATFORM_OWNER', 1)).toBeNull();
    expect(resolveAuthenticatedRole('CASHIER', 'SUPER_ADMIN', 2)).toBeNull();
  });

  it('fails closed when the tenant membership role is missing', () => {
    expect(resolveAuthenticatedRole('CASHIER', null, 1)).toBeNull();
    expect(resolveAuthenticatedRole('CASHIER', '', 1)).toBeNull();
  });
});
