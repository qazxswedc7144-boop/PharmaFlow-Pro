import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { InvoiceRepository, isSalesReturnRecord } from './invoice.repository';
import { createScopedArchiveLoader } from '@/features/sales/pages/InvoicesArchiveModule';
import { deriveBranchInvoiceTag } from '@/features/sales/utils/salesInvoiceNumber';

const tenantId = 'invoice-repository-p2-tenant';
const branchId = 'invoice-repository-p2-branch';
const ids = {
  saleFallback: 'P2-SALE-FALLBACK',
  saleReturnFallback: 'P2-SALE-RETURN-FALLBACK',
  purchaseFallback: 'P2-PURCHASE-FALLBACK',
  saleWrongType: 'P2-SALE-WRONG-TYPE',
  purchaseWrongType: 'P2-PURCHASE-WRONG-TYPE',
  saleNumberOld: 'P2-SALE-NUMBER-OLD',
  saleNumberRecent: 'P2-SALE-NUMBER-RECENT',
  saleUnifiedNumber: 'P2-SALE-UNIFIED-NUMBER',
  purchaseNumber: 'P2-PURCHASE-NUMBER',
  purchaseUnifiedNumber: 'P2-PURCHASE-UNIFIED-NUMBER',
  recentSale: 'P2-RECENT-SALE',
  recentPurchase: 'P2-RECENT-PURCHASE',
  inventoryDependency: 'P2-INVENTORY-DEPENDENCY',
  journalDependency: 'P2-JOURNAL-DEPENDENCY'
};

