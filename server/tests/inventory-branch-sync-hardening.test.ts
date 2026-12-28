import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  branchFindFirst: vi.fn(),
  branchUserFindFirst: vi.fn(),
  inventoryBatchFindMany: vi.fn(),
  transferFindFirst: vi.fn(),
  transferDelete: vi.fn(),
  transaction: vi.fn(),
  verifyDevice: vi.fn(),
  touchDevice: vi.fn(),
  checkIdempotency: vi.fn(),
  recordIdempotency: vi.fn(),
  recordChange: vi.fn(),
  logAudit: vi.fn(),
  getPermissions: vi.fn(),
}));

vi.mock("../database/tenantPrisma.js", () => ({
  tenantPrisma: {
    branch: { findFirst: mocks.branchFindFirst },
    branchUser: { findFirst: mocks.branchUserFindFirst },
    inventoryBatch: { findMany: mocks.inventoryBatchFindMany },
  },
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../middleware/permission.middleware.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../core/database/transactionGuard.js", () => ({ runInTransaction: vi.fn() }));
vi.mock("../modules/inventory/services/fifo.service.js", () => ({ FifoService: {} }));
vi.mock("../modules/locking/locking.service.js", () => ({ LockingService: {} }));
vi.mock("../modules/replication/replication.publisher.js", () => ({ ReplicationPublisher: {} }));
vi.mock("../../src/shared/validation/inventory.schema.js", () => ({ StockMoveSchema: {} }));
vi.mock("../middleware/validate.js", () => ({ validateRequestBody: () => (_req: any, _res: any, next: any) => next() }));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    branch: { findFirst: mocks.branchFindFirst },
    branchUser: { findFirst: mocks.branchUserFindFirst },
    branchTransfer: {
      findFirst: mocks.transferFindFirst,
      delete: mocks.transferDelete,
    },
    $transaction: mocks.transaction,
  },
}));
vi.mock("../modules/sync/device.service.js", () => ({
  DeviceService: { verifyDevice: mocks.verifyDevice, touchDevice: mocks.touchDevice },
}));
vi.mock("../modules/sync/sync-idempotency.service.js", () => ({
  SyncIdempotencyService: { check: mocks.checkIdempotency, record: mocks.recordIdempotency },
}));
vi.mock("../modules/sync/sync-conflict.service.js", () => ({
  SyncConflictService: { evaluateConflict: vi.fn(() => ({ hasConflict: false })) },
}));
vi.mock("../modules/sync/sync-changelog.service.js", () => ({
  SyncChangelogService: { recordChange: mocks.recordChange },
}));
vi.mock("../modules/sync/sync-audit.service.js", () => ({
  SyncAuditService: { logEvent: mocks.logAudit },
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { getUserEffectivePermissions: mocks.getPermissions },
}));
vi.mock("../modules/accounting/services/financialTransaction.service.js", () => ({
  FinancialTransactionService: {},
}));

import { inventoryRouter } from "../routes/inventory.routes.js";
import { SyncProcessorService } from "../modules/sync/sync-processor.service.js";

