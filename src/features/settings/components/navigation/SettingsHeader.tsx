import React from 'react';
import { LogOut, Settings, LucideIcon, LoaderCircle, MoreVertical, Printer, FileSpreadsheet, FileDown, Share2, Calendar, Wallet, KeyRound } from 'lucide-react';
import type { CashReportHeaderActions } from '../tabs/SafeMovementReportUI';
import { BackButton } from '@/components/shared/BackButton';
import { useAuth } from '@features/auth/hooks/useAuth';
import { resolveSettingsBackDestination, shouldShowSettingsLogout } from '../../navigation/settingsNavigation';

export function shouldShowCashReportActions(internalView: 'permissions' | 'cash-report' | null | undefined, actions?: CashReportHeaderActions | null): boolean {
  return internalView === 'cash-report' && Boolean(actions);
}

export function resolveSettingsHeaderContent(
  activeSectionTitle: string | undefined,
  activeSectionDescription: string | undefined,
  activeSectionIcon: React.ElementType | undefined,
  activeInternalView: 'permissions' | 'cash-report' | null | undefined,
  activeInternalUserName?: string | null,
): { title: string; subtitle: string; icon: React.ElementType } {
  if (activeInternalView === 'cash-report') {
    return { title: 'حركة الصندوق', subtitle: `المستخدم: ${activeInternalUserName || 'غير محدد'}`, icon: Wallet };
  }
  if (activeInternalView === 'permissions') {
    return { title: 'مصفوفة الصلاحيات', subtitle: `المستخدم: ${activeInternalUserName || 'غير محدد'}`, icon: KeyRound };
  }
  return {
    title: activeSectionTitle || 'الإعدادات',
    subtitle: activeSectionDescription || 'إدارة وضبط إعدادات النظام',
    icon: activeSectionIcon || Settings,
  };
}

interface SettingsHeaderProps {
  searchQuery?: string;
  onSearchChange?: (val: string) => void;
  onSave?: () => void;
  isSaving?: boolean;
  onBackToDashboard?: () => void;
  onBackToCardList?: () => void;
  isMobileDrillDown?: boolean;
  isMobileViewport?: boolean;
  activeSectionTitle?: string;
  activeSectionDescription?: string;
  activeSectionIcon?: React.ComponentType<any> | React.ElementType | LucideIcon;
  activeSectionHasInternalView?: boolean;
  onBackFromActiveSection?: () => void;
  showSearch?: boolean;
  activeInternalView?: 'permissions' | 'cash-report' | null;
  activeInternalUserName?: string | null;
  cashReportActions?: CashReportHeaderActions | null;
}

