import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { db } from '@/core/db';
import { useAuthStore } from '@/store/authStore';
import { BatchResolutionService } from './batchResolutionService';
import { ProductResolutionAction, SupplierResolutionAction } from './types';

vi.mock('./batchDecisionValidator', () => ({
  BatchDecisionValidator: { validate: vi.fn(() => ({ isValid: true, canApply: true, unresolvedCount: 0, errors: [], warnings: [] })) }
}));
vi.mock('./batchIdempotencyService', () => ({
  BatchIdempotencyService: {
    hashPayload: vi.fn(() => 'payload-hash'),
    getExecution: vi.fn(() => ({ exists: false, mismatch: false })),
    recordExecution: vi.fn()
  }
}));
vi.mock('../aliasLearning', () => ({
  AliasLearningService: { learnFromBatchSession: vi.fn(async () => undefined) }
}));

const ALL_PERMISSIONS = ['purchases.invoice.create', 'partners.supplier.create', 'inventory.product.create'];
function activateSession(permissions: string[] = ALL_PERMISSIONS) {
  const user = { id: 'user-a', tenantId: 'tenant-a', branchId: 'branch-a', role: 'TENANT_ADMIN' } as any;
  TokenProvider.setSession(user, 'token-user-a', { tenantId: 'tenant-a', branchId: 'branch-a', roles: ['TENANT_ADMIN'] });
  useAuthStore.setState({
    user, isAuthenticated: true, tenantId: 'tenant-a', branchId: 'branch-a',
    permissions, permissionsLoaded: true, activeBranchIds: ['branch-a'], branchContextLoaded: true
  } as any);
}
function batch(overrides: Record<string, any> = {}) {
  return {
    sessionId: 'batch-a', tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a',
    supplierDecision: { action: SupplierResolutionAction.LINK_EXISTING, matchedSupplierId: 'supplier-a', matchedSupplierName: 'Supplier A', importedSupplierName: 'Supplier A' },
    productDecisions: [{
      sourceRowId: 1, action: ProductResolutionAction.AUTO_MATCH, matchedProductId: 'product-a',
      matchedProductName: 'Product A', importedProductName: 'Product A', quantity: 1, unitPrice: 10,
      suggestedProducts: [], validationIssues: []
    }],
    summary: { detectedSupplier: 'Supplier A', detectedInvoiceNumber: 'INV-1', detectedDate: '2026-12-28' },
    ...overrides
  } as any;
}
function context(overrides: Record<string, any> = {}) {
  return {
    tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a', idempotencyKey: 'smart-import-test-key',
    masterData: {
      suppliers: [{ id: 'supplier-a', Supplier_Name: 'Supplier A', tenantId: 'tenant-a' }],
      products: [{ id: 'product-a', Name: 'Product A', tenantId: 'tenant-a' }]
    },
    ...overrides
  } as any;
}

describe('BatchResolutionService authorization and transaction boundaries', () => {
  beforeEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().logout();
    activateSession();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
    useAuthStore.getState().logout();
  });
  it('denies invoice import before transaction when create permission is absent', async () => {
    activateSession(['partners.supplier.create', 'inventory.product.create']);
    const transaction = vi.spyOn(db, 'safeTransaction');
    await expect(BatchResolutionService.applyBatch(batch(), context()))
      .rejects.toThrow('SMART_IMPORT_PERMISSION_DENIED: purchases.invoice.create');
    expect(transaction).not.toHaveBeenCalled();
  });
  it('denies new supplier creation without supplier-create permission', async () => {
    activateSession(['purchases.invoice.create', 'inventory.product.create']);
    const transaction = vi.spyOn(db, 'safeTransaction');
    await expect(BatchResolutionService.applyBatch(batch({
      supplierDecision: { action: SupplierResolutionAction.CREATE_NEW, importedSupplierName: 'New Supplier' }
    }), context())).rejects.toThrow('SMART_IMPORT_PERMISSION_DENIED: partners.supplier.create');
    expect(transaction).not.toHaveBeenCalled();
  });
  it('denies new product creation without product-create permission', async () => {
    activateSession(['purchases.invoice.create', 'partners.supplier.create']);
    const transaction = vi.spyOn(db, 'safeTransaction');
    await expect(BatchResolutionService.applyBatch(batch({
      productDecisions: [{
        sourceRowId: 1, action: ProductResolutionAction.CREATE_NEW, importedProductName: 'New Product',
        quantity: 1, unitPrice: 10, suggestedProducts: [], validationIssues: []
      }]
    }), context())).rejects.toThrow('SMART_IMPORT_PERMISSION_DENIED: inventory.product.create');
    expect(transaction).not.toHaveBeenCalled();
  });
  it('does not fall back to direct table writes when strict transaction fails', async () => {
    const transaction = vi.spyOn(db, 'safeTransaction').mockRejectedValue(new Error('SAFE_TRANSACTION_FAILED'));
    const supplierPut = vi.spyOn(db.suppliers, 'put');
    const productPut = vi.spyOn(db.products, 'put');
    await expect(BatchResolutionService.applyBatch(batch(), context())).rejects.toThrow('SAFE_TRANSACTION_FAILED');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(supplierPut).not.toHaveBeenCalled();
    expect(productPut).not.toHaveBeenCalled();
  });
  it('rolls back a created supplier when product creation fails inside the same transaction', async () => {
    const supplierName = `Smart Import Rollback ${Date.now()}`;
    const failProductCreate = () => {
      throw new Error('INJECTED_PRODUCT_WRITE_FAILURE');
    };
    db.products.hook('creating').subscribe(failProductCreate);
    try {
      await expect(BatchResolutionService.applyBatch(batch({
        supplierDecision: {
          action: SupplierResolutionAction.CREATE_NEW,
          importedSupplierName: supplierName,
          newSupplierData: { name: supplierName }
        },
        productDecisions: [{
          sourceRowId: 1,
          action: ProductResolutionAction.CREATE_NEW,
          importedProductName: 'Rollback Product',
          newProductData: { name: 'Rollback Product' },
          quantity: 1,
          unitPrice: 10,
          suggestedProducts: [],
          validationIssues: []
        }]
      }), context({
        masterData: {
          suppliers: [{ id: 'existing-supplier', tenantId: 'tenant-a', Is_Active: true }],
          products: [{ id: 'existing-product', tenantId: 'tenant-a', Is_Active: true }]
        }
      }))).rejects.toThrow('INJECTED_PRODUCT_WRITE_FAILURE');
    } finally {
      db.products.hook('creating').unsubscribe(failProductCreate);
    }

    const suppliersAfterRollback = await db.suppliers.toArray();
    expect(suppliersAfterRollback.some(supplier => supplier.Supplier_Name === supplierName)).toBe(false);
  });

  it('rejects tenant mismatch before transaction', async () => {
    const transaction = vi.spyOn(db, 'safeTransaction');
    await expect(BatchResolutionService.applyBatch(batch(), context({ tenantId: 'tenant-b' })))
      .rejects.toThrow('CROSS_TENANT_VIOLATION');
    expect(transaction).not.toHaveBeenCalled();
  });
});
