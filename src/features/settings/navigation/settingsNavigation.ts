export const SETTINGS_DETAIL_HISTORY_KEY = '__pharmaFlowSettingsDetail';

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

export function shouldShowSettingsLogout(isDrillDown: boolean): boolean {
  return !isDrillDown;
}

export function handleSettingsPopState(isDrillDown: boolean, returnToList: () => void): boolean {
  if (!isDrillDown) return false;
  returnToList();
  return true;
}

export function isMobileSettingsDrillDown(isMobileViewport: boolean, isDrillDown: boolean): boolean {
  return isMobileViewport && isDrillDown;
}


/** Reset every scroll surface shared by the settings module after a view or section change. */
export function resetSettingsScrollPositions(
  rootElement: Pick<Element, 'closest'> | null,
  scrollContainer: Pick<HTMLElement, 'scrollTop'> | null,
  scrollTo: (options: ScrollToOptions) => void,
): void {
  if (scrollContainer) scrollContainer.scrollTop = 0;

  const mainContainer = rootElement?.closest('main') as HTMLElement | null;
  if (mainContainer) mainContainer.scrollTop = 0;

  scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
}