describe('InvoiceRepository P2 safeguards', () => {
  beforeEach(async () => {
    await db.open();
    TokenProvider.setSession(
      { id: 'invoice-repository-p2-user', tenantId, branchId } as any,
      'invoice-repository-p2-access',
      'invoice-repository-p2-refresh'
    );
  });

  afterEach(async () => {
    for (const id of Object.values(ids)) {
      await db.sales.delete(id).catch(() => undefined);
      await db.purchases.delete(id).catch(() => undefined);
      await db.invoices.delete(id).catch(() => undefined);
      await db.inventoryTransactions.delete(id).catch(() => undefined);
      await db.journalEntries.delete(id).catch(() => undefined);
    }
    TokenProvider.clearSession();
  });

  it('accepts only SALE fallback invoices in getSaleById', async () => {
    await db.invoices.put({ id: ids.saleFallback, type: 'SALE', tenantId, branchId } as any);
    await db.invoices.put({
      id: ids.saleReturnFallback, type: 'SALE', invoiceType: 'مرتجع', tenantId, branchId
    } as any);
    await db.invoices.put({ id: ids.saleWrongType, type: 'PURCHASE', tenantId, branchId } as any);

    await expect(InvoiceRepository.getSaleById(ids.saleFallback)).resolves.toMatchObject({ type: 'SALE' });
    await expect(InvoiceRepository.getSaleById(ids.saleReturnFallback)).resolves.toMatchObject({ invoiceType: 'مرتجع' });
    await expect(InvoiceRepository.getSaleById(ids.saleWrongType)).resolves.toBeUndefined();
  });

  it('accepts only PURCHASE fallback invoices in getPurchaseById and supports invoiceType', async () => {
    await db.invoices.put({ id: ids.purchaseFallback, invoiceType: 'PURCHASE', tenantId, branchId } as any);
    await db.invoices.put({ id: ids.purchaseWrongType, type: 'SALE', tenantId, branchId } as any);

    await expect(InvoiceRepository.getPurchaseById(ids.purchaseFallback)).resolves.toMatchObject({ invoiceType: 'PURCHASE' });
    await expect(InvoiceRepository.getPurchaseById(ids.purchaseWrongType)).resolves.toBeUndefined();
  });

  it('generates the next invoice number from the maximum existing suffix, not createdAt order', async () => {
    await db.sales.put({
      id: ids.saleNumberOld, SaleID: ids.saleNumberOld, invoiceNumber: 'SAL-1100', createdAt: '2025-01-01T00:00:00.000Z', tenantId, branchId
    } as any);
    await db.sales.put({
      id: ids.saleNumberRecent, SaleID: ids.saleNumberRecent, invoiceNumber: 'SAL-1009', createdAt: '2026-11-11T00:00:00.000Z', tenantId, branchId
    } as any);
    await db.purchases.put({
      id: ids.purchaseNumber, invoiceId: 'PUR-2042', createdAt: '2025-01-01T00:00:00.000Z', tenantId, branchId
    } as any);
    await db.invoices.put({
      id: ids.saleUnifiedNumber, type: 'SALE', invoice_number: 'SAL-1300', tenantId, branchId
    } as any);
    await db.invoices.put({
      id: ids.purchaseUnifiedNumber, type: 'PURCHASE', invoice_number: 'PUR-3042', tenantId, branchId
    } as any);

    await expect(InvoiceRepository.generateInvoiceNumber('SALE')).resolves.toBe(`SAL-${deriveBranchInvoiceTag(branchId)}-1301`);
    await expect(InvoiceRepository.generateInvoiceNumber('PURCHASE')).resolves.toBe('PUR-3043');
  });

  it('returns recent invoices newest first across sales and purchases', async () => {
    const now = Date.now();
    await db.sales.put({
      id: ids.recentSale, Date: new Date(now - 24 * 60 * 60 * 1000).toISOString(), tenantId, branchId
    } as any);
    await db.purchases.put({
      id: ids.recentPurchase, date: new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString(), tenantId, branchId
    } as any);

    const recent = await InvoiceRepository.getRecentInvoices();
    expect(recent.findIndex(invoice => invoice.id === ids.recentSale))
      .toBeLessThan(recent.findIndex(invoice => invoice.id === ids.recentPurchase));
  });

  it('does not block cancellation for the original invoice stock movement', async () => {
    await db.inventoryTransactions.put({
      id: ids.inventoryDependency,
      source_doc_id: 'P2-DEPENDENT-SALE',
      SourceDocumentID: 'P2-DEPENDENT-SALE',
      SourceDocumentType: 'SALE',
      tenantId,
      branchId
    } as any);

    await expect(InvoiceRepository.checkHasDependencies('P2-DEPENDENT-SALE', 'SALE')).resolves.toBe(false);
    await expect(InvoiceRepository.checkHasDependencies('P2-UNLINKED-SALE', 'SALE')).resolves.toBe(false);
  });

  it('blocks a linked local sales return but not the original sale stock movement', async () => {
    await db.inventoryTransactions.put({
      id: 'P2-LOCAL-RETURN-MOVEMENT',
      originalReferenceId: 'P2-RETURNED-SALE',
      originalLayerId: 'LAYER-1',
      SourceDocumentID: 'P2-LOCAL-RETURN',
      SourceDocumentType: 'SALE_RETURN',
      tenantId,
      branchId
    } as any);
    await expect(InvoiceRepository.checkHasDependencies('P2-RETURNED-SALE', 'SALE')).resolves.toBe(true);
    await expect(InvoiceRepository.checkHasDependencies('P2-UNLINKED-SALE', 'SALE')).resolves.toBe(false);
  });

  it('blocks active voucher allocation links', async () => {
    await db.voucherInvoiceLinks.put({
      id: 'P2-ACTIVE-ALLOCATION', voucherId: 'P2-VOUCHER',
      invoiceId: 'P2-ALLOCATED-INVOICE', Paid_Amount: 25, tenantId, branchId
    } as any);
    await expect(InvoiceRepository.checkHasDependencies('P2-ALLOCATED-INVOICE', 'SALE')).resolves.toBe(true);
    await expect(InvoiceRepository.checkHasDependencies('P2-OTHER-INVOICE', 'SALE')).resolves.toBe(false);
  });

  it('does not block cancellation for original journal entries', async () => {
    await db.journalEntries.put({
      id: ids.journalDependency,
      referenceId: 'P2-DEPENDENT-PURCHASE',
      sourceType: 'PURCHASE',
      tenantId,
      branchId
    } as any);

    await expect(InvoiceRepository.checkHasDependencies('P2-DEPENDENT-PURCHASE', 'PURCHASE')).resolves.toBe(false);
    await expect(InvoiceRepository.checkHasDependencies('P2-UNLINKED-PURCHASE', 'PURCHASE')).resolves.toBe(false);
  });
});

