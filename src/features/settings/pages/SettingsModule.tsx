import { useState, Suspense, useMemo, useEffect, useRef, useCallback } from 'react';
import { motion } from 'motion/react';
import { Search, SlidersHorizontal } from 'lucide-react';
import { LoadingSkeleton } from '../components/shared/SettingsUI';
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, normalizeSettingsSectionId } from '../data/settingsSectionsMetadata';

import { SettingsHeader } from '../components/navigation/SettingsHeader';
import { SettingsGroupCard } from '../components/navigation/SettingsGroupCard';
import { SettingsSidebar } from '../components/navigation/SettingsSidebar';
import type { CashReportHeaderActions } from '../components/tabs/SafeMovementReportUI';
import {
  handleSettingsPopState,
  isSettingsDetailHistoryState,
  isSettingsInternalViewHistoryState,
  SETTINGS_INTERNAL_VIEW_HISTORY_KEY,
  pushSettingsInternalViewHistory,
  replaceSettingsInternalViewHistory,
  pushSettingsDetailHistory,
  replaceSettingsDetailHistory,
  isMobileSettingsDrillDown,
} from '../navigation/settingsNavigation';

import { useToast } from '@/hooks/useToast';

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

interface SettingsModuleProps {
  onNavigate?: (view: string, params?: any, options?: { replace?: boolean }) => void;
  initialTab?: string;
}

