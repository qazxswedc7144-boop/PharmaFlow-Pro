import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  tx: {
    invoice: { findFirst: vi.fn() },
    usageCounter: { upsert: vi.fn() },
  },
}));

vi.mock('../../../core/database/transactionGuard.js', () => ({
  runInTransaction: vi.fn(async (_name: string, callback: (tx: any) => Promise<any>) => callback(mocks.tx)),
}));
vi.mock('../../../database/prisma.js', () => ({
  prisma: { auditLog: { create: vi.fn() } },
}));

import { FinancialTransactionService } from './financialTransaction.service';

describe('FinancialTransactionService TRIAL usage accounting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tx.invoice.findFirst.mockResolvedValue({ id: 'invoice-posted', type: 'SALE' });
    mocks.tx.usageCounter.upsert.mockResolvedValue({ tenantId: 'tenant-a', transactionCount: 1 });
    vi.spyOn(FinancialTransactionService, 'executeInvoiceLedgerPosting')
      .mockResolvedValue({ success: true } as any);
  });

  it.each(['SALE', 'PURCHASE', 'RETURN_SALE', 'RETURN_PURCHASE'])(
    'increments the same transaction counter only after %s ledger posting succeeds',
    async (type) => {
      mocks.tx.invoice.findFirst.mockResolvedValue({ id: 'invoice-posted', type });
      await FinancialTransactionService.postInvoiceToLedger(
        'invoice-posted', 'user-a', '127.0.0.1', 'tenant-a'
      );

      expect(mocks.tx.usageCounter.upsert).toHaveBeenCalledWith({
        where: { tenantId: 'tenant-a' },
        create: { tenantId: 'tenant-a', transactionCount: 1 },
        update: { transactionCount: { increment: 1 } },
      });
    }
  );

  it('aborts the posting transaction when the usage counter cannot be updated', async () => {
    mocks.tx.usageCounter.upsert.mockRejectedValueOnce(new Error('counter unavailable'));

    await expect(FinancialTransactionService.postInvoiceToLedger(
      'invoice-posted', 'user-a', '127.0.0.1', 'tenant-a'
    )).rejects.toThrow('TRIAL_USAGE_INCREMENT_FAILED');
  });
});
