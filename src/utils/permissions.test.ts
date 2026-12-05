import { describe, expect, it } from 'vitest';

import {
  can,
  canAny,
  canAll,
  canWithEffectivePermissions,
  hasPermission,
  resolveCanonicalPermission,
  ROLE_PERMISSIONS,
} from './permissions';

describe('Tenant permission helpers - Phase 3', () => {
  it('does not assign wildcard permissions to platform_owner tenant role', () => {
    expect(ROLE_PERMISSIONS.platform_owner).not.toContain('*');
    expect(can('platform_owner', 'sales.invoice.create')).toBe(false);
  });

  it('does not grant an unknown permission through admin role bypass', () => {
    expect(can('admin', 'unknown.unregistered.permission')).toBe(false);
  });

  it('preserves explicitly defined admin permissions', () => {
    expect(can('admin', 'sales.invoice.create')).toBe(true);
  });

  it('preserves known tenant permissions for owner and tenant_admin without wildcard matching', () => {
    expect(can('owner', 'sales.invoice.create')).toBe(true);
    expect(can('tenant_admin', 'reports.view')).toBe(true);
    expect(can('owner', 'unknown.unregistered.permission')).toBe(false);
  });

  it('does not store wildcard grants in owner or tenant_admin role templates', () => {
    expect(ROLE_PERMISSIONS.owner).not.toContain('*');
    expect(ROLE_PERMISSIONS.tenant_admin).not.toContain('*');
    expect(can('owner', 'unknown.unregistered.permission')).toBe(false);
    expect(can('tenant_admin', 'unknown.unregistered.permission')).toBe(false);
  });

  it('does not grant wildcard from custom permissions', () => {
    expect(can('cashier', 'unknown.unregistered.permission', ['*'])).toBe(false);
  });

  it('allows an explicit custom permission', () => {
    expect(can('cashier', 'reports.view', ['reports.view'])).toBe(true);
  });

  it('resolves legacy aliases for explicit custom permissions', () => {
    expect(resolveCanonicalPermission('CREATE_INVOICE')).toBe('sales.invoice.create');
    expect(can('cashier', 'CREATE_INVOICE', ['sales.invoice.create'])).toBe(true);
  });

  it('maps legacy FULL_ACCESS to journal posting, never to a wildcard', () => {
    expect(resolveCanonicalPermission('FULL_ACCESS')).toBe('accounting.journal.post');
    expect(
      canWithEffectivePermissions('FULL_ACCESS', ['accounting.journal.post'], true)
    ).toBe(true);
    expect(
      canWithEffectivePermissions('FULL_ACCESS', ['*'], true)
    ).toBe(false);
  });

  it('normalizes legacy workflow keys to canonical accounting and sales permissions', () => {
    expect(resolveCanonicalPermission('vouchers.delete')).toBe('accounting.voucher.delete');
    expect(resolveCanonicalPermission('sales.create')).toBe('sales.invoice.create');
    expect(resolveCanonicalPermission('sales.edit')).toBe('sales.invoice.update');
    expect(resolveCanonicalPermission('accounting.post')).toBe('accounting.journal.post');
    expect(resolveCanonicalPermission('purchases.create')).toBe('purchases.invoice.create');
    expect(resolveCanonicalPermission('purchases.edit')).toBe('purchases.invoice.update');
    expect(
      canWithEffectivePermissions('vouchers.delete', ['accounting.voucher.delete'], true)
    ).toBe(true);
  });

  it('does not grant platform permissions through custom permissions', () => {
    expect(can('admin', 'platform.users.manage', ['platform.users.manage'])).toBe(false);
    expect(can('admin', 'system.admin_reset', ['system.admin_reset'])).toBe(false);
  });

  it('keeps the legacy hasPermission signature compatible', () => {
    expect(hasPermission('admin', 'sales.invoice.create')).toBe(true);
    expect(hasPermission('platform_owner', 'sales.invoice.create')).toBe(false);
  });

  it('keeps legacy canAny and canAll signatures compatible', () => {
    expect(canAny('cashier', ['reports.view', 'sales.pos.access'])).toBe(true);
    expect(canAll('cashier', ['sales.pos.access', 'sales.invoice.create'])).toBe(true);
    expect(canAll('cashier', ['sales.pos.access', 'unknown.permission'])).toBe(false);
  });
});

describe('Server-loaded effective permission helper', () => {
  it('fails closed while permissions are not loaded', () => {
    expect(
      canWithEffectivePermissions('sales.invoice.create', ['sales.invoice.create'], false)
    ).toBe(false);
  });

  it('fails closed when the permission list is missing', () => {
    expect(
      canWithEffectivePermissions('sales.invoice.create', null, true)
    ).toBe(false);
  });

  it('allows an exact permission from a loaded effective permission list', () => {
    expect(
      canWithEffectivePermissions('sales.invoice.create', ['sales.invoice.create'], true)
    ).toBe(true);
  });

  it('resolves aliases in the loaded effective permission list', () => {
    expect(
      canWithEffectivePermissions('CREATE_INVOICE', ['sales.invoice.create'], true)
    ).toBe(true);
  });

  it('does not accept wildcard from the loaded permission list', () => {
    expect(
      canWithEffectivePermissions('unknown.permission', ['*'], true)
    ).toBe(false);
  });

  it('does not grant platform-control permissions from tenant permissions', () => {
    expect(
      canWithEffectivePermissions('platform.users.manage', ['platform.users.manage'], true)
    ).toBe(false);

    expect(
      canWithEffectivePermissions('system.admin_reset', ['system.admin_reset'], true)
    ).toBe(false);
  });
});
