import { describe, expect, it } from 'vitest';
import { resolvePurchasePaymentMethod } from './purchasePaymentMethod';

describe('resolvePurchasePaymentMethod', () => {
  it.each([
    [{ paymentStatus: 'Cash', status: 'POSTED' }, 'Cash'],
    [{ payment_status: 'cash', status: 'POSTED' }, 'Cash'],
    [{ financialStatus: 'PAID', status: 'POSTED' }, 'Cash'],
    [{ financial_status: 'نقد', status: 'POSTED' }, 'Cash'],
    [{ status: 'PAID' }, 'Cash'],
    [{ paymentStatus: 'Credit', status: 'PAID' }, 'Credit'],
    [{ payment_status: 'Unpaid', status: 'POSTED' }, 'Credit'],
    [{ status: 'POSTED' }, 'Credit'],
    [{}, 'Credit']
  ])('resolves %j to %s', (invoice, expected) => {
    expect(resolvePurchasePaymentMethod(invoice)).toBe(expected);
  });
});
