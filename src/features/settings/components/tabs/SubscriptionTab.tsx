import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity, AlertTriangle, ArrowUpRight, Building2, Check, CheckCircle2,
  Copy, CreditCard, RefreshCw, ShieldCheck, Sparkles, X
} from 'lucide-react';
import {
  SubscriptionEntitlementService,
  type SubscriptionEntitlement,
} from '@/services/saas/subscriptionEntitlementService';
import { SubscriptionContactFooter, UNIFIED_SUPPORT_NUMBER } from '@/features/saas/components/SubscriptionContactFooter';
import { SAAS_PLAN_CATALOG, formatPlanLimit } from '@/shared/saas/planCatalog';
import {
  buildWhatsAppUpgradeRequest,
  calculateSubscriptionDaysRemaining,
  formatSubscriptionEndDate,
  shouldShowSubscriptionExpiryWarning,
  type PaidSubscriptionPlanCode,
} from './subscriptionUpgrade';

const PERIOD_OPTIONS = [
  { months: 1, label: 'شهر' },
  { months: 6, label: '6 أشهر' },
  { months: 12, label: 'سنة' },
] as const;

const PLAN_CODES: PaidSubscriptionPlanCode[] = ['BASIC', 'BUSINESS', 'ENTERPRISE'];

export default function SubscriptionTab() {
  const [entitlement, setEntitlement] = useState<SubscriptionEntitlement | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [isUpgradeModalOpen, setIsUpgradeModalOpen] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<PaidSubscriptionPlanCode>('BUSINESS');
  const [selectedPeriodMonths, setSelectedPeriodMonths] = useState<number>(12);
  const [copied, setCopied] = useState(false);

  const fetchEntitlement = useCallback(async () => {
    setIsLoading(true);
    setLoadError('');
    try {
      const result = await SubscriptionEntitlementService.getAuthoritativeEntitlement();
      if (!result.serverVerified) {
        throw new Error(result.enforcementReason || 'تعذر التحقق من الاشتراك من الخادم. تحقق من الاتصال ثم أعد المحاولة.');
      }
      setEntitlement(result);
    } catch (error: any) {
      setEntitlement(null);
      setLoadError(error?.message || 'تعذر جلب بيانات الاشتراك من الخادم.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchEntitlement();
    const refresh = () => void fetchEntitlement();
    window.addEventListener('saas-usage-updated', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('saas-usage-updated', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [fetchEntitlement]);

  const handleCopyTenantId = async () => {
    if (!entitlement?.tenantId) return;
    try {
      await navigator.clipboard.writeText(entitlement.tenantId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setLoadError('تعذر نسخ Tenant ID؛ يمكنك تحديد النص ونسخه يدوياً.');
    }
  };

  const plan = entitlement ? SAAS_PLAN_CATALOG[entitlement.plan] : null;
  const isTrial = entitlement?.plan === 'TRIAL' || entitlement?.isTrial === true;
  const expiresAt = entitlement?.expiresAt || null;
  const daysRemaining = useMemo(
    () => calculateSubscriptionDaysRemaining(expiresAt),
    [expiresAt],
  );
  const expiryTime = expiresAt ? new Date(expiresAt).getTime() : null;
  const isExpired = entitlement?.subscriptionStatus === 'EXPIRED' ||
    (expiryTime !== null && Number.isFinite(expiryTime) && expiryTime <= Date.now());
  const isWarning = entitlement?.isWarning || entitlement?.subscriptionStatus === 'WARNING';
  const isBlocked = entitlement?.isBlocked || entitlement?.subscriptionStatus === 'BLOCKED' || isExpired;
  const statusLabel = isExpired || isBlocked ? 'منتهي' : isWarning ? 'تحذير' : isTrial ? 'تجريبي' : 'نشط';
  const statusClass = isExpired || isBlocked
    ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900'
    : isWarning
      ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900'
      : 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900';

  const upgradeRequest = entitlement
    ? buildWhatsAppUpgradeRequest({
        tenantName: entitlement.tenantName || 'غير محدد',
        tenantId: entitlement.tenantId,
        planCode: selectedPlan,
        durationMonths: selectedPeriodMonths,
      })
    : null;

  if (isLoading) {
    return (
      <div className="w-full min-h-52 p-8 flex flex-col items-center justify-center gap-3 text-slate-500 font-bold" dir="rtl">
        <div className="w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin" />
        <span className="text-xs">جاري تحميل بيانات الاشتراك من الخادم...</span>
      </div>
    );
  }

  if (loadError || !entitlement || !plan) {
    return (
      <section className="w-full rounded-2xl border border-rose-200 bg-rose-50 p-5 text-right dark:border-rose-900 dark:bg-rose-950/30" dir="rtl" role="alert">
        <div className="flex items-center gap-2 text-rose-700 dark:text-rose-300 font-black">
          <AlertTriangle size={18} />
          <h3>تعذر تحميل الاشتراك</h3>
        </div>
        <p className="mt-2 text-sm text-rose-700 dark:text-rose-200">{loadError || 'لم تصل بيانات اشتراك موثوقة من الخادم.'}</p>
        <button type="button" onClick={() => void fetchEntitlement()} className="mt-4 inline-flex items-center justify-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-rose-700">
          <RefreshCw size={15} /> إعادة المحاولة
        </button>
      </section>
    );
  }

  const usageLimit = entitlement.transactionLimit ?? plan.transactionLimit;
  const usagePercent = usageLimit === -1 ? 0 : Math.min(100, Math.max(0, (entitlement.currentUsage / Math.max(1, usageLimit)) * 100));
  const remaining = usageLimit === -1 ? null : Math.max(0, usageLimit - entitlement.currentUsage);
  const progressClass = isBlocked ? 'bg-rose-500' : isWarning ? 'bg-amber-500' : 'bg-emerald-500';
  const paidPlan = !isTrial;

  return (
    <div className="space-y-5 sm:space-y-6" dir="rtl">
      <section id="settings-subscription-status-card" className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-700 dark:bg-slate-800">
        <header className="flex flex-col gap-3 border-b border-slate-100 bg-slate-50/80 p-4 dark:border-slate-700 dark:bg-slate-900/40 sm:flex-row sm:items-center sm:justify-between sm:p-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-emerald-500/20 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
              <CreditCard size={22} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-black text-slate-900 dark:text-white">{plan.name}</h2>
                <span className={'rounded-full border px-2.5 py-1 text-[11px] font-black ' + statusClass}>{statusLabel}</span>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">حالة الاشتراك والترخيص المعتمدة من الخادم</p>
            </div>
          </div>
          <div className="flex w-full shrink-0 flex-col gap-2 sm:w-auto sm:flex-row">
          <button
            id="btn-settings-refresh-subscription"
            type="button"
            onClick={() => void fetchEntitlement()}
            disabled={isLoading}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-xs font-black text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700 sm:w-auto"
          >
            <RefreshCw size={15} /> تحديث الحالة
          </button>
          <button
            id="btn-settings-upgrade-subscription"
            type="button"
            onClick={() => setIsUpgradeModalOpen(true)}
            className="inline-flex w-full shrink-0 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-black text-white shadow-sm hover:bg-emerald-700 sm:w-auto"
          >
            {paidPlan && expiresAt !== null && !isExpired ? <RefreshCw size={15} /> : <Sparkles size={15} />}
            {paidPlan && expiresAt === null ? 'إدارة / تغيير الباقة' : paidPlan && !isExpired ? 'تجديد الاشتراك' : 'ترقية الاشتراك'}
            <ArrowUpRight size={14} />
          </button>
          </div>
        </header>

        {shouldShowSubscriptionExpiryWarning(expiresAt) && daysRemaining !== null && (
          <section
            role="alert"
            aria-live="polite"
            className="mx-4 mt-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-right dark:border-amber-800 dark:bg-amber-950/30 sm:mx-5"
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <strong className="block text-sm font-black text-amber-900 dark:text-amber-200">
                  {daysRemaining === 1 ? 'ينتهي اشتراك مؤسستك خلال يوم واحد' : `ينتهي اشتراك مؤسستك خلال ${daysRemaining} يوماً`}
                </strong>
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">
                  تاريخ الانتهاء المعتمد من الخادم: {formatSubscriptionEndDate(expiresAt)}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setIsUpgradeModalOpen(true)}
                  className="inline-flex items-center justify-center gap-2 rounded-lg bg-amber-600 px-3 py-2 text-xs font-black text-white hover:bg-amber-700"
                >
                  <RefreshCw size={14} /> تجديد الاشتراك
                </button>
                {upgradeRequest && (
                  <a
                    href={upgradeRequest.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-2 rounded-lg border border-amber-400 px-3 py-2 text-xs font-black text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:text-amber-200 dark:hover:bg-amber-900/40"
                  >
                    <ArrowUpRight size={14} /> التواصل للتجديد
                  </a>
                )}
              </div>
            </div>
          </section>
        )}

        <div className="space-y-4 p-4 sm:p-5">
          {isTrial ? (
            <>
              <div className="grid grid-cols-3 gap-2 sm:gap-3">
                <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50 p-3 text-center dark:border-slate-700 dark:bg-slate-900/50">
                  <span className="block text-[10px] font-bold text-slate-500 dark:text-slate-400">المستخدم</span>
                  <strong className="mt-1 block truncate text-lg font-black tabular-nums text-slate-900 dark:text-white">{entitlement.currentUsage}</strong>
                  <span className="text-[10px] text-slate-400">عملية</span>
                </div>
                <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50 p-3 text-center dark:border-slate-700 dark:bg-slate-900/50">
                  <span className="block text-[10px] font-bold text-slate-500 dark:text-slate-400">المتبقي</span>
                  <strong className="mt-1 block truncate text-lg font-black tabular-nums text-emerald-600 dark:text-emerald-400">{remaining ?? '∞'}</strong>
                  <span className="text-[10px] text-slate-400">عملية</span>
                </div>
                <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50 p-3 text-center dark:border-slate-700 dark:bg-slate-900/50">
                  <span className="block text-[10px] font-bold text-slate-500 dark:text-slate-400">الحد</span>
                  <strong className="mt-1 block truncate text-lg font-black tabular-nums text-slate-900 dark:text-white">{usageLimit === -1 ? '∞' : usageLimit}</strong>
                  <span className="text-[10px] text-slate-400">عملية</span>
                </div>
              </div>
              <div className="rounded-xl border border-slate-100 bg-slate-50 p-3.5 dark:border-slate-700 dark:bg-slate-900/40">
                <div className="mb-2 flex items-center justify-between gap-3 text-xs font-bold text-slate-700 dark:text-slate-300">
                  <span>استهلاك العمليات التجريبية</span>
                  <span className="shrink-0 font-mono tabular-nums">{usagePercent.toFixed(0)}%</span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                  <div className={'h-full rounded-full transition-all duration-500 ' + progressClass} style={{ width: usagePercent + '%' }} />
                </div>
                {!isBlocked && entitlement.currentUsage >= (entitlement.warningThreshold ?? SAAS_PLAN_CATALOG.TRIAL.warningThreshold) && (
                  <p className="mt-2 text-xs font-bold text-amber-700 dark:text-amber-300">تنبيه: اقتربت من الحد التجريبي؛ يبدأ التحذير عند 180 عملية.</p>
                )}
                {isBlocked && <p className="mt-2 text-xs font-bold text-rose-700 dark:text-rose-300">تم بلوغ الحد أو انتهت صلاحية التجربة. اطلب الترقية لاستئناف العمليات.</p>}
              </div>
              <div className="rounded-xl border border-emerald-100 bg-emerald-50/70 px-3.5 py-3 dark:border-emerald-900/50 dark:bg-emerald-950/20">
                <div className="flex flex-col gap-1.5 text-xs sm:flex-row sm:items-center sm:justify-between">
                  <span className="flex items-center gap-2 font-black text-emerald-800 dark:text-emerald-300"><Activity size={15} /> حالة الحساب التجريبي: {statusLabel}</span>
                  <span className="text-emerald-700 dark:text-emerald-400">{isBlocked ? 'يلزم تفعيل باقة مدفوعة لمتابعة العمليات' : 'الحساب متاح ضمن الحد التجريبي'}</span>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-emerald-100 bg-emerald-50/60 p-3.5 dark:border-emerald-900/50 dark:bg-emerald-950/20">
                  <div className="flex items-center gap-2 text-sm font-black text-emerald-800 dark:text-emerald-300"><ShieldCheck size={17} /> عمليات غير محدودة</div>
                  <p className="mt-1 text-xs text-emerald-700 dark:text-emerald-400">لا يوجد سقف لعدد العمليات في هذه الباقة.</p>
                </div>
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3.5 dark:border-slate-700 dark:bg-slate-900/50">
                  <span className="block text-[11px] font-bold text-slate-500 dark:text-slate-400">تاريخ الانتهاء</span>
                  <strong className="mt-1 block text-sm font-black text-slate-900 dark:text-white">{formatSubscriptionEndDate(expiresAt)}</strong>
                  <span className="mt-1 block text-xs text-slate-500 dark:text-slate-400">{daysRemaining === null ? 'المدة غير محددة' : daysRemaining + ' يوم متبقٍ'}</span>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-900/50">
                  <span className="block text-[11px] font-bold text-slate-500 dark:text-slate-400">حد الفروع</span>
                  <strong className="mt-1 block text-sm font-black text-slate-900 dark:text-white">{plan.maxBranches === -1 ? 'غير محدود' : formatPlanLimit(plan.maxBranches) + ' فرع'}</strong>
                </div>
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-900/50">
                  <span className="block text-[11px] font-bold text-slate-500 dark:text-slate-400">حد المستخدمين</span>
                  <strong className="mt-1 block text-sm font-black text-slate-900 dark:text-white">{plan.maxUsers === -1 ? 'غير محدود' : formatPlanLimit(plan.maxUsers) + ' مستخدم'}</strong>
                </div>
              </div>
            </>
          )}
        </div>
      </section>

      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-800 sm:p-5">
        <div className="mb-4 flex items-center gap-3 border-b border-slate-100 pb-3 dark:border-slate-700">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400"><Building2 size={20} /></div>
          <div>
            <h3 className="text-sm font-black text-slate-900 dark:text-white">بيانات المنشأة والترخيص</h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">البيانات الفعلية المرتبطة بالجلسة والاشتراك</p>
          </div>
        </div>
        <div className="space-y-2.5 text-xs">
          <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 p-3 dark:bg-slate-900/50">
            <span className="shrink-0 font-bold text-slate-500 dark:text-slate-400">اسم المنشأة</span>
            <strong className="min-w-0 text-left font-black text-slate-900 dark:text-white">{entitlement.tenantName || 'غير متاح'}</strong>
          </div>
          <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 p-3 dark:bg-slate-900/50">
            <span className="shrink-0 font-bold text-slate-500 dark:text-slate-400">الفرع الحالي</span>
            <strong className="min-w-0 text-left font-black text-slate-900 dark:text-white">{entitlement.branchName || 'غير محدد'}</strong>
          </div>
          <div className="flex flex-col gap-2 rounded-xl bg-slate-50 p-3 dark:bg-slate-900/50 sm:flex-row sm:items-center sm:justify-between">
            <span className="font-bold text-slate-500 dark:text-slate-400">Tenant ID</span>
            <div className="flex min-w-0 items-center gap-2" dir="ltr">
              <code className="min-w-0 break-all text-left font-mono text-[11px] text-slate-800 dark:text-slate-100">{entitlement.tenantId}</code>
              <button type="button" onClick={() => void handleCopyTenantId()} className="shrink-0 rounded-lg p-2 text-slate-500 hover:bg-slate-200 hover:text-emerald-600 dark:hover:bg-slate-700" aria-label="نسخ Tenant ID" title="نسخ Tenant ID">
                {copied ? <Check size={15} className="text-emerald-500" /> : <Copy size={15} />}
              </button>
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 p-3 dark:bg-slate-900/50">
            <span className="shrink-0 font-bold text-slate-500 dark:text-slate-400">الخطة</span>
            <strong className="text-left font-black text-slate-900 dark:text-white">{plan.name} ({plan.code})</strong>
          </div>
        </div>
      </section>

      <div className="pt-1">
        <SubscriptionContactFooter
          supportNumber={UNIFIED_SUPPORT_NUMBER}
          tenantName={entitlement.tenantName || undefined}
          tenantId={entitlement.tenantId}
          systemVersion="2.5.0"
        />
      </div>

      {isUpgradeModalOpen && (
        <div id="subscription-upgrade-modal-backdrop" className="fixed inset-0 z-[2000] flex items-center justify-center overflow-y-auto bg-slate-950/70 p-3 backdrop-blur-sm sm:p-6" dir="rtl">
          <div role="dialog" aria-modal="true" aria-labelledby="subscription-upgrade-title" className="my-auto w-full max-w-2xl rounded-2xl border border-slate-200 bg-white p-4 shadow-2xl dark:border-slate-700 dark:bg-slate-900 sm:p-6">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h3 id="subscription-upgrade-title" className="text-lg font-black text-slate-900 dark:text-white">ترقية / تجديد الاشتراك</h3>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">اختر الباقة والمدة لإرسال طلبك إلى إدارة PharmaFlow Pro.</p>
              </div>
              <button type="button" onClick={() => setIsUpgradeModalOpen(false)} className="rounded-full bg-slate-100 p-2 text-slate-500 hover:bg-slate-200 dark:bg-slate-800" aria-label="إغلاق"><X size={17} /></button>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {PLAN_CODES.map((code) => {
                const item = SAAS_PLAN_CATALOG[code];
                const active = selectedPlan === code;
                return (
                  <button key={code} type="button" onClick={() => setSelectedPlan(code)} aria-pressed={active} className={'rounded-xl border-2 p-3 text-right transition ' + (active ? 'border-emerald-500 bg-emerald-50/70 dark:bg-emerald-950/30' : 'border-slate-200 hover:border-slate-300 dark:border-slate-700')}>
                    <span className="block text-sm font-black text-slate-900 dark:text-white">{item.name}</span>
                    <span className="mt-1 block text-[11px] font-bold text-slate-500 dark:text-slate-400">{code}</span>
                    <span className="mt-3 block text-xs font-bold text-slate-700 dark:text-slate-200">{item.maxBranches === -1 ? 'غير محدود' : formatPlanLimit(item.maxBranches) + ' فروع'}</span>
                    <span className="mt-1 block text-xs font-bold text-slate-700 dark:text-slate-200">{item.maxUsers === -1 ? 'غير محدود' : formatPlanLimit(item.maxUsers) + ' مستخدمين'}</span>
                    {active && <CheckCircle2 size={16} className="mt-2 text-emerald-600" />}
                  </button>
                );
              })}
            </div>
            <div className="mt-4 rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
              <span className="mb-2 block text-xs font-bold text-slate-600 dark:text-slate-300">مدة الاشتراك</span>
              <div className="grid grid-cols-3 gap-2">
                {PERIOD_OPTIONS.map((period) => (
                  <button key={period.months} type="button" onClick={() => setSelectedPeriodMonths(period.months)} aria-pressed={selectedPeriodMonths === period.months} className={'rounded-lg px-2 py-2 text-xs font-black ' + (selectedPeriodMonths === period.months ? 'bg-emerald-600 text-white' : 'bg-white text-slate-600 dark:bg-slate-700 dark:text-slate-200')}>
                    {period.label}
                  </button>
                ))}
              </div>
            </div>
            {upgradeRequest && (
              <a id="btn-request-upgrade-whatsapp" href={upgradeRequest.url} target="_blank" rel="noopener noreferrer" className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-black text-white shadow-sm hover:bg-emerald-700">
                <ArrowUpRight size={17} /> إرسال طلب الترقية عبر واتساب
              </a>
            )}
            <p className="mt-2 text-center text-[10px] text-slate-500 dark:text-slate-400">لن يتم تفعيل الباقة محلياً؛ التفعيل يتم حصراً من الخادم بواسطة مالك المنصة الموثّق.</p>
          </div>
        </div>
      )}
    </div>
  );
}
