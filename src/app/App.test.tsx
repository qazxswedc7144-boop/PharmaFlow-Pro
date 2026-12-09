import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveBootAuthenticationEnabled,
  shouldUseLocalAuthenticationBypass,
  runBootAuthenticationFlow,
} from './App';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { configurationService } from '@/services/config/configurationService';
import { AUTHENTICATION_CONFIG_KEY } from '@/features/auth/hooks/useAuth';
import { CONFIG_REGISTRY } from '@/core/config/configKeys';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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


describe('actual boot authentication flow', () => {
  it('keeps production authentication enabled and blocks local bypass when configuration returns false', async () => {
    vi.stubEnv('PROD', true);
    const mockWindow = { location: { hash: '#/login' } };
    vi.stubGlobal('window', mockWindow);
    vi.spyOn(configurationService, 'get').mockImplementation(async () => false as any);
    const setConfig = vi.spyOn(configurationService, 'set').mockResolvedValue(undefined);
    const setSession = vi.spyOn(TokenProvider, 'setSession');
    const clearBypass = vi.spyOn(TokenProvider, 'clearLocalBypassArtifacts');

    const result = await runBootAuthenticationFlow(() => false);

    expect(result).toEqual({
      authEnabled: true,
      sessionPreserved: false,
      localBypassActivated: false,
    });
    expect(clearBypass).toHaveBeenCalledOnce();
    expect(setSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: 'local-admin' }),
      'local-admin-token',
      expect.anything()
    );
    expect(setSession).not.toHaveBeenCalledWith(
      expect.anything(),
      'local-admin-token',
      expect.anything()
    );
    expect(mockWindow.location.hash).toBe('#/login');
    expect(setConfig).toHaveBeenCalledWith('pharmaflow_auth_enabled', 'true');
    expect(setConfig).not.toHaveBeenCalledWith('pharmaflow_auth_enabled', 'false');
  });

  it('retains the development local bypass when configuration returns false', async () => {
    vi.stubEnv('PROD', false);
    const mockWindow = { location: { hash: '#/login' } };
    vi.stubGlobal('window', mockWindow);
    vi.spyOn(configurationService, 'get').mockImplementation(async () => false as any);
    const setConfig = vi.spyOn(configurationService, 'set').mockResolvedValue(undefined);
    const setSession = vi.spyOn(TokenProvider, 'setSession');
    const clearBypass = vi.spyOn(TokenProvider, 'clearLocalBypassArtifacts');

    const result = await runBootAuthenticationFlow(() => false);

    expect(result.localBypassActivated).toBe(true);
    expect(setSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'local-admin' }),
      'local-admin-token',
      'local-admin-refresh-token'
    );
    expect(mockWindow.location.hash).toBe('#/dashboard');
    expect(setConfig).toHaveBeenCalledWith('pharmaflow_auth_enabled', 'false');
    expect(clearBypass).not.toHaveBeenCalled();
  });
});

describe('canonical authentication configuration key', () => {
  it('uses the registered system.auth_enabled key', () => {
    expect(AUTHENTICATION_CONFIG_KEY).toBe('system.auth_enabled');
    expect(CONFIG_REGISTRY[AUTHENTICATION_CONFIG_KEY]?.key).toBe('system.auth_enabled');
    expect(CONFIG_REGISTRY['system.authenticationEnabled']).toBeUndefined();
  });
});
