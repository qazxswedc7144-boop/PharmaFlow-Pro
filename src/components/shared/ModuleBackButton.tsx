import React from 'react';
import { ArrowRight } from 'lucide-react';

interface ModuleBackButtonProps {
  onClick: () => void;
  variant?: 'light' | 'dark';
  label?: string;
  'aria-label'?: string;
  className?: string;
}

export const ModuleBackButton: React.FC<ModuleBackButtonProps> = ({
  onClick,
  variant = 'light',
  label = 'الرجوع للرئيسية',
  'aria-label': ariaLabel,
  className = '',
}) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={ariaLabel ?? label}
    title={label}
    className={`rounded-xl p-1.5 shrink-0 transition-colors active:scale-95 ${
      variant === 'dark'
        ? 'text-white hover:bg-white/10'
        : 'text-slate-600 hover:bg-slate-100'
    } ${className}`}
  >
    <ArrowRight className="w-4 h-4" />
  </button>
);
