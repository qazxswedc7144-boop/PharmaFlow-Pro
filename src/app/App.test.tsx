import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveBootAuthenticationEnabled,
  shouldUseLocalAuthenticationBypass,
} from './App';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('production boot authentication policy', () => {
  it('keeps authentication enabled when persisted configuration is false', () => {
    vi.stubEnv('PROD', true);

    expect(resolveBootAuthenticationEnabled(false)).toBe(true);
    expect(resolveBootAuthenticationEnabled({ value: false })).toBe(true);
    expect(shouldUseLocalAuthenticationBypass(resolveBootAuthenticationEnabled(false))).toBe(false);
  });

  it('does not enable the local administrator bypass or its dashboard redirect in production', () => {
    vi.stubEnv('PROD', true);

    const authEnabled = resolveBootAuthenticationEnabled({ value: false });
    const useLocalBypass = shouldUseLocalAuthenticationBypass(authEnabled);
    const shouldRedirectLoginToDashboard = useLocalBypass;

    expect(authEnabled).toBe(true);
    expect(useLocalBypass).toBe(false);
    expect(shouldRedirectLoginToDashboard).toBe(false);
  });

  it('preserves the existing local bypass policy outside production', () => {
    vi.stubEnv('PROD', false);

    expect(resolveBootAuthenticationEnabled(false)).toBe(false);
    expect(shouldUseLocalAuthenticationBypass(false)).toBe(true);
    expect(shouldUseLocalAuthenticationBypass(true)).toBe(false);
  });
});
