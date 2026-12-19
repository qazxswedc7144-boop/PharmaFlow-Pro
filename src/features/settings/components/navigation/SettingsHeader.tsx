import React from 'react';
import { LogOut, Settings, LucideIcon, LoaderCircle } from 'lucide-react';
import { BackButton } from '@/components/shared/BackButton';
import { useAuth } from '@features/auth/hooks/useAuth';
import { resolveSettingsBackDestination, shouldShowSettingsLogout } from '../../navigation/settingsNavigation';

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
  const displayTitle = activeSectionTitle || "الإعدادات";
  const displaySubtitle = activeSectionDescription || "إدارة وضبط إعدادات النظام";
  const IconComponent = activeSectionIcon || Settings;
  const { signOut } = useAuth();
  const [isSigningOut, setIsSigningOut] = React.useState(false);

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
          <h1 className="min-w-0 flex-1 text-sm sm:text-base md:text-lg font-black text-white font-cairo leading-tight truncate">
            {displayTitle}
          </h1>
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
            <p className="text-[11px] sm:text-xs text-emerald-100/75 font-cairo hidden sm:block truncate mt-0.5 font-medium">
              {displaySubtitle}
            </p>
          </div>
        </div>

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
    </header>
  );
};
