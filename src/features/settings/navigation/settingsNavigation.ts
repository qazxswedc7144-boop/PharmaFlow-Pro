export const SETTINGS_DETAIL_HISTORY_KEY = '__pharmaFlowSettingsDetail';
export const SETTINGS_INTERNAL_VIEW_HISTORY_KEY = '__pharmaFlowSettingsInternalView';

type SettingsHistoryLike = Pick<History, 'state' | 'pushState' | 'replaceState'>;

function withSettingsDetailState(history: SettingsHistoryLike, sectionId: string) {
  const currentState =
    history.state && typeof history.state === 'object'
      ? (history.state as Record<string, unknown>)
      : {};

  return { ...currentState, [SETTINGS_DETAIL_HISTORY_KEY]: sectionId };
}

export function pushSettingsDetailHistory(history: SettingsHistoryLike, sectionId: string, url: string): void {
  history.pushState(withSettingsDetailState(history, sectionId), '', url);
}

export function replaceSettingsDetailHistory(history: SettingsHistoryLike, sectionId: string, url: string): void {
  history.replaceState(withSettingsDetailState(history, sectionId), '', url);
}

export function isSettingsDetailHistoryState(state: unknown): boolean {
  if (!state || typeof state !== 'object') return false;
  const sectionId = (state as Record<string, unknown>)[SETTINGS_DETAIL_HISTORY_KEY];
  return typeof sectionId === 'string' && sectionId.length > 0;
}

export function pushSettingsInternalViewHistory(history: SettingsHistoryLike, sectionId: string, internalView: 'permissions' | 'cash-report', url: string): void {
  history.pushState({ ...(history.state && typeof history.state === 'object' ? history.state as Record<string, unknown> : {}), [SETTINGS_INTERNAL_VIEW_HISTORY_KEY]: { sectionId, internalView } }, '', url);
}

export function replaceSettingsInternalViewHistory(history: SettingsHistoryLike, sectionId: string, internalView: 'permissions' | 'cash-report', url: string): void {
  history.replaceState({ ...(history.state && typeof history.state === 'object' ? history.state as Record<string, unknown> : {}), [SETTINGS_INTERNAL_VIEW_HISTORY_KEY]: { sectionId, internalView } }, '', url);
}

export function isSettingsInternalViewHistoryState(state: unknown): boolean {
  if (!state || typeof state !== 'object') return false;
  const value = (state as Record<string, unknown>)[SETTINGS_INTERNAL_VIEW_HISTORY_KEY];
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return entry.sectionId === 'users' && (entry.internalView === 'permissions' || entry.internalView === 'cash-report');
}

export function shouldShowSettingsLogout(isDrillDown: boolean, isMobileViewport = false): boolean {
  return !isDrillDown && !isMobileViewport;
}

export function resolveSettingsBackDestination(isMobileDrillDown: boolean): 'list' | 'dashboard' {
  return isMobileDrillDown ? 'list' : 'dashboard';
}

export function handleSettingsPopState(isDrillDown: boolean, returnToList: () => void, hasInternalView = false, returnToSection?: () => void): boolean {
  if (hasInternalView && returnToSection) {
    returnToSection();
    return true;
  }
  if (!isDrillDown) return false;
  returnToList();
  return true;
}

export function isMobileSettingsDrillDown(isMobileViewport: boolean, isDrillDown: boolean): boolean {
  return isMobileViewport && isDrillDown;
}
