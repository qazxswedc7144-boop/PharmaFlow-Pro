import { describe, expect, it } from 'vitest';
import {
  completeLoginNavigation,
  hasAuthenticatedSessionChangedSinceBoot,
  shouldDeferAuthenticatedNavigation,
} from './loginNavigation';

describe('post-login navigation', () => {
  it('retains the dashboard destination while trusted permissions are still loading', () => {
    let hash = '#/login';

    completeLoginNavigation((nextHash) => {
      hash = nextHash;
    });

    expect(hash).toBe('#/dashboard');
    expect(shouldDeferAuthenticatedNavigation('dashboard', false)).toBe(true);
    expect(shouldDeferAuthenticatedNavigation('dashboard', true)).toBe(false);
  });

  it('does not defer public or login routes while permissions are unavailable', () => {
    expect(shouldDeferAuthenticatedNavigation('login', false)).toBe(false);
    expect(shouldDeferAuthenticatedNavigation('privacy', false)).toBe(false);
    expect(shouldDeferAuthenticatedNavigation('terms', false)).toBe(false);
    expect(shouldDeferAuthenticatedNavigation('403', false)).toBe(false);
  });
});

describe('startup authentication race protection', () => {
  const emptyBootSession = {
    token: null,
    refreshToken: null,
    userId: null,
  };

  it('preserves a newly completed login when boot began without a session', () => {
    expect(hasAuthenticatedSessionChangedSinceBoot(emptyBootSession, {
      token: 'new-access-token',
      refreshToken: 'new-refresh-token',
      userId: 'user-1',
      isAuthenticated: true,
    })).toBe(true);
  });

  it('does not preserve an unchanged or unauthenticated session', () => {
    expect(hasAuthenticatedSessionChangedSinceBoot(emptyBootSession, {
      ...emptyBootSession,
      isAuthenticated: false,
    })).toBe(false);
    expect(hasAuthenticatedSessionChangedSinceBoot(emptyBootSession, {
      ...emptyBootSession,
      isAuthenticated: true,
    })).toBe(false);
  });
});