describe('InvoiceRepository cross-branch and cross-tenant archive isolation (F-26)', () => {
  const tenantA = 'f26-tenant-a';
  const tenantB = 'f26-tenant-b';
  const branchA = 'f26-branch-a';
  const branchB = 'f26-branch-b';

  const setSession = (tId: string | null, bId: string | null) => {
    TokenProvider.setSession(
      { id: 'f26-user', tenantId: tId, branchId: bId } as any,
      'f26-access-token',
      'f26-refresh-token'
    );
  };

  const f26Ids = [
    'F26-SALE-A',
    'F26-SALE-RET-A',
    'F26-PUR-A',
    'F26-PUR-RET-A',
    'F26-DRAFT-A',
    'F26-SALE-B',
    'F26-SALE-RET-B',
    'F26-PUR-B',
    'F26-PUR-RET-B',
    'F26-DRAFT-B',
    'F26-SALE-OTHER-TENANT',
    'F26-PUR-OTHER-TENANT'
  ];

  beforeEach(async () => {
    await db.open();
    const nowIso = new Date().toISOString();

    setSession(tenantA, branchA);
    await db.invoices.bulkPut([
      { id: 'F26-SALE-A', type: 'SALE', status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA },
      { id: 'F26-SALE-RET-A', type: 'RETURN_SALE', isReturn: true, status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA },
      { id: 'F26-PUR-A', type: 'PURCHASE', status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA },
      { id: 'F26-PUR-RET-A', type: 'RETURN_PURCHASE', isReturn: true, status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA }
    ] as any);
    await db.sales.bulkPut([
      { id: 'F26-SALE-A', InvoiceStatus: 'POSTED', Date: nowIso, tenantId: tenantA, branchId: branchA },
      { id: 'F26-DRAFT-A', InvoiceStatus: 'DRAFT', Date: nowIso, tenantId: tenantA, branchId: branchA }
    ] as any);
    await db.purchases.bulkPut([
      { id: 'F26-PUR-A', invoiceStatus: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA }
    ] as any);

    await db.suppliers.put({ id: 'F26-SHARED-SUPPLIER', name: 'Shared Supplier', tenantId: tenantA, branchId: branchA } as any);
    await db.products.put({ id: 'F26-SHARED-PRODUCT', name: 'Shared Product', price: 50, tenantId: tenantA, branchId: branchA } as any);

    setSession(tenantA, branchB);
    await db.invoices.bulkPut([
      { id: 'F26-SALE-B', type: 'SALE', status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchB },
      { id: 'F26-SALE-RET-B', type: 'RETURN_SALE', isReturn: true, status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchB },
      { id: 'F26-PUR-B', type: 'PURCHASE', status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchB },
      { id: 'F26-PUR-RET-B', type: 'RETURN_PURCHASE', isReturn: true, status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchB }
    ] as any);
    await db.sales.bulkPut([
      { id: 'F26-SALE-B', InvoiceStatus: 'POSTED', Date: nowIso, tenantId: tenantA, branchId: branchB },
      { id: 'F26-DRAFT-B', InvoiceStatus: 'DRAFT', Date: nowIso, tenantId: tenantA, branchId: branchB }
    ] as any);
    await db.purchases.bulkPut([
      { id: 'F26-PUR-B', invoiceStatus: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchB }
    ] as any);

    setSession(tenantB, branchA);
    await db.invoices.bulkPut([
      { id: 'F26-SALE-OTHER-TENANT', type: 'SALE', status: 'POSTED', date: nowIso, tenantId: tenantB, branchId: branchA },
      { id: 'F26-PUR-OTHER-TENANT', type: 'PURCHASE', status: 'POSTED', date: nowIso, tenantId: tenantB, branchId: branchA }
    ] as any);
    await db.sales.put({ id: 'F26-SALE-OTHER-TENANT', InvoiceStatus: 'POSTED', Date: nowIso, tenantId: tenantB, branchId: branchA } as any);
    await db.purchases.put({ id: 'F26-PUR-OTHER-TENANT', invoiceStatus: 'POSTED', date: nowIso, tenantId: tenantB, branchId: branchA } as any);

    setSession(tenantA, branchA);
  });

  afterEach(async () => {
    const cleanupScopes: Array<[string, string]> = [
      [tenantA, branchA],
      [tenantA, branchB],
      [tenantB, branchA]
    ];
    for (const [tId, bId] of cleanupScopes) {
      setSession(tId, bId);
      for (const id of f26Ids) {
        await db.invoices.delete(id).catch(() => undefined);
        await db.sales.delete(id).catch(() => undefined);
        await db.purchases.delete(id).catch(() => undefined);
      }
    }
    setSession(tenantA, branchA);
    await db.suppliers.delete('F26-SHARED-SUPPLIER').catch(() => undefined);
    await db.products.delete('F26-SHARED-PRODUCT').catch(() => undefined);
    TokenProvider.clearSession();
  });

  it('shows Branch A sales, purchases, and returns while blocking Branch B and other tenants', async () => {
    const archive = await InvoiceRepository.getInvoicesArchive();
    const archiveIds = archive.map(inv => inv.id);

    expect(archiveIds).toEqual(expect.arrayContaining([
      'F26-SALE-A',
      'F26-SALE-RET-A',
      'F26-PUR-A',
      'F26-PUR-RET-A'
    ]));
    expect(archiveIds).not.toContain('F26-SALE-B');
    expect(archiveIds).not.toContain('F26-SALE-RET-B');
    expect(archiveIds).not.toContain('F26-PUR-B');
    expect(archiveIds).not.toContain('F26-PUR-RET-B');
    expect(archiveIds).not.toContain('F26-SALE-OTHER-TENANT');
    expect(archiveIds).not.toContain('F26-PUR-OTHER-TENANT');
  });

  it('prevents cross-branch bypass on direct repository archive and read methods', async () => {
    const archiveSales = await InvoiceRepository.getArchiveSales();
    const archivePurchases = await InvoiceRepository.getArchivePurchases();
    const savedDrafts = await InvoiceRepository.getSavedInvoices();
    const recent = await InvoiceRepository.getRecentInvoices();

    expect(archiveSales.map(s => s.id)).toContain('F26-SALE-A');
    expect(archiveSales.map(s => s.id)).not.toContain('F26-SALE-B');
    expect(archiveSales.map(s => s.id)).not.toContain('F26-SALE-OTHER-TENANT');

    expect(archivePurchases.map(p => p.id)).toContain('F26-PUR-A');
    expect(archivePurchases.map(p => p.id)).not.toContain('F26-PUR-B');
    expect(archivePurchases.map(p => p.id)).not.toContain('F26-PUR-OTHER-TENANT');

    expect(savedDrafts.map(d => d.id)).toContain('F26-DRAFT-A');
    expect(savedDrafts.map(d => d.id)).not.toContain('F26-DRAFT-B');

    expect(recent.map(r => r.id)).toContain('F26-SALE-A');
    expect(recent.map(r => r.id)).not.toContain('F26-SALE-B');
    expect(recent.map(r => r.id)).not.toContain('F26-PUR-B');

    await expect(InvoiceRepository.getUnifiedInvoice('F26-SALE-A')).resolves.toMatchObject({ id: 'F26-SALE-A' });
    await expect(InvoiceRepository.getUnifiedInvoice('F26-SALE-B')).resolves.toBeNull();
    await expect(InvoiceRepository.getUnifiedInvoice('F26-PUR-B')).resolves.toBeNull();
    await expect(InvoiceRepository.getUnifiedInvoice('F26-SALE-OTHER-TENANT')).rejects.toThrow('FAIL_CLOSED');
  });

  it('fails closed when tenantId or branchId is missing, wildcard, or a forbidden default', async () => {
    setSession(tenantA, '');
    await expect(InvoiceRepository.getInvoicesArchive()).rejects.toThrow('FAIL_CLOSED');
    await expect(InvoiceRepository.getArchiveSales()).rejects.toThrow('FAIL_CLOSED');
    await expect(InvoiceRepository.getArchivePurchases()).rejects.toThrow('FAIL_CLOSED');
    await expect(InvoiceRepository.getUnifiedInvoice('F26-SALE-A')).rejects.toThrow('FAIL_CLOSED');

    setSession('', branchA);
    await expect(InvoiceRepository.getInvoicesArchive()).rejects.toThrow('FAIL_CLOSED');

    setSession(tenantA, '*');
    await expect(InvoiceRepository.getInvoicesArchive()).rejects.toThrow('FAIL_CLOSED');

    setSession(tenantA, 'BR-MAIN');
    await expect(InvoiceRepository.getInvoicesArchive()).rejects.toThrow('FAIL_CLOSED');
  });

  it('keeps tenant-shared suppliers and products accessible from Branch B while isolating invoices', async () => {
    setSession(tenantA, branchB);
    const archiveB = await InvoiceRepository.getInvoicesArchive();
    expect(archiveB.map(inv => inv.id)).toContain('F26-SALE-B');
    expect(archiveB.map(inv => inv.id)).not.toContain('F26-SALE-A');

    const suppliers = await db.suppliers.toArray();
    const products = await db.products.toArray();
    expect(suppliers.some(s => s.id === 'F26-SHARED-SUPPLIER')).toBe(true);
    expect(products.some(p => p.id === 'F26-SHARED-PRODUCT')).toBe(true);
  });
});

