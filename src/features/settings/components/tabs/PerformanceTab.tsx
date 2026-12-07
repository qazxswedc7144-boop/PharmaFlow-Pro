import { SettingsCard, SettingSelect, SettingToggle } from '../shared/SettingsUI';
import { Cpu, Zap } from 'lucide-react';
import { useAdaptivePerformance, type EcoModeValue } from '../../../../hooks/useAdaptivePerformance';
import { useUIStore } from '../../../../store/useUIStore';

export default function PerformanceTab() {
  const {
    specs,
    ecoMode,
    simplifiedAnimations,
    isEcoActive,
    updateSetting,
    requestStateCleanup,
  } = useAdaptivePerformance();

  return (
    <div className="space-y-6">
      <SettingsCard
        title="الأداء وتوفير الموارد (Eco Mode)"
        description="تحليل مواصفات الجهاز وضبط استهلاك الذاكرة والمعالج لتحسين الاستجابة"
        icon={Cpu}
      >
        <div className="space-y-4 font-cairo">
          <p className="text-xs text-slate-500 leading-relaxed">
            يقوم النظام تلقائياً بتحليل مواصفات جهازك (المعالج والرامات وسرعة الاتصال) لتهيئة التطبيق للعمل بأعلى كفاءة وسلاسة، وتوفير استهلاك الذاكرة والبطارية على الهواتف والأجهزة ذات المواصفات الاقتصادية.
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <SettingSelect
              label="وضع التوفير والأداء الاقتصادي (Eco Mode)"
              value={ecoMode}
              onChange={(val) => updateSetting('eco_mode', val as EcoModeValue)}
              description="تخفيض استهلاك الذاكرة والمعالج عبر تقليص عمليات الخلفية وتحديد أحجام القوائم."
              options={[
                { value: 'auto', label: 'تلقائي (حسب مواصفات الجهاز)' },
                { value: 'enabled', label: 'مفعل دائماً (توفير أقصى للذاكرة)' },
                { value: 'disabled', label: 'معطل (أداء كامل بدون قيود)' },
              ]}
            />

            <div className="flex flex-col justify-end">
              <SettingToggle
                label="تبسيط وتخفيف الرسومات والحركة"
                description="إيقاف التأثيرات الحركية المعقدة لتسريع الاستجابة على المعالجات القديمة."
                checked={simplifiedAnimations}
                onChange={(val) => updateSetting('simplified_animations', val)}
              />
            </div>
          </div>

          <div className="p-4 bg-slate-50 dark:bg-slate-800 rounded-xl border border-slate-100 dark:border-slate-700 space-y-3">
            <h4 className="text-sm font-bold text-slate-700 dark:text-slate-200 flex items-center gap-2">
              <Cpu size={16} className="text-indigo-600 dark:text-indigo-400" />
              <span>تحليل مواصفات الجهاز الحالي:</span>
            </h4>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
              <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-100 dark:border-slate-800">
                <span className="text-slate-400 block mb-1">أنوية المعالج (CPU)</span>
                <span className="font-bold text-slate-700 dark:text-slate-300">{specs.hardwareConcurrency} أنوية</span>
              </div>
              <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-100 dark:border-slate-800">
                <span className="text-slate-400 block mb-1">ذاكرة الرام (RAM)</span>
                <span className="font-bold text-slate-700 dark:text-slate-300">
                  {specs.deviceMemory >= 8 ? '8+ جيجابايت' : `${specs.deviceMemory} جيجابايت`}
                </span>
              </div>
              <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-100 dark:border-slate-800">
                <span className="text-slate-400 block mb-1">وضع توفير البيانات</span>
                <span className="font-bold text-slate-700 dark:text-slate-300">{specs.saveData ? 'نشط' : 'غير نشط'}</span>
              </div>
              <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-100 dark:border-slate-800">
                <span className="text-slate-400 block mb-1">حالة الأداء الفعلية</span>
                <span className={`font-bold ${isEcoActive ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                  {isEcoActive ? 'نمط اقتصادي (Eco)' : 'نمط الأداء العالي'}
                </span>
              </div>
            </div>
            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => {
                  requestStateCleanup();
                  useUIStore.getState().addToast('تم تحرير وتنظيف ذاكرة التطبيق المؤقتة بنجاح.', 'success');
                }}
                className="px-4 py-2 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/40 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <Zap size={14} />
                <span>تحرير الذاكرة الفوري (Memory Clean)</span>
              </button>
            </div>
          </div>
        </div>
      </SettingsCard>
    </div>
  );
}
