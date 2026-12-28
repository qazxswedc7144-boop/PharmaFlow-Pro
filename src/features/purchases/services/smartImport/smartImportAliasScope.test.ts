import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { AliasAuditService } from './aliasLearning/aliasAuditService';
import { AliasMatchingEngine } from './aliasLearning/aliasMatchingEngine';
import { ProductAliasRepository } from './aliasLearning/productAliasRepository';
import { SupplierAliasRepository } from './aliasLearning/supplierAliasRepository';
import { AliasLearningService } from './aliasLearning/aliasLearningService';
import { BatchSessionService } from './batchProcessing/batchSessionService';

function activateSession() {
  const user = { id: 'user-a', tenantId: 'tenant-a', branchId: 'branch-a', role: 'TENANT_ADMIN' } as any;
  TokenProvider.setSession(user, 'token-user-a', { tenantId: 'tenant-a', branchId: 'branch-a', roles: ['TENANT_ADMIN'] });
  useAuthStore.setState({
    user, isAuthenticated: true, tenantId: 'tenant-a', branchId: 'branch-a',
    activeBranchIds: ['branch-a'], branchContextLoaded: true
  } as any);
}

describe('Smart import alias tenant scope', () => {
  beforeEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().logout();
    SupplierAliasRepository.clearMemory();
    ProductAliasRepository.clearMemory();
    AliasAuditService.clearMemory();
  });
  afterEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().logout();
  });

  it('rejects supplier alias lookup without a tenant id', async () => {
    await expect(SupplierAliasRepository.findAliasesBatch('')).rejects.toThrow('SMART_IMPORT_TENANT_SCOPE_REQUIRED');
  });

  it('rejects product alias preload without a tenant id', async () => {
    await expect(ProductAliasRepository.preloadBatch('')).rejects.toThrow('SMART_IMPORT_TENANT_SCOPE_REQUIRED');
  });

  it('rejects alias audit writes without explicit tenant and user identity', async () => {
    await expect(AliasAuditService.log({
      tenantId: '',
      userId: 'user-a',
      action: 'PRODUCT_ALIAS_REJECTED',
      aliasType: 'PRODUCT',
      rawImportedValue: 'Example',
      normalizedValue: 'example',
      decision: 'REJECT',
      confidence: 0.5
    })).rejects.toThrow('SMART_IMPORT_TENANT_SCOPE_REQUIRED');

    await expect(AliasAuditService.log({
      tenantId: 'tenant-a',
      userId: 'SYSTEM',
      action: 'PRODUCT_ALIAS_REJECTED',
      aliasType: 'PRODUCT',
      rawImportedValue: 'Example',
      normalizedValue: 'example',
      decision: 'REJECT',
      confidence: 0.5
    })).rejects.toThrow('SMART_IMPORT_USER_SCOPE_REQUIRED');
  });

  it('rejects alias learning without an authenticated trusted scope', async () => {
    const session = { tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' } as any;
    await expect(AliasLearningService.learnFromBatchSession(session, {
      tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a'
    } as any)).rejects.toThrow('UNAUTHENTICATED');
  });

  it('rejects alias learning when supplied tenant differs from trusted session', async () => {
    activateSession();
    const session = { tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' } as any;
    await expect(AliasLearningService.learnFromBatchSession(session, {
      tenantId: 'tenant-b', branchId: 'branch-a', userId: 'user-a'
    } as any)).rejects.toThrow('CROSS_TENANT_VIOLATION');
  });

  it('rejects alias matching when no tenant scope is supplied', () => {
    expect(() => AliasMatchingEngine.matchRow(
      { productName: 'Example Product' } as any,
      [],
      { tenantId: '' }
    )).toThrow('SMART_IMPORT_TENANT_SCOPE_REQUIRED');
  });

  it('rejects a preloaded alias context without its tenant scope', () => {
    expect(() => BatchSessionService.resolveProductsInitial(
      [{ productName: 'Example Product' } as any],
      [],
      {},
      {} as any,
      {}
    )).toThrow('SMART_IMPORT_TENANT_SCOPE_REQUIRED');
  });

  it('rejects an explicitly empty tenant in alias matching context', () => {
    expect(() => BatchSessionService.resolveProductsInitial(
      [{ productName: 'Example Product' } as any],
      [],
      {},
      undefined,
      { tenantId: '' }
    )).toThrow('SMART_IMPORT_TENANT_SCOPE_REQUIRED');
  });
});