export const SettingsHeader: React.FC<SettingsHeaderProps> = ({
  onBackToDashboard,
  onBackToCardList,
  isMobileDrillDown = false,
  isMobileViewport = false,
  activeSectionTitle,
  activeSectionDescription,
  activeSectionIcon,
  activeSectionHasInternalView = false,
  onBackFromActiveSection,
  activeInternalView,
  activeInternalUserName,
  cashReportActions,
}) => {
  const handleBack = () => {
    if (activeSectionHasInternalView && onBackFromActiveSection) {
      onBackFromActiveSection();
      return;
    }
    const destination = resolveSettingsBackDestination(isMobileDrillDown);
    if (destination === 'list' && onBackToCardList) {
      onBackToCardList();
    } else if (onBackToDashboard) {
      onBackToDashboard();
    }
  };

  const backTitle = activeSectionHasInternalView ? "العودة إلى المستخدمين" : isMobileDrillDown ? "العودة لقائمة الإعدادات" : "العودة للرئيسية";
  const { title: displayTitle, subtitle: displaySubtitle, icon: IconComponent } = resolveSettingsHeaderContent(
    activeSectionTitle, activeSectionDescription, activeSectionIcon, activeInternalView, activeInternalUserName
  );
  const { signOut } = useAuth();
  const [isSigningOut, setIsSigningOut] = React.useState(false);
  const [isCashReportMenuOpen, setIsCashReportMenuOpen] = React.useState(false);
  const cashReportMenuRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (cashReportMenuRef.current && !cashReportMenuRef.current.contains(event.target as Node)) setIsCashReportMenuOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, []);

  const renderCashReportActions = () => shouldShowCashReportActions(activeInternalView, cashReportActions) && cashReportActions ? (
    <div ref={cashReportMenuRef} className="relative flex shrink-0 items-center gap-1" dir="rtl">
      <button type="button" onClick={cashReportActions.onPrint} aria-label="طباعة تقرير حركة الصندوق" title="طباعة التقرير" className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-300/30 bg-emerald-950/30 text-white hover:bg-emerald-900/60"><Printer size={17} /></button>
      <button type="button" onClick={() => setIsCashReportMenuOpen((open) => !open)} aria-label="إجراءات تقرير حركة الصندوق" aria-expanded={isCashReportMenuOpen} title="المزيد من الإجراءات" className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-300/30 bg-emerald-950/30 text-white hover:bg-emerald-900/60"><MoreVertical size={19} /></button>
      {isCashReportMenuOpen && <div role="menu" aria-label="إجراءات تقرير حركة الصندوق" className="absolute left-0 top-full z-[250] mt-2 w-56 rounded-2xl border border-slate-100 bg-white p-2 text-right text-slate-700 shadow-2xl">
        <button type="button" role="menuitem" onClick={() => { cashReportActions.onExportCSV(); setIsCashReportMenuOpen(false); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-xs font-bold hover:bg-slate-50"><FileSpreadsheet size={16} className="text-emerald-600" /><span>تصدير Excel (CSV)</span></button>
        <button type="button" role="menuitem" onClick={() => { cashReportActions.onExportPDF(); setIsCashReportMenuOpen(false); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-xs font-bold hover:bg-slate-50"><FileDown size={16} className="text-rose-600" /><span>تصدير PDF</span></button>
        <button type="button" role="menuitem" onClick={() => { cashReportActions.onSharePDF(); setIsCashReportMenuOpen(false); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-xs font-bold hover:bg-slate-50"><Share2 size={16} className="text-[#1E4D4D]" /><span>مشاركة كملف PDF</span></button>
        <button type="button" role="menuitem" onClick={() => { cashReportActions.onPrint(); setIsCashReportMenuOpen(false); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-xs font-bold hover:bg-slate-50"><Printer size={16} /><span>طباعة التقرير</span></button>
        <button type="button" role="menuitem" onClick={() => { cashReportActions.onOpenAdvancedSearch(); setIsCashReportMenuOpen(false); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-xs font-bold hover:bg-slate-50"><Calendar size={16} className="text-[#1E4D4D]" /><span>بحث متقدم</span></button>
      </div>}
    </div>
  ) : null;

  const handleSignOut = async () => {
    if (isSigningOut) return;
    setIsSigningOut(true);
    try {
      await signOut();
    } catch (logoutError) {
      console.error('[SettingsHeader] Logout failed:', logoutError);
    } finally {
      if (typeof window !== 'undefined') window.location.hash = '#/login';
      setIsSigningOut(false);
    }
  };

  if (isMobileDrillDown) {
    return (
      <header
        className="bg-gradient-to-r from-[#0A3D3A] via-[#0F4F4C] to-[#14534F] text-white border border-emerald-800/50 rounded-2xl sm:rounded-3xl shadow-md shadow-emerald-950/20 p-3 sm:p-4 box-border w-full shrink-0 transition-all"
        dir="rtl"
      >
        <div className="flex items-center gap-2 sm:gap-3 w-full min-w-0">
          <BackButton onClick={handleBack} title={backTitle} variant="emerald" size="md" />
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-950/70 text-emerald-300 shadow-inner" aria-hidden="true">
            <IconComponent size={20} className="shrink-0" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-sm sm:text-base md:text-lg font-black text-white font-cairo leading-tight truncate">{displayTitle}</h1>
            {activeInternalView && <p className="mt-0.5 block min-w-0 truncate text-[10px] font-medium text-emerald-100/85 font-cairo">{displaySubtitle}</p>}
          </div>
          {renderCashReportActions()}
        </div>
      </header>
    );
  }

  return (
    <header
      className="bg-gradient-to-r from-[#0A3D3A] via-[#0F4F4C] to-[#14534F] text-white border border-emerald-800/50 rounded-2xl sm:rounded-3xl shadow-md shadow-emerald-950/20 p-3 sm:p-4 box-border w-full shrink-0 transition-all"
      dir="rtl"
    >
      <div className="flex items-center justify-between gap-2 sm:gap-4 w-full min-w-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <BackButton onClick={handleBack} title={backTitle} variant="emerald" size="md" />
          <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-xl bg-emerald-950/70 text-emerald-300 flex items-center justify-center shrink-0 border border-emerald-500/30 shadow-inner">
            <IconComponent size={22} className="shrink-0 transition-transform duration-500 hover:rotate-45" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-sm sm:text-base md:text-lg font-black text-white font-cairo leading-tight truncate">
              {displayTitle}
            </h1>
            <p className={`text-[11px] sm:text-xs text-emerald-100/75 font-cairo truncate mt-0.5 font-medium ${activeInternalView ? 'block' : 'hidden sm:block'}`}>
              {displaySubtitle}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {renderCashReportActions()}
          {shouldShowSettingsLogout(isMobileDrillDown, isMobileViewport) && (
          <button
            type="button"
            onClick={() => { void handleSignOut(); }}
            disabled={isSigningOut}
            aria-label="تسجيل الخروج"
            title="تسجيل الخروج"
            className="shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-300/40 bg-red-500/10 px-2.5 sm:px-3 py-2 text-[11px] sm:text-xs font-bold text-white hover:bg-red-500/20 disabled:opacity-60 transition-colors"
          >
            {isSigningOut ? <LoaderCircle size={16} className="animate-spin" /> : <LogOut size={16} />}
            <span className="inline text-[10px] sm:text-xs">تسجيل الخروج</span>
          </button>
          )}
        </div>
      </div>
    </header>
  );
};
