import { describe, expect, it, vi } from 'vitest';
import {
  handleSettingsPopState,
  isSettingsDetailHistoryState,
  isSettingsInternalViewHistoryState,
  pushSettingsInternalViewHistory,
  replaceSettingsInternalViewHistory,
  SETTINGS_INTERNAL_VIEW_HISTORY_KEY,
  pushSettingsDetailHistory,
  replaceSettingsDetailHistory,
  shouldShowSettingsLogout,
  resolveSettingsBackDestination,
  SETTINGS_DETAIL_HISTORY_KEY,
  isMobileSettingsDrillDown,
} from './settingsNavigation';
import { resetSettingsScrollPositions } from '../pages/SettingsModule';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Settings } from 'lucide-react';
import { SettingsGroupCard } from '../components/navigation/SettingsGroupCard';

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
    expect(shouldShowSettingsLogout(false, true)).toBe(false);
    expect(shouldShowSettingsLogout(true, true)).toBe(false);
  });

  it('routes the mobile back action to the card list before dashboard navigation', () => {
    expect(resolveSettingsBackDestination(true)).toBe('list');
    expect(resolveSettingsBackDestination(false)).toBe('dashboard');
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


describe('Settings scroll reset', () => {
  it.each([
    ['mobile list to section detail', 'list', 'detail', 'general', 'users'],
    ['switching the active settings section', 'detail', 'detail', 'users', 'security'],
    ['returning from section detail to the list', 'detail', 'list', 'users', 'users'],
    ['opening a section directly through initialTab', 'list', 'detail', 'general', 'subscription'],
  ])('resets all scroll surfaces when %s changes', (_label, _previousView, _nextView, _previousTab, _nextTab) => {
    const innerScrollContainer = { scrollTop: 684 };
    const parentMain = { scrollTop: 412 } as HTMLElement;
    const rootElement = { closest: vi.fn().mockReturnValue(parentMain) };
    const windowScrollTo = vi.fn();

    resetSettingsScrollPositions(rootElement, innerScrollContainer, windowScrollTo);

    expect(innerScrollContainer.scrollTop).toBe(0);
    expect(rootElement.closest).toHaveBeenCalledWith('main');
    expect(parentMain.scrollTop).toBe(0);
    expect(windowScrollTo).toHaveBeenCalledWith({
      top: 0,
      left: 0,
      behavior: 'instant',
    });
  });

  it('still resets the inner and window scroll when no parent main exists', () => {
    const innerScrollContainer = { scrollTop: 684 };
    const rootElement = { closest: vi.fn().mockReturnValue(null) };
    const windowScrollTo = vi.fn();

    resetSettingsScrollPositions(rootElement, innerScrollContainer, windowScrollTo);

    expect(innerScrollContainer.scrollTop).toBe(0);
    expect(windowScrollTo).toHaveBeenCalledOnce();
  });
});

describe('Settings mobile flat layout', () => {
  it('renders compact settings groups as flat full-width rows rather than nested cards', () => {
    const group = { id: 'system', title: 'النظام', description: 'إعدادات النظام', icon: Settings, colorClass: 'text-emerald-700 bg-emerald-50' } as any;
    const items = [{
      id: 'general', title: 'عام', description: 'إعدادات عامة', keywords: [],
      icon: Settings, groupId: 'system', component: (() => null) as any
    }] as any;
    const markup = renderToStaticMarkup(createElement(SettingsGroupCard, {
      group, items, onSelectSection: () => undefined, isCompact: true
    }));
    expect(markup).toContain('data-layout="flat"');
    expect(markup).toContain('rounded-none');
    expect(markup).toContain('shadow-none');
    expect(markup).toContain('bg-transparent');
  });
  it('pushes one internal Users history entry and replaces it when switching internal views', () => {
    const history = createHistoryMock();
    history.pushState({ route: 'settings' }, '', '/#/settings');
    pushSettingsInternalViewHistory(history as unknown as History, 'users', 'permissions', '/#/settings/users');
    expect(isSettingsInternalViewHistoryState(history.state)).toBe(true);
    replaceSettingsInternalViewHistory(history as unknown as History, 'users', 'cash-report', '/#/settings/users');
    expect(history.entries).toHaveLength(3);
    expect(history.state).toEqual({
      route: 'settings',
      [SETTINGS_INTERNAL_VIEW_HISTORY_KEY]: { sectionId: 'users', internalView: 'cash-report' }
    });
  });

  it('returns from a Users internal view to the Users section first and settings list second', () => {
    const history = createHistoryMock();
    history.pushState({ route: 'settings' }, '', '/#/settings');
    pushSettingsDetailHistory(history as unknown as History, 'users', '/#/settings/users');
    pushSettingsInternalViewHistory(history as unknown as History, 'users', 'cash-report', '/#/settings/users/cash-report');

    const returnToUsers = vi.fn();
    history.back();
    expect(handleSettingsPopState(true, vi.fn(), true, returnToUsers)).toBe(true);
    expect(returnToUsers).toHaveBeenCalledOnce();
    expect(isSettingsInternalViewHistoryState(history.state)).toBe(false);

    const returnToSettingsList = vi.fn();
    history.back();
    expect(handleSettingsPopState(true, returnToSettingsList)).toBe(true);
    expect(returnToSettingsList).toHaveBeenCalledOnce();
    expect(history.currentUrl).toBe('/#/settings');
  });

  it('preserves legacy two-argument popstate behavior', () => {
    const callback = vi.fn();
    expect(handleSettingsPopState(true, callback)).toBe(true);
    expect(callback).toHaveBeenCalledOnce();
  });

});