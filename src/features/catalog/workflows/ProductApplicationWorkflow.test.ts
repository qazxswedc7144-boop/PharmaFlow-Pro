import { afterEach, describe, expect, it, vi } from 'vitest';
import { productApplicationWorkflow } from './ProductApplicationWorkflow';
import { InventoryService } from '@features/inventory/services/InventoryService';
import { AuditService } from '@/services/system/AuditService';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { DistributedSyncEngine } from '@features/sync/sync.engine';
import { useAuthStore } from '@/store/authStore';
import { findTenantProductByNormalizedName, normalizeProductNameForDedup } from '@features/inventory/utils/productNameDedup';

describe('ProductApplicationWorkflow local commit boundary', () => {
  afterEach(() => vi.restoreAllMocks());

  it('requires only the permission appropriate to the operation', async () => {
    vi.spyOn(useAuthStore, 'getState').mockReturnValue({
      hasPermission: (permission: string) => permission === 'inventory.product.create',
      user: { permissions: [] }
    } as any);

    await expect(productApplicationWorkflow.validateBusinessRules({
      product: { id: 'PROD-1', name: 'Panadol Extra' } as any,
      isNew: true
    })).resolves.toBeUndefined();

    await expect(productApplicationWorkflow.validateBusinessRules({
      product: { id: 'PROD-1', name: 'Panadol Extra' } as any,
      isNew: false
    })).rejects.toThrow('PRODUCT_PERMISSION_REQUIRED:');
  });

  it('does not treat a legacy ALL claim as a product permission grant', async () => {
    vi.spyOn(useAuthStore, 'getState').mockReturnValue({
      hasPermission: () => false,
      user: { permissions: ['ALL'] }
    } as any);

    await expect(productApplicationWorkflow.validateBusinessRules({
      product: { id: 'PROD-ALL-1', name: 'Test product' } as any,
      isNew: true
    })).rejects.toThrow('PRODUCT_PERMISSION_REQUIRED:');
  });

  it('owns product sync enqueue inside the same local transaction', () => {
    expect(productApplicationWorkflow.syncHandledInDomainTransaction).toBe(true);
    expect(typeof productApplicationWorkflow.localExecutionGuard).toBe('function');
    expect((productApplicationWorkflow.localExecutionGuard as (arg?: unknown) => boolean)({ isNew: true })).toBe(true);
    expect((productApplicationWorkflow.localExecutionGuard as (arg?: unknown) => boolean)({})).toBe(true);
    expect((productApplicationWorkflow.localExecutionGuard as (arg?: unknown) => boolean)({ isNew: false })).toBe(false);
    expect(productApplicationWorkflow.tables).toEqual(
      expect.arrayContaining(['products', 'syncQueue', 'outbox', 'auditLogs'])
    );
  });

  it('persists the product and writes a durable sync mutation before returning', async () => {
    vi.spyOn(InventoryService, 'saveProduct').mockResolvedValue('PROD-LOCAL-1');
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined);
    vi.spyOn(ProjectionEventBus, 'publish').mockResolvedValue(undefined);
    const enqueue = vi.spyOn(
      DistributedSyncEngine.getInstance(),
      'enqueueWithinTransaction'
    )
      .mockResolvedValueOnce({
        mutationId: 'MUT-LOCAL-1',
        idempotencyKey: 'IDEM-PRODUCT-1'
      })
      .mockResolvedValueOnce({
        mutationId: 'MUT-LOCAL-2',
        idempotencyKey: 'IDEM-PRODUCT-2'
      });

    const result = await productApplicationWorkflow.executeDomainSteps(
      { product: { id: 'PROD-LOCAL-1', name: 'Panadol Extra' } as any, isNew: true },
      {
        workflowId: 'WF-1',
        correlationId: 'CORR-1',
        idempotencyKey: 'IDEM-PRODUCT-1',
        tenantId: 'TEN-1',
        branchId: 'BR-1',
        userId: 'USER-1',
        deviceId: 'DEVICE-1',
        operationType: 'PRODUCT_SAVE',
        startedAt: new Date().toISOString()
      },
      {}
    );

    expect(result).toEqual({ success: true, productId: 'PROD-LOCAL-1' });
    expect(enqueue).toHaveBeenCalledWith(
      'CREATE',
      expect.objectContaining({ id: 'PROD-LOCAL-1', tenantId: 'TEN-1', branchId: 'BR-1' }),
      'PRODUCT',
      'IDEM-PRODUCT-1',
      { tenantId: 'TEN-1', branchId: 'BR-1' }
    );

    await productApplicationWorkflow.executeDomainSteps(
      { product: { id: 'PROD-LOCAL-1', name: 'Panadol Extra' } as any, isNew: false },
      {
        workflowId: 'WF-2',
        correlationId: 'CORR-2',
        idempotencyKey: 'IDEM-PRODUCT-2',
        tenantId: 'TEN-1',
        branchId: 'BR-1',
        userId: 'USER-1',
        deviceId: 'DEVICE-1',
        operationType: 'PRODUCT_SAVE',
        startedAt: new Date().toISOString()
      },
      {}
    );

    expect(enqueue).toHaveBeenLastCalledWith(
      'UPDATE',
      expect.objectContaining({ id: 'PROD-LOCAL-1', tenantId: 'TEN-1', branchId: 'BR-1' }),
      'PRODUCT',
      'IDEM-PRODUCT-2',
      { tenantId: 'TEN-1', branchId: 'BR-1' }
    );
  });
});


describe('PR-15 tenant-scoped product name deduplication', () => {
  it('normalizes Arabic alef variants, taa marbuta, alef maqsura, case and whitespace', () => {
    expect(normalizeProductNameForDedup('  أدوية   آلام  ')).toBe(normalizeProductNameForDedup('ادويه الام'));
    expect(normalizeProductNameForDedup('Panadol   EXTRA')).toBe('panadol extra');
    expect(normalizeProductNameForDedup('فتى')).toBe('فتي');
  });

  it('matches only within the same tenant and excludes the edited product', () => {
    const products = [
      { id: 'P-1', tenantId: 'TEN-1', Name: 'أموكسيسيلين' },
      { id: 'P-2', tenantId: 'TEN-2', Name: 'اموكسيسيلين' }
    ];
    expect(findTenantProductByNormalizedName(products, 'اموكسيسيلين', 'TEN-1')?.id).toBe('P-1');
    expect(findTenantProductByNormalizedName(products, 'اموكسيسيلين', 'TEN-1', 'P-1')).toBeNull();
    expect(findTenantProductByNormalizedName(products, 'اموكسيسيلين', 'TEN-3')).toBeNull();
  });

  it('falls back to the legacy name when the canonical Name field is blank', () => {
    const products = [{ id: 'P-3', tenantId: 'TEN-1', Name: '   ', name: 'Panadol Extra' }];
    expect(findTenantProductByNormalizedName(products, 'panadol extra', 'TEN-1')?.id).toBe('P-3');
  });

  it('keeps genuinely different normalized names distinct', () => {
    expect(normalizeProductNameForDedup('Panadol')).not.toBe(normalizeProductNameForDedup('Panadol Extra'));
  });
});
