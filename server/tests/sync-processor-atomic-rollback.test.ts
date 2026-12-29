import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  verifyDevice: vi.fn(),
  touchDevice: vi.fn(),
  checkIdempotency: vi.fn(),
  recordIdempotency: vi.fn(),
  recordChange: vi.fn(),
  logAudit: vi.fn(),
  getUserEffectivePermissions: vi.fn(),
  executePostSaleCommand: vi.fn(),
  executeInvoiceLedgerPosting: vi.fn(),
  voucherCreate: vi.fn(),
  branchFindFirst: vi.fn(),
  branchUserFindFirst: vi.fn(),
  supplierFindFirst: vi.fn(),
  productFindFirst: vi.fn(),
  invoiceFindFirst: vi.fn(),
  invoiceCreate: vi.fn(),
  invoiceUpdate: vi.fn(),
  invoiceItemCreateMany: vi.fn(),
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    $transaction: mocks.transaction,
    branch: { findFirst: mocks.branchFindFirst },
    branchUser: { findFirst: mocks.branchUserFindFirst },
  },
}));

vi.mock("../modules/sync/device.service.js", () => ({
  DeviceService: {
    verifyDevice: mocks.verifyDevice,
    touchDevice: mocks.touchDevice,
  },
}));

vi.mock("../modules/sync/sync-idempotency.service.js", () => ({
  SyncIdempotencyService: {
    check: mocks.checkIdempotency,
    record: mocks.recordIdempotency,
  },
}));

vi.mock("../modules/sync/sync-changelog.service.js", () => ({
  SyncChangelogService: {
    recordChange: mocks.recordChange,
  },
}));

vi.mock("../modules/sync/sync-audit.service.js", () => ({
  SyncAuditService: {
    logEvent: mocks.logAudit,
  },
}));

vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: {
    getUserEffectivePermissions: mocks.getUserEffectivePermissions,
  },
}));

vi.mock("../modules/accounting/services/atomicPostSale.service.js", () => ({
  AtomicPostSaleService: {
    executePostSaleCommand: mocks.executePostSaleCommand,
  },
}));

vi.mock("../modules/accounting/services/financialTransaction.service.js", () => ({
  FinancialTransactionService: {
    executeInvoiceLedgerPosting: mocks.executeInvoiceLedgerPosting,
  },
}));

vi.mock("../modules/accounting/services/voucherPosting.service.js", () => ({
  VoucherPostingService: {
    create: mocks.voucherCreate,
    cancel: vi.fn(),
  },
}));

import { SyncProcessorService } from "../modules/sync/sync-processor.service.js";

