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
import { readFileSync } from 'node:fs';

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


describe('PartnersModule mobile UI regression contract', () => {
  const partnersSource = readFileSync(
    new URL('../features/partners/pages/PartnersModule.tsx', import.meta.url),
    'utf8'
  );

  it('places the dashboard back button first in the RTL unified header row', () => {
    const headerStart = partnersSource.indexOf('className="bg-white rounded-2xl p-3 shadow-2xs border border-slate-100"');
    const backButton = partnersSource.indexOf('aria-label="الرجوع للرئيسية"', headerStart);
    const iconBadge = partnersSource.indexOf('w-8 h-8 bg-[#064e46]', headerStart);

    expect(headerStart).toBeGreaterThanOrEqual(0);
    expect(backButton).toBeGreaterThan(headerStart);
    expect(iconBadge).toBeGreaterThan(backButton);
    expect(partnersSource.slice(headerStart, iconBadge)).toContain('className="flex items-center gap-2 min-w-0"');
    expect(partnersSource).not.toContain('absolute top-4 left-4');
    expect(partnersSource).toContain('className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-xl shrink-0 transition-colors active:scale-95"');
  });

  it('keeps the partners list and empty state in a flat full-width container', () => {
    expect(partnersSource).toContain('className="w-full bg-transparent border-0 rounded-none shadow-none"');
    expect(partnersSource).toContain('border-b border-slate-200/70 last:border-b-0 bg-white/80');
    expect(partnersSource).toContain('className="w-full flex flex-col items-center justify-center text-center px-6 py-14 bg-transparent"');
    expect(partnersSource).not.toContain('bg-white rounded-2xl border border-slate-100 shadow-sm overflow-hidden');
  });

  it('uses the correct Arabic plural search placeholders for all partner tabs', () => {
    expect(partnersSource).toContain("case 'CUSTOMERS': return 'البحث في قائمة العملاء...';");
    expect(partnersSource).toContain("case 'SUPPLIERS': return 'البحث في قائمة الموردين...';");
    expect(partnersSource).toContain("case 'PARTNERS': return 'البحث في قائمة الشركاء...';");
    expect(partnersSource).toContain("case 'ALL': return 'البحث في دليل جهات الاتصال...';");
    expect(partnersSource).toContain('placeholder={getSearchPlaceholder()}');
    expect(partnersSource).not.toContain('البحث في قائمة ${getPartnerLabel()}ين...');
  });
});
