import { UNIFIED_SUPPORT_NUMBER } from '@/features/saas/components/SubscriptionContactFooter';
import type { SubscriptionPlanCode } from '@/services/saas/subscriptionEntitlementService';

export type PaidSubscriptionPlanCode = Exclude<SubscriptionPlanCode, 'TRIAL'>;

export interface UpgradeRequestInput {
  tenantName: string;
  tenantId: string;
  planCode: PaidSubscriptionPlanCode;
  durationMonths: number;
}

export function buildWhatsAppUpgradeRequest(input: UpgradeRequestInput) {
  const message = [
    'طلب ترقية / تجديد اشتراك PharmaFlow Pro',
    'اسم المنشأة: ' + input.tenantName,
    'Tenant ID: ' + input.tenantId,
    'الباقة المطلوبة: ' + input.planCode,
    'المدة: ' + input.durationMonths + ' شهر',
  ].join('\n');
  return {
    message,
    url: 'https://wa.me/967' + UNIFIED_SUPPORT_NUMBER + '?text=' + encodeURIComponent(message),
  };
}

export function formatSubscriptionEndDate(endDate: string | null | undefined): string {
  if (!endDate) return 'غير محدد / مفتوح';
  const parsed = new Date(endDate);
  if (Number.isNaN(parsed.getTime())) return 'غير متاح';
  return parsed.toLocaleDateString('ar-YE', { year: 'numeric', month: 'long', day: 'numeric' });
}

export function calculateSubscriptionDaysRemaining(endDate: string | null | undefined, now = Date.now()): number | null {
  if (!endDate) return null;
  const expiry = new Date(endDate).getTime();
  if (!Number.isFinite(expiry)) return null;
  return Math.max(0, Math.ceil((expiry - now) / 86400000));
}

export function shouldShowSubscriptionExpiryWarning(
  endDate: string | null | undefined,
  now = Date.now(),
): boolean {
  if (!endDate) return false;
  const expiry = new Date(endDate).getTime();
  if (!Number.isFinite(expiry) || expiry <= now) return false;
  const daysRemaining = Math.ceil((expiry - now) / 86400000);
  return daysRemaining <= 30;
}