describe("SyncProcessorService — atomic transaction abort and ACCOUNTING_PERIOD_LOCKED preservation", () => {
  const tenantId = "tenant-atomic-1";
  const branchId = "branch-atomic-1";
  const userId = "user-atomic-1";
  const deviceId = "device-atomic-1";

  let committedCount = 0;
  let rolledBackCount = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    committedCount = 0;
    rolledBackCount = 0;

    mocks.verifyDevice.mockResolvedValue({ allowed: true, status: "ACTIVE" });
    mocks.touchDevice.mockResolvedValue(undefined);
    mocks.branchFindFirst.mockResolvedValue({ id: branchId, tenantId, isActive: true });
    mocks.branchUserFindFirst.mockResolvedValue({ id: "bu-1", tenantId, branchId, userId });
    mocks.getUserEffectivePermissions.mockResolvedValue(
      new Set([
        "sales.invoice.approve",
        "sales.invoice.create",
        "sales.invoice.update",
        "purchases.invoice.create",
        "accounting.voucher.create",
      ])
    );
    mocks.checkIdempotency.mockResolvedValue({ isDuplicate: false });
    mocks.logAudit.mockResolvedValue(undefined);
    mocks.invoiceUpdate.mockResolvedValue({ id: "inv-sync-1" });

    const tx = {
      branch: {
        findFirst: mocks.branchFindFirst,
      },
      invoice: {
        findFirst: mocks.invoiceFindFirst,
        create: mocks.invoiceCreate,
        update: mocks.invoiceUpdate,
      },
      invoiceItem: {
        createMany: mocks.invoiceItemCreateMany,
      },
      supplier: {
        findFirst: mocks.supplierFindFirst,
      },
      product: {
        findFirst: mocks.productFindFirst,
      },
    };

    mocks.transaction.mockImplementation(async (callback: (txArg: any) => Promise<any>) => {
      try {
        const res = await callback(tx);
        committedCount++;
        return res;
      } catch (err) {
        rolledBackCount++;
        throw err;
      }
    });
  });

  it("aborts prisma.$transaction (rollback, not commit) when SALE:POST fails with ACCOUNTING_PERIOD_LOCKED and preserves errorCode", async () => {
    const periodLockedErr: any = new Error("ACCOUNTING_PERIOD_LOCKED: لا يمكن ترحيل فاتورة داخل فترة محاسبية مغلقة.");
    periodLockedErr.code = "ACCOUNTING_PERIOD_LOCKED";
    mocks.executePostSaleCommand.mockRejectedValueOnce(periodLockedErr);

    const response = await SyncProcessorService.processBatch({
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "ADMIN",
      envelope: {
        tenantId,
        branchId,
        userId,
        deviceId,
        timestamp: Date.now(),
        schemaVersion: 1,
        clientVersion: "8.3.0",
        mutations: [{
          id: "mut-sale-locked",
          entity: "SALE",
          entityId: "mut-sale-locked",
          operation: "POST",
          payload: { invoiceNumber: "INV-LOCKED-1", totalAmount: 100 },
          idempotencyKey: "idem-sale-locked",
          timestamp: Date.now(),
          version: 1,
        }],
      },
    });

    expect(mocks.executePostSaleCommand).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      branchId,
      userId,
      tx: expect.any(Object)
    }));
    expect(rolledBackCount).toBe(1);
    expect(committedCount).toBe(0);
    expect(mocks.recordIdempotency).not.toHaveBeenCalled();
    expect(response.success).toBe(false);
    expect(response.results[0]).toMatchObject({
      mutationId: "mut-sale-locked",
      status: "FAILED",
      success: false,
      errorCode: "ACCOUNTING_PERIOD_LOCKED",
    });
    expect(response.summary.rejected).toEqual(["mut-sale-locked"]);
  });

  it("aborts prisma.$transaction and preserves ACCOUNTING_PERIOD_LOCKED (not PROCESSING_EXCEPTION) for PURCHASE:CREATE", async () => {
    mocks.invoiceFindFirst
      .mockResolvedValueOnce(null) // duplicate check before create
      .mockResolvedValueOnce({ id: "pur-1", tenantId, type: "PURCHASE", items: [] }); // reload for posting
    mocks.supplierFindFirst.mockResolvedValueOnce({ id: "sup-1", tenantId });
    mocks.productFindFirst.mockResolvedValueOnce({ id: "prod-1", tenantId });
    mocks.invoiceCreate.mockResolvedValueOnce({ id: "pur-1" });
    mocks.invoiceItemCreateMany.mockResolvedValueOnce({ count: 1 });

    const periodLockedErr: any = new Error("ACCOUNTING_PERIOD_LOCKED: لا يمكن ترحيل فاتورة داخل فترة محاسبية مغلقة.");
    periodLockedErr.code = "ACCOUNTING_PERIOD_LOCKED";
    mocks.executeInvoiceLedgerPosting.mockRejectedValueOnce(periodLockedErr);

    const response = await SyncProcessorService.processBatch({
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "ADMIN",
      envelope: {
        tenantId,
        branchId,
        userId,
        deviceId,
        timestamp: Date.now(),
        schemaVersion: 1,
        clientVersion: "8.3.0",
        mutations: [{
          id: "mut-pur-locked",
          entity: "PURCHASE",
          entityId: "pur-1",
          operation: "CREATE",
          payload: {
            id: "pur-1",
            tenantId,
            branchId,
            purchase: {
              id: "pur-1",
              invoiceNumber: "PUR-LOCKED-1",
              date: new Date().toISOString(),
              type: "PURCHASE",
              status: "CONFIRMED",
              documentStatus: "POSTED",
              isReturn: false,
              partnerId: "sup-1",
              partnerType: "SUPPLIER",
              paymentStatus: "UNPAID",
              subtotal: 20,
              totalAmount: 20,
              items: [{
                productId: "prod-1",
                quantity: 2,
                unitPrice: 10,
                unitCost: 10,
                total: 20,
                batchNumber: "B-1",
                expiryDate: new Date(Date.now() + 86400000 * 30).toISOString(),
              }],
            },
          },
          idempotencyKey: "idem-pur-locked",
          timestamp: Date.now(),
          version: 1,
        }],
      },
    });

    expect(rolledBackCount).toBe(1);
    expect(committedCount).toBe(0);
    expect(mocks.recordIdempotency).not.toHaveBeenCalled();
    expect(response.success).toBe(false);
    expect(response.results[0]).toMatchObject({
      mutationId: "mut-pur-locked",
      status: "REJECTED",
      success: false,
      errorCode: "ACCOUNTING_PERIOD_LOCKED",
    });
    expect(response.results[0]?.errorCode).not.toBe("PROCESSING_EXCEPTION");
  });

  it("aborts prisma.$transaction and preserves ACCOUNTING_PERIOD_LOCKED for VOUCHER:CREATE", async () => {
    const periodLockedErr: any = new Error("ACCOUNTING_PERIOD_LOCKED: Closed period");
    periodLockedErr.code = "ACCOUNTING_PERIOD_LOCKED";
    mocks.voucherCreate.mockRejectedValueOnce(periodLockedErr);

    const response = await SyncProcessorService.processBatch({
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "ADMIN",
      envelope: {
        tenantId,
        branchId,
        userId,
        deviceId,
        timestamp: Date.now(),
        schemaVersion: 1,
        clientVersion: "8.3.0",
        mutations: [{
          id: "mut-vch-locked",
          entity: "VOUCHER",
          entityId: "vch-1",
          operation: "CREATE",
          payload: { id: "vch-1", amount: 50, tenantId, branchId },
          idempotencyKey: "idem-vch-locked",
          timestamp: Date.now(),
          version: 1,
        }],
      },
    });

    expect(rolledBackCount).toBe(1);
    expect(committedCount).toBe(0);
    expect(mocks.recordIdempotency).not.toHaveBeenCalled();
    expect(response.success).toBe(false);
    expect(response.results[0]).toMatchObject({
      mutationId: "mut-vch-locked",
      status: "REJECTED",
      success: false,
      errorCode: "ACCOUNTING_PERIOD_LOCKED",
    });
  });
  const runInvoiceMutation = async (
    entity: "INVOICE" | "SALE",
    operation: "UPDATE" | "CREATE",
    documentStatus: string | undefined,
    status?: string
  ) => {
    const entityId = "inv-sync-1";
    mocks.invoiceFindFirst.mockResolvedValue({
      id: entityId,
      tenantId,
      branchId,
      ...(documentStatus === undefined ? {} : { documentStatus }),
      ...(status === undefined ? {} : { status }),
    });
    return SyncProcessorService.processBatch({
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "ADMIN",
      envelope: {
        tenantId,
        branchId,
        userId,
        deviceId,
        timestamp: Date.now(),
        schemaVersion: 1,
        clientVersion: "8.3.0",
        mutations: [{
          id: `mut-${entity.toLowerCase()}-${operation.toLowerCase()}`,
          entity,
          entityId,
          operation,
          payload: { id: entityId, documentStatus },
          idempotencyKey: `idem-${entity.toLowerCase()}-${operation.toLowerCase()}`,
          timestamp: Date.now(),
          version: 1,
        }],
      },
    });
  };

  it.each([
    { entity: "SALE" as const, operation: "UPDATE" as const },
    { entity: "SALE" as const, operation: "CREATE" as const },
    { entity: "INVOICE" as const, operation: "UPDATE" as const },
  ])("rejects $entity:$operation against a POSTED invoice before persistence", async ({ entity, operation }) => {
    const response = await runInvoiceMutation(entity, operation, "POSTED", "CONFIRMED");

    expect(response.results[0]).toMatchObject({
      status: "REJECTED",
      success: false,
      errorCode: "POSTED_INVOICE_IMMUTABLE",
    });
    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
  });

  it.each(["INVOICE", "SALE"] as const)(
    "allows %s:UPDATE only when the existing invoice is explicitly DRAFT",
    async (entity) => {
      const response = await runInvoiceMutation(entity, "UPDATE", "DRAFT", "DRAFT");

      expect(response.results[0]).toMatchObject({
        status: "SUCCESS",
        success: true,
      });
      expect(mocks.invoiceUpdate).toHaveBeenCalledTimes(1);
    }
  );

  it("keeps an invoice with missing documentStatus fail-closed in conflict evaluation", async () => {
    const { SyncConflictService } = await import("../modules/sync/sync-conflict.service.js");
    const result = SyncConflictService.evaluateConflict({
      mutation: {
        id: "mut-unknown-financial-state",
        entity: "INVOICE",
        operation: "UPDATE",
        payload: {},
      } as any,
      existingServerRecord: { id: "inv-unknown", tenantId },
      tenantId,
    });

    expect(result).toMatchObject({
      hasConflict: true,
      category: "IMMUTABLE_FINANCIAL_CONFLICT",
    });
  });

  it.each(["INVOICE", "SALE"] as const)(
    "does not classify an explicit %s DRAFT update as an immutable financial conflict",
    async (entity) => {
      const { SyncConflictService } = await import("../modules/sync/sync-conflict.service.js");
      const result = SyncConflictService.evaluateConflict({
        mutation: {
          id: `mut-${entity.toLowerCase()}-draft-conflict-check`,
          entity,
          operation: "UPDATE",
          payload: {},
        } as any,
        existingServerRecord: { id: "inv-draft", tenantId, documentStatus: "DRAFT", status: "DRAFT" },
        tenantId,
      });

      expect(result.hasConflict).toBe(false);
    }
  );

  it.each(["COMPLETED", "PAID"] as const)(
    "keeps terminal status %s immutable even when documentStatus is DRAFT",
    async (status) => {
      const { SyncConflictService } = await import("../modules/sync/sync-conflict.service.js");
      const result = SyncConflictService.evaluateConflict({
        mutation: {
          id: `mut-terminal-${status.toLowerCase()}`,
          entity: "INVOICE",
          operation: "UPDATE",
          payload: {},
        } as any,
        existingServerRecord: { id: "inv-terminal", tenantId, documentStatus: "DRAFT", status },
        tenantId,
      });

      expect(result).toMatchObject({
        hasConflict: true,
        category: "IMMUTABLE_FINANCIAL_CONFLICT",
      });
    }
  );

});
