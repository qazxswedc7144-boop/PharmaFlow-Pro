import { describe, expect, it } from 'vitest';
import { getOpenTenantPermissionKeys, resolveTenantAccessMode } from './tenant-access-mode.js';

describe('tenant access mode', () => {
  it('keeps the initial single-user tenant open with one initial branch', () => {
    expect(resolveTenantAccessMode({
      tenantRole: 'TENANT_ADMIN',
      tenantUserCount: 1,
      branchCount: 1
    })).toBe('SINGLE_USER');
  });

  it('switches to RBAC as soon as another active tenant user is added', () => {
    expect(resolveTenantAccessMode({
      tenantRole: 'STAFF',
      tenantUserCount: 2,
      branchCount: 1
    })).toBe('RBAC');
  });

  it('switches to RBAC when an additional branch is created', () => {
    expect(resolveTenantAccessMode({
      tenantRole: 'TENANT_ADMIN',
      tenantUserCount: 1,
      branchCount: 2
    })).toBe('RBAC');
  });

  it('keeps an OWNER tenant-wide regardless of staff or branch count', () => {
    expect(resolveTenantAccessMode({
      tenantRole: 'OWNER',
      tenantUserCount: 8,
      branchCount: 5
    })).toBe('OWNER');
  });

  it('keeps the persisted primary tenant owner open after staff and branches are added', () => {
    expect(resolveTenantAccessMode({
      tenantRole: 'TENANT_ADMIN',
      isTenantOwner: true,
      tenantUserCount: 8,
      branchCount: 5
    })).toBe('OWNER');
  });
});

describe('open tenant permissions', () => {
  const tenantKeys = ['sales.invoice.view', 'purchases.invoice.view', 'inventory.product.view', 'accounting.journal.view', 'reports.view'];

  it('enables all tenant sections for the initial single-user tenant', () => {
    const mode = resolveTenantAccessMode({ tenantRole: 'TENANT_ADMIN', tenantUserCount: 1, branchCount: 1 });
    expect(getOpenTenantPermissionKeys(mode, tenantKeys)).toEqual(tenantKeys);
  });

  it('keeps restricted employees on explicit RBAC grants after another user is added', () => {
    const mode = resolveTenantAccessMode({ tenantRole: 'STAFF', tenantUserCount: 2, branchCount: 1 });
    expect(getOpenTenantPermissionKeys(mode, tenantKeys)).toEqual([]);
  });

  it('never grants wildcard or platform permissions in open tenant mode', () => {
    const mode = resolveTenantAccessMode({ tenantRole: 'OWNER', tenantUserCount: 4, branchCount: 3 });
    expect(getOpenTenantPermissionKeys(mode, [...tenantKeys, '*', 'platform.tenants.manage', 'system.admin_reset'])).toEqual(tenantKeys);
  });
});
