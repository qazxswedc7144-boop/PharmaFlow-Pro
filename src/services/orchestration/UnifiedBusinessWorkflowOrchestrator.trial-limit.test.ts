import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnifiedBusinessWorkflowOrchestrator } from './UnifiedBusinessWorkflowOrchestrator';
import {
  SubscriptionBlockadeError,
  SubscriptionEntitlementService,
  type SubscriptionEntitlement
} from '@/services/saas/subscriptionEntitlementService';
import { UsageMeterService, type TenantUsageMetrics } from '@/services/saas/usageMeterService';

function entitlement(
  tenantId: string,
  plan: 'TRIAL' | 'BASIC' | 'BUSINESS' | 'ENTERPRISE',
  serverVerified: boolean,
  overrides: Partial<SubscriptionEntitlement> = {}
): SubscriptionEntitlement {
  return {
    tenantId,
    subscriptionStatus: plan === 'TRIAL' ? 'TRIAL' : 'ACTIVE',
    plan,
    planName: plan,
    trialLimit: 200,
    currentUsage: 0,
    remaining: plan === 'TRIAL' ? 200 : 999999,
    startsAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2100-01-01T00:00:00.000Z',
    isTrial: plan === 'TRIAL',
    isWarning: false,
    isBlocked: false,
    allowedBranches: 100,
    allowedUsers: 1000,
    sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER',
    serverVerified,
    transactionLimit: plan === 'TRIAL' ? 200 : -1,
    ...overrides
  };
}

function usage(tenantId: string, totalUsage: number): TenantUsageMetrics {
  return {
    tenantId,
    salesCount: totalUsage,
    purchasesCount: 0,
    returnsCount: 0,
    transfersCount: 0,
    adjustmentsCount: 0,
    totalUsage,
    calculatedAt: new Date().toISOString()
  };
}

describe('UnifiedBusinessWorkflowOrchestrator.checkTrialLimit Offline-First', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { tenantId: 'offline-paid-over-200', plan: 'BUSINESS' as const, localUsage: 245 },
    { tenantId: 'offline-trial-under-200', plan: 'TRIAL' as const, localUsage: 199 }
  ])('allows $plan when the endpoint is unavailable and local usage is $localUsage', async ({ tenantId, plan, localUsage }) => {
    vi.spyOn(SubscriptionEntitlementService, 'getAuthoritativeEntitlement')
      .mockResolvedValueOnce(entitlement(tenantId, plan, true))
      .mockResolvedValueOnce(entitlement(tenantId, 'TRIAL', false, {
        subscriptionStatus: 'EXPIRED',
        isBlocked: true,
        blockReason: 'SUBSCRIPTION_UNAVAILABLE',
        serverVerified: false
      }));
    vi.spyOn(UsageMeterService, 'getTenantUsageMetrics').mockResolvedValue(usage(tenantId, localUsage));

    await UnifiedBusinessWorkflowOrchestrator.checkTrialLimit();
    await expect(UnifiedBusinessWorkflowOrchestrator.checkTrialLimit()).resolves.toBeUndefined();
  });

  it('blocks a previously verified TRIAL tenant locally at 200 or more operations during an outage', async () => {
    const tenantId = 'offline-trial-at-limit';
    vi.spyOn(SubscriptionEntitlementService, 'getAuthoritativeEntitlement')
      .mockResolvedValueOnce(entitlement(tenantId, 'TRIAL', true))
      .mockResolvedValueOnce(entitlement(tenantId, 'TRIAL', false, {
        subscriptionStatus: 'EXPIRED',
        isBlocked: true,
        blockReason: 'SUBSCRIPTION_UNAVAILABLE',
        serverVerified: false
      }));
    vi.spyOn(UsageMeterService, 'getTenantUsageMetrics').mockResolvedValue(usage(tenantId, 200));

    await UnifiedBusinessWorkflowOrchestrator.checkTrialLimit();
    await expect(UnifiedBusinessWorkflowOrchestrator.checkTrialLimit())
      .rejects.toBeInstanceOf(SubscriptionBlockadeError);
  });

  it('allows a previously verified TRIAL tenant when the local usage meter cannot establish an overrun', async () => {
    const tenantId = 'offline-trial-usage-unknown';
    vi.spyOn(SubscriptionEntitlementService, 'getAuthoritativeEntitlement')
      .mockResolvedValueOnce(entitlement(tenantId, 'TRIAL', true))
      .mockResolvedValueOnce(entitlement(tenantId, 'TRIAL', false, {
        subscriptionStatus: 'EXPIRED',
        isBlocked: true,
        blockReason: 'SUBSCRIPTION_UNAVAILABLE',
        serverVerified: false
      }));
    vi.spyOn(UsageMeterService, 'getTenantUsageMetrics').mockRejectedValue(new Error('IndexedDB unavailable'));

    await UnifiedBusinessWorkflowOrchestrator.checkTrialLimit();
    await expect(UnifiedBusinessWorkflowOrchestrator.checkTrialLimit()).resolves.toBeUndefined();
  });

  it('blocks immediately when the server confirms TRIAL_LIMIT_REACHED', async () => {
    const tenantId = 'server-confirmed-trial-limit';
    vi.spyOn(SubscriptionEntitlementService, 'getAuthoritativeEntitlement')
      .mockResolvedValue(entitlement(tenantId, 'TRIAL', true, {
        currentUsage: 200,
        remaining: 0,
        isBlocked: true,
        blockReason: 'TRIAL_LIMIT_REACHED'
      }));
    vi.spyOn(UsageMeterService, 'getTenantUsageMetrics').mockResolvedValue(usage(tenantId, 10));

    await expect(UnifiedBusinessWorkflowOrchestrator.checkTrialLimit())
      .rejects.toBeInstanceOf(SubscriptionBlockadeError);
  });
});
