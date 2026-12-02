import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuthorization, mockLedger } = vi.hoisted(() => ({
  mockAuthorization: {
    can: vi.fn(),
    snapshots: new WeakMap<object, { userId: string; tenantId: string; branchId: string | null; permissions: Set<string> }>(),
    assertTrustedAuthorizationSnapshot: vi.fn((snapshot: unknown, scope: { userId: string; tenantId: string; branchId?: string | null }) => {
      if (!snapshot || typeof snapshot !== "object") throw new Error("RBAC_AUTHORIZATION_SNAPSHOT_INVALID");
      const record = mockAuthorization.snapshots.get(snapshot);
      if (!record) throw new Error("RBAC_AUTHORIZATION_SNAPSHOT_INVALID");
      if (
        record.userId !== scope.userId ||
        record.tenantId !== scope.tenantId ||
        record.branchId !== (scope.branchId || null)
      ) {
        throw new Error("RBAC_AUTHORIZATION_SNAPSHOT_SCOPE_MISMATCH");
      }
    }),
    hasTrustedSnapshotPermission: vi.fn((snapshot: unknown, scope: { userId: string; tenantId: string; branchId?: string | null }, permission: string) => {
      mockAuthorization.assertTrustedAuthorizationSnapshot(snapshot, scope);
      return mockAuthorization.snapshots.get(snapshot as object)!.permissions.has(permission);
    }),
  },
  mockLedger: { executeInvoiceLedgerPosting: vi.fn() },
}));

vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: mockAuthorization,
}));
vi.mock("../modules/accounting/services/financialTransaction.service.js", () => ({
  FinancialTransactionService: mockLedger,
}));

import { AtomicPostSaleService } from "../modules/accounting/services/atomicPostSale.service.js";
import { SYSTEM_ROLE_PERMISSIONS } from "../services/rbac/permission.service.js";

const tenantId = "tenant-atomic-sale";
const userId = "user-atomic-sale";
const branchId = "branch-atomic-sale";
const productId = "11111111-1111-4111-8111-111111111111";

function trustedSnapshot(
  permissions: string[],
  scope = { userId, tenantId, branchId },
) {
  const snapshot = Object.freeze({
    ...scope,
    branchId: scope.branchId || null,
    permissions: Object.freeze([...permissions]),
  });
  mockAuthorization.snapshots.set(snapshot, {
    userId: scope.userId,
    tenantId: scope.tenantId,
    branchId: scope.branchId || null,
    permissions: new Set(permissions),
  });
  return snapshot;
}

function createTx() {
  const invoice = {
    id: "invoice-atomic-sale",
    invoiceNumber: "SALE-ATOMIC-001",
    totalAmount: 31.05,
    items: [{ productId, qty: 1, price: 27, total: 27 }],
  };
  return {
    product: { findMany: vi.fn().mockResolvedValue([{ id: productId, price: 30, basePrice: 30 }]) },
    tenantSalesPolicy: { findUnique: vi.fn().mockResolvedValue({ maxDiscountPercent: 10, taxRatePercent: 15, taxMode: "EXCLUSIVE" }) },
    invoice: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue(invoice),
      findUnique: vi.fn().mockResolvedValue(invoice),
    },
    journalEntry: { findUnique: vi.fn().mockResolvedValue(null) },
    inventoryMovement: { findMany: vi.fn().mockResolvedValue([]) },
  };
}

function payload(price: number, totalAmount: number, discountPercent = 0, paymentStatus = "UNPAID") {
  return {
    invoiceNumber: "SALE-ATOMIC-001",
    type: "SALE",
    totalAmount,
    paymentStatus,
    discountPercent,
    items: [{ productId, qty: 1, price }],
  };
}

