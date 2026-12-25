import { describe, expect, it } from 'vitest';
import { selectLastSalePriceForBranch, type LastSalePriceSelectionInput } from './lastSalePrice';

type SaleRecord = NonNullable<LastSalePriceSelectionInput['invoices']>[number];

const scope = { productId: 'product-a', tenantId: 'tenant-a', branchId: 'branch-a' };
const sale = (id: string, price: number, createdAt: string | number, overrides: Partial<SaleRecord> = {}): SaleRecord => ({
  id, type: 'SALE', tenantId: scope.tenantId, branchId: scope.branchId,
  documentStatus: 'POSTED', paymentStatus: 'UNPAID', createdAt,
  items: [{ productId: scope.productId, unitPrice: price }], ...overrides
} as SaleRecord);

describe('last sale price branch isolation', () => {
  it('requires exact tenant and branch ownership and fails closed for missing ownership', () => {
    expect(selectLastSalePriceForBranch({
      ...scope,
      invoices: [
        sale('foreign-tenant', 900, 1000, { tenantId: 'tenant-b' }),
        sale('foreign-branch', 800, 2000, { branchId: 'branch-b' }),
        sale('missing-tenant', 700, 3000, { tenantId: undefined }),
        sale('missing-branch', 600, 4000, { branchId: undefined })
      ]
    })).toBeNull();
  });
  it.each(['UNPAID', 'PARTIAL', 'CREDIT', 'CASH', 'PAID'])('accepts payment state %s', paymentStatus => {
    expect(selectLastSalePriceForBranch({ ...scope, invoices: [sale('pay-' + paymentStatus, 1200, 1700000000000, { paymentStatus })] })?.price).toBe(1200);
  });
  it.each(['VOID', 'CANCELLED', 'CANCELED', 'DRAFT', 'DELETED'])('excludes lifecycle status %s', status => {
    expect(selectLastSalePriceForBranch({ ...scope, invoices: [sale('valid', 1000, 1000), sale('invalid', 1900, 2000, { documentStatus: status })] })?.price).toBe(1000);
  });
  it('does not reject payment-like legacy status values', () => {
    expect(selectLastSalePriceForBranch({
      ...scope,
      invoices: [sale('unpaid', 1100, 1700000000000, { status: 'UNPAID', documentStatus: undefined }), sale('credit', 1300, 1700000001000, { status: 'CREDIT', documentStatus: undefined })]
    })?.price).toBe(1300);
  });
  it('accepts legacy db.sales rows without type or documentStatus', () => {
    expect(selectLastSalePriceForBranch({ ...scope, sales: [sale('legacy', 1400, 1700000000, { type: undefined, documentStatus: undefined })] })?.price).toBe(1400);
  });
  it('excludes return flags and return types', () => {
    expect(selectLastSalePriceForBranch({
      ...scope,
      invoices: [sale('valid', 1000, 1000), sale('flag', 1900, 2000, { isReturn: true }), sale('return', 1800, 3000, { type: 'RETURN_SALE' }), sale('sale-return', 1700, 4000, { type: 'SALE_RETURN' })]
    })?.price).toBe(1000);
  });
  it('orders same-day records by millisecond precision and normalizes seconds and milliseconds', () => {
    const result = selectLastSalePriceForBranch({
      ...scope,
      invoices: [
        sale('old', 1000, '2026-12-20T10:00:01.000Z'),
        sale('new-created_at', 1200, 1700000000000, { createdAt: undefined, created_at: '2026-12-20T10:00:59.000Z' }),
        sale('seconds', 1300, 1797760860, { createdAt: undefined, created_at: undefined, Created_At: 1797760860 }),
        sale('milliseconds', 1400, 1797760861000, { createdAt: undefined, created_at: undefined, Created_At: undefined, timestamp: 1797760861000 })
      ]
    });
    expect(result).toMatchObject({ price: 1400, referenceId: 'milliseconds' });
  });
  it('uses updatedAt and date fallbacks', () => {
    const result = selectLastSalePriceForBranch({
      ...scope,
      invoices: [
        sale('date-old', 1000, 1000, { createdAt: undefined, updatedAt: undefined, date: '2026-01-01T00:00:00Z' }),
        sale('updated-new', 1200, 2000, { createdAt: undefined, updatedAt: '2026-02-01T00:00:00Z' })
      ]
    });
    expect(result?.price).toBe(1200);
  });
  it('deduplicates only by id while preserving distinct invoices', () => {
    const result = selectLastSalePriceForBranch({
      ...scope,
      invoices: [sale('same-id', 1100, 1700000000000)],
      sales: [sale('same-id', 1900, 1800000000000), sale('distinct-id', 1500, 1700000001000)]
    });
    expect(result).toMatchObject({ price: 1500, referenceId: 'distinct-id' });
  });
  it('does not merge matching records with different ids', () => {
    expect(selectLastSalePriceForBranch({
      ...scope, invoices: [sale('a', 1000, 1700000000000)], sales: [sale('b', 1200, 1700000001000)]
    })?.price).toBe(1200);
  });
  it('supports price aliases and rejects non-positive values', () => {
    expect(selectLastSalePriceForBranch({
      ...scope,
      invoices: [sale('zero', 0, 2000), sale('alias', 1250, 1000, { items: [{ product_id: scope.productId, unit_price: 1250 }] })]
    })?.price).toBe(1250);
  });
});
