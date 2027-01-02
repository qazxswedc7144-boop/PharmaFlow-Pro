import { describe, expect, it, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";
import { PurchaseUpdateService } from "../modules/sync/purchase-update.service.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { FinancialTransactionService } from "../modules/accounting/services/financialTransaction.service.js";

function makeBaseTx(overrides: Record<string, any> = {}) {
  const existingUpdatedAt = new Date("2026-12-20T10:00:00.000Z");
  const existingDate = new Date("2026-12-20T00:00:00.000Z");

  const existingInvoice = {
    id: "PUR-100",
    invoiceNumber: "PUR-100",
    type: "PURCHASE",
    status: "CONFIRMED",
    documentStatus: "POSTED",
    date: existingDate,
    partnerId: "SUP-1",
    partnerType: "SUPPLIER",
    paymentStatus: "UNPAID",
    paidAmount: new Prisma.Decimal(0),
    totalAmount: new Prisma.Decimal(500),
    branchId: "BRANCH-1",
    createdAt: existingDate,
    updatedAt: existingUpdatedAt,
    ...(overrides.existingInvoice || {})
  };

  const originalLayers = overrides.originalLayers ?? [
    {
      id: "LAYER-1",
      batchId: "BATCH-1",
      productId: "PROD-1",
      quantityInitial: 10,
      quantityRemaining: 10,
      unitCost: new Prisma.Decimal(50),
      batch: { batchNumber: "B-ORIG" }
    }
  ];

  const periodRows = overrides.periodRows ?? [{ id: "PERIOD-2026", isLocked: false }];

  const queryRawCalls: string[] = [];
  const tx: any = {
    $queryRaw: vi.fn(async (sqlObj: any) => {
      const text = Array.isArray(sqlObj?.strings) ? sqlObj.strings.join(" ") : String(sqlObj);
      queryRawCalls.push(text);
      if (text.includes('FROM "invoices"')) {
        return overrides.invoiceMissing ? [] : [existingInvoice];
      }
      if (text.includes('FROM "accounting_periods"')) {
        return typeof periodRows === "function" ? periodRows(sqlObj) : periodRows;
      }
      if (text.includes('FROM "suppliers"')) {
        return [{ id: "SUP-1" }, { id: "SUP-2" }];
      }
      if (text.includes('FROM "products"')) {
        return [{ id: "PROD-1" }];
      }
      if (text.includes('FROM "accounts"')) {
        return [{ id: "ACC-INV" }, { id: "ACC-AP" }];
      }
      if (text.includes('FROM "inventory_layers"')) {
        return [{ id: "LAYER-1" }];
      }
      return [];
    }),
    product: {
      findFirst: vi.fn(async () => overrides.product ?? { id: "PROD-1", cost: 50, stockQuantity: 10 }),
      update: vi.fn(async () => ({}))
    },
    supplier: {
      findFirst: vi.fn(async () => (overrides.supplierMissing ? null : { id: "SUP-2" })),
      update: vi.fn(async () => ({}))
    },
    invoicePaymentAllocation: {
      findMany: vi.fn(async () => overrides.activeAllocations ?? [])
    },
    inventoryLayer: {
      findMany: vi.fn(async (args: any) => {
        if (args?.where?.sourceReferenceType === "INVOICE") return originalLayers;
        return [];
      }),
      update: vi.fn(async () => ({}))
    },
    fifoConsumption: {
      findFirst: vi.fn(async () => overrides.existingConsumption ?? null)
    },
    inventoryMovement: {
      findMany: vi.fn(async () => overrides.linkedMovements ?? []),
      create: vi.fn(async () => ({ id: "MOV-REV-1" }))
    },
    branchTransferItem: {
      findMany: vi.fn(async () => overrides.linkedTransferItems ?? [])
    },
    invoice: {
      findMany: vi.fn(async () => overrides.linkedReturnInvoices ?? []),
      update: vi.fn(async () => ({ id: "PUR-100" })),
      findFirst: vi.fn(async () => ({
        ...existingInvoice,
        updatedAt: new Date("2026-12-28T12:00:00.000Z"),
        items: [{ id: "ITEM-NEW-1", productId: "PROD-1", qty: 12, price: 50, cost: 50, total: 600, product: { id: "PROD-1" } }]
      }))
    },
    invoiceItem: {
      deleteMany: vi.fn(async () => ({ count: 1 })),
      createMany: vi.fn(async () => ({ count: 1 }))
    },
    inventoryBatch: {
      findFirst: vi.fn(async () => ({ id: "BATCH-1", stockQuantity: 10 })),
      update: vi.fn(async () => ({}))
    },
    branchInventory: {
      findUnique: vi.fn(async () => ({ branchId: "BRANCH-1", productId: "PROD-1", stockQuantity: 10 })),
      update: vi.fn(async () => ({}))
    },
    journalEntry: {
      findFirst: vi.fn(async (args: any) => {
        if (args?.where?.reversalOfId) return null;
        return (
          overrides.originalJournal ?? {
            id: "JE-ORIG-1",
            debitTotal: new Prisma.Decimal(500),
            creditTotal: new Prisma.Decimal(500),
            lines: [
              { accountId: "ACC-INV", debit: new Prisma.Decimal(500), credit: new Prisma.Decimal(0), description: "inv" },
              { accountId: "ACC-AP", debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(500), description: "ap" }
            ]
          }
        );
      }),
      create: vi.fn(async () => ({ id: "JE-REV-1" })),
      update: vi.fn(async () => ({}))
    },
    journalLine: {
      createMany: vi.fn(async () => ({ count: 2 }))
    },
    account: {
      update: vi.fn(async () => ({}))
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "AUDIT-1" }))
    }
  };
  return { tx, existingUpdatedAt, queryRawCalls };
}

