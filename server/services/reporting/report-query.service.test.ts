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
        }),
        branchInventories: {
          where: { tenantId: 'tenant-A', branchId: 'branch-A' },
          select: { stockQuantity: true }
        }
      }
    }));
  });

  it('returns the selected branch stock quantity instead of tenant-wide product stock', async () => {
    mocks.findMany.mockResolvedValue([{
      id: 'product-1',
      name: 'Product 1',
      barcode: null,
      sku: null,
      cost: 10,
      price: 15,
      stockQuantity: 900,
      tenantId: 'tenant-A',
      inventoryBatches: [],
      branchInventories: [{ stockQuantity: 23 }]
    }]);

    const rows = await ReportQueryService.getProducts({ tenantId: 'tenant-A', branchId: 'branch-A' } as any);

    expect(rows[0]?.stockQuantity).toBe(23);
  });

  it('returns zero when the selected branch has no BranchInventory row', async () => {
    mocks.findMany.mockResolvedValue([{
      id: 'product-1',
      name: 'Product 1',
      barcode: null,
      sku: null,
      cost: 10,
      price: 15,
      stockQuantity: 900,
      tenantId: 'tenant-A',
      inventoryBatches: [],
      branchInventories: []
    }]);

    const rows = await ReportQueryService.getProducts({ tenantId: 'tenant-A', branchId: 'branch-A' } as any);

    expect(rows[0]?.stockQuantity).toBe(0);
  });
});
