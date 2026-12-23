import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import {
  computeArchiveCurrencyTotals,
  computeArchiveStats,
  type ArchiveInvoice
} from '@/features/sales/pages/InvoicesArchiveModule';
import { computeProductFlowTotals } from './inventoryLedger';
import { classifyTraceabilityInvoice } from '@/features/inventory/services/ProductTraceabilityService';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: {
    getCurrentSession: vi.fn(() => ({
      isAuthenticated: false,
      token: null,
      refreshToken: null,
      tenantId: null,
      branchId: null,
      deviceId: 'default-device',
      user: null,
      roles: [],
      permissions: []
    }))
  }
}));

const tenantId = 'purchase-return-visibility-tenant';
const branchId = 'purchase-return-visibility-branch';
const invoiceIds = [
  'PR-VIS-REGULAR', 'PR-VIS-RETURN', 'PR-VIS-LEGACY-RETURN'
];
const defaultSession = {
  isAuthenticated: false,
  token: null,
  refreshToken: null,
  tenantId: null,
  branchId: null,
  deviceId: 'default-device',
  user: null,
  roles: [],
  permissions: []
};

const flowScope = { tenantId: 'flow-tenant-a', branchId: 'flow-branch-a' };
const flowInvoice = (
  id: string,
  type: string,
  qty: number,
  extra: Record<string, unknown> = {}
) => ({
  id,
  type,
  ...flowScope,
  entityType: type.startsWith('SALE') ? 'SALE' : 'PURCHASE',
  status: 'POSTED',
  items: [{ productId: 'flow-product', qty }],
  ...extra
});

