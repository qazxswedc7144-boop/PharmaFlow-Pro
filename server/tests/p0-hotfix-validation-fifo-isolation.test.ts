import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/services/saas/subscriptionEntitlementService', async () => {
  const actual = await vi.importActual<any>('@/services/saas/subscriptionEntitlementService');
  actual.SubscriptionEntitlementService.assertOperationAllowed = vi.fn().mockResolvedValue(undefined);
  actual.SubscriptionEntitlementService.getAuthoritativeEntitlement = vi.fn().mockResolvedValue({
    tenantId: 'TEST-TENANT-SUBSCRIPTION',
    subscriptionStatus: 'ACTIVE',
    plan: 'BUSINESS',
    planName: 'Business',
    trialLimit: 200,
    currentUsage: 0,
    remaining: 999999,
    startsAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2100-01-01T00:00:00.000Z',
    isTrial: false,
    isWarning: false,
    isBlocked: false,
    allowedBranches: 100,
    allowedUsers: 1000,
    sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER',
    serverVerified: true,
    transactionLimit: -1
  });
  return actual;
});
import 'fake-indexeddb/auto';
import { db } from '../../src/core/db';
import { UnifiedBusinessWorkflowOrchestrator } from '../../src/services/orchestration/UnifiedBusinessWorkflowOrchestrator';
import { ValidationService } from '@/services/integrity/ValidationService';
import { WorkerClient } from '@/features/workers/worker.client';
import { FIFOEngine } from '@/features/inventory/services/fifoEngine';
import { IdempotencyRegistry } from '../../src/core/integrity/idempotencyRegistry';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
const originalFetch = globalThis.fetch.bind(globalThis);

