/**
 * Login success must update the requested route even while trusted permissions
 * are still hydrating. App route parsing will defer protected rendering until
 * permissions are loaded, then re-evaluate the retained dashboard hash.
 */
export function completeLoginNavigation(setHash: (hash: string) => void): void {
  setHash('#/dashboard');
}

export function shouldDeferAuthenticatedNavigation(
  view: string,
  permissionsLoaded: boolean
): boolean {
  return !permissionsLoaded && !['login', 'privacy', 'terms', '403'].includes(view);
}

export interface BootAuthSessionSnapshot {
  token: string | null;
  refreshToken: string | null;
  userId: string | null;
}

export interface CurrentBootAuthSession extends BootAuthSessionSnapshot {
  isAuthenticated: boolean;
}

/**
 * A startup check may finish after the user has completed a fresh login.
 * Only preserve a changed session when the current store confirms it is
 * authenticated; unchanged/cleared sessions still follow normal fail-closed
 * boot validation.
 */
export function hasAuthenticatedSessionChangedSinceBoot(
  initial: BootAuthSessionSnapshot,
  current: CurrentBootAuthSession
): boolean {
  return Boolean(
    current.isAuthenticated &&
    current.token &&
    (
      current.token !== initial.token ||
      current.refreshToken !== initial.refreshToken ||
      current.userId !== initial.userId
    )
  );
}
