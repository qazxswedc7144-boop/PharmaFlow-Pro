import { describe, expect, it } from 'vitest';
import { isAuthRequestContextCurrent } from './authContextRequestGuard';

const expected = {
  tenantId: 'tenant-A',
  branchId: 'branch-A',
  token: 'token-A',
};

describe('isAuthRequestContextCurrent', () => {
  it('accepts the same active tenant, branch and token', () => {
    expect(isAuthRequestContextCurrent({ ...expected }, expected, false)).toBe(true);
  });
  it('rejects a response after the tenant changes', () => {
    expect(isAuthRequestContextCurrent({ ...expected, tenantId: 'tenant-B' }, expected, false)).toBe(false);
  });
  it('rejects a response after the branch changes', () => {
    expect(isAuthRequestContextCurrent({ ...expected, branchId: 'branch-B' }, expected, false)).toBe(false);
  });
  it('rejects a response after the session token changes', () => {
    expect(isAuthRequestContextCurrent({ ...expected, token: 'token-B' }, expected, false)).toBe(false);
  });
  it('rejects a response after its effect is cancelled', () => {
    expect(isAuthRequestContextCurrent({ ...expected }, expected, true)).toBe(false);
  });
  it('rejects a response after logout clears the token', () => {
    expect(isAuthRequestContextCurrent({ ...expected, token: null }, expected, false)).toBe(false);
  });
});
