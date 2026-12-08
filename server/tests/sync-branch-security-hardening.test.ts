import { describe, it, expect, vi, beforeEach } from "vitest";
import { SyncProcessorService } from "../modules/sync/sync-processor.service.js";
import { prisma } from "../database/prisma.js";
import { SyncConflictService } from "../modules/sync/sync-conflict.service.js";
import { SyncIdempotencyService } from "../modules/sync/sync-idempotency.service.js";

vi.mock("../database/prisma.js", () => ({
  prisma: {
    branch: {
      findFirst: vi.fn(),
    },
    branchUser: {
      findFirst: vi.fn(),
      count: vi.fn(),
    },
    userRole: {
      findFirst: vi.fn(),
      count: vi.fn(),
    },
    deviceRegistration: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    syncAudit: {
      create: vi.fn(),
    },
    product: {
      findFirst: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    $transaction: vi.fn((cb) => cb(prisma)),
  },
}));

vi.mock("../modules/sync/device.service.js", () => ({
  DeviceService: {
    verifyDevice: vi.fn(async () => ({ allowed: true })),
    touchDevice: vi.fn(),
  },
}));

vi.mock("../modules/sync/sync-audit.service.js", () => ({
  SyncAuditService: {
    logEvent: vi.fn(async () => {}),
  },
}));

vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: {
    getUserEffectivePermissions: vi.fn(async () => new Set(["sales.invoice.create", "inventory.product.create", "inventory.product.update"])),
  },
}));

vi.mock("../modules/sync/sync-conflict.service.js", () => ({
  SyncConflictService: {
    evaluateConflict: vi.fn(() => ({ hasConflict: false })),
  },
}));

vi.mock("../modules/sync/sync-idempotency.service.js", () => ({
  SyncIdempotencyService: {
    check: vi.fn(async () => ({ isDuplicate: false })),
    record: vi.fn(async () => {}),
  },
}));

