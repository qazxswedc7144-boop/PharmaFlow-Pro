import { describe, expect, it } from 'vitest';
import {
  calculateTenantSubscriptionDaysRemaining,
  getTenantSubscriptionStatus,
  matchesTenantSubscriptionFilter,
  formatSaaSDate,
  getSaaSProductionVisibility,
  getPlatformOwnerTenantSubscriptionSummary,
  normalizeSubscriptionDurationInput,
  parseSubscriptionDurationMonths,
  resolveSaaSActiveTab,
  getTenantSubscriptionDisplay,
  getTenantHistoryModalTitle,
} from './saasLifecycle';

const NOW = new Date('2026-12-10T00:00:00.000Z').getTime();
const atDays = (days: number) => new Date(NOW + days * 24 * 60 * 60 * 1000).toISOString();

describe('SaaS tenant subscription lifecycle filters', () => {
  it.each([30, 7, 3])('classifies an active subscription ending in %i days', (days) => {
    const subscription = { isActive: true, endDate: atDays(days) };
    expect(calculateTenantSubscriptionDaysRemaining(subscription.endDate, NOW)).toBe(days);
    expect(getTenantSubscriptionStatus(subscription, NOW)).toBe('active');
    expect(matchesTenantSubscriptionFilter(subscription, 'ending30', NOW)).toBe(true);
    expect(matchesTenantSubscriptionFilter(subscription, days === 3 ? 'ending3' : days === 7 ? 'ending7' : 'ending30', NOW)).toBe(true);
  });

  it('does not include a subscription beyond the selected expiry window', () => {
    const subscription = { isActive: true, endDate: atDays(8) };
    expect(matchesTenantSubscriptionFilter(subscription, 'ending7', NOW)).toBe(false);
    expect(matchesTenantSubscriptionFilter(subscription, 'ending3', NOW)).toBe(false);
    expect(matchesTenantSubscriptionFilter(subscription, 'ending30', NOW)).toBe(true);
  });

  it('classifies expired and suspended subscriptions in the ended filter', () => {
    const expired = { isActive: true, endDate: atDays(-1) };
    const suspended = { isActive: false, endDate: atDays(20) };
    expect(calculateTenantSubscriptionDaysRemaining(expired.endDate, NOW)).toBe(0);
    expect(getTenantSubscriptionStatus(expired, NOW)).toBe('expired');
    expect(getTenantSubscriptionStatus(suspended, NOW)).toBe('suspended');
    expect(matchesTenantSubscriptionFilter(expired, 'ended', NOW)).toBe(true);
    expect(matchesTenantSubscriptionFilter(suspended, 'ended', NOW)).toBe(true);
    expect(matchesTenantSubscriptionFilter(suspended, 'active', NOW)).toBe(false);
  });

  it('fails closed for missing or invalid end dates', () => {
    expect(calculateTenantSubscriptionDaysRemaining(null, NOW)).toBeNull();
    expect(getTenantSubscriptionStatus({ isActive: true, endDate: 'invalid' }, NOW)).toBe('expired');
    expect(matchesTenantSubscriptionFilter({ isActive: true, endDate: null }, 'ended', NOW)).toBe(true);
  });
});


