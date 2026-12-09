export type TenantSubscriptionFilter = 'all' | 'active' | 'ending30' | 'ending7' | 'ending3' | 'ended';

export type TenantSubscriptionStatus = 'active' | 'expired' | 'suspended';

const DAY_MS = 24 * 60 * 60 * 1000;

export function calculateTenantSubscriptionDaysRemaining(
  endDate: string | Date | null | undefined,
  now = Date.now(),
): number | null {
  if (!endDate) return null;
  const expiry = endDate instanceof Date ? endDate.getTime() : new Date(endDate).getTime();
  if (!Number.isFinite(expiry)) return null;
  return Math.max(0, Math.ceil((expiry - now) / DAY_MS));
}

export function getTenantSubscriptionStatus(
  subscription: { isActive: boolean; endDate?: string | Date | null },
  now = Date.now(),
): TenantSubscriptionStatus {
  if (!subscription.isActive) return 'suspended';
  if (!subscription.endDate) return 'expired';
  const expiry = subscription.endDate instanceof Date
    ? subscription.endDate.getTime()
    : new Date(subscription.endDate).getTime();
  if (!Number.isFinite(expiry) || expiry <= now) return 'expired';
  return 'active';
}

export function matchesTenantSubscriptionFilter(
  subscription: { isActive: boolean; endDate?: string | Date | null },
  filter: TenantSubscriptionFilter,
  now = Date.now(),
): boolean {
  if (filter === 'all') return true;
  const status = getTenantSubscriptionStatus(subscription, now);
  if (filter === 'active') return status === 'active';
  if (filter === 'ended') return status !== 'active';
  if (status !== 'active') return false;

  const remainingMs = new Date(subscription.endDate as string | Date).getTime() - now;
  const thresholds: Record<'ending30' | 'ending7' | 'ending3', number> = {
    ending30: 30,
    ending7: 7,
    ending3: 3,
  };
  return remainingMs > 0 && remainingMs <= thresholds[filter] * DAY_MS;
}