describe("Sync Branch Security Hardening Regression Tests", () => {
  const tenantId = "TENANT-001";
  const userId = "USER-001";
  const branchId = "BRANCH-001";
  const deviceId = "DEVICE-001";

  const defaultEnvelope: any = {
    tenantId,
    branchId,
    userId,
    deviceId,
    idempotencyKey: "idem-123",
    timestamp: Date.now(),
    schemaVersion: 1,
    clientVersion: "8.3.0",
    mutations: [],
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
    const { PermissionService } = await import("../services/rbac/permission.service.js");
    PermissionService.clearAllCache();
    (AuthorizationService.getUserEffectivePermissions as any).mockResolvedValue(
      new Set(["sales.invoice.create", "inventory.product.create", "inventory.product.update"])
    );
    (SyncConflictService.evaluateConflict as any).mockReturnValue({ hasConflict: false });
    (SyncIdempotencyService.check as any).mockResolvedValue({ isDuplicate: false });
  });

  it("Scenario 1: Authorized User (Member of Branch) -> PASS", async () => {
    // Branch exists in tenant
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
    // User is member of branch
    (prisma.branchUser.findFirst as any).mockResolvedValue({ id: "membership-1" });
    (prisma.userRole.findFirst as any).mockResolvedValue(null);

    const response = await SyncProcessorService.processBatch({
      envelope: defaultEnvelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "CASHIER",
    });

    expect(response.success).toBe(true);
    expect(prisma.branch.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: branchId, tenantId }
    }));
    const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
    expect(AuthorizationService.getUserEffectivePermissions).toHaveBeenCalledWith(
      tenantId, userId, "CASHIER", branchId
    );
  });

  it("rejects sync to an inactive branch even when BranchUser membership still exists", async () => {
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: false });
    (prisma.branchUser.findFirst as any).mockResolvedValue({ id: "membership-still-present" });

    const response = await SyncProcessorService.processBatch({
      envelope: defaultEnvelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "CASHIER",
    });

    expect(response.success).toBe(false);
    expect(response.errorCode).toBe("BRANCH_INACTIVE");
    expect(prisma.branch.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: branchId, tenantId },
      select: { id: true, isActive: true }
    }));
    expect(prisma.branchUser.findFirst).not.toHaveBeenCalled();
  });

  it("Scenario 2: Unauthorized User (Member of tenant but not that branch) -> FAIL (403)", async () => {
    // Branch exists in tenant
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
    // User is NOT member of branch
    (prisma.branchUser.findFirst as any).mockResolvedValue(null);
    (prisma.userRole.findFirst as any).mockResolvedValue(null);

    const response = await SyncProcessorService.processBatch({
      envelope: defaultEnvelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "CASHIER",
    });

    expect(response.success).toBe(false);
    expect(response.errorCode).toBe("BRANCH_MEMBERSHIP_REQUIRED");
    expect(response.error).toContain("دون عضوية فرعية صريحة");
  });

  it("Scenario 3: Cross-tenant branch (Branch exists but in another tenant) -> FAIL (BRANCH_NOT_IN_TENANT)", async () => {
    // Branch DOES NOT exist in this tenant
    (prisma.branch.findFirst as any).mockResolvedValue(null);

    const response = await SyncProcessorService.processBatch({
      envelope: defaultEnvelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "CASHIER",
    });

    expect(response.success).toBe(false);
    expect(response.errorCode).toBe("BRANCH_NOT_IN_TENANT");
  });

  it("Scenario 4: TENANT_ADMIN without branchUser membership is rejected", async () => {
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
    (prisma.branchUser.findFirst as any).mockResolvedValue(null);

    const response = await SyncProcessorService.processBatch({
      envelope: defaultEnvelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "TENANT_ADMIN",
    });

    expect(response.success).toBe(false);
    expect(response.errorCode).toBe("BRANCH_MEMBERSHIP_REQUIRED");
    expect(prisma.branchUser.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId, branchId, tenantId }
    }));
  });

  it.each(["ADMIN", "PLATFORM_OWNER", "TENANT_ADMIN", "SUPER_ADMIN"])(
    "Scenario 4B: %s cannot bypass a missing per-operation permission",
    async (role) => {
      const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
      (AuthorizationService.getUserEffectivePermissions as any).mockResolvedValue(new Set());
      (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
      (prisma.branchUser.findFirst as any).mockResolvedValue({ id: "membership-1" });

      const response = await SyncProcessorService.processBatch({
        envelope: {
          ...defaultEnvelope,
          mutations: [{
            id: "mutation-no-permission",
            entity: "INVOICE",
            entityId: "invoice-no-permission",
            operation: "CREATE",
            payload: {},
            idempotencyKey: "idem-no-permission",
            version: 1
          }]
        },
        authenticatedTenantId: tenantId,
        authenticatedUserId: userId,
        authenticatedUserRole: role
      });

      expect(response.results[0]?.status).toBe("UNAUTHORIZED");
      expect(response.results[0]?.errorCode).toBe("PERMISSION_DENIED");
    }
  );

  it("rejects a mutation when the effective permission set contains only a wildcard", async () => {
    const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
    (AuthorizationService.getUserEffectivePermissions as any).mockResolvedValue(new Set(["*"]));
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
    (prisma.branchUser.findFirst as any).mockResolvedValue({ id: "membership-1" });

    const response = await SyncProcessorService.processBatch({
      envelope: {
        ...defaultEnvelope,
        mutations: [{
          id: "mutation-wildcard-only",
          entity: "INVOICE",
          entityId: "invoice-wildcard-only",
          operation: "CREATE",
          payload: {},
          idempotencyKey: "idem-wildcard-only",
          version: 1
        }]
      },
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "PLATFORM_OWNER"
    });

    expect(response.results[0]?.status).toBe("UNAUTHORIZED");
    expect(response.results[0]?.errorCode).toBe("PERMISSION_DENIED");
    expect(SyncIdempotencyService.check).not.toHaveBeenCalled();
  });

  it("Scenario 5: Tenant-wide sync requires explicit sync.all_branches permission", async () => {
    const envelope = { ...defaultEnvelope, branchId: null };
    const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
    (AuthorizationService.getUserEffectivePermissions as any).mockResolvedValue(new Set(["sync.all_branches"]));

    const response = await SyncProcessorService.processBatch({
      envelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "TENANT_ADMIN",
    });

    expect(response.success).toBe(true);
  });

  it("Scenario 6: Non-privileged user syncs at tenant level without sync.all_branches -> FAIL", async () => {
    const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
    (AuthorizationService.getUserEffectivePermissions as any).mockResolvedValue(new Set());
    const envelope = { ...defaultEnvelope, branchId: null };
    
    // Simulate user has branch assignments
    (prisma.branchUser.count as any).mockResolvedValue(1);
    (prisma.userRole.count as any).mockResolvedValue(0);

    const response = await SyncProcessorService.processBatch({
      envelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "CASHIER",
    });

    expect(response.success).toBe(false);
    expect(response.errorCode).toBe("BRANCH_MEMBERSHIP_REQUIRED");
  });

  it("Scenario 7: DB Failure during branch verification -> FAIL (Fail-Closed)", async () => {
    (prisma.branch.findFirst as any).mockRejectedValue(new Error("DB_DOWN"));

    const response = await SyncProcessorService.processBatch({
      envelope: defaultEnvelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "CASHIER",
    });

    expect(response.success).toBe(false);
    // processBatch catches errors and returns 500 equivalent structure usually, 
    // but in processBatch it might be a direct throw or caught mutation.
    // Looking at sync-processor.service.ts, the whole block is not in a try-catch for branch check, 
    // it's caught in the router or by the caller.
    // Wait, let's re-examine processBatch error handling.
  });


  it("Scenario 9: A per-mutation CONFLICT makes the aggregate batch unsuccessful", async () => {
    const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
    (AuthorizationService.getUserEffectivePermissions as any).mockResolvedValue(new Set(["inventory.product.update"]));
    const envelope = {
      ...defaultEnvelope,
      branchId,
      mutations: [{
        id: "mutation-conflict-1",
        entity: "PRODUCT",
        entityId: "product-1",
        operation: "UPDATE",
        payload: { id: "product-1", name: "Local product" },
        idempotencyKey: "idem-conflict-1",
        version: 1,
      }],
    };
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
    (prisma.branchUser.findFirst as any).mockResolvedValue({ id: "membership-1" });
    (prisma.product.findFirst as any).mockResolvedValue({
      id: "product-1",
      tenantId,
      updatedAt: new Date("2026-11-01T00:00:00.000Z"),
    });
    (SyncConflictService.evaluateConflict as any).mockReturnValue({
      hasConflict: true,
      category: "SAME_RECORD_CONFLICT",
      message: "Server record is newer",
      resolutionStrategy: "SERVER_WINS",
    });

    const response = await SyncProcessorService.processBatch({
      envelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "TENANT_ADMIN",
    });

    expect(response.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ mutationId: "mutation-conflict-1", status: "CONFLICT", success: false }),
    ]));
    expect(response.summary.conflicts).toContain("mutation-conflict-1");
    expect(response.success).toBe(false);
    expect(prisma.product.update).not.toHaveBeenCalled();
  });

  it("Scenario 10: An idempotent DUPLICATE remains a successful batch result", async () => {
    const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
    (AuthorizationService.getUserEffectivePermissions as any).mockResolvedValue(new Set(["inventory.product.create"]));
    const envelope = {
      ...defaultEnvelope,
      branchId,
      mutations: [{
        id: "mutation-duplicate-1",
        entity: "PRODUCT",
        entityId: "product-1",
        operation: "CREATE",
        payload: { id: "product-1", name: "Already applied" },
        idempotencyKey: "idem-duplicate-1",
        version: 1,
      }],
    };
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
    (prisma.branchUser.findFirst as any).mockResolvedValue({ id: "membership-1" });
    (SyncIdempotencyService.check as any).mockResolvedValue({
      isDuplicate: true,
      previousResult: { status: "SUCCESS", success: true },
    });

    const response = await SyncProcessorService.processBatch({
      envelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "TENANT_ADMIN",
    });

    expect(response.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ mutationId: "mutation-duplicate-1", status: "DUPLICATE", success: true }),
    ]));
    expect(response.summary.duplicates).toContain("mutation-duplicate-1");
    expect(response.success).toBe(true);
    expect(prisma.product.create).not.toHaveBeenCalled();
  });

  it("Scenario 8: UserRole assignment alone does not replace branchUser membership", async () => {
     // Branch exists in tenant
    (prisma.branch.findFirst as any).mockResolvedValue({ id: branchId, isActive: true });
    // User is NOT in branchUser
    (prisma.branchUser.findFirst as any).mockResolvedValue(null);
    // User IS in userRole for this branch
    (prisma.userRole.findFirst as any).mockResolvedValue({ id: "role-assignment-1" });

    const response = await SyncProcessorService.processBatch({
      envelope: defaultEnvelope,
      authenticatedTenantId: tenantId,
      authenticatedUserId: userId,
      authenticatedUserRole: "CASHIER",
    });

    expect(response.success).toBe(false);
    expect(response.errorCode).toBe("BRANCH_MEMBERSHIP_REQUIRED");
  });
});