describe("AtomicPostSaleService manual price policy", () => {
  it("keeps manual price override out of tenant-management and platform-owner roles", () => {
    expect(SYSTEM_ROLE_PERMISSIONS.TENANT_ADMIN).not.toContain("sales.price.override");
    expect(SYSTEM_ROLE_PERMISSIONS.OWNER || []).not.toContain("sales.price.override");
    expect(SYSTEM_ROLE_PERMISSIONS.ADMIN).toContain("sales.price.override");
    expect(SYSTEM_ROLE_PERMISSIONS.PLATFORM_OWNER).not.toContain("*");
    expect(SYSTEM_ROLE_PERMISSIONS.PLATFORM_OWNER || []).not.toContain("sales.price.override");
    expect(SYSTEM_ROLE_PERMISSIONS.CASHIER || []).not.toContain("sales.price.override");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthorization.snapshots = new WeakMap();
    mockAuthorization.can.mockResolvedValue(false);
    mockLedger.executeInvoiceLedgerPosting.mockResolvedValue({ journalId: "journal-atomic-sale", cogs: 0 });
  });

  it("rejects a manual item price when the authenticated user lacks sales.price.override", async () => {
    const tx = createTx();
    await expect(AtomicPostSaleService.executePostSaleCommand({
      payload: payload(27, 31.05), tenantId, userId, userRole: "CASHIER", branchId, ipAddress: "127.0.0.1", tx,
    })).rejects.toThrow("PRICE_OVERRIDE_FORBIDDEN");
    expect(mockAuthorization.can).toHaveBeenCalledWith(
      { userId, role: "CASHIER", tenantId },
      "sales.price.override",
      { tenantId, branchId },
    );
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });

  it("allows a permitted manual price within the tenant discount limit and persists recalculated totals", async () => {
    mockAuthorization.can.mockResolvedValue(true);
    const tx = createTx();
    await AtomicPostSaleService.executePostSaleCommand({
      payload: payload(27, 31.05), tenantId, userId, userRole: "ADMIN", branchId, ipAddress: "127.0.0.1", tx,
    });
    const createArgs = tx.invoice.create.mock.calls[0][0];
    expect(createArgs.data.items.create[0].price.toString()).toBe("27");
    expect(createArgs.data.totalAmount.toString()).toBe("31.05");
    expect(createArgs.data.discountAmount.toString()).toBe("0");
  });

  it("rejects a permitted manual price that exceeds the tenant maximum discount", async () => {
    mockAuthorization.can.mockResolvedValue(true);
    const tx = createTx();
    await expect(AtomicPostSaleService.executePostSaleCommand({
      payload: payload(26, 29.9), tenantId, userId, userRole: "ADMIN", branchId, ipAddress: "127.0.0.1", tx,
    })).rejects.toThrow("DISCOUNT_LIMIT_EXCEEDED");
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });

  it("enforces the tenant discount ceiling across manual price reduction plus invoice discount", async () => {
    mockAuthorization.can.mockResolvedValue(true);
    const tx = createTx();
    await expect(AtomicPostSaleService.executePostSaleCommand({
      payload: payload(28.5, 1, 6), tenantId, userId, userRole: "ADMIN", branchId, ipAddress: "127.0.0.1", tx,
    })).rejects.toThrow("DISCOUNT_LIMIT_EXCEEDED");
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });

  it("does not require override permission when submitted price matches the tenant catalog", async () => {
    const tx = createTx();
    await AtomicPostSaleService.executePostSaleCommand({
      payload: payload(30, 34.5), tenantId, userId, userRole: "CASHIER", branchId, ipAddress: "127.0.0.1", tx,
    });
    expect(mockAuthorization.can).not.toHaveBeenCalled();
    expect(tx.invoice.create).toHaveBeenCalledTimes(1);
  });

  it("preserves partial payment status without inventing an unknown paid amount", async () => {
    const tx = createTx();
    await AtomicPostSaleService.executePostSaleCommand({
      payload: payload(30, 34.5, 0, "PARTIALLY_PAID"),
      tenantId, userId, userRole: "CASHIER", branchId, ipAddress: "127.0.0.1", tx,
    });
    const createArgs = tx.invoice.create.mock.calls[0][0];
    expect(createArgs.data.paymentStatus).toBe("PARTIALLY_PAID");
    expect(createArgs.data.paidAmount).toBeNull();
  });

  it("accepts a trusted snapshot for its exact identity and allows a permitted price override", async () => {
    const tx = createTx();
    const authorizationSnapshot = trustedSnapshot(["sales.price.override"]);
    await AtomicPostSaleService.executePostSaleCommand({
      payload: payload(27, 31.05), tenantId, userId, branchId, authorizationSnapshot,
      ipAddress: "127.0.0.1", tx,
    });
    expect(mockAuthorization.assertTrustedAuthorizationSnapshot).toHaveBeenCalledWith(
      authorizationSnapshot,
      { userId, tenantId, branchId },
    );
    expect(mockAuthorization.hasTrustedSnapshotPermission).toHaveBeenCalledWith(
      authorizationSnapshot,
      { userId, tenantId, branchId },
      "sales.price.override",
    );
    expect(tx.invoice.create).toHaveBeenCalledTimes(1);
    expect(tx.invoice.create.mock.calls[0][0].data.totalAmount.toString()).toBe("31.05");
  });

  it.each([
    ["another user", { userId: "user-other", tenantId, branchId }],
    ["another tenant", { userId, tenantId: "tenant-other", branchId }],
    ["another branch", { userId, tenantId, branchId: "branch-other" }],
  ])("rejects a snapshot issued for %s before reading products or writing", async (_label, scope) => {
    const tx = createTx();
    const authorizationSnapshot = trustedSnapshot(["sales.price.override"], scope);
    await expect(AtomicPostSaleService.executePostSaleCommand({
      payload: payload(27, 31.05), tenantId, userId, branchId, authorizationSnapshot,
      ipAddress: "127.0.0.1", tx,
    })).rejects.toThrow("RBAC_AUTHORIZATION_SNAPSHOT_SCOPE_MISMATCH");
    expect(tx.product.findMany).not.toHaveBeenCalled();
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });

  it("rejects a plain Set supplied as a snapshot before reading products or writing", async () => {
    const tx = createTx();
    await expect(AtomicPostSaleService.executePostSaleCommand({
      payload: payload(27, 31.05), tenantId, userId, branchId,
      authorizationSnapshot: new Set(["sales.price.override"]) as any,
      ipAddress: "127.0.0.1", tx,
    })).rejects.toThrow("RBAC_AUTHORIZATION_SNAPSHOT_INVALID");
    expect(tx.product.findMany).not.toHaveBeenCalled();
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });

  it("does not treat sync.all_branches as permission to override a sale price", async () => {
    const tx = createTx();
    const authorizationSnapshot = trustedSnapshot(["sync.all_branches"]);
    await expect(AtomicPostSaleService.executePostSaleCommand({
      payload: payload(27, 31.05), tenantId, userId, branchId, authorizationSnapshot,
      ipAddress: "127.0.0.1", tx,
    })).rejects.toThrow("PRICE_OVERRIDE_FORBIDDEN");
    expect(mockAuthorization.hasTrustedSnapshotPermission).toHaveBeenCalledWith(
      authorizationSnapshot,
      { userId, tenantId, branchId },
      "sales.price.override",
    );
    expect(mockAuthorization.can).not.toHaveBeenCalled();
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });

  it("rejects client payload fields that attempt to provide authorization state", async () => {
    const tx = createTx();
    const authorizationSnapshot = trustedSnapshot(["sales.price.override"]);
    const clientControlledPayload = {
      ...payload(27, 31.05),
      authorizationSnapshot: { userId, tenantId, branchId, permissions: ["sales.price.override"] },
      effectivePermissions: ["sales.price.override"],
    };
    await expect(AtomicPostSaleService.executePostSaleCommand({
      payload: clientControlledPayload, tenantId, userId, branchId, authorizationSnapshot,
      ipAddress: "127.0.0.1", tx,
    })).rejects.toThrow("Unrecognized keys");
    expect(mockAuthorization.hasTrustedSnapshotPermission).not.toHaveBeenCalled();
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });
});