function installAccountingPeriodsFetchFixture() {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const pathname = requestUrl.startsWith('http')
      ? new URL(requestUrl).pathname
      : requestUrl.split('?')[0];

    if (pathname === '/api/accounting/periods') {
      const session = TokenProvider.getCurrentSession();
      const headers = new Headers(init?.headers);
      const tenantHeaderValues = (headers.get('X-Tenant-ID') || '')
        .split(',').map(value => value.trim()).filter(Boolean);
      const trustedTenantId = session.tenantId || '';
      if (
        !session.isAuthenticated ||
        !session.token ||
        !trustedTenantId ||
        tenantHeaderValues.some(value => value !== trustedTenantId)
      ) {
        return new Response(JSON.stringify({ success: false, error: 'TENANT_CONTEXT_MISMATCH' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      const periodId = `p0-open-period-${trustedTenantId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      return new Response(JSON.stringify({
        success: true,
        periods: [{
          id: periodId,
          clientId: periodId,
          startDate: '2000-01-01T00:00:00.000Z',
          endDate: '2100-12-31T23:59:59.999Z',
          isLocked: false,
          lockedBy: null,
          lockedAt: null
        }]
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (pathname === '/api/invoices/sales-policy') {
      const session = TokenProvider.getCurrentSession();
      if (!session.isAuthenticated || !session.token || !session.tenantId) {
        return new Response(JSON.stringify({ success: false, error: 'TENANT_REQUIRED' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({
        success: true,
        policy: {
          tenantId: session.tenantId,
          maxDiscountPercent: '100',
          taxRatePercent: '0',
          taxMode: 'NONE',
          updatedAt: '2026-11-23T00:00:00.000Z'
        }
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (pathname === '/api/auth/branch-context') {
      const session = TokenProvider.getCurrentSession();
      const headers = new Headers(init?.headers);
      const tenantHeaderValues = (headers.get('X-Tenant-ID') || '')
        .split(',').map(value => value.trim()).filter(Boolean);
      const branchHeaderValues = (headers.get('X-Branch-ID') || '')
        .split(',').map(value => value.trim()).filter(Boolean);
      const trustedTenantId = session.tenantId || '';
      const trustedBranchId = session.branchId || '';
      if (
        !session.isAuthenticated ||
        !session.token ||
        !trustedTenantId ||
        !trustedBranchId ||
        tenantHeaderValues.some(value => value !== trustedTenantId) ||
        branchHeaderValues.some(value => value !== trustedBranchId)
      ) {
        return new Response(JSON.stringify({ success: false, error: 'BRANCH_MEMBERSHIP_REQUIRED' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({
        success: true,
        data: {
          id: trustedBranchId,
          code: trustedBranchId,
          name: 'P0 Test Branch',
          tenantId: trustedTenantId,
          isActive: true
        },
        contextCorrected: false
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (pathname.startsWith('/api/')) {
      throw new Error(`Unexpected API request in P0 FIFO test fixture: ${pathname}`);
    }
    return originalFetch(input, init);
  });
}


describe('P0 Hotfix: Validation Enforcement, FIFO Stock Integrity & Tenant Safety Suite', () => {
  const tenantId = 'TENANT-HOTFIX-P0-01';
  const branchId = 'BRH-HOTFIX-MAIN-01';
  const customerId = 'CUST-HOTFIX-001';
  const supplierId = 'SUPP-HOTFIX-001';
  const productId = 'PROD-HOTFIX-001';
  const warehouseId = 'WH-MAIN';

  beforeEach(async () => {
    vi.clearAllMocks();
    (globalThis as any).__FAIL_AT_STAGE__ = undefined;
    IdempotencyRegistry.clearInMemory();

    // Authenticated session
    const userSession = {
      id: 'usr-p0-auditor',
      user_id: 'usr-p0-auditor',
      User_Name: 'P0 Security Auditor',
      User_Email: 'auditor@pharmaflow.test',
      Role: 'SuperAdmin',
      User_Role: 'SuperAdmin',
      tenantId,
      tenant_id: tenantId,
      branchId,
      branch_id: branchId,
      permissions: ['ALL', 'sales.create', 'sales.edit', 'purchases.create', 'purchases.edit']
    };

    TokenProvider.setSession(userSession as any, 'mock-jwt-p0-audit', 'mock-refresh-p0-audit');
    useAuthStore.getState().setServerPermissions(userSession.permissions);
    useAuthStore.getState().setActiveBranches([branchId]);
    installAccountingPeriodsFetchFixture();

    // Reset database tables
    await db.invoices.clear();
    await db.sales.clear();
    await db.products.clear();
    await db.customers.clear();
    await db.suppliers.clear();
    await db.warehouseStock.clear();
    await db.branchInventory.clear();
    await db.inventoryTransactions.clear();
    await db.inventory_layers.clear();
    await db.fifo_consumption_log.clear();
    await db.medicineBatches.clear();
    await db.financialTransactions.clear();
    await db.journalEntries.clear();
    await db.journalLines.clear();
    await db.accounts.clear();
    await db.idempotencyRecords.clear();
    await db.idempotencyKeys.clear();
    await db.auditLogs.clear();

    // Seed test master records
    await db.customers.add({
      id: customerId,
      CustomerID: customerId,
      name: 'عميل تدقيق الأمان P0',
      phone: '0501112233',
      balance: 0,
      tenantId,
      branchId
    } as any);

    await db.suppliers.add({
      id: supplierId,
      SupplierID: supplierId,
      name: 'مورد تدقيق الأمان P0',
      phone: '0509998877',
      balance: 0,
      tenantId,
      branchId
    } as any);

    await db.products.add({
      id: productId,
      productId,
      name: 'Panadol Extra 500mg (P0 Audit)',
      code: 'PAN-EXT-500',
      stock: 100,
      costPrice: 20,
      sellingPrice: 30,
      price: 30,
      isActive: true,
      tenantId,
      branchId
    } as any);

    await db.warehouseStock.add({
      id: `WHS-${warehouseId}-${productId}`,
      warehouseId,
      productId,
      quantity: 100,
      lastUpdated: new Date().toISOString(),
      tenantId,
      branchId
    } as any);
  });

  // =========================================================================
  // 1. Invalid invoice rejected (Validation Enforcement)
  // =========================================================================
  describe('1. Validation Enforcement: Invalid Invoice Rejection', () => {
    it('rejects sales invoice with non-positive integer quantity and stops before mutations', async () => {
      const invalidPayload = {
        customerId,
        items: [
          {
            productId,
            quantity: 0, // Invalid: quantity must be positive
            unitPrice: 30,
            price: 30
          } as any
        ],
        total: 0
      };

      await expect(
        UnifiedBusinessWorkflowOrchestrator.processSale(invalidPayload)
      ).rejects.toThrow(/INVALID_SALE_QUANTITY|INVOICE_VALIDATION_FAILED|Quantity must be a positive integer/i);

      // Verify ZERO database persistence
      expect(await db.invoices.count()).toBe(0);
      expect(await db.inventoryTransactions.count()).toBe(0);
      expect(await db.financialTransactions.count()).toBe(0);
      expect(await db.journalEntries.count()).toBe(0);
    });

    it('rejects sales invoice with negative unit price and halts execution', async () => {
      const invalidPayload = {
        customerId,
        items: [
          {
            productId,
            quantity: 5,
            unitPrice: -15, // Invalid: price must be non-negative
            price: -15
          } as any
        ],
        total: -75
      };

      await expect(
        UnifiedBusinessWorkflowOrchestrator.processSale(invalidPayload)
      ).rejects.toThrow();

      expect(await db.invoices.count()).toBe(0);
      expect(await db.inventoryTransactions.count()).toBe(0);
    });

    it('rejects catalog price override without sales.price.override permission before persistence', async () => {
      expect(useAuthStore.getState().hasPermission('sales.price.override')).toBe(false);

      const overridePayload = {
        customerId,
        items: [
          {
            productId,
            quantity: 2,
            unitPrice: 50,
            price: 50
          } as any
        ],
        total: 100
      };

      await expect(
        UnifiedBusinessWorkflowOrchestrator.processSale(overridePayload)
      ).rejects.toThrow(/PRICE_OVERRIDE_FORBIDDEN/i);

      expect(await db.invoices.count()).toBe(0);
      expect(await db.inventoryTransactions.count()).toBe(0);
      expect(await db.financialTransactions.count()).toBe(0);
      expect(await db.journalEntries.count()).toBe(0);
      expect(await db.journalLines.count()).toBe(0);
      expect((await db.customers.get(customerId))?.balance).toBe(0);
      expect((await db.products.get(productId))?.stock).toBe(100);
    });

    it('ignores a tampered declared total and persists catalog-derived amount in invoice and ledger', async () => {
      // Match the canonical sales lifecycle fixture: physical stock must have
      // a branch-scoped FIFO cost layer and ledger accounts before posting.
      await db.branchInventory.put({
        id: `INV-${branchId}-${productId}`,
        branchId,
        productId,
        quantity: 100,
        stockQuantity: 100,
        tenantId
      } as any);
      await FIFOEngine.addPurchaseLayer(
        productId,
        100,
        20,
        'P0-TEST-INITIAL-PURCHASE',
        tenantId,
        undefined,
        undefined,
        undefined,
        branchId
      );
      await db.accounts.bulkPut([
        { id: 'ACC-101', code: '1010', name: 'الصندوق الرئيسي', type: 'Asset', tenantId, branchId, balance: 100000 },
        { id: 'ACC-102', code: '1020', name: 'المخزون', type: 'Asset', tenantId, branchId, balance: 50000 },
        { id: 'ACC-103', code: '1030', name: 'العملاء - ذمم مدينة', type: 'Asset', tenantId, branchId, balance: 0 },
        { id: 'ACC-104', code: '1040', name: 'البنك', type: 'Asset', tenantId, branchId, balance: 200000 },
        { id: 'ACC-401', code: '4010', name: 'إيرادات المبيعات', type: 'Revenue', tenantId, branchId, balance: 0 },
        { id: 'ACC-501', code: '5010', name: 'تكلفة البضاعة المباعة', type: 'Expense', tenantId, branchId, balance: 0 }
      ] as any);

      const result = await UnifiedBusinessWorkflowOrchestrator.processSale({
        customerId,
        items: [
          {
            productId,
            quantity: 2,
            unitPrice: 30,
            price: 30
          } as any
        ],
        total: 500
      });

      expect(result.success).toBe(true);
      const invoice = await db.invoices.get(result.refId);
      expect(invoice?.totalAmount).toBe(60);
      expect(invoice?.finalTotal).toBe(60);

      const transactions = await db.financialTransactions
        .where('Reference_ID').equals(result.refId).toArray();
      expect(transactions).toHaveLength(1);
      expect(transactions[0].Amount).toBe(60);

      const entries = await db.journalEntries
        .where('sourceId').equals(result.refId).toArray();
      expect(entries).toHaveLength(1);
      expect(entries[0].TotalAmount).toBe(60);

      const lines = await db.journalLines
        .where('entryId').equals(entries[0].id).toArray();
      const sumByAccount = (accountId: string, side: 'debit' | 'credit') =>
        lines
          .filter(line => line.accountId === accountId)
          .reduce((sum, line) => sum + Number(line[side] || 0), 0);
      expect(sumByAccount('ACC-103', 'debit')).toBe(60);
      expect(sumByAccount('ACC-401', 'credit')).toBe(60);
      expect(sumByAccount('ACC-501', 'debit')).toBe(40);
      expect(sumByAccount('ACC-102', 'credit')).toBe(40);

      const totalDebit = lines.reduce((sum, line) => sum + (line.debit || 0), 0);
      const totalCredit = lines.reduce((sum, line) => sum + (line.credit || 0), 0);
      expect(totalDebit).toBe(100);
      expect(totalCredit).toBe(100);
      expect(totalDebit).toBe(totalCredit);
      expect((await db.customers.get(customerId))?.balance).toBe(60);
      expect((await db.products.get(productId))?.stock).toBe(98);
    });

    it('rejects purchase invoice with empty or invalid items array', async () => {
      const invalidPurchase = {
        supplierId,
        items: [],
        total: 100
      };

      await expect(
        UnifiedBusinessWorkflowOrchestrator.processPurchase(invalidPurchase as any)
      ).rejects.toThrow();

      expect(await db.invoices.count()).toBe(0);
      expect(await db.inventoryTransactions.count()).toBe(0);
    });
  });

  // =========================================================================
  // 2. Duplicate invoice ID rejected
  // =========================================================================
  describe('2. Uniqueness Enforcement: Duplicate Invoice ID Rejection', () => {
    it('rejects sales invoice when id is already registered in invoices table', async () => {
      const duplicateId = 'SALE-DUP-TEST-001';

      // Pre-seed an existing invoice with duplicateId
      await db.invoices.add({
        id: duplicateId,
        invoiceNumber: duplicateId,
        type: 'SALE',
        partnerId: customerId,
        totalAmount: 100,
        finalTotal: 100,
        date: new Date().toISOString(),
        tenantId,
        branchId
      } as any);

      const payload = {
        id: duplicateId,
        customerId,
        items: [
          {
            productId,
            quantity: 5,
            unitPrice: 30,
            price: 30
          } as any
        ],
        total: 150
      };

      // Attempt to save a NEW sale with the already existing id
      await expect(
        UnifiedBusinessWorkflowOrchestrator.processSale(payload)
      ).rejects.toThrow(/DUPLICATE_INVOICE_ID/i);

      // Verify that no extra inventory mutation or journal entries occurred
      expect(await db.inventoryTransactions.count()).toBe(0);
      expect(await db.financialTransactions.count()).toBe(0);
    });

    it('rejects purchase invoice when id is already registered in invoices table', async () => {
      const duplicateId = 'PUR-DUP-TEST-001';

      await db.invoices.add({
        id: duplicateId,
        invoiceNumber: duplicateId,
        type: 'PURCHASE',
        partnerId: supplierId,
        totalAmount: 200,
        finalTotal: 200,
        date: new Date().toISOString(),
        tenantId,
        branchId
      } as any);

      const payload = {
        id: duplicateId,
        supplierId,
        items: [
          {
            productId,
            quantity: 10,
            unitPrice: 20,
            price: 20
          } as any
        ],
        total: 200
      };

      await expect(
        UnifiedBusinessWorkflowOrchestrator.processPurchase(payload)
      ).rejects.toThrow(/DUPLICATE_INVOICE_ID/i);

      expect(await db.inventoryTransactions.count()).toBe(0);
    });
  });

  // =========================================================================
  // 3. Validation / Database failure rejected (Fail Closed)
  // =========================================================================
  describe('3. Database Failure: Fail-Closed Uniqueness Check', () => {
    it('fails closed and throws error when database queries throw', async () => {
      const failingDb = {
        invoices: {
          get: vi.fn().mockRejectedValue(new Error('FATAL_DB_DISCONNECTION')),
          where: vi.fn().mockReturnValue({
            equals: vi.fn().mockReturnValue({
              count: vi.fn().mockRejectedValue(new Error('FATAL_DB_DISCONNECTION'))
            })
          }),
          schema: { indexes: [] }
        }
      };

      await expect(
        ValidationService.validateInvoiceIdUniqueness('ANY-ID-001', 'SALE', failingDb)
      ).rejects.toThrow(/DATABASE_CHECK_FAILED/i);
    });

    it('fails closed when invoices table is missing from db instance', async () => {
      const emptyDb = {};

      await expect(
        ValidationService.validateInvoiceIdUniqueness('ANY-ID-002', 'SALE', emptyDb)
      ).rejects.toThrow(/DATABASE_CHECK_FAILED/i);
    });
  });

  // =========================================================================
  // 4. Insufficient FIFO stock rejected
  // =========================================================================
  describe('4. FIFO Inventory: Insufficient Stock Rejection', () => {
    it('rejects FIFO allocation when available layers are insufficient', async () => {
      const invoicePayload = {
        id: 'SALE-FIFO-AUDIT-001',
        type: 'SALE',
        tenantId: 'TENANT-HOTFIX-P0-01',
        items: [
          {
            product_id: productId,
            qty: 50,
            price: 30
          }
        ]
      };

      // Only 20 units available in layers (deficit of 30)
      const layers = [
        {
          id: 'LAY-001',
          item_id: productId,
          quantity_remaining: 20,
          unit_cost: 15,
          created_at: new Date().toISOString()
        }
      ];

      await expect(
        WorkerClient.runFIFO(invoicePayload, layers)
      ).rejects.toThrow(/INSUFFICIENT_FIFO_STOCK/i);
    });
  });

  // =========================================================================
  // 5 & 6. No synthetic layers and no fake consumption logs created
  // =========================================================================
  describe('5 & 6. Elimination of Synthetic Layers and Fake Logs', () => {
    it('guarantees zero synthetic layers and zero fake consumption logs on deficit', async () => {
      const invoicePayload = {
        id: 'SALE-FIFO-AUDIT-002',
        type: 'SALE',
        tenantId: 'TENANT-HOTFIX-P0-01',
        items: [
          {
            product_id: productId,
            qty: 100,
            price: 30
          }
        ]
      };

      // Empty layers: stock is 0
      const emptyLayers: any[] = [];

      try {
        await WorkerClient.runFIFO(invoicePayload, emptyLayers);
      } catch (err: any) {
        expect(err.message).toMatch(/INSUFFICIENT_FIFO_STOCK/i);
      }

      // Check database to ensure no synthetic layer exists
      const allLayers = await db.inventory_layers.toArray();
      const syntheticLayers = allLayers.filter(l => 
        (l.id && String(l.id).includes('synthetic')) || 
        (l.reference_id === invoicePayload.id && l.quantity_remaining === 0)
      );
      expect(syntheticLayers.length).toBe(0);

      // Check database to ensure no fake consumption logs exist
      const allLogs = await db.fifo_consumption_log.toArray();
      const fakeLogs = allLogs.filter(log => 
        (log.id && String(log.id).includes('synthetic')) ||
        (log.layer_id && String(log.layer_id).includes('synthetic'))
      );
      expect(fakeLogs.length).toBe(0);
    });
  });

  // =========================================================================
  // 7. Tenant safety inside FIFO: Never fallback to TEN-DEV-001
  // =========================================================================
  describe('7. FIFO Tenant Safety: Strict Tenant Enforcement', () => {
    it('rejects FIFO execution when tenantId is missing from invoice', async () => {
      const noTenantInvoice = {
        id: 'SALE-NO-TENANT-001',
        type: 'SALE',
        items: [{ product_id: productId, qty: 10, price: 30 }]
      };

      const layers = [
        {
          id: 'LAY-001',
          item_id: productId,
          quantity_remaining: 50,
          unit_cost: 15,
          created_at: new Date().toISOString()
        }
      ];

      await expect(
        WorkerClient.runFIFO(noTenantInvoice, layers)
      ).rejects.toThrow(/TENANT_ID_REQUIRED|FAIL_CLOSED/i);
    });

    it('rejects FIFO execution when tenantId is TEN-DEV-001 or default fallback', async () => {
      const devTenantInvoice = {
        id: 'SALE-DEV-TENANT-001',
        type: 'SALE',
        tenantId: 'TEN-DEV-001', // Forbidden default
        items: [{ product_id: productId, qty: 10, price: 30 }]
      };

      const layers = [
        {
          id: 'LAY-001',
          item_id: productId,
          quantity_remaining: 50,
          unit_cost: 15,
          created_at: new Date().toISOString()
        }
      ];

      await expect(
        WorkerClient.runFIFO(devTenantInvoice, layers)
      ).rejects.toThrow(/TENANT_ID_REQUIRED|FAIL_CLOSED/i);
    });

    it('stamps valid trusted tenantId on all created FIFO layers and consumption logs', async () => {
      const trustedTenant = 'TENANT-AUTHENTICATED-REAL-099';
      const validInvoice = {
        id: 'SALE-TRUSTED-TENANT-001',
        type: 'SALE',
        tenantId: trustedTenant,
        items: [{ product_id: productId, qty: 10, price: 30 }]
      };

      const layers = [
        {
          id: 'LAY-TRUSTED-001',
          item_id: productId,
          quantity_remaining: 20,
          unit_cost: 15,
          created_at: new Date().toISOString()
        }
      ];

      const result = await WorkerClient.runFIFO(validInvoice, layers);
      expect(result.consumptionLogs.length).toBeGreaterThan(0);

      // Verify EVERY consumption log has the trusted tenantId and NOT TEN-DEV-001
      for (const log of result.consumptionLogs) {
        expect(log.tenant_id).toBe(trustedTenant);
        expect(log.tenant_id).not.toBe('TEN-DEV-001');
      }
    });

    it('preserves trusted tenantId in FIFOEngine layer additions', async () => {
      const testTenant = 'TENANT-ENGINE-TEST-777';
      await FIFOEngine.addPurchaseLayer(productId, 25, 18, 'PUR-REF-777', testTenant);

      const addedLayers = await db.inventory_layers.where('reference_id').equals('PUR-REF-777').toArray();
      expect(addedLayers.length).toBe(1);
      expect(addedLayers[0].tenant_id).toBe(testTenant);
      expect(addedLayers[0].tenant_id).not.toBe('TEN-DEV-001');
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().logout();
  });

});