describe("inventory branch scope and transfer sync deletion hardening", () => {
  const tenantId = "tenant-inventory-scope";
  const branchId = "branch-inventory-a";
  const userId = "user-inventory-a";

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.branchFindFirst.mockResolvedValue({ id: branchId, isActive: true });
    mocks.branchUserFindFirst.mockResolvedValue({ id: "membership-a" });
    mocks.inventoryBatchFindMany.mockResolvedValue([
      { id: "batch-a", fifoLayers: [{ branchId, quantityRemaining: 8 }] },
    ]);
    mocks.transferFindFirst.mockResolvedValue({ id: "transfer-1", tenantId, status: "DRAFT" });
    mocks.transferDelete.mockResolvedValue({ id: "transfer-1" });
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => callback({
      branchTransfer: { findFirst: mocks.transferFindFirst, delete: mocks.transferDelete },
    }));
    mocks.verifyDevice.mockResolvedValue({ allowed: true, status: "ACTIVE" });
    mocks.touchDevice.mockResolvedValue(undefined);
    mocks.checkIdempotency.mockResolvedValue({ isDuplicate: false });
    mocks.recordIdempotency.mockResolvedValue(undefined);
    mocks.recordChange.mockResolvedValue(undefined);
    mocks.logAudit.mockResolvedValue(undefined);
    mocks.getPermissions.mockResolvedValue(new Set(["inventory.transfer.approve"]));
  });

  const getBatchesHandler = () => {
    const layer = (inventoryRouter as any).stack.find((entry: any) => entry.route?.path === "/batches" && entry.route?.methods?.get);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };

  const invokeBatches = async (user: any) => {
    const response: any = {
      statusCode: 200,
      body: undefined,
      status(code: number) { this.statusCode = code; return this; },
      json(body: any) { this.body = body; return this; },
    };
    await getBatchesHandler()({ user }, response);
    return response;
  };

  it("rejects inventory batch reads without a trusted tenant (401)", async () => {
    const response = await invokeBatches({ branchId, userId });
    expect(response.statusCode).toBe(401);
    expect(response.body.error).toBe("TENANT_REQUIRED");
    expect(mocks.inventoryBatchFindMany).not.toHaveBeenCalled();
  });

  it("rejects inventory batch reads without a trusted branch (400)", async () => {
    const response = await invokeBatches({ tenantId, userId });
    expect(response.statusCode).toBe(400);
    expect(response.body.error).toBe("TRUSTED_BRANCH_CONTEXT_REQUIRED");
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it("rejects inventory batch reads without explicit branchUser membership (403)", async () => {
    mocks.branchUserFindFirst.mockResolvedValueOnce(null);
    const response = await invokeBatches({ tenantId, branchId, userId });
    expect(response.statusCode).toBe(403);
    expect(response.body.error).toBe("BRANCH_MEMBERSHIP_REQUIRED");
    expect(mocks.inventoryBatchFindMany).not.toHaveBeenCalled();
  });

  it("queries only positive FIFO layers in the authenticated active branch and preserves the response contract", async () => {
    const response = await invokeBatches({ tenantId, branchId, userId });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      success: true,
      batches: [{ id: "batch-a", fifoLayers: [{ branchId, quantityRemaining: 8 }] }],
    });
    expect(mocks.branchFindFirst).toHaveBeenCalledWith({
      where: { id: branchId, tenantId, isActive: true },
      select: { id: true, isActive: true },
    });
    expect(mocks.branchUserFindFirst).toHaveBeenCalledWith({
      where: { userId, branchId, tenantId },
      select: { id: true },
    });
    expect(mocks.inventoryBatchFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        tenantId,
        stockQuantity: { gt: 0 },
        fifoLayers: { some: { tenantId, branchId, quantityRemaining: { gt: 0 } } },
      },
    }));
  });

  const transferMutation = (status: string) => ({
    tenantId,
    branchId,
    userId,
    deviceId: "device-inventory-a",
    timestamp: Date.now(),
    schemaVersion: 1,
    clientVersion: "test",
    mutations: [{
      id: `mutation-transfer-${status.toLowerCase()}`,
      entity: "BRANCH_TRANSFER",
      entityId: "transfer-1",
      operation: "DELETE",
      payload: {},
      idempotencyKey: `idem-transfer-${status.toLowerCase()}`,
      version: 1,
    }],
  } as any);

  it.each(["APPROVED", "IN_TRANSIT", "RECEIVED", "CANCELLED"])("rejects deletion of %s branch transfers", async (status) => {
    mocks.transferFindFirst.mockResolvedValueOnce({ id: "transfer-1", tenantId, status });
    const response = await SyncProcessorService.processBatch({
      envelope: transferMutation(status),
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "ADMIN",
    });
    expect(response.results[0]).toMatchObject({
      status: "REJECTED",
      success: false,
      errorCode: "DELETION_OF_POSTED_DOCUMENT_FORBIDDEN",
      message: "لا يمكن حذف تحويل مخزني معتمد أو قيد الشحن أو مستلم عبر المزامنة.",
    });
    expect(mocks.transferDelete).not.toHaveBeenCalled();
  });

  it("allows deletion of a DRAFT branch transfer when the exact permission is present", async () => {
    mocks.transferFindFirst.mockResolvedValueOnce({ id: "transfer-1", tenantId, status: "DRAFT" });
    const response = await SyncProcessorService.processBatch({
      envelope: transferMutation("DRAFT"),
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "ADMIN",
    });
    expect(response.results[0]).toMatchObject({ status: "SUCCESS", success: true });
    expect(mocks.transferDelete).toHaveBeenCalledWith({ where: { id: "transfer-1", tenantId } });
  });
});
