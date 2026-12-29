import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoices: vi.fn(),
  vouchers: vi.fn(),
  transfers: vi.fn(),
  inventoryTransactions: vi.fn(),
  getSync: vi.fn(),
}));

vi.mock('@/core/db', () => ({
  db: {
    invoices: { toArray: mocks.invoices },
    vouchers: { toArray: mocks.vouchers },
    branchTransfers: { toArray: mocks.transfers },
    inventoryTransactions: { toArray: mocks.inventoryTransactions },
  },
  getCurrentUserSession: () => ({ tenantId: 'tenant-trial-usage' }),
}));

vi.mock('@/services/config/configurationService', () => ({
  configurationService: { getSync: mocks.getSync },
}));

import { UsageMeterService } from './usageMeterService';

describe('UsageMeterService TRIAL posted-operation counting', () => {
  beforeEach(() => {
    UsageMeterService.invalidate('tenant-trial-usage');
    vi.clearAllMocks();
    mocks.invoices.mockResolvedValue([
      { id: 'sale-posted', tenantId: 'tenant-trial-usage', type: 'SALE', documentStatus: 'POSTED' },
      { id: 'purchase-posted', tenantId: 'tenant-trial-usage', type: 'PURCHASE', documentStatus: 'POSTED' },
      { id: 'sale-return-posted', tenantId: 'tenant-trial-usage', type: 'RETURN_SALE', documentStatus: 'POSTED' },
      { id: 'purchase-return-posted', tenantId: 'tenant-trial-usage', type: 'RETURN_PURCHASE', documentStatus: 'POSTED' },
      { id: 'sale-draft', tenantId: 'tenant-trial-usage', type: 'SALE', documentStatus: 'DRAFT' },
      { id: 'purchase-void', tenantId: 'tenant-trial-usage', type: 'PURCHASE', documentStatus: 'VOID' },
    ]);
    mocks.vouchers.mockResolvedValue([
      { id: 'receipt-posted', tenantId: 'tenant-trial-usage', type: 'RECEIPT' },
      { id: 'payment-posted', tenantId: 'tenant-trial-usage', type: 'PAYMENT', status: 'POSTED' },
      { id: 'receipt-draft', tenantId: 'tenant-trial-usage', type: 'RECEIPT', status: 'DRAFT' },
      { id: 'payment-cancelled', tenantId: 'tenant-trial-usage', type: 'PAYMENT', status: 'CANCELLED' },
    ]);
    mocks.transfers.mockResolvedValue([]);
    mocks.inventoryTransactions.mockResolvedValue([]);
    mocks.getSync.mockReturnValue('0');
  });

  it('counts all six posted invoice and voucher operation kinds while excluding drafts and voided rows', async () => {
    const metrics = await UsageMeterService.getTenantUsageMetrics('tenant-trial-usage');

    expect(metrics).toMatchObject({
      salesCount: 1,
      purchasesCount: 1,
      returnsCount: 2,
      totalUsage: 6,
    });
  });

  it('counts both receipt and payment vouchers as one operation each', async () => {
    const count = await UsageMeterService.getAuthoritativeUsageCount('tenant-trial-usage');
    expect(count).toBe(6);
  });
});
