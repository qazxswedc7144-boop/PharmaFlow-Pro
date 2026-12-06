import { describe, expect, it } from 'vitest';
import {
  applyPermissionOverrides,
  hasEffectivePermission
} from '../services/rbac/authorization.policy.js';
import { PermissionService } from '../services/rbac/permission.service.js';
import { hasPermission as legacyHasPermission } from '../../packages/auth/src/rbac.js';

describe('Legacy RBAC facade - explicit grants only', () => {
  it('keeps explicit tenant grants but rejects unknown and platform permissions', () => {
    expect(legacyHasPermission('ADMIN', 'invoice.create')).toBe(true);
    expect(legacyHasPermission('TENANT_ADMIN', 'branches.view')).toBe(true);
    expect(legacyHasPermission('PLATFORM_OWNER', 'sales.invoice.create')).toBe(false);
    expect(legacyHasPermission('ADMIN', 'platform.tenants.read')).toBe(false);
    expect(legacyHasPermission('ADMIN', 'unknown.unregistered.permission')).toBe(false);
  });
});

describe('Authorization policy - fail closed rules', () => {
  it('DENY overrides ALLOW even when ALLOW appears later', () => {
    const result = applyPermissionOverrides(
      ['sales.invoice.view'],
      [
        { permissionKey: 'sales.invoice.delete', effect: 'DENY' },
        { permissionKey: 'sales.invoice.delete', effect: 'ALLOW' }
      ]
    );
    expect(result.has('sales.invoice.delete')).toBe(false);
  });

  it('DENY removes a permission already granted by a role', () => {
    const result = applyPermissionOverrides(
      ['sales.invoice.view', 'sales.invoice.delete'],
      [{ permissionKey: 'sales.invoice.delete', effect: 'DENY' }]
    );
    expect(result.has('sales.invoice.view')).toBe(true);
    expect(result.has('sales.invoice.delete')).toBe(false);
  });

  it('ALLOW adds a permission when no DENY exists', () => {
    const result = applyPermissionOverrides(
      ['sales.invoice.view'],
      [{ permissionKey: 'sales.invoice.create', effect: 'ALLOW' }]
    );
    expect(result.has('sales.invoice.create')).toBe(true);
  });

  it('rejects platform and emergency permissions from tenant grants and ALLOW overrides', () => {
    const result = applyPermissionOverrides(['sales.invoice.view', 'platform.tenants.read', 'system.admin_reset'], [
      { permissionKey: 'platform.users.manage', effect: 'ALLOW' },
      { permissionKey: 'system.admin_reset', effect: 'ALLOW' }
    ]);
    expect(result.has('sales.invoice.view')).toBe(true);
    expect(result.has('platform.tenants.read')).toBe(false);
    expect(result.has('platform.users.manage')).toBe(false);
    expect(result.has('system.admin_reset')).toBe(false);
    expect(hasEffectivePermission(result, 'platform.users.manage')).toBe(false);
    expect(hasEffectivePermission(result, 'system.admin_reset')).toBe(false);
  });

  it('never accepts wildcard as a tenant permission', () => {
    const result = applyPermissionOverrides(['*', 'sales.invoice.view'], []);
    expect(result.has('*')).toBe(false);
    expect(hasEffectivePermission(result, '*')).toBe(false);
    expect(hasEffectivePermission(result, 'sales.invoice.view')).toBe(true);
  });

  it('never adds a wildcard through an ALLOW override', () => {
    const result = applyPermissionOverrides(
      ['sales.invoice.view'],
      [{ permissionKey: '*', effect: 'ALLOW' }]
    );
    expect(result.has('*')).toBe(false);
    expect(hasEffectivePermission(result, 'sales.invoice.delete')).toBe(false);
  });

  it('does not grant a permission that is absent from the effective set', () => {
    const result = new Set<string>(['sales.invoice.view']);
    expect(hasEffectivePermission(result, 'sales.invoice.delete')).toBe(false);
  });

  it('applies individual DENY overrides to permissions used by the newly guarded routes', () => {
    const routePermissions = [
      'inventory.adjust',
      'inventory.transfer.create',
      'sync.trigger',
      'sales.invoice.create',
      'purchases.invoice.create',
      'sales.invoice.approve',
      'purchases.invoice.approve',
      'accounting.journal.post',
      'accounting.periods.manage',
      'sync.all_branches',
      'reports.financial.view',
      'settings.backup.manage',
      'sync.view',
      'sync.trigger',
      'reports.view',
      'reports.balance_sheet.view',
      'reports.profit_loss.view',
      'reports.cash_flow.view',
      'reports.trial_balance.view',
      'reports.inventory.view'
    ];

    for (const permissionKey of routePermissions) {
      const effective = applyPermissionOverrides(
        [permissionKey],
        [{ permissionKey, effect: 'DENY' }]
      );
      expect(hasEffectivePermission(effective, permissionKey)).toBe(false);
    }
  });
});

describe('Platform role separation', () => {
  it('does not grant tenant permissions to the global PLATFORM_OWNER identity', () => {
    expect(PermissionService.getSystemRolePermissions('PLATFORM_OWNER')).toEqual([]);
  });
});

describe('Permission cache - tenant and branch isolation', () => {
  it('creates different cache keys for different branches', () => {
    const branchA = PermissionService.getCacheKey('tenant-a', 'user-a', 'branch-a', 'version-1');
    const branchB = PermissionService.getCacheKey('tenant-a', 'user-a', 'branch-b', 'version-1');
    expect(branchA).not.toBe(branchB);
  });

  it('creates different cache keys for different scope versions', () => {
    const oldVersion = PermissionService.getCacheKey('tenant-a', 'user-a', 'branch-a', 'version-1');
    const newVersion = PermissionService.getCacheKey('tenant-a', 'user-a', 'branch-a', 'version-2');
    expect(oldVersion).not.toBe(newVersion);
  });

  it('does not return branch A permissions for branch B', () => {
    PermissionService.clearAllCache();
    PermissionService.setCachedPermissions(
      'tenant-a', 'user-a', new Set(['sales.invoice.view']), ['CASHIER'], ['branch-a'], 'branch-a', 'version-1'
    );
    expect(PermissionService.getCachedPermissions('tenant-a', 'user-a', 'branch-a', 'version-1')?.permissions.has('sales.invoice.view')).toBe(true);
    expect(PermissionService.getCachedPermissions('tenant-a', 'user-a', 'branch-b', 'version-1')).toBeNull();
    PermissionService.clearAllCache();
  });

  it('invalidates every branch cache for the same tenant user', () => {
    PermissionService.clearAllCache();
    PermissionService.setCachedPermissions('tenant-a', 'user-a', new Set(['sales.invoice.view']), ['CASHIER'], ['branch-a'], 'branch-a', 'version-1');
    PermissionService.setCachedPermissions('tenant-a', 'user-a', new Set(['sales.invoice.create']), ['PHARMACIST'], ['branch-b'], 'branch-b', 'version-1');
    PermissionService.invalidateUserCache('tenant-a', 'user-a');
    expect(PermissionService.getCachedPermissions('tenant-a', 'user-a', 'branch-a', 'version-1')).toBeNull();
    expect(PermissionService.getCachedPermissions('tenant-a', 'user-a', 'branch-b', 'version-1')).toBeNull();
    PermissionService.clearAllCache();
  });
});