describe('InvoiceRepository legacy return normalization & scoped archive loader (Phase 2)', () => {
  const tenantA = 'f26-p2-tenant-a';
  const branchA = 'f26-p2-branch-a';
  const branchB = 'f26-p2-branch-b';

  const setSession = (tId: string | null, bId: string | null) => {
    TokenProvider.setSession(
      { id: 'f26-p2-user', tenantId: tId, branchId: bId } as any,
      'f26-p2-access-token',
      'f26-p2-refresh-token'
    );
  };

  const legacyIds = [
    'F26-RET-ALT-TYPE-A',
    'F26-RET-ALT-INVOICETYPE-A',
    'F26-RET-ISRETURN-SALE-A',
    'F26-RET-PURCHASE-A',
    'F26-RET-ARABIC-PURCHASE-A',
    'F26-RET-ALT-TYPE-B'
  ];

  afterEach(async () => {
    for (const bId of [branchA, branchB]) {
      setSession(tenantA, bId);
      for (const id of legacyIds) {
        await db.invoices.delete(id).catch(() => undefined);
      }
    }
    TokenProvider.clearSession();
  });

  it('normalizes legacy sales return fields (Type, invoiceType, isReturn) while excluding purchase returns and other branches', async () => {
    await db.open();
    const nowIso = new Date().toISOString();

    setSession(tenantA, branchA);
    await db.invoices.bulkPut([
      { id: 'F26-RET-ALT-TYPE-A', Type: 'SALE_RETURN', status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA },
      { id: 'F26-RET-ALT-INVOICETYPE-A', invoiceType: 'SALES_RETURN', status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA },
      { id: 'F26-RET-ISRETURN-SALE-A', type: 'SALE', isReturn: true, status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA },
      { id: 'F26-RET-PURCHASE-A', type: 'PURCHASE', isReturn: true, status: 'POSTED', date: nowIso, tenantId: tenantA, branchId: branchA }
    ] as any);

    setSession(tenantA, branchB);
    await db.invoices.put({
      id: 'F26-RET-ALT-TYPE-B',
      Type: 'SALE_RETURN',
      status: 'POSTED',
      date: nowIso,
      tenantId: tenantA,
      branchId: branchB
    } as any);

    setSession(tenantA, branchA);
    const archive = await InvoiceRepository.getInvoicesArchive();
    const salesIds = archive.filter(inv => inv.entityType === 'SALE').map(inv => inv.id);

    expect(salesIds).toEqual(expect.arrayContaining([
      'F26-RET-ALT-TYPE-A',
      'F26-RET-ALT-INVOICETYPE-A',
      'F26-RET-ISRETURN-SALE-A'
    ]));
    expect(salesIds).not.toContain('F26-RET-PURCHASE-A');
    expect(salesIds).not.toContain('F26-RET-ALT-TYPE-B');
    expect(isSalesReturnRecord({ type: 'PURCHASE', isReturn: true })).toBe(false);
    expect(isSalesReturnRecord({ invoice_type: 'RETURN_PURCHASE', isReturn: true })).toBe(false);
  });

  it('excludes an Arabic purchase-return invoiceType from sales returns and the sales archive', async () => {
    await db.open();
    const nowIso = new Date().toISOString();
    setSession(tenantA, branchA);
    const purchaseReturn = {
      id: 'F26-RET-ARABIC-PURCHASE-A',
      isReturn: true,
      invoiceType: 'مرتجع مشتريات',
      status: 'POSTED',
      date: nowIso,
      tenantId: tenantA,
      branchId: branchA
    };

    await db.invoices.put(purchaseReturn as any);

    expect(isSalesReturnRecord(purchaseReturn)).toBe(false);

    const archive = await InvoiceRepository.getInvoicesArchive();
    const salesIds = archive.filter(inv => inv.entityType === 'SALE').map(inv => inv.id);
    expect(salesIds).not.toContain('F26-RET-ARABIC-PURCHASE-A');
  });

  it('clears previous branch archive immediately on branch switch and drops stale out-of-order responses (A -> B race)', async () => {
    let displayedInvoices: any[] = [{ id: 'STALE-A' }];
    let lastError: string | null = null;
    const clearedSnapshots: number[] = [];

    let resolveA!: (rows: any[]) => void;
    let resolveB!: (rows: any[]) => void;
    let callCount = 0;

    const loader = createScopedArchiveLoader(
      {
        getInvoicesArchive: () => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise(res => { resolveA = res; });
          }
          return new Promise(res => { resolveB = res; });
        },
        getSuppliers: async () => [],
        getCustomers: async () => []
      },
      {
        onStart: () => {
          displayedInvoices = [];
          lastError = null;
          clearedSnapshots.push(displayedInvoices.length);
        },
        onSuccess: ({ invoices }) => {
          displayedInvoices = invoices;
          lastError = null;
        },
        onError: (msg) => {
          displayedInvoices = [];
          lastError = msg;
        }
      }
    );

    const loadA = loader.load({ tenantId: tenantA, branchId: branchA });
    expect(displayedInvoices).toEqual([]);

    const loadB = loader.load({ tenantId: tenantA, branchId: branchB });
    expect(clearedSnapshots).toEqual([0, 0]);

    // Branch B finishes first
    resolveB([{ id: 'BRANCH-B-INV', entityType: 'SALE' }]);
    await loadB;
    expect(displayedInvoices.map(i => i.id)).toEqual(['BRANCH-B-INV']);
    expect(lastError).toBeNull();

    // Delayed Branch A response arrives AFTER Branch B -> must be ignored!
    resolveA([{ id: 'BRANCH-A-LEAK', entityType: 'SALE' }]);
    await loadA;
    expect(displayedInvoices.map(i => i.id)).toEqual(['BRANCH-B-INV']);
    expect(displayedInvoices.map(i => i.id)).not.toContain('BRANCH-A-LEAK');
  });

  it('clears displayed invoices and surfaces explicit error on missing branch context or FAIL_CLOSED rejection', async () => {
    let displayedInvoices: any[] = [{ id: 'PREV-BRANCH-A-INV' }];
    let lastError: string | null = null;

    const loader = createScopedArchiveLoader(
      {
        getInvoicesArchive: async () => {
          throw new Error('FAIL_CLOSED: Trusted tenantId and branchId are required for invoice access.');
        },
        getSuppliers: async () => [],
        getCustomers: async () => []
      },
      {
        onStart: () => {
          displayedInvoices = [];
          lastError = null;
        },
        onSuccess: ({ invoices }) => {
          displayedInvoices = invoices;
          lastError = null;
        },
        onError: (msg) => {
          displayedInvoices = [];
          lastError = msg;
        }
      }
    );

    // 1. Missing branchId fails closed before calling repository
    await loader.load({ tenantId: tenantA, branchId: '' });
    expect(displayedInvoices).toEqual([]);
    expect(lastError).toContain('FAIL_CLOSED');

    // 2. Repository FAIL_CLOSED error clears previous data and surfaces error (not silent empty success)
    displayedInvoices = [{ id: 'PREV-BRANCH-A-INV' }];
    lastError = null;
    await loader.load({ tenantId: tenantA, branchId: branchA });
    expect(displayedInvoices).toEqual([]);
    expect(lastError).toContain('FAIL_CLOSED');
  });
});