export default function SettingsModule({ onNavigate, initialTab }: SettingsModuleProps) {
  const { success, error } = useToast();

  // Normalize legacy deep links before syncing component state and browser history.
  const [activeTab, setActiveTab] = useState<string>(() => normalizeSettingsSectionId(initialTab));
  const [mobileView, setMobileView] = useState<'list' | 'detail'>(initialTab ? 'detail' : 'list');
  const [searchQuery, setSearchQuery] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isUsersTabInternalView, setIsUsersTabInternalView] = useState(false);
  const [usersInternalView, setUsersInternalView] = useState<'permissions' | 'cash-report' | null>(null);
  const [usersInternalUserName, setUsersInternalUserName] = useState<string | null>(null);
  const [cashReportHeaderActions, setCashReportHeaderActions] = useState<CashReportHeaderActions | null>(null);
  const usersTabBackRef = useRef<(() => void) | null>(null);
  const previousUsersInternalViewRef = useRef<'permissions' | 'cash-report' | null>(null);
  const handleUsersInternalViewChange = useCallback((isInternalView: boolean, returnToUsers: () => void, internalView?: 'permissions' | 'cash-report' | null, internalUserName?: string | null) => {
    setIsUsersTabInternalView(isInternalView);
    setUsersInternalView(internalView || null);
    setUsersInternalUserName(internalView ? internalUserName || null : null);
    usersTabBackRef.current = returnToUsers;
    if (internalView !== 'cash-report') setCashReportHeaderActions(null);
  }, []);
  const handleCashReportActionsChange = useCallback((actions: CashReportHeaderActions | null) => setCashReportHeaderActions(actions), []);
  const detailHistoryInitializedRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches,
  );

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 1023px)');
    const syncViewport = () => setIsMobileViewport(mediaQuery.matches);
    syncViewport();
    mediaQuery.addEventListener('change', syncViewport);
    return () => mediaQuery.removeEventListener('change', syncViewport);
  }, []);

  useEffect(() => {
    if (!initialTab) return;

    const canonicalTab = normalizeSettingsSectionId(initialTab);
    setActiveTab(canonicalTab);
    setMobileView('detail');

    if (!isMobileViewport) return;

    if (!detailHistoryInitializedRef.current) {
      pushSettingsDetailHistory(window.history, canonicalTab, window.location.href);
      detailHistoryInitializedRef.current = true;
    } else if (isSettingsDetailHistoryState(window.history.state)) {
      replaceSettingsDetailHistory(window.history, canonicalTab, window.location.href);
    }
  }, [initialTab, isMobileViewport]);

  useEffect(() => {
    resetSettingsScrollPositions(
      rootRef.current,
      scrollContainerRef.current,
      (options) => window.scrollTo(options),
    );
  }, [mobileView, activeTab]);

  useEffect(() => {
    const handlePopState = () => {
      handleSettingsPopState(
        isMobileSettingsDrillDown(isMobileViewport, mobileView === 'detail'),
        () => setMobileView('list'),
        activeTab === 'users' && isUsersTabInternalView,
        () => usersTabBackRef.current?.()
      );
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [isMobileViewport, mobileView, activeTab, isUsersTabInternalView]);

  useEffect(() => {
    if (activeTab !== 'users') {
      previousUsersInternalViewRef.current = null;
      if (isSettingsInternalViewHistoryState(window.history.state)) {
        const nextState = { ...(window.history.state as Record<string, unknown>) };
        delete nextState[SETTINGS_INTERNAL_VIEW_HISTORY_KEY];
        window.history.replaceState(nextState, '', window.location.href);
      }
      return;
    }
    if (usersInternalView) {
      if (isSettingsInternalViewHistoryState(window.history.state)) {
        replaceSettingsInternalViewHistory(window.history, 'users', usersInternalView, window.location.href);
      } else if (!previousUsersInternalViewRef.current) {
        pushSettingsInternalViewHistory(window.history, 'users', usersInternalView, window.location.href);
      }
    }
    previousUsersInternalViewRef.current = usersInternalView;
  }, [activeTab, usersInternalView]);

  const filteredSections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return SETTINGS_SECTIONS;

    return SETTINGS_SECTIONS.filter((section) => {
      const matchTitle = section.title.toLowerCase().includes(q);
      const matchDesc = section.description.toLowerCase().includes(q);
      const matchKeywords = section.keywords.some((k) => k.toLowerCase().includes(q));
      return matchTitle || matchDesc || matchKeywords;
    });
  }, [searchQuery]);

  const activeSectionMeta = useMemo(() => {
    const found = SETTINGS_SECTIONS.find((s) => s.id === activeTab);
    return found || SETTINGS_SECTIONS[0];
  }, [activeTab]);

  if (!activeSectionMeta) {
    return (
      <div className="flex flex-col items-center justify-center h-full w-full p-6 text-center">
        <div className="w-16 h-16 bg-red-50 text-red-500 rounded-full flex items-center justify-center mb-4">
          <SlidersHorizontal size={28} />
        </div>
        <h2 className="text-lg font-bold text-slate-800">لا توجد أقسام إعدادات متاحة</h2>
        <p className="text-sm text-slate-500 mt-2">يرجى التأكد من تهيئة ملفات الإعدادات (Settings Metadata) في النظام.</p>
      </div>
    );
  }

  const ActiveComponent = activeSectionMeta.component;

  useEffect(() => {
    if (activeTab !== 'users') {
      setIsUsersTabInternalView(false);
      setUsersInternalView(null);
      setUsersInternalUserName(null);
      setCashReportHeaderActions(null);
      usersTabBackRef.current = null;
    }
  }, [activeTab]);

  const handleSelectSection = (sectionId: string) => {
    if (sectionId !== 'users') {
      setIsUsersTabInternalView(false);
      setUsersInternalView(null);
      setUsersInternalUserName(null);
      setCashReportHeaderActions(null);
      usersTabBackRef.current = null;
    }
    if (isMobileViewport) {
      if (mobileView === 'list') {
        pushSettingsDetailHistory(window.history, sectionId, window.location.href);
      } else {
        replaceSettingsDetailHistory(window.history, sectionId, window.location.href);
      }

      detailHistoryInitializedRef.current = true;
      setMobileView('detail');
    } else if (isSettingsDetailHistoryState(window.history.state)) {
      replaceSettingsDetailHistory(window.history, sectionId, window.location.href);
    }

    setActiveTab(sectionId);
  };

  const handleBackToCardList = () => {
    if (isSettingsDetailHistoryState(window.history.state)) {
      window.history.back();
      return;
    }
    setMobileView('list');
  };

  const handleManualSave = async () => {
    setIsSaving(true);
    try {
      window.dispatchEvent(new CustomEvent('SYNC_WAKEUP'));
      await new Promise((resolve) => setTimeout(resolve, 800));
      success('تم حفظ الإعدادات بنجاح وتحديث المتغيرات في المنظومة');
    } catch (err: any) {
      error(`فشل حفظ الإعدادات: ${err.message || 'خطأ غير متوقع'}`);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div ref={rootRef} className="w-full h-full flex flex-col overflow-hidden box-border font-cairo relative" dir="rtl">
      <div className="shrink-0 mb-3 sm:mb-4">
        <SettingsHeader
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onSave={handleManualSave}
          isSaving={isSaving}
          onBackToDashboard={onNavigate ? () => onNavigate('dashboard', null, { replace: true }) : undefined}
          onBackToCardList={handleBackToCardList}
          isMobileDrillDown={isMobileSettingsDrillDown(isMobileViewport, mobileView === 'detail')}
          isMobileViewport={isMobileViewport}
          activeSectionTitle={mobileView === 'detail' ? activeSectionMeta.title : undefined}
          activeSectionDescription={mobileView === 'detail' ? activeSectionMeta.description : undefined}
          activeSectionIcon={mobileView === 'detail' ? activeSectionMeta.icon : undefined}
          activeSectionHasInternalView={activeTab === 'users' && isUsersTabInternalView}
          onBackFromActiveSection={() => {
            if (isSettingsInternalViewHistoryState(window.history.state)) {
              window.history.back();
            } else {
              usersTabBackRef.current?.();
            }
          }}
          activeInternalView={activeTab === 'users' ? usersInternalView : null}
          activeInternalUserName={activeTab === 'users' ? usersInternalUserName : null}
          cashReportActions={activeTab === 'users' && usersInternalView === 'cash-report' ? cashReportHeaderActions : null}
        />
      </div>

      <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden custom-scrollbar">
        <div className={activeTab === 'users' ? 'block lg:hidden w-full pb-0' : 'block lg:hidden w-full pb-28'}>
          {mobileView === 'list' ? (
            <div className="space-y-3.5">
              {searchQuery && (
                <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 rounded-xl border border-emerald-200 dark:border-emerald-800/60 flex items-center justify-between text-xs text-emerald-900 dark:text-emerald-200 font-bold">
                  <div className="flex items-center gap-2">
                    <Search size={15} className="text-emerald-700 dark:text-emerald-400" />
                    <span>نتائج البحث عن: "{searchQuery}"</span>
                  </div>
                  <span className="bg-emerald-200/60 dark:bg-emerald-900/80 text-emerald-900 dark:text-emerald-200 px-2.5 py-0.5 rounded-full text-[11px] font-black">
                    {filteredSections.length} نتيجة
                  </span>
                </div>
              )}

              {SETTINGS_GROUPS.map((group) => {
                const itemsInGroup = filteredSections.filter((s) => s.groupId === group.id);
                if (itemsInGroup.length === 0) return null;

                return (
                  <SettingsGroupCard
                    key={group.id}
                    group={group}
                    items={itemsInGroup}
                    onSelectSection={handleSelectSection}
                    activeSectionId={activeTab}
                    isCompact={true}
                  />
                );
              })}

              {filteredSections.length === 0 && (
                <div className="bg-white dark:bg-slate-800 p-8 rounded-2xl border border-slate-200 dark:border-slate-700 text-center space-y-2.5 shadow-xs">
                  <div className="w-12 h-12 rounded-full bg-slate-100 dark:bg-slate-700 flex items-center justify-center mx-auto text-slate-400">
                    <SlidersHorizontal size={22} />
                  </div>
                  <p className="text-sm font-bold text-slate-800 dark:text-slate-100">
                    لم يتم العثور على أي إعدادات مطابقة
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    جرب البحث بكلمات أخرى مثل "عملة"، "نسخ"، "مستخدم"، "مبيعات"، أو "أمان"
                  </p>
                </div>
              )}
            </div>
          ) : (
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.15 }}
              className="space-y-3.5"
            >
              {(() => {
                const parentGroup = SETTINGS_GROUPS.find((g) => g.id === activeSectionMeta.groupId);
                return parentGroup && activeTab !== 'users' ? (
                  <div className="flex items-center justify-between px-1">
                    <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full border ${parentGroup.colorClass}`}>
                      {parentGroup.title}
                    </span>
                  </div>
                ) : null;
              })()}

              <div className="w-full box-border">
                <Suspense fallback={<LoadingSkeleton />}>
                  <ActiveComponent activeTab={activeTab} onInternalViewChange={activeTab === 'users' ? handleUsersInternalViewChange : undefined} onCashReportActionsChange={activeTab === 'users' ? handleCashReportActionsChange : undefined} />
                </Suspense>
              </div>
            </motion.div>
          )}
        </div>

        <div className="hidden lg:flex items-start gap-4 xl:gap-5 w-full h-full min-h-0 pb-6">
          <SettingsSidebar
            groups={SETTINGS_GROUPS}
            sections={filteredSections}
            activeSectionId={activeTab}
            onSelectSection={handleSelectSection}
            searchQuery={searchQuery}
          />

          <main className="flex-1 min-w-0 h-full overflow-y-auto custom-scrollbar space-y-4 px-1">
            {(() => {
              const ActiveIcon = activeSectionMeta.icon;
              const parentGroup = SETTINGS_GROUPS.find((g) => g.id === activeSectionMeta.groupId);

              return (
                <div className="bg-white dark:bg-slate-800 p-4 sm:p-5 rounded-2xl border border-slate-200/90 dark:border-slate-700/80 shadow-xs flex items-center justify-between gap-4 w-full">
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div className="w-11 h-11 rounded-xl bg-[#1E4D4D]/10 dark:bg-emerald-950/40 text-[#1E4D4D] dark:text-emerald-400 flex items-center justify-center shrink-0 border border-[#1E4D4D]/20">
                      <ActiveIcon size={22} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h2 className="text-base font-black text-slate-800 dark:text-slate-100 font-cairo truncate">
                          {activeSectionMeta.title}
                        </h2>
                        {parentGroup && (
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${parentGroup.colorClass}`}>
                            {parentGroup.title}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 font-cairo mt-0.5 truncate">
                        {activeSectionMeta.description}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="w-full box-border">
              <Suspense fallback={<LoadingSkeleton />}>
                <ActiveComponent activeTab={activeTab} onInternalViewChange={activeTab === 'users' ? handleUsersInternalViewChange : undefined} onCashReportActionsChange={activeTab === 'users' ? handleCashReportActionsChange : undefined} />
              </Suspense>
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
