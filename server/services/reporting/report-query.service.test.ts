import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock('../../database/prisma.js', () => ({
  prisma: { product: { findMany: mocks.findMany } }
}));

import { ReportQueryService } from './report-query.service.js';

describe('ReportQueryService branch isolation', () => {
  beforeEach(() => {
    ReportQueryService.clearMockData();
    mocks.findMany.mockReset().mockResolvedValue([]);
  });

  it('filters inventory batches through their branch-linked inventory movements', async () => {
    await ReportQueryService.getProducts({ tenantId: 'tenant-A', branchId: 'branch-A' } as any);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: {
        inventoryBatches: expect.objectContaining({
          where: {
            quantity: { gt: 0 },
            inventoryMovements: {
              some: { branchId: 'branch-A' },
              every: { branchId: 'branch-A' }
            }
          }
        })
      }
    }));
  });
});