describe('purchase return visibility and inventory flow', () => {
  beforeEach(async () => {
    vi.mocked(TokenProvider.getCurrentSession).mockReturnValue({
      isAuthenticated: true,
      token: 'purchase-return-visibility-access',
      refreshToken: 'purchase-return-visibility-refresh',
      tenantId,
      branchId,
      deviceId: 'purchase-return-visibility-device',
      user: { id: 'purchase-return-visibility-user', tenantId, branchId },
      roles: [],
      permissions: []
    } as any);
    await db.open();
    await Promise.all(invoiceIds.map(id => db.invoices.delete(id).catch(() => undefined)));
  });

  afterEach(async () => {
    await Promise.all(invoiceIds.map(id => db.invoices.delete(id).catch(() => undefined)));
    vi.restoreAllMocks();
    vi.mocked(TokenProvider.getCurrentSession).mockReturnValue(defaultSession as any);
  });

  it('recognizes canonical RETURN_PURCHASE and RETURN_SALE types in product traceability', () => {
    expect(classifyTraceabilityInvoice({ type: 'RETURN_PURCHASE' })).toEqual({
      isPurchase: true, isSale: false, isReturn: true
    });
    expect(classifyTraceabilityInvoice({ type: 'RETURN_SALE' })).toEqual({
      isPurchase: false, isSale: true, isReturn: true
    });
    expect(classifyTraceabilityInvoice({ type: 'SALE_RETURN' })).toEqual({
      isPurchase: false, isSale: true, isReturn: true
    });
  });

  it('nets credit returns against unpaid archive amounts but ignores cash and paid returns', () => {
    const invoice: ArchiveInvoice = {
      id: 'credit-invoice-4000', entityType: 'SALE', type: 'SALE',
      finalTotal: 4000, paymentStatus: 'Credit', paidAmount: 0
    };
    const creditReturn: ArchiveInvoice = {
      id: 'credit-return-4000', entityType: 'SALE', type: 'RETURN_SALE',
      finalTotal: 4000, paymentStatus: 'Credit', paidAmount: 0
    };
    const total = (item: ArchiveInvoice) => Number(item.finalTotal || 0);
    expect(computeArchiveStats([invoice, creditReturn], total, 'ALL').unpaidAmount).toBe(0);

    const unpaidArabicReturn: ArchiveInvoice = {
      ...creditReturn, id: 'unpaid-arabic-return-4000', paymentStatus: 'غير مدفوع'
    };
    expect(computeArchiveStats([invoice, unpaidArabicReturn], total, 'ALL').unpaidAmount).toBe(0);

    const cashReturn: ArchiveInvoice = {
      ...creditReturn, id: 'cash-return-4000', paymentStatus: 'Cash'
    };
    const paidReturn: ArchiveInvoice = {
      ...creditReturn, id: 'paid-return-4000', paymentStatus: 'Paid'
    };
    expect(computeArchiveStats([invoice, cashReturn], total, 'ALL').unpaidAmount).toBe(4000);
    expect(computeArchiveStats([invoice, paidReturn], total, 'ALL').unpaidAmount).toBe(4000);
  });

  it('keeps the default getPurchases contract unchanged and opts into both return types', async () => {
    await db.invoices.bulkPut([
      { id: invoiceIds[0], type: 'PURCHASE', tenantId, branchId },
      { id: invoiceIds[1], type: 'RETURN_PURCHASE', tenantId, branchId },
      { id: invoiceIds[2], type: 'PURCHASE_RETURN', tenantId, branchId }
    ] as any);

    const persisted = await db.invoices.where('tenantId').equals(tenantId).toArray();
    expect(persisted.map(invoice => invoice.id).sort()).toEqual([...invoiceIds].sort());

    const defaults = await db.getPurchases();
    expect(defaults.map(invoice => invoice.id)).toEqual([invoiceIds[0]]);
    const inclusive = await db.getPurchases({ includeReturns: true });
    expect(inclusive.map(invoice => invoice.id).sort()).toEqual([...invoiceIds].sort());
  });

  it('includes canonical and legacy type-only purchase returns in the invoice archive', async () => {
    await db.invoices.bulkPut([
      { id: invoiceIds[0], type: 'PURCHASE', tenantId, branchId },
      { id: invoiceIds[1], type: 'RETURN_PURCHASE', tenantId, branchId },
      { id: invoiceIds[2], type: 'PURCHASE_RETURN', tenantId, branchId }
    ] as any);

    const archive = await InvoiceRepository.getInvoicesArchive();

    expect(archive).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: invoiceIds[1], type: 'RETURN_PURCHASE', entityType: 'PURCHASE' }),
      expect.objectContaining({ id: invoiceIds[2], type: 'PURCHASE_RETURN', entityType: 'PURCHASE' })
    ]));
    expect(archive.find(invoice => invoice.id === invoiceIds[2])).not.toHaveProperty('isReturn', true);
  });

  it('uses digital inventory columns for purchase returns and net sales, and deduplicates mirrors', () => {
    const invoices = [
      flowInvoice('cash-purchase', 'PURCHASE', 10),
      flowInvoice('credit-purchase', 'PURCHASE', 5),
      flowInvoice('credit-purchase-return', 'RETURN_PURCHASE', 2, { entityType: 'PURCHASE' }),
      flowInvoice('cash-sale', 'SALE', 5),
      flowInvoice('cash-sale-return', 'SALE_RETURN', 2, { entityType: 'SALE' }),
      flowInvoice('draft-purchase-return', 'RETURN_PURCHASE', 50, { status: 'DRAFT' }),
      flowInvoice('cancelled-purchase-return', 'RETURN_PURCHASE', 50, { status: 'CANCELLED' }),
      { ...flowInvoice('other-tenant-return', 'RETURN_PURCHASE', 50), tenantId: 'tenant-b' },
      { ...flowInvoice('other-branch-return', 'RETURN_PURCHASE', 50), branchId: 'branch-b' }
    ];
    const inventoryMirrors = [
      { ...flowScope, id: 'mirror-return', type: 'RETURN_PURCHASE', productId: 'flow-product', QuantityChange: -2, sourceDocId: 'credit-purchase-return', sourceDocType: 'RETURN_PURCHASE' },
      { ...flowScope, id: 'mirror-purchase', type: 'PURCHASE', productId: 'flow-product', QuantityChange: 10, sourceDocId: 'cash-purchase', sourceDocType: 'PURCHASE' }
    ];
    const result = computeProductFlowTotals(invoices, inventoryMirrors, flowScope.tenantId, flowScope.branchId);
    expect(result.get('flow-product')).toEqual({ totalIn: 15, totalOut: 5 });
    expect(result.get('flow-product')!.totalIn - result.get('flow-product')!.totalOut).toBe(10);
  });

  it('recognizes legacy PURCHASE_RETURN without isReturn as outflow', () => {
    const result = computeProductFlowTotals([
      flowInvoice('legacy-return-flow', 'PURCHASE_RETURN', 2, { isReturn: undefined, entityType: 'PURCHASE' })
    ], [], flowScope.tenantId, flowScope.branchId);
    expect(result.get('flow-product')).toEqual({ totalIn: 0, totalOut: 2 });
  });

  it('nets archive and PDF currency totals while excluding returns from unpaid liabilities', () => {
    const invoices: ArchiveInvoice[] = [
      { id: 'cash-purchase', entityType: 'PURCHASE', type: 'PURCHASE', finalTotal: 12000, paymentStatus: 'Cash', paidAmount: 12000 },
      { id: 'credit-purchase', entityType: 'PURCHASE', type: 'PURCHASE', finalTotal: 6000, paymentStatus: 'Credit', paidAmount: 0 },
      { id: 'credit-purchase-return', entityType: 'PURCHASE', type: 'RETURN_PURCHASE', finalTotal: 2400, paymentStatus: 'Credit', payment_status: 'unpaid', paidAmount: 0 }
    ];
    const total = (invoice: ArchiveInvoice) => Number(invoice.finalTotal || 0);
    const stats = computeArchiveStats(invoices, total, 'ALL');

    expect(stats.invoices).toBe(2);
    expect(stats.returns).toBe(1);
    expect(stats.unpaid).toBe(1);
    expect(stats.unpaidAmount).toBe(3600);
    expect(stats.amount).toBe(15600);
    expect(computeArchiveStats(invoices, total, 'RETURNS').amount).toBe(2400);

    const allCurrencyTotals = computeArchiveCurrencyTotals(invoices, 'YER', 'ALL', total);
    expect(allCurrencyTotals.get('YER')).toBe(15600);
    const returnCurrencyTotals = computeArchiveCurrencyTotals(invoices, 'YER', 'RETURNS', total);
    expect(returnCurrencyTotals.get('YER')).toBe(2400);
  });
});
