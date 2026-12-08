import { describe, expect, it, vi } from 'vitest';
import {
  handleSettingsPopState,
  isSettingsDetailHistoryState,
  pushSettingsDetailHistory,
  replaceSettingsDetailHistory,
  shouldShowSettingsLogout,
  SETTINGS_DETAIL_HISTORY_KEY,
  isMobileSettingsDrillDown,
} from './settingsNavigation';

function createHistoryMock() {
  const entries: Array<{ state: unknown; url: string }> = [{ state: null, url: '/dashboard' }];
  let index = 0;

  return {
    entries,
    get state() { return entries[index]!.state; },
    pushState(state: unknown, _title: string, url: string) {
      entries.splice(index + 1);
      entries.push({ state, url });
      index += 1;
    },
    replaceState(state: unknown, _title: string, url: string) {
      entries[index] = { state, url };
    },
    back() {
      if (index === 0) return;
      index -= 1;
      return entries[index];
    },
    get currentUrl() { return entries[index]!.url; },
  };
}

describe('Settings navigation history', () => {
  it('limits drill-down header mode to mobile viewports', () => {
    expect(isMobileSettingsDrillDown(true, true)).toBe(true);
    expect(isMobileSettingsDrillDown(false, true)).toBe(false);
    expect(isMobileSettingsDrillDown(true, false)).toBe(false);
  });

  it('shows logout only on the settings card-list screen', () => {
    expect(shouldShowSettingsLogout(false)).toBe(true);
    expect(shouldShowSettingsLogout(true)).toBe(false);
  });

  it('returns from a settings detail to the list before leaving settings', () => {
    const history = createHistoryMock();
    history.pushState({ route: 'settings' }, '', '/#/settings');

    pushSettingsDetailHistory(history as unknown as History, 'users', '/#/settings');
    expect(isSettingsDetailHistoryState(history.state)).toBe(true);
    expect(history.entries).toHaveLength(3);

    const onReturnToList = vi.fn();
    const firstBack = history.back();
    expect(handleSettingsPopState(true, onReturnToList)).toBe(true);
    expect(onReturnToList).toHaveBeenCalledOnce();
    expect(isSettingsDetailHistoryState(firstBack?.state)).toBe(false);
    expect(history.currentUrl).toBe('/#/settings');

    const secondBack = history.back();
    expect(secondBack?.url).toBe('/dashboard');
  });

  it('replaces the current detail entry when switching sections, avoiding stacked detail entries', () => {
    const history = createHistoryMock();
    history.pushState({ route: 'settings' }, '', '/#/settings');
    pushSettingsDetailHistory(history as unknown as History, 'users', '/#/settings');
    replaceSettingsDetailHistory(history as unknown as History, 'security', '/#/settings');

    expect(history.entries).toHaveLength(3);
    expect(history.state).toEqual({
      route: 'settings',
      [SETTINGS_DETAIL_HISTORY_KEY]: 'security',
    });
  });

  it('does not consume a popstate event while already on the settings list', () => {
    const onReturnToList = vi.fn();
    expect(handleSettingsPopState(false, onReturnToList)).toBe(false);
    expect(onReturnToList).not.toHaveBeenCalled();
  });
});
