import { afterEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';

afterEach(() => vi.unstubAllEnvs());

describe('AuthProvider production configuration policy', () => {
  it('forces a false persisted authentication setting to true in production', () => {
    vi.stubEnv('PROD', true);
    expect(TokenProvider.resolveAuthenticationEnabled(false)).toBe(true);
    vi.unstubAllEnvs();
  });

  it('preserves an enabled authentication setting in production', () => {
    vi.stubEnv('PROD', true);
    expect(TokenProvider.resolveAuthenticationEnabled(true)).toBe(true);
    vi.unstubAllEnvs();
  });

  it('preserves the requested setting outside production', () => {
    vi.stubEnv('PROD', false);
    expect(TokenProvider.resolveAuthenticationEnabled(false)).toBe(false);
    vi.unstubAllEnvs();
  });
});
