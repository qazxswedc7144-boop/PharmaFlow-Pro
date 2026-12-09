import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider } from './tokenProvider';

function createStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => values.clear(),
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    get length() { return values.size; },
  };
}

describe('TokenProvider production authentication enforcement', () => {
  beforeEach(() => {
    vi.stubEnv('PROD', true);
    vi.stubGlobal('localStorage', createStorage());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('keeps authentication enabled when legacy localStorage explicitly disables it', () => {
    localStorage.setItem('pharmaflow_auth_enabled', 'false');
    expect(TokenProvider.isAuthEnabled()).toBe(true);
  });

  it('does not resolve a production request to disable authentication', () => {
    expect(TokenProvider.resolveAuthenticationEnabled(false)).toBe(true);
  });

  it('does not expose a legacy local token as an access token in production', () => {
    localStorage.setItem('pharmaflow_token', 'local-admin-token');
    localStorage.setItem('pharmaflow_refresh_token', 'local-admin-refresh-token');
    expect(TokenProvider.getAccessToken()).not.toBe('local-admin-token');
    expect(TokenProvider.getRefreshToken()).not.toBe('local-admin-refresh-token');
  });

  it('removes legacy bypass artifacts without deleting a valid JWT session', () => {
    localStorage.setItem('pharmaflow_auth_enabled', 'false');
    localStorage.setItem('pharmaflow_token', 'ey.valid.jwt');
    localStorage.setItem('pharmaflow_refresh_token', 'refresh-valid');
    localStorage.setItem('pharmaflow_user', JSON.stringify({ id: 'user-1', role: 'TENANT_ADMIN' }));
    localStorage.setItem('pf_enterprise_auth', JSON.stringify({
      accessToken: 'ey.valid.jwt',
      refreshToken: 'refresh-valid',
      user: { id: 'user-1' },
    }));

    TokenProvider.clearLocalBypassArtifacts();

    expect(localStorage.getItem('pharmaflow_auth_enabled')).toBe('true');
    expect(localStorage.getItem('pharmaflow_token')).toBe('ey.valid.jwt');
    expect(localStorage.getItem('pharmaflow_refresh_token')).toBe('refresh-valid');
    expect(localStorage.getItem('pharmaflow_user')).toContain('user-1');
    expect(localStorage.getItem('pf_enterprise_auth')).toContain('ey.valid.jwt');
  });

  it('removes a stored local bypass token and local administrator identity', () => {
    localStorage.setItem('pharmaflow_token', 'local-admin-token');
    localStorage.setItem('pharmaflow_refresh_token', 'local-admin-refresh-token');
    localStorage.setItem('pharmaflow_user', JSON.stringify({ id: 'local-admin' }));
    localStorage.setItem('pf_enterprise_auth', JSON.stringify({
      accessToken: 'local-admin-token',
      refreshToken: 'local-admin-refresh-token',
      user: { id: 'local-admin' },
    }));

    TokenProvider.clearLocalBypassArtifacts();

    expect(localStorage.getItem('pharmaflow_token')).toBeNull();
    expect(localStorage.getItem('pharmaflow_refresh_token')).toBeNull();
    expect(localStorage.getItem('pharmaflow_user')).toBeNull();
    expect(localStorage.getItem('pf_enterprise_auth')).toBeNull();
  });
});
