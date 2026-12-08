import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { UNIFIED_SUPPORT_NUMBER } from '@/features/saas/components/SubscriptionContactFooter';
import { SAAS_PLAN_CATALOG } from '@/shared/saas/planCatalog';
import {
  buildWhatsAppUpgradeRequest,
  calculateSubscriptionDaysRemaining,
  formatSubscriptionEndDate,
} from './subscriptionUpgrade';

describe('Subscription upgrade request and display safeguards', () => {
  it('builds a WhatsApp request from the unified support number with encoded tenant and plan details', () => {
    const request = buildWhatsAppUpgradeRequest({
      tenantName: 'صيدلية النور & الشفاء',
      tenantId: 'tenant-123:ABC',
      planCode: 'BUSINESS',
      durationMonths: 6,
    });

    expect(request.url).toContain('https://wa.me/967' + UNIFIED_SUPPORT_NUMBER + '?text=');
    expect(request.url).toContain(encodeURIComponent('اسم المنشأة: صيدلية النور & الشفاء'));
    expect(request.url).toContain(encodeURIComponent('Tenant ID: tenant-123:ABC'));
    expect(request.url).toContain(encodeURIComponent('الباقة المطلوبة: BUSINESS'));
    expect(request.url).toContain(encodeURIComponent('المدة: 6 شهر'));
    const encodedMessage = request.url.slice(request.url.indexOf('?text=') + 6);
    expect(decodeURIComponent(encodedMessage)).toBe(request.message);
  });

  it('formats a null end date as open-ended without Invalid Date or NaN', () => {
    expect(formatSubscriptionEndDate(null)).toBe('غير محدد / مفتوح');
    expect(calculateSubscriptionDaysRemaining(null)).toBeNull();
    expect(formatSubscriptionEndDate(null)).not.toMatch(/Invalid Date|NaN/);
  });

  it('uses the official plan catalog for all paid plan limits and does not expose local activation', () => {
    expect(SAAS_PLAN_CATALOG.BASIC.maxBranches).toBe(1);
    expect(SAAS_PLAN_CATALOG.BASIC.maxUsers).toBe(3);
    expect(SAAS_PLAN_CATALOG.BUSINESS.maxBranches).toBe(5);
    expect(SAAS_PLAN_CATALOG.BUSINESS.maxUsers).toBe(15);
    expect(SAAS_PLAN_CATALOG.ENTERPRISE.maxBranches).toBe(-1);
    expect(SAAS_PLAN_CATALOG.ENTERPRISE.maxUsers).toBe(-1);

    const component = readFileSync(fileURLToPath(new URL('./SubscriptionTab.tsx', import.meta.url)), 'utf8');
    expect(component).toContain('SAAS_PLAN_CATALOG');
    expect(component).toContain('formatPlanLimit');
    expect(component).not.toContain('activate-subscription');
    expect(component).not.toContain('applyVerifiedLicense');
    expect(component).not.toContain('تفعيل محلي');
    expect(component).not.toContain('IndexedDB');
  });
});
