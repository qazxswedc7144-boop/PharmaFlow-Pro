import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('@/database/repositories/SupplierRepository', () => ({
  SupplierRepository: { getSuppliers: vi.fn() }
}));

import { SupplierRepository } from '@/database/repositories/SupplierRepository';
import { useSupplierStore } from '@/store/useSupplierStore';
import { useAuthStore } from '@/store/authStore';

const purchaseHookSource = readFileSync(
  resolve(process.cwd(), 'src/features/purchases/hooks/usePurchases.ts'),
  'utf8'
);

describe('usePurchases supplier blur Phase 2 regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSupplierStore.setState({ suppliers: [], suppliersLoaded: false, loadRequestId: 0 });
  });

  it('uses the loaded hook snapshot and fails closed until loading succeeds', () => {
    const start = purchaseHookSource.indexOf('const handleSupplierBlur = useCallback');
    const end = purchaseHookSource.indexOf('const confirmAddSupplier =', start);
    const blur = purchaseHookSource.slice(start, end);
    expect(blur).toContain('if (!supplierSearchTerm || !suppliersLoaded) return');
    expect(blur).toContain('suppliers.filter');
    expect(blur).not.toContain('db.suppliers.toArray');
    expect(blur).toContain('window.confirm');
    expect(blur).toContain('findPartnerByNormalizedName');
    expect(blur).toContain("exactMatch.status === 'ambiguous'");
    expect(blur).toContain('trustedSession.tenantId');
  });

  it('routes supplier creation through the repository and preserves invoice data on failure', () => {
    const start = purchaseHookSource.indexOf('const confirmAddSupplier = useCallback');
    const end = purchaseHookSource.indexOf('const cancelAddSupplier =', start);
    const block = purchaseHookSource.slice(start, end);
    expect(block).toContain("SupplierRepository.save(newSup, 'S')");
    expect(block).toContain('supplier_id: savedId');
    expect(block).not.toContain('setItems([])');
    expect(block).not.toContain('resetInvoiceState');
  });

  it('marks an empty supplier list loaded only after a successful repository response', async () => {
    vi.mocked(SupplierRepository.getSuppliers).mockResolvedValue([]);
    await useSupplierStore.getState().loadSuppliers();
    expect(useSupplierStore.getState().suppliers).toEqual([]);
    expect(useSupplierStore.getState().suppliersLoaded).toBe(true);
  });

  it('keeps readiness false when the supplier repository fails', async () => {
    vi.mocked(SupplierRepository.getSuppliers).mockRejectedValue(new Error('offline'));
    await expect(useSupplierStore.getState().loadSuppliers()).rejects.toThrow('offline');
    expect(useSupplierStore.getState().suppliersLoaded).toBe(false);
  });

  it('invalidates stale supplier data and readiness when the authenticated tenant session changes', () => {
    useSupplierStore.setState({
      suppliers: [{ id: 'old-supplier', Supplier_Name: 'Old' } as any],
      suppliersLoaded: true
    });
    useAuthStore.setState({
      isAuthenticated: true,
      tenantId: 'tenant-phase2-test',
      user: { id: 'user-phase2-test' } as any
    });
    expect(useSupplierStore.getState().suppliers).toEqual([]);
    expect(useSupplierStore.getState().suppliersLoaded).toBe(false);
  });

  it('does not let an older in-flight load overwrite a newer load', async () => {
    let resolveFirst!: (value: any[]) => void;
    const first = new Promise<any[]>(resolve => { resolveFirst = resolve; });
    vi.mocked(SupplierRepository.getSuppliers)
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce([{ id: 'new', Supplier_Name: 'New' } as any]);
    const firstLoad = useSupplierStore.getState().loadSuppliers();
    await useSupplierStore.getState().loadSuppliers();
    resolveFirst([{ id: 'old', Supplier_Name: 'Old' } as any]);
    await firstLoad;
    expect(useSupplierStore.getState().suppliers.map(s => s.id)).toEqual(['new']);
    expect(useSupplierStore.getState().suppliersLoaded).toBe(true);
  });
});
