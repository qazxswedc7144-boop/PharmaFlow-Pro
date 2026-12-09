import { describe, expect, it } from 'vitest';
import { shouldShowSubscriptionExpiryWarning } from './subscriptionUpgrade';

const NOW = new Date('2026-12-10T00:00:00.000Z').getTime();
const atDays = (days: number) => new Date(NOW + days * 86400000).toISOString();

describe('subscription expiry warning threshold', () => {
  it.each([30, 7, 3, 1])('shows warning when server expiry is %i days away', (days) => {
    expect(shouldShowSubscriptionExpiryWarning(atDays(days), NOW)).toBe(true);
  });

  it('does not show the near-expiry warning after expiry or when expiry is more than 30 days away', () => {
    expect(shouldShowSubscriptionExpiryWarning(atDays(31), NOW)).toBe(false);
    expect(shouldShowSubscriptionExpiryWarning(atDays(0), NOW)).toBe(false);
    expect(shouldShowSubscriptionExpiryWarning(atDays(-1), NOW)).toBe(false);
  });

  it('does not infer an expiry date when the server did not provide one', () => {
    expect(shouldShowSubscriptionExpiryWarning(null, NOW)).toBe(false);
    expect(shouldShowSubscriptionExpiryWarning('invalid', NOW)).toBe(false);
  });
});
