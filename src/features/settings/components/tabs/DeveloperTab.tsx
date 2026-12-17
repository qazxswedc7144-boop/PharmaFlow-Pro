import { formatDateTimeEN } from '@/utils/dateFormat';
import { useEffect, useState } from 'react';
import { AlertCircle, Check, Code, Copy, RefreshCw } from 'lucide-react';
import { SettingsCard, SettingToggle } from '../shared/SettingsUI';
import { settingsService, type SettingValue } from '../../data/SettingsService';
import { useAuthStore } from '@/store/authStore';
import { formatSafeDiagnosticLogForCopy, loadSafeDiagnosticLogs, type SafeDiagnosticLog } from './developerDiagnostics';

type DiagnosticLoadState = 'loading' | 'ready' | 'error' | 'unauthorized';

export default function DeveloperTab() {
  const [settings, setSettings] = useState<Record<string, SettingValue>>({});
  const [diagnosticLogs, setDiagnosticLogs] = useState<SafeDiagnosticLog[]>([]);
  const [diagnosticState, setDiagnosticState] = useState<DiagnosticLoadState>('loading');
  const [loadedScopeKey, setLoadedScopeKey] = useState('');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyFailedId, setCopyFailedId] = useState<string | null>(null);

  const tenantId = useAuthStore(state => state.tenantId);
  const userId = useAuthStore(state => state.user?.id || (state.user as any)?.user_id || '');
  const isAuthenticated = useAuthStore(state => state.isAuthenticated);
  const roles = useAuthStore(state => state.roles);
  const permissions = useAuthStore(state => state.permissions);
  const permissionsLoaded = useAuthStore(state => state.permissionsLoaded);
  const scopeKey = String(tenantId || '') + ':' + String(userId || '');
  const roleKey = Array.isArray(roles) ? roles.join('|') : '';
  const permissionKey = Array.isArray(permissions) ? permissions.join('|') : '';

  useEffect(() => {
    settingsService.getSettingsGroup(['dev_debug_mode', 'dev_show_logs', 'dev_feature_flags']).then(setSettings);
  }, []);

  useEffect(() => {
    let active = true;
    setDiagnosticLogs([]);
    setLoadedScopeKey('');
    setCopiedId(null);
    setCopyFailedId(null);
    setDiagnosticState('loading');
    void loadSafeDiagnosticLogs().then(logs => {
      if (!active) return;
      setDiagnosticLogs(logs);
      setLoadedScopeKey(scopeKey);
      setDiagnosticState('ready');
    }).catch(error => {
      if (!active) return;
      setDiagnosticLogs([]);
      setLoadedScopeKey(scopeKey);
      setDiagnosticState(error?.code === 'DIAGNOSTIC_UNAUTHORIZED' ? 'unauthorized' : 'error');
    });
    return () => { active = false; };
  }, [scopeKey, roleKey, permissionKey, permissionsLoaded, isAuthenticated, refreshVersion]);

  const handleChange = (key: string, value: SettingValue) => {
    setSettings(prev => ({ ...prev, [key]: value }));
    settingsService.saveSetting(key, value, true);
  };

  const handleCopy = async (entry: SafeDiagnosticLog) => {
    setCopiedId(null);
    setCopyFailedId(null);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(formatSafeDiagnosticLogForCopy(entry));
      setCopiedId(entry.id);
    } catch {
      setCopyFailedId(entry.id);
    }
  };

  const visibleState = loadedScopeKey === scopeKey ? diagnosticState : 'loading';
  const visibleLogs = loadedScopeKey === scopeKey ? diagnosticLogs : [];

  return (
    <div className="space-y-6">
      <SettingsCard title="إعدادات المطور (Developer & Diagnostics)" description="أدوات متقدمة لتشخيص المشاكل واختبار الميزات الجديدة" icon={Code}>
        <div className="p-4 bg-amber-50 border border-amber-100 rounded-xl mb-6 text-amber-800 text-sm font-cairo">
          <strong>تحذير:</strong> تغيير هذه الإعدادات قد يؤثر على استقرار النظام. لا تقم بتعديلها إلا إذا طلب منك فريق الدعم الفني ذلك.
        </div>
        <div className="space-y-4">
          <SettingToggle label="وضع التصحيح (Debug Mode)" description="إظهار تفاصيل الأخطاء الفنية (Stack Traces)"
            checked={!!settings.dev_debug_mode} onChange={(v: boolean) => handleChange('dev_debug_mode', v)} />
          <SettingToggle label="مراقبة الأداء (Performance Logs)" description="تسجيل سرعة العمليات وتحليل الـ Render"
            checked={!!settings.dev_show_logs} onChange={(v: boolean) => handleChange('dev_show_logs', v)} />
          <SettingToggle label="الميزات التجريبية (Feature Flags)" description="تفعيل الميزات التي لا تزال قيد التطوير (Beta)"
            checked={!!settings.dev_feature_flags} onChange={(v: boolean) => handleChange('dev_feature_flags', v)} />
        </div>
      </SettingsCard>

      <SettingsCard title="سجلات التشخيص الأخيرة (آخر 5 أخطاء)"
        description="سجلات محلية منقّحة ومحصورة في نطاق المؤسسة النشطة." icon={AlertCircle}>
        <div className="flex justify-end">
          <button type="button" onClick={() => setRefreshVersion(value => value + 1)}
            disabled={visibleState === 'loading'}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50">
            <RefreshCw size={15} /> تحديث السجلات
          </button>
        </div>
        {visibleState === 'loading' && <p role="status" className="text-sm text-slate-500 font-cairo">جارٍ تحميل سجلات التشخيص...</p>}
        {visibleState === 'unauthorized' && <p role="status" className="text-sm text-amber-700 dark:text-amber-300 font-cairo">لا تتوفر لديك صلاحية عرض سجلات التشخيص أو لا يوجد سياق مؤسسة نشط.</p>}
        {visibleState === 'error' && <p role="alert" className="text-sm text-red-700 dark:text-red-300 font-cairo">تعذر تحميل سجلات التشخيص.</p>}
        {visibleState === 'ready' && visibleLogs.length === 0 && <p role="status" className="text-sm text-slate-500 font-cairo">لا توجد سجلات أخطاء ضمن نطاق مؤسستك حالياً.</p>}
        {visibleState === 'ready' && visibleLogs.length > 0 && (
          <div className="space-y-3">
            {visibleLogs.map(entry => (
              <article key={entry.id} className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {Number.isNaN(Date.parse(entry.timestamp)) ? entry.timestamp : formatDateTimeEN(entry.timestamp, String(entry.timestamp))}
                  </div>
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    <span>{entry.operation}</span>
                    {entry.errorCode && <span className="rounded bg-slate-200 dark:bg-slate-700 px-2 py-1">{entry.errorCode}</span>}
                  </div>
                </div>
                <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">{entry.errorName}</div>
                <p className="text-sm leading-relaxed text-slate-700 dark:text-slate-300 break-words">{entry.errorMessage}</p>
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" onClick={() => void handleCopy(entry)}
                    className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold text-[#064e46] dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40">
                    {copiedId === entry.id ? <Check size={14} /> : <Copy size={14} />}
                    {copiedId === entry.id ? 'تم النسخ' : 'نسخ'}
                  </button>
                  {copyFailedId === entry.id && <span role="alert" className="text-xs text-red-600">تعذر النسخ من هذا الجهاز.</span>}
                </div>
              </article>
            ))}
          </div>
        )}
      </SettingsCard>
    </div>
  );
}
