import React from 'react';
import {
  ArrowRight,
  PieChart,
  Sparkles,
  BarChart3,
  Package,
  Calendar,
  Layers,
  TrendingUp,
  DollarSign,
  Users,
  Truck,
  ShoppingCart,
  History,
  Clock,
} from 'lucide-react';

interface ReportsModuleProps {
  onBack?: () => void;
  onNavigate?: (route: string) => void;
}

export const REPORT_CARDS = [
  {
    id: 'financial',
    title: 'مركز التقارير والتحليلات المالية الموحد',
    subTitle: '(Enterprise Center)',
    desc: 'المنصة المركزية الشاملة: ميزان المراجعة، الأرباح والخسائر، الميزانية العمومية، التدفقات النقدية، تقييم المخزون، تعمير الذمم، الضرائب وسجل التدقيق مع تصدير PDF و Excel.',
    icon: BarChart3,
    bg: 'bg-[#064e46]',
    text: 'text-[#064e46]',
    route: 'reports/financial-engine',
  },
  {
    id: 'inventory',
    title: 'المخزون المتبقي',
    desc: 'عرض الكميات المتاحة حالياً في جميع المستودعات مع تنبيهات النواقص.',
    icon: Package,
    bg: 'bg-blue-600',
    text: 'text-blue-600',
    route: 'reports/remaining-stock',
  },
  {
    id: 'expiry',
    title: 'تقرير الصلاحية',
    desc: 'تنبيهات مبكرة للأصناف القريبة من الانتهاء لتقليل الهالك.',
    icon: Calendar,
    bg: 'bg-amber-500',
    text: 'text-amber-500',
    route: 'reports/expiry-items',
  },
  {
    id: 'movement',
    title: 'حركة الأصناف',
    desc: 'تتبع كامل لدورة حياة الصنف من التوريد وحتى البيع النهائي.',
    icon: Layers,
    bg: 'bg-purple-600',
    text: 'text-purple-600',
    route: 'reports/item-movement-details',
  },
  {
    id: 'sales-items',
    title: 'مبيعات الأصناف',
    desc: 'تحليل حجم المبيعات لكل صنف مقارنة الفترات الزمنية.',
    icon: TrendingUp,
    bg: 'bg-emerald-600',
    text: 'text-emerald-600',
    route: 'reports/sales-by-item',
  },
  {
    id: 'profit-items',
    title: 'أرباح الأصناف',
    desc: 'تحليل الربحية لكل صنف بناءً على متوسط تكلفة الشراء وسعر البيع.',
    icon: DollarSign,
    bg: 'bg-indigo-600',
    text: 'text-indigo-600',
    route: 'reports/item-profits',
  },
  {
    id: 'profit-customers',
    title: 'أرباح العملاء',
    desc: 'تحديد العملاء الأكثر ربحية وتحليل حجم مشترياتهم السنوية.',
    icon: Users,
    bg: 'bg-pink-600',
    text: 'text-pink-600',
    route: 'reports/customer-profit',
  },
  {
    id: 'profit-suppliers',
    title: 'أرباح الموردين',
    desc: 'تقييم الموردين بناءً على هوامش الربح وتكاليف التوريد.',
    icon: Truck,
    bg: 'bg-orange-500',
    text: 'text-orange-500',
    route: 'reports/supplier-profit',
  },
  {
    id: 'purchases-items',
    title: 'مشتريات الأصناف',
    desc: 'تقرير مجمع لجميع عمليات الشراء مصنفة حسب الصنف والمورد.',
    icon: ShoppingCart,
    bg: 'bg-teal-600',
    text: 'text-teal-600',
    route: 'reports/purchases-by-item',
  },
  {
    id: 'account-movement',
    title: 'حركة الحسابات',
    desc: 'كشف تفصيلي لجميع الحركات المالية والقيود المحاسبية للفترة.',
    icon: History,
    bg: 'bg-slate-700',
    text: 'text-slate-700',
    route: 'reports/account-movement',
  },
  {
    id: 'aging',
    title: 'تعمير الذمم',
    desc: 'تحليل المديونيات المتأخرة للعملاء والموردين حسب الفترات الزمنية.',
    icon: Clock,
    bg: 'bg-rose-600',
    text: 'text-rose-600',
    route: 'aging-report',
  },
] as const;

export const ReportsModule: React.FC<ReportsModuleProps> = ({ onBack, onNavigate }) => {
  return (
    <div dir="rtl" className="w-full min-h-screen bg-slate-50/50 p-[4px] text-right font-sans">
      {/* 1. Header العلوي */}
      <div className="bg-white rounded-2xl p-3 shadow-2xs border border-slate-100 mb-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              aria-label="رجوع"
              onClick={() => (onBack ? onBack() : onNavigate?.('dashboard'))}
              className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-xl shrink-0 transition-colors active:scale-95"
            >
              <ArrowRight className="w-4 h-4" />
            </button>

            <div className="w-8 h-8 bg-[#064e46] text-white rounded-xl flex items-center justify-center shrink-0 shadow-xs">
              <PieChart className="w-4 h-4 text-emerald-300" />
            </div>

            <div className="min-w-0">
              <h1 className="text-sm font-bold text-slate-900 whitespace-nowrap leading-relaxed py-0.5 overflow-visible">
                مركز التقارير الذكي
              </h1>
              <p className="text-[10px] text-slate-400 font-mono tracking-wider uppercase -mt-1">
                INTELLIGENCE REPORTS CENTER
              </p>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => onNavigate?.('advanced-reports')}
          className="w-full mt-2.5 py-2 px-3 bg-[#064e46] hover:bg-emerald-900 text-white text-xs font-bold rounded-xl flex items-center justify-center gap-2 shadow-xs transition-colors active:scale-[0.99]"
        >
          <Sparkles className="w-3.5 h-3.5 text-emerald-300" />
          <span>تحليل ذكي للأداء</span>
        </button>
      </div>

      {/* 2. شبكة البطاقات الهيكلية الموحدة للموبايل */}
      <div className="space-y-2">
        {REPORT_CARDS.map((card) => {
          const IconComponent = card.icon;
          return (
            <div
              key={card.id}
              onClick={() => onNavigate?.(card.route)}
              className="bg-white p-3 rounded-2xl border border-slate-100 shadow-2xs hover:shadow-md transition-all cursor-pointer active:scale-[0.99]"
            >
              <div className="flex items-start gap-2.5 mb-1">
                <div className={`w-7 h-7 ${card.bg} text-white rounded-xl flex items-center justify-center shrink-0 shadow-xs mt-0.5`}>
                  <IconComponent className="w-4 h-4" />
                </div>

                <div className="min-w-0 flex-1">
                  <h3 className="text-xs sm:text-sm font-bold text-slate-800 leading-snug">
                    {card.title}
                  </h3>
                  {'subTitle' in card && card.subTitle && (
                    <span className="block text-[11px] font-mono text-emerald-700 font-semibold mt-0.5 tracking-tight text-right">
                      {card.subTitle}
                    </span>
                  )}
                </div>
              </div>

              <p className="text-[11px] text-slate-500 leading-relaxed pr-[36px]">
                {card.desc}
              </p>
            </div>
          );
        })}
      </div>

      <div className="mt-3 p-2 text-center text-[10px] text-slate-400 flex items-center justify-center gap-2">
        <span>إجمالي التقارير المتاحة: {REPORT_CARDS.length}</span>
        <span>•</span>
        <span className="text-emerald-700 font-bold">تحديث مباشر</span>
      </div>
    </div>
  );
};

export default ReportsModule;
