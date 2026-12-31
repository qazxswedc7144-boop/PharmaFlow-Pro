export type TenantSubscriptionFilter = 'all' | 'active' | 'ending30' | 'ending7' | 'ending3' | 'ended';

export type TenantSubscriptionStatus = 'active' | 'expired' | 'suspended';

const DAY_MS = 24 * 60 * 60 * 1000;

export function calculateTenantSubscriptionDaysRemaining(
  endDate: string | Date | null | undefined,
  now = Date.now(),
  planCode?: string | null,
): number | null {
  if (planCode === "TRIAL" || !endDate) return null;
  const expiry = endDate instanceof Date ? endDate.getTime() : new Date(endDate).getTime();
  if (!Number.isFinite(expiry)) return null;
  return Math.max(0, Math.ceil((expiry - now) / DAY_MS));
}

export function getTenantSubscriptionStatus(
  subscription: { isActive: boolean; endDate?: string | Date | null; planCode?: string | null },
  now = Date.now(),
): TenantSubscriptionStatus {
  if (!subscription.isActive) return 'suspended';
  if (subscription.planCode === 'TRIAL') return 'active';
  if (!subscription.endDate) return 'expired';
  const expiry = subscription.endDate instanceof Date
    ? subscription.endDate.getTime()
    : new Date(subscription.endDate).getTime();
  if (!Number.isFinite(expiry) || expiry <= now) return 'expired';
  return 'active';
}

export function matchesTenantSubscriptionFilter(
  subscription: { isActive: boolean; endDate?: string | Date | null; planCode?: string | null },
  filter: TenantSubscriptionFilter,
  now = Date.now(),
): boolean {
  if (filter === 'all') return true;
  const status = getTenantSubscriptionStatus(subscription, now);
  if (filter === 'active') return status === 'active';
  if (filter === 'ended') return status !== 'active';
  if (subscription.planCode === 'TRIAL' || status !== 'active') return false;

  const remainingMs = new Date(subscription.endDate as string | Date).getTime() - now;
  const thresholds: Record<'ending30' | 'ending7' | 'ending3', number> = {
    ending30: 30,
    ending7: 7,
    ending3: 3,
  };
  return remainingMs > 0 && remainingMs <= thresholds[filter] * DAY_MS;
}


export type SaaSActiveTab = 'dev' | 'saas';

export function getSaaSProductionVisibility(isProd: boolean): {
  showDevTab: boolean;
  showQaTester: boolean;
} {
  return { showDevTab: !isProd, showQaTester: !isProd };
}

export function resolveSaaSActiveTab(isProd: boolean, activeTab: SaaSActiveTab): SaaSActiveTab {
  return isProd ? 'saas' : activeTab;
}

export function normalizeSubscriptionDurationInput(value: string): string {
  const digitsOnly = value.replace(/\D/g, '');
  return digitsOnly.replace(/^0+(?=\d)/, '');
}

export function parseSubscriptionDurationMonths(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const months = Number(value);
  return Number.isInteger(months) && months >= 1 && months <= 60 ? months : null;
}

export function formatSaaSDate(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}/${month}/${day}`;
}


export interface TenantSubscriptionDisplay {
  isTrial: boolean;
  status: TenantSubscriptionStatus;
  planName: string;
  endDateLabel: string;
  daysRemainingLabel: string | null;
  usageLabel: string | null;
}

export function getTenantSubscriptionDisplay(
  subscription: {
    isActive: boolean;
    planCode?: string | null;
    planName?: string | null;
    endDate?: string | Date | null;
  },
  usageCount?: number | null,
  now = Date.now(),
): TenantSubscriptionDisplay {
  const isTrial = subscription.planCode === 'TRIAL';
  const status = getTenantSubscriptionStatus(subscription, now);
  const daysRemaining = isTrial
    ? null
    : calculateTenantSubscriptionDaysRemaining(subscription.endDate, now);
  const normalizedUsage = typeof usageCount === 'number' && Number.isFinite(usageCount)
    ? Math.max(0, Math.floor(usageCount))
    : null;

  return {
    isTrial,
    status,
    planName: subscription.planName || subscription.planCode || 'لا توجد خطة مسجلة',
    endDateLabel: isTrial ? 'بدون انتهاء زمني' : formatSaaSDate(subscription.endDate),
    daysRemainingLabel: isTrial
      ? null
      : status === 'active' && daysRemaining !== null
        ? `متبقي ${daysRemaining} يوماً`
        : status === 'expired' ? 'انتهت المدة' : 'الاشتراك موقوف',
    usageLabel: isTrial
      ? normalizedUsage === null
        ? 'الاستخدام غير متاح'
        : `${normalizedUsage} / 200 عملية · متبقي ${Math.max(0, 200 - normalizedUsage)} عملية`
      : null,
  };
}

export function getTenantHistoryModalTitle(tenantName: string | null | undefined): string {
  const name = typeof tenantName === 'string' && tenantName.trim() ? tenantName.trim() : 'المؤسسة';
  return `السجل التاريخي لاشتراكات ${name}`;
}

export type PlatformTenantSubscriptionStatus = TenantSubscriptionStatus | 'missing';

export interface PlatformOwnerTenantSubscriptionSummary {
  isPlatformOwnerExempt: boolean;
  tenantStatus: PlatformTenantSubscriptionStatus;
  tenantName: string | null;
  planName: string | null;
}

export function getPlatformOwnerTenantSubscriptionSummary(
  isPlatformOwnerExempt: boolean,
  tenantId: string,
  tenants: Array<{
    id: string;
    name?: string | null;
    planName?: string | null;
    isActive: boolean;
    endDate?: string | Date | null;
  }> | null | undefined,
  now = Date.now(),
): PlatformOwnerTenantSubscriptionSummary {
  const tenant = tenants?.find((item) => item.id === tenantId);
  if (!tenant) {
    return { isPlatformOwnerExempt, tenantStatus: 'missing', tenantName: null, planName: null };
  }
  return {
    isPlatformOwnerExempt,
    tenantStatus: getTenantSubscriptionStatus(tenant, now),
    tenantName: tenant.name ?? null,
    planName: tenant.planName ?? null,
  };
}
