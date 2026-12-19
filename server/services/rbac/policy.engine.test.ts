import { describe, expect, it } from 'vitest';
import { PolicyEngine } from './policy.engine.js';
import type { UserIdentityContext } from './types.js';

const actor = (
  overrides: Partial<UserIdentityContext> = {}
): UserIdentityContext => ({
  userId: 'actor-1',
  tenantId: 'tenant-a',
  branchId: 'branch-a',
  role: 'STAFF',
  ...overrides
});

describe('PolicyEngine.canManageUser - OWNER hierarchy', () => {
  it('allows OWNER to manage another OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'OWNER' }), 'OWNER')
    ).toBe(true);
  });

  it('allows PLATFORM_OWNER to manage OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'PLATFORM_OWNER' }), 'OWNER')
    ).toBe(true);
  });

  it('allows PLATFORM_OWNER from actor.roles to manage OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ roles: ['PLATFORM_OWNER'] }), 'OWNER')
    ).toBe(true);
  });

  it('denies TENANT_ADMIN from managing OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'TENANT_ADMIN' }), 'OWNER')
    ).toBe(false);
  });

  it('denies ADMIN from managing OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'ADMIN' }), 'OWNER')
    ).toBe(false);
  });

  it('denies non-platform actors from managing PLATFORM_OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'OWNER' }), 'PLATFORM_OWNER')
    ).toBe(false);
  });

  it('allows OWNER to manage TENANT_ADMIN', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'OWNER' }), 'TENANT_ADMIN')
    ).toBe(true);
  });

  it('denies ADMIN from managing TENANT_ADMIN', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'ADMIN' }), 'TENANT_ADMIN')
    ).toBe(false);
  });
});

describe('PolicyEngine.canManageUserInTenant - tenant isolation', () => {
  it('allows OWNER to manage OWNER within the same tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER' }),
        'OWNER',
        'tenant-a'
      )
    ).toBe(true);
  });

  it('denies OWNER from managing OWNER in another tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER' }),
        'OWNER',
        'tenant-b'
      )
    ).toBe(false);
  });

  it('denies TENANT_ADMIN from managing OWNER in the same tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'TENANT_ADMIN' }),
        'OWNER',
        'tenant-a'
      )
    ).toBe(false);
  });

  it('allows PLATFORM_OWNER in actor.role to manage across tenants', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'PLATFORM_OWNER', tenantId: null }),
        'OWNER',
        'tenant-b'
      )
    ).toBe(true);
  });

  it('allows PLATFORM_OWNER in actor.roles to manage across tenants', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'STAFF', roles: ['PLATFORM_OWNER'], tenantId: null }),
        'OWNER',
        'tenant-b'
      )
    ).toBe(true);
  });

  it('denies non-platform actors when actor tenant is missing', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER', tenantId: null }),
        'STAFF',
        'tenant-a'
      )
    ).toBe(false);
  });

  it('denies non-platform actors when target tenant is missing', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER' }),
        'STAFF',
        null
      )
    ).toBe(false);
  });

  it('denies non-platform actors when both tenant IDs are missing', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER', tenantId: null }),
        'STAFF',
        null
      )
    ).toBe(false);
  });

  it('denies ADMIN from managing OWNER even within the same tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'ADMIN' }),
        'OWNER',
        'tenant-a'
      )
    ).toBe(false);
  });
});
