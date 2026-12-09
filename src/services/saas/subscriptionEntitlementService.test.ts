import { describe, expect, it } from 'vitest';
import {
  getSubscriptionBlockMessage,
  isSubscriptionUiVisible,
  shouldShowSubscriptionOnboarding,
  type SubscriptionEntitlement,
} from './subscriptionEntitlementService';

function entitlement(overrides: Partial<SubscriptionEntitlement> = {}): SubscriptionEntitlement {
  return {
    tenantId: 'tenant-test',
    subscriptionStatus: 'EXPIRED',
    plan: 'TRIAL',
    planName: 'الخطة التجريبية',
    trialLimit: 200,
    currentUsage: 0,
    remaining: 200,
    startsAt: '',
    expiresAt: '2026-12-01T00:00:00.000Z',
    isTrial: true,
    isWarning: false,
    isBlocked: true,
    allowedBranches: 1,
    allowedUsers: 1,
    sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER',
    ...overrides,
  };
}

describe('SaaS entitlement exemption and customer blockade messages', () => {
  it('hides onboarding and all subscription UI for an explicitly exempt platform owner', () => {
    const owner = entitlement({
      plan: 'ENTERPRISE',
      subscriptionStatus: 'ACTIVE',
      isTrial: false,
      isBlocked: false,
      isPlatformOwnerExempt: true,
      blockReason: null,
    });

    expect(shouldShowSubscriptionOnboarding(owner)).toBe(false);
    expect(isSubscriptionUiVisible(owner)).toBe(false);
  });

  it('does not describe a time-expired 0/200 trial as exhausted quota', () => {
    const expired = entitlement({ blockReason: 'SUBSCRIPTION_EXPIRED', currentUsage: 0 });
    const message = getSubscriptionBlockMessage(expired);

    expect(message).toContain('انتهت مدة الاشتراك بتاريخ');
    expect(message).not.toContain('200 عملية');
    expect(message).not.toContain('استهلكت');
  });

  it('shows the 200-operation message only when the trial limit was reached', () => {
    const exhausted = entitlement({
      blockReason: 'TRIAL_LIMIT_REACHED',
      currentUsage: 200,
    });
    expect(getSubscriptionBlockMessage(exhausted)).toContain('200 من أصل 200 عملية');
  });

  it('keeps unavailable subscription verification fail-closed without claiming quota exhaustion', () => {
    const unavailable = entitlement({
      blockReason: 'SUBSCRIPTION_UNAVAILABLE',
      enforcementReason: 'تعذر التحقق من الاشتراك حالياً.',
    });
    const message = getSubscriptionBlockMessage(unavailable);

    expect(message).toContain('تعذر التحقق من الاشتراك حالياً');
    expect(message).not.toContain('200 عملية');
  });

  it('distinguishes an institution with no active subscription', () => {
    const absent = entitlement({ blockReason: 'NO_ACTIVE_SUBSCRIPTION' });
    expect(getSubscriptionBlockMessage(absent)).toContain('لا يوجد اشتراك نشط لهذه المؤسسة');
  });
});
