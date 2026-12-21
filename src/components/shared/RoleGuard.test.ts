import { describe, expect, it } from 'vitest';
import { shouldNotifyRoleGuardDenial } from './RoleGuard';

describe('RoleGuard optional content behavior', () => {
  it('silently hides a denied optional panel when hideOnFailure is enabled', () => {
    expect(shouldNotifyRoleGuardDenial(false, true, false, true)).toBe(false);
  });

  it('preserves the denial notification for a normal protected route', () => {
    expect(shouldNotifyRoleGuardDenial(false, true, false, false)).toBe(true);
  });

  it('does not notify before permissions are loaded or when access is granted', () => {
    expect(shouldNotifyRoleGuardDenial(false, false, false, false)).toBe(false);
    expect(shouldNotifyRoleGuardDenial(false, true, true, false)).toBe(false);
    expect(shouldNotifyRoleGuardDenial(true, true, false, false)).toBe(false);
  });
});
