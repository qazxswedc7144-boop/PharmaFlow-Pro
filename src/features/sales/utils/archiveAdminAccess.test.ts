import { describe, expect, it, vi } from 'vitest';
import { isArchiveAdmin } from './archiveAdminAccess';

describe('isArchiveAdmin', () => {
  it.each([
    [{ role: 'SuperAdmin' }],
    [{ Role: 'SUPER_ADMIN' }],
    [{ User_Role: 'OWNER' }],
    [{ role: 'ADMIN' }],
    [{ Role: 'Admin' }],
    [{ role: 'مدير النظام' }],
    [{ roles: ['PLATFORM_OWNER'] }]
  ])('recognizes administrator identity %j', (user) => {
    expect(isArchiveAdmin(user, [])).toBe(true);
  });

  it('recognizes administrator roles supplied by the auth store', () => {
    expect(isArchiveAdmin(null, ['OWNER'])).toBe(true);
    expect(isArchiveAdmin(null, ['SuperAdmin'])).toBe(true);
  });

  it.each([
    [{ role: 'Cashier' }],
    [{ Role: 'Pharmacist' }],
    [{ role: 'Cashier', permissions: ['sales.invoice.update'] }],
    [{ role: 'Pharmacist', permissions: ['ALL'] }],
    [{ role: 'Cashier', permissions: ['*'] }]
  ])('denies non-admin identity without an explicit admin grant: %j', (user) => {
    expect(isArchiveAdmin(user, [])).toBe(false);
  });

  it('allows a verified explicit administrative permission', () => {
    const hasPermission = vi.fn((permission: string) => permission === 'settings.system.manage');
    expect(isArchiveAdmin({ role: 'Cashier' }, [], hasPermission)).toBe(true);
    expect(hasPermission).toHaveBeenCalledWith('settings.system.manage');
  });

  it('does not interpret ALL or wildcard values as administrative grants', () => {
    const hasPermission = vi.fn(() => false);
    expect(isArchiveAdmin({ role: 'Cashier', permissions: ['ALL', '*'] }, ['ALL', '*'], hasPermission)).toBe(false);
  });
});
