import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { SubscriptionEntitlementService } from '@/services/saas/subscriptionEntitlementService';
import { SubscriptionBlockadeBackdrop } from './SubscriptionWidgets';

describe('SubscriptionBlockadeBackdrop navigation availability', () => {
  it('renders a normal-flow blockade banner without covering reports navigation', async () => {
    vi.spyOn(SubscriptionEntitlementService, 'getAuthoritativeEntitlement').mockResolvedValue({
      tenantId: 'tenant-ui',
      tenantName: 'Tenant UI',
      branchName: 'Main',
      subscriptionStatus: 'BLOCKED',
      plan: 'TRIAL',
      planName: 'الخطة التجريبية',
      trialLimit: 200,
      currentUsage: 200,
      remaining: 0,
      startsAt: '',
      expiresAt: '',
      isTrial: true,
      isWarning: false,
      isBlocked: true,
      blockReason: 'TRIAL_LIMIT_REACHED',
      allowedBranches: 1,
      allowedUsers: 1,
      warningThreshold: 180,
      transactionLimit: 200,
      sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER',
      serverVerified: true,
    } as any);

    const { container } = render(
      <>
        <nav aria-label="التنقل الرئيسي">
          <a href="#/reports">التقارير</a>
          <a href="#/settings">الإعدادات</a>
        </nav>
        <SubscriptionBlockadeBackdrop onUpgrade={vi.fn()} />
      </>
    );

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    const banner = container.querySelector('#subscription-blockade-backdrop');
    expect(banner).toBeTruthy();
    expect(banner?.className).not.toContain('fixed');
    expect(banner?.className).not.toContain('inset-0');
    expect(banner?.querySelector('[aria-modal="true"]')).toBeNull();
    expect(screen.getByRole('link', { name: 'التقارير' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'الإعدادات' })).toBeTruthy();
  });
});