function makeMutation(payloadOverrides: Record<string, any> = {}) {
  return {
    id: "MUT-1",
    entity: "PURCHASE",
    entityId: "PUR-100",
    operation: "UPDATE" as const,
    idempotencyKey: "IDEM-1",
    timestamp: Date.now(),
    version: 1,
    payload: {
      id: "PUR-100",
      expectedUpdatedAt: "2026-12-20T10:00:00.000Z",
      type: "PURCHASE",
      documentStatus: "POSTED",
      date: "2026-12-21T00:00:00.000Z",
      supplierId: "SUP-2",
      paymentMethod: "CASH",
      items: [
        {
          productId: "PROD-1",
          qty: 12,
          unitPrice: 50,
          cost: 50,
          batchNumber: "B-2026"
        }
      ],
      totalAmount: 600,
      ...payloadOverrides
    }
  };
}

describe("PurchaseUpdateService (Wave 2C server fail-closed contract)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuthorizationService, "can").mockResolvedValue(true);
    vi.spyOn(FinancialTransactionService, "executeInvoiceLedgerPosting").mockResolvedValue({
      success: true,
      journalId: "JE-NEW-2",
      invoiceNumber: "PUR-100",
      cogs: 0
    });
  });

  it("reverses old FIFO, supplier balance, and journal atomically and re-posts updated purchase", async () => {
    const { tx } = makeBaseTx();
    const res = await PurchaseUpdateService.execute({
      mutation: makeMutation(),
      tenantId: "TENANT-1",
      branchId: "BRANCH-1",
      userId: "USER-1",
      userRole: "ADMIN",
      deviceId: "DEV-1",
      version: 1,
      tx
    });

    expect(res.status).toBe("SUCCESS");
    expect(res.success).toBe(true);
    expect(res.details?.reversalJournalId).toBe("JE-REV-1");
    expect(res.details?.journalId).toBe("JE-NEW-2");
    expect(res.details?.reversedInventoryUnits).toBe(10);
    expect(tx.inventoryLayer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "LAYER-1" },
        data: { quantityRemaining: 0, sourceReferenceType: "INVOICE_EDIT_REVERSED" }
      })
    );
    expect(tx.supplier.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "SUP-1", tenantId: "TENANT-1" },
        data: { balance: { decrement: new Prisma.Decimal(500) } }
      })
    );
    expect(tx.journalEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "JE-ORIG-1", tenantId: "TENANT-1" }, data: { status: "REVERSED" } })
    );
    expect(FinancialTransactionService.executeInvoiceLedgerPosting).toHaveBeenCalledTimes(1);
  });

  it("rejects update when expectedUpdatedAt does not match server Invoice.updatedAt", async () => {
    const { tx } = makeBaseTx();
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation({ expectedUpdatedAt: "2026-12-19T00:00:00.000Z" }),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_VERSION_CONFLICT" });
  });

  it("rejects update when any original FIFO layer is partially or fully consumed", async () => {
    const { tx } = makeBaseTx({
      originalLayers: [
        { id: "LAYER-1", batchId: "BATCH-1", productId: "PROD-1", quantityInitial: 10, quantityRemaining: 6, unitCost: new Prisma.Decimal(50) }
      ]
    });
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation(),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_EDIT_FIFO_CONSUMED" });
  });

  it("rejects update when fifoConsumption records exist for an original layer", async () => {
    const { tx } = makeBaseTx({ existingConsumption: { id: "CONS-1" } });
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation(),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_EDIT_FIFO_CONSUMED" });
  });

  it("rejects update when a linked purchase return or transfer exists", async () => {
    const { tx } = makeBaseTx({ linkedMovements: [{ id: "MOV-RET-1" }] });
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation(),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_EDIT_DEPENDENCY_CONFLICT" });
  });

  it("rejects supplier or payment-method changes when active payment allocations exist", async () => {
    const { tx } = makeBaseTx({
      activeAllocations: [{ id: "ALLOC-1", amount: new Prisma.Decimal(200) }]
    });
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation({ supplierId: "SUP-2", paymentMethod: "CREDIT" }),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_HAS_ACTIVE_PAYMENT_ALLOCATIONS" });
  });

  it("rejects update when original or new accounting period is locked", async () => {
    const { tx } = makeBaseTx({
      periodRows: [{ id: "PERIOD-LOCKED", isLocked: true }]
    });
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation(),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "ACCOUNTING_PERIOD_LOCKED" });
  });

  it("rejects unsupported payment methods (only CASH and CREDIT allowed in v1)", async () => {
    const { tx } = makeBaseTx();
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation({ paymentMethod: "BANK_TRANSFER" }),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_UPDATE_PAYMENT_METHOD_UNSUPPORTED" });
  });

  it("rejects client totalAmount tampering when it disagrees with recomputed server total", async () => {
    const { tx } = makeBaseTx();
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation({ totalAmount: 9999 }),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_TOTAL_MISMATCH" });
  });

  it("rejects cross-branch update attempts and missing purchases.invoice.update permission", async () => {
    const { tx } = makeBaseTx({ existingInvoice: { branchId: "BRANCH-OTHER" } });
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation(),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_BRANCH_MISMATCH" });

    vi.spyOn(AuthorizationService, "can").mockResolvedValueOnce(false);
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation(),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx: makeBaseTx().tx
      })
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("rejects update when a real BranchTransferItem references a purchased product/batch", async () => {
    const { tx } = makeBaseTx({
      linkedTransferItems: [
        {
          id: "BTI-1",
          batchNumber: "B-ORIG",
          createdAt: new Date("2026-12-21T00:00:00.000Z"),
          transfer: { createdAt: new Date("2026-12-21T00:00:00.000Z") }
        }
      ]
    });
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation(),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_EDIT_DEPENDENCY_CONFLICT" });
  });

  it("rejects update when otherFees > 0 because Invoice schema has no otherFees column", async () => {
    const { tx } = makeBaseTx();
    await expect(
      PurchaseUpdateService.execute({
        mutation: makeMutation({ otherFees: 25, totalAmount: 625 }),
        tenantId: "TENANT-1",
        branchId: "BRANCH-1",
        userId: "USER-1",
        deviceId: "DEV-1",
        version: 1,
        tx
      })
    ).rejects.toMatchObject({ code: "PURCHASE_UPDATE_OTHER_FEES_NOT_SUPPORTED" });
  });

  it("acquires locks in canonical order (accounts -> suppliers -> products -> inventory_layers FOR UPDATE)", async () => {
    const { tx, queryRawCalls } = makeBaseTx();
    await PurchaseUpdateService.execute({
      mutation: makeMutation(),
      tenantId: "TENANT-1",
      branchId: "BRANCH-1",
      userId: "USER-1",
      userRole: "ADMIN",
      deviceId: "DEV-1",
      version: 1,
      tx
    });

    const accountsIdx = queryRawCalls.findIndex((q) => q.includes('FROM "accounts"'));
    const suppliersIdx = queryRawCalls.findIndex((q) => q.includes('FROM "suppliers"'));
    const productsIdx = queryRawCalls.findIndex((q) => q.includes('FROM "products"'));
    const layersIdx = queryRawCalls.findIndex((q) => q.includes('FROM "inventory_layers"'));

    expect(accountsIdx).toBeGreaterThan(-1);
    expect(suppliersIdx).toBeGreaterThan(accountsIdx);
    expect(productsIdx).toBeGreaterThan(suppliersIdx);
    expect(layersIdx).toBeGreaterThan(productsIdx);
  });
  it("unposts a posted purchase and returns the explicit DRAFT/ACTIVE contract", async () => {
    const { tx } = makeBaseTx();
    const mutation = {
      ...makeMutation(), operation: "UNPOST" as any,
      payload: { id: "PUR-100", type: "PURCHASE", expectedUpdatedAt: "2026-12-28T12:00:00.000Z" }
    };
    const result = await PurchaseUpdateService.unpost({
      mutation, tenantId: "TENANT-1", branchId: "BRANCH-1", userId: "USER-1",
      userRole: "ADMIN", deviceId: "DEV-1", version: 1, tx
    });
    expect(result).toMatchObject({ status: "SUCCESS", success: true, details: {
      status: "DRAFT", documentStatus: "ACTIVE", clientStatus: "DRAFT_EDIT", alreadyUnposted: false
    }});
    expect(tx.inventoryLayer.update).toHaveBeenCalledWith(expect.objectContaining({ data: { quantityRemaining: 0, sourceReferenceType: "PURCHASE_UNPOST_REVERSED" } }));
    expect(tx.inventoryMovement.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ referenceType: "PURCHASE_UNPOST_REVERSAL", qty: -10 }) }));
    expect(tx.journalEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reversalOfId: "JE-ORIG-1", sourceType: "INVOICE_REVERSAL" }) }));
    expect(tx.journalEntry.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "REVERSED" } }));
    expect(tx.invoice.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "DRAFT", documentStatus: "ACTIVE", isSynced: true } }));
  });

  it("treats a repeated UNPOST against DRAFT/ACTIVE as a no-op without a second reversal", async () => {
    const { tx } = makeBaseTx({ existingInvoice: { status: "DRAFT", documentStatus: "ACTIVE" } });
    const mutation = { ...makeMutation(), operation: "UNPOST" as any, payload: { id: "PUR-100", type: "PURCHASE" } };
    const result = await PurchaseUpdateService.unpost({
      mutation, tenantId: "TENANT-1", branchId: "BRANCH-1", userId: "USER-1",
      userRole: "ADMIN", deviceId: "DEV-1", version: 1, tx
    });
    expect(result).toMatchObject({ status: "SUCCESS", success: true, details: {
      status: "DRAFT", documentStatus: "ACTIVE", clientStatus: "DRAFT_EDIT", alreadyUnposted: true
    }});
    expect(tx.inventoryLayer.update).not.toHaveBeenCalled();
    expect(tx.inventoryMovement.create).not.toHaveBeenCalled();
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it("rejects stale UNPOST versions before changing stock or accounting", async () => {
    const { tx } = makeBaseTx();
    const mutation = { ...makeMutation(), operation: "UNPOST" as any, payload: {
      id: "PUR-100", type: "PURCHASE", expectedUpdatedAt: "2026-12-19T00:00:00.000Z"
    }};
    await expect(PurchaseUpdateService.unpost({
      mutation, tenantId: "TENANT-1", branchId: "BRANCH-1", userId: "USER-1",
      userRole: "ADMIN", deviceId: "DEV-1", version: 1, tx
    })).rejects.toMatchObject({ code: "PURCHASE_VERSION_CONFLICT" });
    expect(tx.inventoryLayer.update).not.toHaveBeenCalled();
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
  });

});
