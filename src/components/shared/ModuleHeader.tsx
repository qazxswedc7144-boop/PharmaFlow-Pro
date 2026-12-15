import React from 'react';
import { ArrowRight } from 'lucide-react';

export interface ModuleHeaderProps {
  title: string;
  subtitle?: React.ReactNode;
  icon: React.ReactNode;
  onBack?: () => void;
  backLabel?: string;
  actions?: React.ReactNode;
}

export const ModuleHeader: React.FC<ModuleHeaderProps> = ({
  title,
  subtitle,
  icon,
  onBack,
  backLabel,
  actions,
}) => (
  <header dir="rtl" className="bg-white rounded-2xl p-3 shadow-2xs border border-slate-100">
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-2 min-w-0">
        {onBack && (
          <button
            type="button"
            aria-label={backLabel || 'الرجوع للرئيسية'}
            title={backLabel || 'الرجوع للرئيسية'}
            onClick={onBack}
            className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-xl shrink-0 transition-colors active:scale-95"
          >
            <ArrowRight className="w-4 h-4" />
          </button>
        )}
        <div className="w-8 h-8 bg-[#064e46] text-white rounded-xl flex items-center justify-center shrink-0 shadow-xs">
          {icon}
        </div>
        <div className="min-w-0">
          <h1 className="text-sm font-bold text-slate-900 leading-relaxed truncate">{title}</h1>
          {subtitle && <p className="text-[11px] text-slate-500 leading-snug">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
    </div>
  </header>
);

export default ModuleHeader;
