import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runTransaction: vi.fn(),
  generateId: vi.fn((prefix: string) => `${prefix}-test`),
  getCurrentBranchId: vi.fn(),
  resolveTrustedSessionScope: vi.fn(),
  addEntry: vi.fn(),
  recordFinancialTransaction: vi.fn(),
  validateAccountingEntry: vi.fn(),
  assertPermission: vi.fn(),
  validatePeriod: vi.fn(),
  db: {
    runTransaction: vi.fn(),
    generateId: vi.fn((prefix: string) => `${prefix}-test`),
    getCurrentBranchId: vi.fn(),
    stock_movements: { delete: vi.fn(), add: vi.fn(), where: vi.fn() },
    products: { update: vi.fn(), get: vi.fn() },
    warehouseStock: { update: vi.fn(), add: vi.fn(), where: vi.fn() },
    medicineBatches: { update: vi.fn(), where: vi.fn() },
    invoices: { get: vi.fn() },
    auditLogs: { add: vi.fn() },
  },
}));

vi.mock("@/core/db", () => ({ db: mocks.db, getCurrentUserSession: vi.fn() }));
vi.mock("@/core/security/trustedScope", () => ({ resolveTrustedSessionScope: mocks.resolveTrustedSessionScope }));
vi.mock("@/services/integrity/dataValidator", () => ({ dataValidator: { validateAccountingEntry: mocks.validateAccountingEntry } }));
vi.mock("@/database/repositories/AccountingRepository", () => ({ AccountingRepository: { addEntry: mocks.addEntry } }));
vi.mock("@/database/repositories/CashFlowRepository", () => ({ CashFlowRepository: { getAll: vi.fn() } }));
vi.mock("@/database/repositories/PurchaseRepository", () => ({ PurchaseRepository: { settleSupplierFIFO: vi.fn() } }));
vi.mock("@/database/repositories/FinancialTransactionRepository", () => ({ FinancialTransactionRepository: { record: mocks.recordFinancialTransaction } }));
vi.mock("@/database/repositories/VoucherInvoiceLinkRepository", () => ({ VoucherInvoiceLinkRepository: { createLink: vi.fn() } }));
vi.mock("@features/reports/services/reportCacheService", () => ({ reportCache: { get: vi.fn(), set: vi.fn() } }));
vi.mock("@/services/integrity/periodService", () => ({ periodService: { validatePeriod: mocks.validatePeriod } }));
vi.mock("@features/auth/services/authService", () => ({ authService: { assertPermission: mocks.assertPermission } }));
vi.mock("@/services/integrity/FinancialIntegrityValidator", () => ({ FinancialIntegrityValidator: {} }));
vi.mock("./ReconciliationEngine", () => ({ ReconciliationEngine: {} }));
vi.mock("@features/reports/utils/reportBranchScope", () => ({ getReportBranchScope: vi.fn(), matchesReportBranch: vi.fn() }));
vi.mock("@/services/system/BusinessRulesEngine", () => ({ BusinessRulesEngine: {} }));
vi.mock("@/services/backupService", () => ({ BackupService: {} }));
vi.mock("@/services/reports/reportEngine", () => ({ ReportEngine: {} }));
vi.mock("@/features/reports/utils/invoiceStatus", () => ({ isInvoiceCancelled: vi.fn(), isInvoiceDraft: vi.fn() }));
vi.mock("@/services/loggerService", () => ({ logger: { info: vi.fn(), error: vi.fn() } }));

import { InventoryConsistencyEngine } from "./InventoryConsistencyEngine";
import { accountingService } from "@/features/accounting/services/accountingService";

describe("inventory and accounting legacy fail-closed safeguards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.db.runTransaction.mockImplementation(async (callback: (tx?: any) => Promise<any>) => callback());
    mocks.db.generateId.mockImplementation((prefix: string) => `${prefix}-test`);
    mocks.validatePeriod.mockResolvedValue(undefined);
    mocks.assertPermission.mockImplementation(() => undefined);
    mocks.validateAccountingEntry.mockResolvedValue(undefined);
    mocks.addEntry.mockResolvedValue(undefined);
    mocks.recordFinancialTransaction.mockResolvedValue(undefined);
  });

  it("disables legacy repairMismatches without opening a Dexie transaction or mutating records", async () => {
    const report: any = {
      success: true,
      timestamp: new Date().toISOString(),
      totalProductsCount: 1,
      matchedProductsCount: 0,
      mismatchedProductsCount: 1,
      negativeStockCount: 0,
      duplicateMovementsCount: 0,
      missingMovementsCount: 0,
      orphanMovementsCount: 0,
      reconciliationItems: [{ productId: "product-1", mismatch: true, calculatedStock: 7 }],
      mismatches: [{ id: "ORPHAN-movement-1", type: "ORPHAN" }],
    };
    await expect(InventoryConsistencyEngine.repairMismatches(report)).rejects.toThrow(
      "LEGACY_REPAIR_MISMATCHES_DISABLED: Direct silent overwriting is disabled. Use InventoryCorrectionWorkflow."
    );
    expect(mocks.db.runTransaction).not.toHaveBeenCalled();
    expect(mocks.db.stock_movements.delete).not.toHaveBeenCalled();
    expect(mocks.db.products.update).not.toHaveBeenCalled();
    expect(mocks.db.warehouseStock.update).not.toHaveBeenCalled();
    expect(mocks.db.medicineBatches.update).not.toHaveBeenCalled();
  });

  it("uses the trusted session branch for automatic accounting adjustments", async () => {
    mocks.resolveTrustedSessionScope.mockReturnValue({
      tenantId: "tenant-trusted-adjustment",
      branchId: "branch-trusted-adjustment",
      userId: "user-trusted-adjustment",
      activeBranchIds: ["branch-trusted-adjustment"],
      branchContextLoaded: true,
    });

    await accountingService.performAutoAdjustment("ACC-ADJUSTMENT-1", 12);
    expect(mocks.resolveTrustedSessionScope).toHaveBeenCalledWith({
      requireAuth: true,
      requireBranch: true,
    });
    expect(mocks.addEntry).toHaveBeenCalledWith(expect.objectContaining({
      branchId: "branch-trusted-adjustment",
      sourceType: "ADJUSTMENT",
    }));
    expect(mocks.db.getCurrentBranchId).not.toHaveBeenCalled();
  });

  it("rejects automatic adjustment when the trusted session branch is missing", async () => {
    mocks.resolveTrustedSessionScope.mockImplementation(() => {
      throw new Error("FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED");
    });

    await expect(accountingService.performAutoAdjustment("ACC-ADJUSTMENT-2", 5))
      .rejects.toThrow("FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED");
    expect(mocks.db.runTransaction).not.toHaveBeenCalled();
    expect(mocks.addEntry).not.toHaveBeenCalled();
    expect(mocks.recordFinancialTransaction).not.toHaveBeenCalled();
    expect(mocks.db.getCurrentBranchId).not.toHaveBeenCalled();
  });
});
