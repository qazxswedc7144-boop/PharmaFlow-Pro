import { describe, expect, it } from 'vitest';
import { isVerifiedSubscriptionPayload } from './SaaSModule';

describe('SaaS subscription payload verification', () => {
  const validPayload = {
    success: true,
    data: {
      subscriptionStatus: 'ACTIVE',
      plan: 'BUSINESS',
      currentUsage: 12,
      transactionLimit: 5000,
      allowed: true,
      isBlocked: false,
    },
  };

  it('accepts only a complete server-verified subscription payload', () => {
    expect(isVerifiedSubscriptionPayload(validPayload)).toBe(true);
  });

  it('rejects missing, unsuccessful, or incomplete payloads', () => {
    expect(isVerifiedSubscriptionPayload(null)).toBe(false);
    expect(isVerifiedSubscriptionPayload({ success: false, data: validPayload.data })).toBe(false);
    expect(isVerifiedSubscriptionPayload({ success: true, data: { plan: 'BUSINESS' } })).toBe(false);
  });
});