describe('SaaS lifecycle UI helpers', () => {
  it('normalizes duration input and validates the 1–60 month range', () => {
    expect(normalizeSubscriptionDurationInput('060')).toBe('60');
    expect(normalizeSubscriptionDurationInput('0006')).toBe('6');
    expect(parseSubscriptionDurationMonths('60')).toBe(60);
    expect(parseSubscriptionDurationMonths('1')).toBe(1);
    expect(parseSubscriptionDurationMonths('0')).toBeNull();
    expect(parseSubscriptionDurationMonths('')).toBeNull();
    expect(parseSubscriptionDurationMonths('61')).toBeNull();
    expect(parseSubscriptionDurationMonths('-1')).toBeNull();
    expect(parseSubscriptionDurationMonths('1.5')).toBeNull();
  });

  it('formats dates as YYYY/MM/DD with Western digits', () => {
    expect(formatSaaSDate('2026-12-20T23:59:59.000Z')).toBe('2026/12/20');
    expect(formatSaaSDate(new Date('2026-01-05T00:00:00.000Z'))).toBe('2026/01/05');
    expect(formatSaaSDate('not-a-date')).toBe('—');
    expect(formatSaaSDate(null)).toBe('—');
  });

  it('hides developer tab and QA tester in production', () => {
    expect(getSaaSProductionVisibility(true)).toEqual({ showDevTab: false, showQaTester: false });
    expect(getSaaSProductionVisibility(false)).toEqual({ showDevTab: true, showQaTester: true });
    expect(resolveSaaSActiveTab(true, 'dev')).toBe('saas');
    expect(resolveSaaSActiveTab(false, 'dev')).toBe('dev');
  });

  it('treats TRIAL year-9999 expiry as usage-bound and excludes it from expiry windows', () => {
    const trial = {
      isActive: true,
      planCode: 'TRIAL',
      planName: 'الخطة التجريبية',
      endDate: '9999-12-31T23:59:59.999Z',
    };
    const display = getTenantSubscriptionDisplay(trial, 45, NOW);
    expect(display.isTrial).toBe(true);
    expect(display.status).toBe('active');
    expect(display.endDateLabel).toBe('بدون انتهاء زمني');
    expect(display.daysRemainingLabel).toBeNull();
    expect(display.usageLabel).toBe('45 / 200 عملية · متبقي 155 عملية');
    expect(calculateTenantSubscriptionDaysRemaining(trial.endDate, NOW, 'TRIAL')).toBeNull();
    expect(matchesTenantSubscriptionFilter(trial, 'all', NOW)).toBe(true);
    expect(matchesTenantSubscriptionFilter(trial, 'active', NOW)).toBe(true);
    expect(matchesTenantSubscriptionFilter(trial, 'ending30', NOW)).toBe(false);
    expect(matchesTenantSubscriptionFilter(trial, 'ending7', NOW)).toBe(false);
    expect(matchesTenantSubscriptionFilter(trial, 'ending3', NOW)).toBe(false);
  });

  it('shows paid plan name, expiry date and remaining days, and names the selected tenant history modal', () => {
    const paid = getTenantSubscriptionDisplay({
      isActive: true,
      planCode: 'BUSINESS',
      planName: 'Business',
      endDate: atDays(12),
    }, 240, NOW);
    expect(paid.isTrial).toBe(false);
    expect(paid.planName).toBe('Business');
    expect(paid.endDateLabel).toBe('2026/12/22');
    expect(paid.daysRemainingLabel).toBe('متبقي 12 يوماً');
    expect(paid.usageLabel).toBeNull();
    expect(getTenantHistoryModalTitle('صيدلية ارض الجنتين')).toBe('السجل التاريخي لاشتراكات صيدلية ارض الجنتين');
  });

  it('keeps platform-owner exemption separate from the persisted tenant subscription', () => {
    const active = getPlatformOwnerTenantSubscriptionSummary(true, 'tenant-1', [
      { id: 'tenant-1', name: 'Default Pharmacy', planName: 'BUSINESS', isActive: true, endDate: '2027-01-01T00:00:00.000Z' },
    ], NOW);
    expect(active.isPlatformOwnerExempt).toBe(true);
    expect(active.tenantStatus).toBe('active');
    expect(active.tenantName).toBe('Default Pharmacy');
    expect(active.planName).toBe('BUSINESS');

    const inactive = getPlatformOwnerTenantSubscriptionSummary(true, 'tenant-1', [
      { id: 'tenant-1', name: 'Default Pharmacy', isActive: false, endDate: atDays(20) },
    ], NOW);
    expect(inactive.tenantStatus).toBe('suspended');

    const missing = getPlatformOwnerTenantSubscriptionSummary(true, 'tenant-missing', [], NOW);
    expect(missing.tenantStatus).toBe('missing');
    expect(missing.isPlatformOwnerExempt).toBe(true);
  });
});
