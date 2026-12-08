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
