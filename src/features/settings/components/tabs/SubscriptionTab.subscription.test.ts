import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildSubscriptionContactLinks, UNIFIED_SUPPORT_NUMBER } from '@/features/saas/components/SubscriptionContactFooter';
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

  it('builds all contact links from the supplied support number and includes tenant identity in WhatsApp and SMS', () => {
    const links = buildSubscriptionContactLinks({
      supportNumber: '+967 700 123 456',
      tenantName: 'صيدلية الأمل',
      tenantId: 'tenant-456',
    });

    expect(links.whatsappUrl).toMatch(/^https:\/\/wa\.me\/967700123456\?text=/);
    expect(links.phoneUrl).toBe('tel:+967700123456');
    expect(links.smsUrl).toMatch(/^sms:\+967700123456\?body=/);
    expect(links.displaySupportNumber).toBe('+967 700 123 456');

    const internationalPrefix = buildSubscriptionContactLinks({ supportNumber: '00967 700 123 456' });
    expect(internationalPrefix.whatsappUrl).toMatch(/^https:\/\/wa\.me\/967700123456\?text=/);
    expect(internationalPrefix.phoneUrl).toBe('tel:+967700123456');
    expect(internationalPrefix.displaySupportNumber).toBe('00967 700 123 456');

    const otherCountry = buildSubscriptionContactLinks({ supportNumber: '+1 (415) 555-0134' });
    expect(otherCountry.whatsappUrl).toMatch(/^https:\/\/wa\.me\/14155550134\?text=/);
    expect(otherCountry.phoneUrl).toBe('tel:+14155550134');
    expect(otherCountry.displaySupportNumber).toBe('+1 (415) 555-0134');

    const whatsappMessage = decodeURIComponent(links.whatsappUrl.split('?text=')[1] ?? '');
    const smsMessage = decodeURIComponent(links.smsUrl.split('?body=')[1] ?? '');
    for (const message of [whatsappMessage, smsMessage]) {
      expect(message).toContain('اسم المنشأة: صيدلية الأمل');
      expect(message).toContain('Tenant ID: tenant-456');
    }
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
    expect(component).toContain('btn-settings-refresh-subscription');
    expect(component).toContain('إدارة / تغيير الباقة');
    expect(component).toContain('tenantName={entitlement.tenantName || undefined}');
    expect(component).toContain('tenantId={entitlement.tenantId}');
    expect(component).not.toContain('activate-subscription');
    expect(component).not.toContain('applyVerifiedLicense');
    expect(component).not.toContain('تفعيل محلي');
    expect(component).not.toContain('IndexedDB');
  });
});
