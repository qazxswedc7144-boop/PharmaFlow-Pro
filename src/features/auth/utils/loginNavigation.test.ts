import { describe, expect, it } from 'vitest';
import {
  completeLoginNavigation,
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
