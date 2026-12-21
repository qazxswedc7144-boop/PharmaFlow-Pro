import { expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { InvoiceCancellationService } from "../modules/accounting/services/invoiceCancellation.service.js";
import { randomUUID } from "node:crypto";
import { definePostgresHttpSuite, request } from "./helpers/postgres-http.integration.helpers.js";

definePostgresHttpSuite("Real PostgreSQL HTTP — Sync", (getContext) => {
  it("rejects replication replay for a branch owned by another tenant", async () => {
    const ctx = getContext();
    const replay = await request(ctx, `/api/replication/replay?originBranchId=${encodeURIComponent(ctx.branchBId)}`, {
      token: ctx.tokenA,
    });
    expect(replay.status, `Unexpected Replication replay response: ${JSON.stringify(replay.body)}`).toBe(403);
    expect(replay.body.error).toBe("BRANCH_SCOPE_FORBIDDEN");
  });

  it("rejects replication recovery for a branch owned by another tenant", async () => {
    const ctx = getContext();
    const recovery = await request(ctx, "/api/replication/recover", {
      method: "POST",
      token: ctx.tokenA,
      body: { branchId: ctx.branchBId, lastKnownSequence: 0 },
    });
    expect(recovery.status).toBe(403);
  });

  it("isolates deviceId by tenant and branch while preserving access to the user's own device", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const foreignDeviceId = `ci-foreign-device-${ctx.suffix}`;
    const ownDeviceId = `ci-own-device-${ctx.suffix}`;

    await DeviceService.registerDevice({
      deviceId: foreignDeviceId, deviceName: "Tenant B private terminal",
      tenantId: ctx.tenantBId, branchId: ctx.branchBId, userId: ctx.userBId, appVersion: "ci"
    });

    const foreignStatus = await request(ctx, `/api/v1/sync/device/${encodeURIComponent(foreignDeviceId)}/status`, { token: ctx.tokenA });
    expect(foreignStatus.status).toBe(404);
    expect(foreignStatus.body?.data).toBeUndefined();

    const foreignRevoke = await request(ctx, "/api/v1/sync/device/revoke", {
      method: "POST", token: ctx.tokenA, body: { deviceId: foreignDeviceId }
    });
    expect(foreignRevoke.status).toBe(404);
    expect(foreignRevoke.body?.data).toBeUndefined();

    const foreignSequence = await request(ctx, `/api/v1/sync/device/${encodeURIComponent(foreignDeviceId)}/sequence`, {
      method: "POST", token: ctx.tokenA, body: { syncedSequence: 99, versionVector: { attacker: 99 } }
    });
    expect(foreignSequence.status).toBe(404);

    const foreignAck = await request(ctx, "/api/v1/sync/ack", {
      method: "POST", token: ctx.tokenA, body: { ackId: "ci-cross-tenant-ack", deviceId: foreignDeviceId, sequence: 99 }
    });
    expect(foreignAck.status).toBe(404);

    const takeover = await request(ctx, "/api/v1/sync/device/register", {
      method: "POST", token: ctx.tokenA,
      body: { deviceId: foreignDeviceId, deviceName: "Attempted Tenant A takeover", branchId: ctx.branchAId, appVersion: "ci" }
    });
    expect(takeover.status).toBe(409);

    const persistedForeign = await prisma.deviceRegistration.findUnique({ where: { deviceId: foreignDeviceId } });
    expect(persistedForeign?.tenantId).toBe(ctx.tenantBId);
    expect(persistedForeign?.branchId).toBe(ctx.branchBId);

    const ownRegistration = await request(ctx, "/api/v1/sync/device/register", {
      method: "POST", token: ctx.tokenA,
      body: { deviceId: ownDeviceId, deviceName: "Tenant A terminal", branchId: ctx.branchAId, appVersion: "ci" }
    });
    expect(ownRegistration.status).toBe(200);
    const ownStatus = await request(ctx, `/api/v1/sync/device/${encodeURIComponent(ownDeviceId)}/status`, { token: ctx.tokenA });
    expect(ownStatus.status).toBe(200);
    expect(ownStatus.body?.data?.device?.tenantId).toBe(ctx.tenantAId);

    await prisma.deviceRegistration.deleteMany({ where: { deviceId: { in: [foreignDeviceId, ownDeviceId] } } });
  });

  it("isolates conflictId resolution by tenant and exact branch while allowing the owner to resolve", async () => {
    const ctx = getContext();
    const { SyncConflictService } = await import("../modules/sync/sync-conflict.service.js");
    const foreignConflict = SyncConflictService.recordConflict({
      tenantId: ctx.tenantBId, branchId: ctx.branchBId,
      entityType: "SALE", entityId: `ci-foreign-conflict-${ctx.suffix}`,
      mutationId: `ci-foreign-mutation-${ctx.suffix}`, category: "VERSION_CONFLICT"
    });
    const ownConflict = SyncConflictService.recordConflict({
      tenantId: ctx.tenantAId, branchId: ctx.branchAId,
      entityType: "SALE", entityId: `ci-own-conflict-${ctx.suffix}`,
      mutationId: `ci-own-mutation-${ctx.suffix}`, category: "VERSION_CONFLICT"
    });

    const denied = await request(ctx, `/api/v1/sync/conflicts/${encodeURIComponent(foreignConflict.id)}/resolve`, {
      method: "POST", token: ctx.tokenA, body: { strategy: "SERVER_WINS" }
    });
    expect(denied.status).toBe(404);
    expect(denied.body?.data).toBeUndefined();
    expect(SyncConflictService.getConflict(ctx.tenantBId, foreignConflict.id, ctx.branchBId)?.status).toBe("OPEN");

    const allowed = await request(ctx, `/api/v1/sync/conflicts/${encodeURIComponent(ownConflict.id)}/resolve`, {
      method: "POST", token: ctx.tokenA, body: { strategy: "SERVER_WINS" }
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body?.data?.status).toBe("RESOLVED");
    expect(SyncConflictService.getConflict(ctx.tenantAId, ownConflict.id, ctx.branchAId)?.status).toBe("RESOLVED");
  });

  it("denies sensitive Sync administration to a CASHIER without sync permissions", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const username = `ci_cashier_${ctx.suffix}`;
    const password = "Ci-Only-Password-2026!";
    const passwordHash = await bcrypt.hash(password, 4);
    const cashier = await prisma.user.create({ data: { username, passwordHash, role: "CASHIER", isActive: true } });

    try {
      await prisma.tenantUser.create({ data: { tenantId: ctx.tenantAId, userId: cashier.id, role: "CASHIER" } });
      await prisma.branchUser.create({ data: { tenantId: ctx.tenantAId, branchId: ctx.branchAId, userId: cashier.id, isDefault: true } });

      const login = await request(ctx, "/api/v1/auth/login", { method: "POST", body: { username, password } });
      expect(login.status).toBe(200);
      expect(login.body?.accessToken).toBeTruthy();
      const cashierToken = login.body.accessToken as string;

      const deviceId = `ci-admin-only-device-${ctx.suffix}`;
      const { DeviceService } = await import("../modules/sync/device.service.js");
      await DeviceService.registerDevice({
        deviceId, deviceName: "Admin-only terminal",
        tenantId: ctx.tenantAId, branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci"
      });
      const { SyncConflictService } = await import("../modules/sync/sync-conflict.service.js");
      const conflict = SyncConflictService.recordConflict({
        tenantId: ctx.tenantAId, branchId: ctx.branchAId,
        entityType: "SALE", entityId: `ci-admin-only-conflict-${ctx.suffix}`,
        mutationId: `ci-admin-only-mutation-${ctx.suffix}`, category: "VERSION_CONFLICT"
      });

      const responses = [
        await request(ctx, "/api/v1/sync/device/revoke", {
          method: "POST", token: cashierToken, body: { deviceId, reason: "permission denial test" }
        }),
        await request(ctx, `/api/v1/sync/conflicts/${encodeURIComponent(conflict.id)}/resolve`, {
          method: "POST", token: cashierToken, body: { strategy: "SERVER_WINS" }
        }),
        await request(ctx, "/api/v1/sync/audit-logs", { token: cashierToken }),
        await request(ctx, "/api/v1/sync/integrity-check", {
          method: "POST", token: cashierToken, body: { branchId: ctx.branchAId }
        }),
        await request(ctx, "/api/v1/sync/compensating-transaction", {
          method: "POST", token: cashierToken, body: { type: "REVERSING_JOURNAL_ENTRY", payload: { branchId: ctx.branchAId } }
        })
      ];
      expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403, 403]);
      expect(SyncConflictService.getConflict(ctx.tenantAId, conflict.id, ctx.branchAId)?.status).toBe("OPEN");
    } finally {
      await prisma.branchUser.deleteMany({ where: { userId: cashier.id, tenantId: ctx.tenantAId } });
      await prisma.tenantUser.deleteMany({ where: { userId: cashier.id, tenantId: ctx.tenantAId } });
      await prisma.user.deleteMany({ where: { id: cashier.id } });
    }
  });

  it("registers a device and executes Sync Push/Pull over real HTTP with PostgreSQL persistence", async () => {
    const ctx = getContext();
    const logMemory = (stage: string) => {
      const memory = process.memoryUsage();
      console.info(`[PostgreSQL HTTP] Sync test ${stage} (MB):`, {
        rss: Math.round(memory.rss / 1024 / 1024),
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024),
      });
    };
    logMemory("started");
    const { prisma } = await import("../database/prisma.js");
    const deviceId = `ci-device-${ctx.suffix}`;
    logMemory("before device registration");
    const registration = await request(ctx, "/api/v1/sync/device/register", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        deviceId,
        deviceName: "CI Integration Device",
        branchId: ctx.branchAId,
        appVersion: "ci",
        schemaVersion: 1,
      },
    });

    expect(registration.status, JSON.stringify(registration.body)).toBe(200);
    expect(registration.body.success).toBe(true);
    logMemory("after device registration");

    const persistedDevice = await prisma.deviceRegistration.findUnique({ where: { deviceId } });
    expect(persistedDevice?.tenantId).toBe(ctx.tenantAId);
    expect(persistedDevice?.branchId).toBe(ctx.branchAId);

    const customerId = randomUUID();
    const mutationId = randomUUID();
    const mutationKey = randomUUID();
    logMemory("before push request");
    const push = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        deviceId,
        branchId: ctx.branchAId,
        schemaVersion: 1,
        mutations: [{
          id: mutationId,
          entity: "CUSTOMER",
          entityId: customerId,
          operation: "CREATE",
          payload: { name: "CI Sync Customer", phone: "0000000000", balance: 0 },
          idempotencyKey: mutationKey,
          timestamp: Date.now(),
          version: 1,
        }],
      },
    });

    expect(push.status, JSON.stringify(push.body)).toBe(200);
    expect(push.body.results?.[0]?.status).toBe("SUCCESS");
    logMemory("after push request");

    const persistedCustomer = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(persistedCustomer?.tenantId).toBe(ctx.tenantAId);
    expect(persistedCustomer?.name).toBe("CI Sync Customer");

    const persistedIdempotency = await prisma.idempotencyKey.findFirst({
      where: { tenantId: ctx.tenantAId, key: `${ctx.tenantAId}:${deviceId}:${mutationKey}` },
    });
    expect(persistedIdempotency).toBeTruthy();

    const persistedChange = await prisma.syncEvent.findFirst({
      where: {
        tenantId: ctx.tenantAId,
        deviceId,
        entityType: "CUSTOMER",
        entityId: customerId,
        eventType: "CREATE",
      },
    });
    expect(persistedChange?.userId).toBe(ctx.userAId);

    logMemory("before pull request");
    const pull = await request(ctx, "/api/v1/sync/pull", {
      method: "POST",
      token: ctx.tokenA,
      body: { cursor: 0, batchSize: 100 },
    });
    expect(pull.status, JSON.stringify(pull.body)).toBe(200);
    expect(pull.body.success).toBe(true);
    logMemory("after pull request");
    expect(pull.body.tenantId).toBe(ctx.tenantAId);
    expect(pull.body.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ entity: "CUSTOMER", entityId: customerId })])
    );
  });

  it("creates a POSTED PURCHASE and its inventory graph through SyncProcessorService, then deduplicates an exact replay", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const { SyncProcessorService } = await import("../modules/sync/sync-processor.service.js");

    const deviceId = `ci-purchase-device-${ctx.suffix}`;
    await DeviceService.registerDevice({
      deviceId,
      deviceName: "CI Purchase Sync Device",
      tenantId: ctx.tenantAId,
      branchId: ctx.branchAId,
      userId: ctx.userAId,
      appVersion: "ci",
      schemaVersion: 1
    });

    const supplier = await prisma.supplier.create({
      data: { tenantId: ctx.tenantAId, name: `CI Purchase Supplier ${ctx.suffix}` }
    });
    const invoiceId = randomUUID();
    const partialInvoiceId = randomUUID();
    const partialMutationId = randomUUID();
    const partialIdempotencyKey = randomUUID();
    const transferInvoiceId = randomUUID();
    const transferMutationId = randomUUID();
    const transferIdempotencyKey = randomUUID();
    const mutationId = randomUUID();
    const idempotencyKey = randomUUID();
    const batchNumber = `PURCHASE-BATCH-${ctx.suffix}`;
    const expiryDate = new Date(Date.now() + 180 * 86400000).toISOString();
    const quantity = 3;
    const unitPrice = 5;
    const unitCost = 3;

    const envelope = {
      tenantId: ctx.tenantAId,
      branchId: ctx.branchAId,
      userId: ctx.userAId,
      deviceId,
      timestamp: Date.now(),
      schemaVersion: 1,
      clientVersion: "8.3.0",
      mutations: [{
        id: mutationId,
        entity: "PURCHASE",
        entityId: invoiceId,
        operation: "CREATE" as const,
        payload: {
          id: invoiceId,
          refId: invoiceId,
          tenantId: ctx.tenantAId,
          branchId: ctx.branchAId,
          purchase: {
            id: invoiceId,
            invoiceNumber: `PUR-${ctx.suffix}`,
            date: new Date().toISOString(),
            type: "PURCHASE",
            status: "CONFIRMED",
            documentStatus: "POSTED",
            partnerId: supplier.id,
            partnerType: "SUPPLIER",
            paymentStatus: "UNPAID",
            subtotal: quantity * unitPrice,
            totalAmount: quantity * unitPrice,
            isReturn: false,
            tenantId: ctx.tenantAId,
            branchId: ctx.branchAId,
            items: [{
              productId: ctx.productAId,
              quantity,
              qty: quantity,
              unitPrice,
              unitCost,
              total: quantity * unitPrice,
              batchNumber,
              expiryDate
            }]
          }
        },
        idempotencyKey,
        timestamp: Date.now(),
        version: 1
      }, {
        id: partialMutationId,
        entity: "PURCHASE",
        entityId: partialInvoiceId,
        operation: "CREATE" as const,
        payload: {
          id: partialInvoiceId,
          tenantId: ctx.tenantAId,
          branchId: ctx.branchAId,
          purchase: {
            id: partialInvoiceId,
            invoiceNumber: `PUR-PARTIAL-NO-METHOD-${ctx.suffix}`,
            date: new Date().toISOString(),
            type: "PURCHASE",
            status: "CONFIRMED",
            documentStatus: "POSTED",
            partnerId: supplier.id,
            partnerType: "SUPPLIER",
            paymentStatus: "PARTIALLY_PAID",
            paidAmount: 2,
            subtotal: 5,
            totalAmount: 5,
            isReturn: false,
            tenantId: ctx.tenantAId,
            branchId: ctx.branchAId,
            items: [{
              productId: ctx.productAId,
              quantity: 1,
              qty: 1,
              unitPrice: 5,
              unitCost: 3,
              total: 5,
              batchNumber: `PURCHASE-PARTIAL-${ctx.suffix}`,
              expiryDate
            }]
          }
        },
        idempotencyKey: partialIdempotencyKey,
        timestamp: Date.now(),
        version: 1
      }, {
        id: transferMutationId, entity: "PURCHASE", entityId: transferInvoiceId,
        operation: "CREATE" as const,
        payload: {
          id: transferInvoiceId, tenantId: ctx.tenantAId, branchId: ctx.branchAId,
          purchase: {
            id: transferInvoiceId, invoiceNumber: `PUR-PARTIAL-TRANSFER-${ctx.suffix}`,
            date: new Date().toISOString(), type: "PURCHASE", status: "CONFIRMED",
            documentStatus: "POSTED", partnerId: supplier.id, partnerType: "SUPPLIER",
            paymentStatus: "PARTIALLY_PAID", paidAmount: 900, paymentMethod: "TRANSFER",
            subtotal: 2400, totalAmount: 2400, isReturn: false,
            tenantId: ctx.tenantAId, branchId: ctx.branchAId,
            items: [{
              productId: ctx.productAId, quantity: 1, qty: 1, unitPrice: 2400,
              unitCost: 3, total: 2400,
              batchNumber: `PURCHASE-PARTIAL-TRANSFER-${ctx.suffix}`, expiryDate
            }]
          }
        },
        idempotencyKey: transferIdempotencyKey, timestamp: Date.now(), version: 1
      }]
    };

    const supplierBalanceBefore = Number((await prisma.supplier.findUnique({ where: { id: supplier.id } }))?.balance ?? 0);
    const beforeProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
    const beforeBranchInventory = await prisma.branchInventory.findUnique({
      where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } }
    });
    const beforeStock = beforeProduct?.stockQuantity ?? 0;
    const beforeBranchStock = beforeBranchInventory?.stockQuantity ?? 0;

    const first = await SyncProcessorService.processBatch({
      envelope,
      authenticatedTenantId: ctx.tenantAId,
      authenticatedUserId: ctx.userAId,
      authenticatedUserRole: "ADMIN"
    });

    expect(first.results[0]?.status, JSON.stringify(first.results[0])).toBe("SUCCESS");
    expect(first.results[1]?.status, JSON.stringify(first.results[1])).toBe("REJECTED");
    expect(first.results[1]?.errorCode).toBe("PURCHASE_PAYMENT_METHOD_REQUIRED");
    expect(first.results[2]?.status, JSON.stringify(first.results[2])).toBe("SUCCESS");
    const supplierBalanceAfter = Number((await prisma.supplier.findUnique({ where: { id: supplier.id } }))?.balance ?? 0);
    expect(supplierBalanceAfter - supplierBalanceBefore).toBe(1515);
    expect(supplierBalanceAfter).toBeGreaterThanOrEqual(0);
    expect(await prisma.invoice.count({
      where: { tenantId: ctx.tenantAId, invoiceNumber: `PUR-PARTIAL-NO-METHOD-${ctx.suffix}` }
    })).toBe(0);

    const persistedInvoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    expect(persistedInvoice?.type).toBe("PURCHASE");
    expect(persistedInvoice?.documentStatus).toBe("POSTED");
    expect(persistedInvoice?.status).toBe("CONFIRMED");
    expect(persistedInvoice?.tenantId).toBe(ctx.tenantAId);
    expect(persistedInvoice?.branchId).toBe(ctx.branchAId);

    const persistedItems = await prisma.invoiceItem.findMany({ where: { invoiceId, tenantId: ctx.tenantAId } });
    expect(persistedItems).toHaveLength(1);
    expect(persistedItems[0].productId).toBe(ctx.productAId);
    expect(persistedItems[0].qty).toBe(quantity);
    expect(Number(persistedItems[0].cost)).toBe(unitCost);

    const movements = await prisma.inventoryMovement.findMany({
      where: { tenantId: ctx.tenantAId, referenceId: invoiceId }
    });
    expect(movements).toHaveLength(1);
    expect(movements[0].qty).toBe(quantity);
    expect(movements[0].branchId).toBe(ctx.branchAId);

    const batches = await prisma.inventoryBatch.findMany({
      where: { tenantId: ctx.tenantAId, productId: ctx.productAId, batchNumber }
    });
    expect(batches).toHaveLength(1);
    expect(batches[0].stockQuantity).toBe(quantity);
    expect(Number(batches[0].cost)).toBe(unitCost);

    const journal = await prisma.journalEntry.findFirst({
      where: { tenantId: ctx.tenantAId, sourceId: invoiceId },
      include: { lines: true }
    });
    expect(journal).toBeTruthy();
    expect(Number(journal?.debitTotal)).toBe(Number(journal?.creditTotal));

    const afterProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
    expect(afterProduct?.stockQuantity).toBe(beforeStock + quantity + 1);
    const afterBranchInventory = await prisma.branchInventory.findUnique({
      where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } }
    });
    expect(afterBranchInventory?.stockQuantity).toBe(beforeBranchStock + quantity + 1);

    const replay = await SyncProcessorService.processBatch({
      envelope,
      authenticatedTenantId: ctx.tenantAId,
      authenticatedUserId: ctx.userAId,
      authenticatedUserRole: "ADMIN"
    });
    expect(replay.results[0]?.status).toBe("DUPLICATE");

    expect(await prisma.invoice.count({ where: { id: invoiceId, tenantId: ctx.tenantAId } })).toBe(1);
    expect(await prisma.invoiceItem.count({ where: { invoiceId, tenantId: ctx.tenantAId } })).toBe(1);
    expect(await prisma.inventoryMovement.count({ where: { tenantId: ctx.tenantAId, referenceId: invoiceId } })).toBe(1);
    expect(await prisma.inventoryBatch.count({ where: { tenantId: ctx.tenantAId, productId: ctx.productAId, batchNumber } })).toBe(1);
    expect(await prisma.journalEntry.count({ where: { tenantId: ctx.tenantAId, sourceId: invoiceId } })).toBe(1);
    const replayProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
    expect(replayProduct?.stockQuantity).toBe(beforeStock + quantity + 1);
  });


  it("rejects TENANT_ADMIN sync to a branch without branchUser membership", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const deviceId = `ci-v30s-membership-${ctx.suffix}`;
    const unassignedBranch = await prisma.branch.create({
      data: { tenantId: ctx.tenantAId, code: `V30S-${ctx.suffix}`, name: "V30S Unassigned Branch", isActive: true }
    });
    await DeviceService.registerDevice({
      deviceId, deviceName: "V30S Membership Test", tenantId: ctx.tenantAId,
      branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci", schemaVersion: 1
    });
    const jwt = (await import("jsonwebtoken")).default;
    const { getJwtSecret } = await import("../security/jwtSecrets.js");
    const tenantAdminToken = jwt.sign({
      userId: ctx.userAId,
      username: ctx.usernameA,
      role: "TENANT_ADMIN",
      tenantId: ctx.tenantAId,
      branchId: ctx.branchAId,
      jti: randomUUID()
    }, getJwtSecret(), { algorithm: "HS256", expiresIn: "4h" });

    const tokenPayload = jwt.decode(tenantAdminToken) as import("jsonwebtoken").JwtPayload;
    await prisma.session.create({
      data: {
        userId: ctx.userAId,
        token: tenantAdminToken,
        expiresAt: new Date(tokenPayload.exp! * 1000)
      }
    });

    try {
      const response = await request(ctx, "/api/v1/sync/push", {
        method: "POST",
        token: tenantAdminToken,
        body: {
          deviceId,
          branchId: unassignedBranch.id,
          schemaVersion: 1,
          mutations: []
        }
      });
      expect(response.status).toBe(403);
      expect(response.body.errorCode).toBe("BRANCH_MEMBERSHIP_REQUIRED");
    } finally {
      await prisma.session.deleteMany({ where: { token: tenantAdminToken } });
    }
  });

  it("rejects an unknown DEVICE operation with UNKNOWN_SYNC_OPERATION", async () => {
    const ctx = getContext();
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const deviceId = `ci-v30s-operation-${ctx.suffix}`;
    await DeviceService.registerDevice({
      deviceId, deviceName: "V30S Operation Test", tenantId: ctx.tenantAId,
      branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci", schemaVersion: 1
    });
    const response = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        deviceId,
        branchId: ctx.branchAId,
        schemaVersion: 1,
        mutations: [{
          id: randomUUID(), entity: "DEVICE", entityId: randomUUID(), operation: "NUKE",
          payload: {}, idempotencyKey: randomUUID(), version: 1
        }]
      }
    });
    expect(response.status).toBe(400);
    expect(response.body.results[0]?.status).toBe("REJECTED");
    expect(response.body.results[0]?.errorCode).toBe("UNKNOWN_SYNC_OPERATION");
  });

  it("rejects known but unsupported entity operations with HTTP 400", async () => {
    const ctx = getContext();
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const deviceId = `ci-v30s-unsupported-ops-${ctx.suffix}`;
    await DeviceService.registerDevice({
      deviceId, deviceName: "V30S Unsupported Operations Test", tenantId: ctx.tenantAId,
      branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci", schemaVersion: 1
    });

    const unsupportedOperations = [
      ["INVOICE", "ADJUST"],
      ["PURCHASE", "POST"],
      ["JOURNAL_ENTRY", "POST"],
      ["VOUCHER", "POST"],
      ["BRANCH_TRANSFER", "POST"],
      ["STOCK_ADJUSTMENT", "POST"]
    ] as const;

    const response = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        deviceId,
        branchId: ctx.branchAId,
        schemaVersion: 1,
        mutations: unsupportedOperations.map(([entity, operation]) => ({
          id: randomUUID(),
          entity,
          entityId: randomUUID(),
          operation,
          payload: {},
          idempotencyKey: randomUUID(),
          version: 1
        }))
      }
    });

    expect(response.status).toBe(400);
    expect(response.body.results).toHaveLength(unsupportedOperations.length);
    for (const result of response.body.results) {
      expect(result.status).toBe("REJECTED");
      expect(result.errorCode).toBe("UNKNOWN_SYNC_OPERATION");
    }
  });

  it("rejects DELETE of a POSTED invoice through sync", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const deviceId = `ci-v30s-delete-posted-${ctx.suffix}`;
    const invoiceId = randomUUID();
    await prisma.invoice.create({
      data: {
        id: invoiceId, tenantId: ctx.tenantAId, branchId: ctx.branchAId,
        invoiceNumber: `V30S-POSTED-${ctx.suffix}`, type: "SALE",
        status: "CONFIRMED", documentStatus: "POSTED", totalAmount: 100
      }
    });
    await DeviceService.registerDevice({
      deviceId, deviceName: "V30S Posted Delete Test", tenantId: ctx.tenantAId,
      branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci", schemaVersion: 1
    });
    const response = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        deviceId,
        branchId: ctx.branchAId,
        schemaVersion: 1,
        mutations: [{
          id: randomUUID(), entity: "INVOICE", entityId: invoiceId, operation: "DELETE",
          payload: {}, idempotencyKey: randomUUID(), version: 1
        }]
      }
    });
    expect(response.status).toBe(403);
    expect(response.body.results[0]?.status).toBe("REJECTED");
    expect(response.body.results[0]?.errorCode).toBe("DELETION_OF_POSTED_DOCUMENT_FORBIDDEN");
    expect(await prisma.invoice.findUnique({ where: { id: invoiceId } })).toBeTruthy();
  });

  it("rolls back SALE:POST atomically on ACCOUNTING_PERIOD_LOCKED and succeeds without duplicates after period unlock", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const deviceId = `ci-period-sale-post-${ctx.suffix}`;
    await DeviceService.registerDevice({
      deviceId,
      deviceName: "CI Period Sale Post Device",
      tenantId: ctx.tenantAId,
      branchId: ctx.branchAId,
      userId: ctx.userAId,
      appVersion: "ci",
      schemaVersion: 1
    });

    const invoiceNumber = `SYNC-SALE-LOCKED-${ctx.suffix}`;
    const customer = await prisma.customer.create({
      data: { tenantId: ctx.tenantAId, name: `CI Sync Sale Customer ${ctx.suffix}` }
    });
    const mutationId = randomUUID();
    const idempotencyKey = randomUUID();
    const beforeProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
    const beforeLayers = await prisma.inventoryLayer.findMany({
      where: { tenantId: ctx.tenantAId, productId: ctx.productAId }
    });
    const beforeRemaining = beforeLayers.reduce((sum, l) => sum + l.quantityRemaining, 0);

    const locked = await request(ctx, "/api/accounting/periods/CI-DEFAULT-A/lock", {
      method: "PATCH",
      token: ctx.tokenA
    });
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);

    const pushBody = {
      deviceId,
      branchId: ctx.branchAId,
      schemaVersion: 1,
      mutations: [{
        id: mutationId,
        entity: "SALE",
        entityId: mutationId,
        operation: "POST",
        payload: {
          invoiceNumber,
          type: "SALE",
          partnerId: customer.id,
          partnerType: "CUSTOMER",
          totalAmount: 10,
          paymentStatus: "UNPAID",
          items: [{ productId: ctx.productAId, qty: 1, price: 10 }]
        },
        idempotencyKey,
        timestamp: Date.now(),
        version: 1
      }]
    };

    try {
      const rejected = await request(ctx, "/api/v1/sync/push", {
        method: "POST",
        token: ctx.tokenA,
        body: pushBody
      });

      expect(rejected.status, JSON.stringify(rejected.body)).toBe(400);
      expect(rejected.body.success).toBe(false);
      expect(rejected.body.results?.[0]?.status).toBe("FAILED");
      expect(rejected.body.results?.[0]?.errorCode).toBe("ACCOUNTING_PERIOD_LOCKED");

      // Strict PostgreSQL atomicity: no leaked DRAFT invoice, items, journals, or FIFO mutations
      expect(await prisma.invoice.count({
        where: { tenantId: ctx.tenantAId, invoiceNumber }
      })).toBe(0);
      expect(await prisma.invoiceItem.count({
        where: { tenantId: ctx.tenantAId, invoice: { invoiceNumber } }
      })).toBe(0);
      const afterRejectProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
      expect(afterRejectProduct?.stockQuantity).toBe(beforeProduct?.stockQuantity);
      const afterRejectLayers = await prisma.inventoryLayer.findMany({
        where: { tenantId: ctx.tenantAId, productId: ctx.productAId }
      });
      expect(afterRejectLayers.reduce((sum, l) => sum + l.quantityRemaining, 0)).toBe(beforeRemaining);
    } finally {
      const unlocked = await request(ctx, "/api/accounting/periods/CI-DEFAULT-A/unlock", {
        method: "PATCH",
        token: ctx.tokenA
      });
      expect(unlocked.status, JSON.stringify(unlocked.body)).toBe(200);
    }

    // Retry with the exact original mutationId and idempotencyKey after unlocking the period
    const retried = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: pushBody
    });
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body.success).toBe(true);
    expect(retried.body.results?.[0]?.status).toBe("SUCCESS");

    const postedInvoice = await prisma.invoice.findFirst({
      where: { tenantId: ctx.tenantAId, invoiceNumber }
    });
    expect(postedInvoice).toBeTruthy();
    expect(postedInvoice?.status).toBe("CONFIRMED");
    expect(postedInvoice?.documentStatus).toBe("POSTED");

    expect(await prisma.journalEntry.count({
      where: { tenantId: ctx.tenantAId, sourceId: postedInvoice!.id }
    })).toBe(1);
    expect(await prisma.inventoryMovement.count({
      where: { tenantId: ctx.tenantAId, referenceId: postedInvoice!.id }
    })).toBe(1);
    expect(await prisma.fifoConsumption.count({
      where: { tenantId: ctx.tenantAId, referenceId: postedInvoice!.id, referenceType: "INVOICE" }
    })).toBe(1);

    const afterPostProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
    expect(afterPostProduct?.stockQuantity).toBe((beforeProduct?.stockQuantity ?? 0) - 1);

    // Replaying the exact same mutation returns DUPLICATE and does not duplicate journals or FIFO
    const replay = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: pushBody
    });
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.results?.[0]?.status).toBe("DUPLICATE");
    expect(await prisma.invoice.count({ where: { tenantId: ctx.tenantAId, invoiceNumber } })).toBe(1);
    expect(await prisma.journalEntry.count({ where: { tenantId: ctx.tenantAId, sourceId: postedInvoice!.id } })).toBe(1);
    expect(await prisma.inventoryMovement.count({ where: { tenantId: ctx.tenantAId, referenceId: postedInvoice!.id } })).toBe(1);
    expect(await prisma.fifoConsumption.count({ where: { tenantId: ctx.tenantAId, referenceId: postedInvoice!.id, referenceType: "INVOICE" } })).toBe(1);
    const afterReplayProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
    expect(afterReplayProduct?.stockQuantity).toBe((beforeProduct?.stockQuantity ?? 0) - 1);
  });

  it("preserves ACCOUNTING_PERIOD_LOCKED and rolls back PURCHASE:CREATE and VOUCHER:CREATE, then succeeds on retry after unlock", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const deviceId = `ci-period-purchase-voucher-${ctx.suffix}`;
    await DeviceService.registerDevice({
      deviceId,
      deviceName: "CI Period Purchase Voucher Device",
      tenantId: ctx.tenantAId,
      branchId: ctx.branchAId,
      userId: ctx.userAId,
      appVersion: "ci",
      schemaVersion: 1
    });

    const supplier = await prisma.supplier.create({
      data: { tenantId: ctx.tenantAId, name: `CI Locked Period Supplier ${ctx.suffix}` }
    });
    const purchaseInvoiceId = randomUUID();
    const purchaseInvoiceNumber = `SYNC-PUR-LOCKED-${ctx.suffix}`;
    const purchaseMutationId = randomUUID();
    const purchaseIdemKey = randomUUID();
    const voucherId = randomUUID();
    const voucherMutationId = randomUUID();
    const voucherIdemKey = randomUUID();
    const batchNumber = `LOCKED-PUR-BATCH-${ctx.suffix}`;
    const expiryDate = new Date(Date.now() + 180 * 86400000).toISOString();

    const locked = await request(ctx, "/api/accounting/periods/CI-DEFAULT-A/lock", {
      method: "PATCH",
      token: ctx.tokenA
    });
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);

    const purchasePushBody = {
      deviceId,
      branchId: ctx.branchAId,
      schemaVersion: 1,
      mutations: [{
        id: purchaseMutationId,
        entity: "PURCHASE",
        entityId: purchaseInvoiceId,
        operation: "CREATE",
        payload: {
          id: purchaseInvoiceId,
          tenantId: ctx.tenantAId,
          branchId: ctx.branchAId,
          purchase: {
            id: purchaseInvoiceId,
            invoiceNumber: purchaseInvoiceNumber,
            date: new Date().toISOString(),
            type: "PURCHASE",
            status: "CONFIRMED",
            documentStatus: "POSTED",
            partnerId: supplier.id,
            partnerType: "SUPPLIER",
            paymentStatus: "UNPAID",
            subtotal: 12,
            totalAmount: 12,
            isReturn: false,
            tenantId: ctx.tenantAId,
            branchId: ctx.branchAId,
            items: [{
              productId: ctx.productAId,
              quantity: 2,
              qty: 2,
              unitPrice: 6,
              unitCost: 6,
              total: 12,
              batchNumber,
              expiryDate
            }]
          }
        },
        idempotencyKey: purchaseIdemKey,
        timestamp: Date.now(),
        version: 1
      }]
    };

    try {
      const purchaseRejected = await request(ctx, "/api/v1/sync/push", {
        method: "POST",
        token: ctx.tokenA,
        body: purchasePushBody
      });
      expect(purchaseRejected.status, JSON.stringify(purchaseRejected.body)).toBe(400);
      expect(purchaseRejected.body.results?.[0]?.status).toBe("REJECTED");
      expect(purchaseRejected.body.results?.[0]?.errorCode).toBe("ACCOUNTING_PERIOD_LOCKED");
      expect(await prisma.invoice.count({ where: { id: purchaseInvoiceId, tenantId: ctx.tenantAId } })).toBe(0);
      expect(await prisma.invoiceItem.count({ where: { invoiceId: purchaseInvoiceId, tenantId: ctx.tenantAId } })).toBe(0);
      expect(await prisma.journalEntry.count({ where: { sourceId: purchaseInvoiceId, tenantId: ctx.tenantAId } })).toBe(0);

      const voucherRejected = await request(ctx, "/api/v1/sync/push", {
        method: "POST",
        token: ctx.tokenA,
        body: {
          deviceId,
          branchId: ctx.branchAId,
          schemaVersion: 1,
          mutations: [{
            id: voucherMutationId,
            entity: "VOUCHER",
            entityId: voucherId,
            operation: "CREATE",
            payload: {
              id: voucherId,
              paymentNumber: `VCH-LOCKED-${ctx.suffix}`,
              date: new Date().toISOString(),
              amount: 10,
              type: "PAYMENT",
              partnerType: "SUPPLIER",
              partnerId: supplier.id,
              paymentMethod: "CASH",
              tenantId: ctx.tenantAId,
              branchId: ctx.branchAId
            },
            idempotencyKey: voucherIdemKey,
            timestamp: Date.now(),
            version: 1
          }]
        }
      });
      expect(voucherRejected.status, JSON.stringify(voucherRejected.body)).toBe(400);
      expect(voucherRejected.body.results?.[0]?.status).toBe("REJECTED");
      expect(voucherRejected.body.results?.[0]?.errorCode).toBe("ACCOUNTING_PERIOD_LOCKED");
      expect(await prisma.payment.count({ where: { id: voucherId, tenantId: ctx.tenantAId } })).toBe(0);
    } finally {
      const unlocked = await request(ctx, "/api/accounting/periods/CI-DEFAULT-A/unlock", {
        method: "PATCH",
        token: ctx.tokenA
      });
      expect(unlocked.status, JSON.stringify(unlocked.body)).toBe(200);
    }

    // Retry PURCHASE:CREATE with original mutationId and idempotencyKey after unlocking
    const purchaseRetried = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: purchasePushBody
    });
    expect(purchaseRetried.status, JSON.stringify(purchaseRetried.body)).toBe(200);
    expect(purchaseRetried.body.results?.[0]?.status).toBe("SUCCESS");
    expect(await prisma.invoice.count({ where: { id: purchaseInvoiceId, tenantId: ctx.tenantAId } })).toBe(1);
    expect(await prisma.journalEntry.count({ where: { sourceId: purchaseInvoiceId, tenantId: ctx.tenantAId } })).toBe(1);

    const purchaseReplay = await request(ctx, "/api/v1/sync/push", {
      method: "POST",
      token: ctx.tokenA,
      body: purchasePushBody
    });
    expect(purchaseReplay.status, JSON.stringify(purchaseReplay.body)).toBe(200);
    expect(purchaseReplay.body.results?.[0]?.status).toBe("DUPLICATE");
    expect(await prisma.journalEntry.count({ where: { sourceId: purchaseInvoiceId, tenantId: ctx.tenantAId } })).toBe(1);
  });


  it("restricts InventoryBatch deletion for every historical reference and rejects cross-tenant sync deletes", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { SyncProcessorService } = await import("../modules/sync/sync-processor.service.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");

    const makeBatch = async (suffix: string, tenantId = ctx.tenantAId, productId = ctx.productAId) =>
      prisma.inventoryBatch.create({
        data: {
          tenantId, productId, batchNumber: `DELETE-CHECK-${suffix}-${ctx.suffix}`,
          initialQty: 2, stockQuantity: 2, cost: 1
        }
      });
    const expectRestricted = async (batchId: string) => {
      await expect(prisma.inventoryBatch.delete({ where: { id: batchId } }))
        .rejects.toMatchObject({ code: "P2003" });
    };

    const unused = await makeBatch("unused");
    await expect(prisma.inventoryBatch.delete({ where: { id: unused.id } })).resolves.toMatchObject({ id: unused.id });

    const movementBatch = await makeBatch("movement");
    await prisma.inventoryMovement.create({
      data: {
        tenantId: ctx.tenantAId, productId: ctx.productAId, batchId: movementBatch.id,
        qty: 1, type: "STOCK_IN", previousStock: 0, currentStock: 1
      }
    });
    await expectRestricted(movementBatch.id);

    for (const status of ["ACTIVE", "COMPLETED", "EXPIRED", "CANCELLED"] as const) {
      const batch = await makeBatch(`reservation-${status}`);
      const reservation = await prisma.reservation.create({
        data: {
          tenantId: ctx.tenantAId, productId: ctx.productAId, batchId: batch.id,
          quantity: 1, status, expiresAt: new Date(Date.now() + 60000)
        }
      });
      await expectRestricted(batch.id);
      await prisma.reservation.delete({ where: { id: reservation.id } });
      await prisma.inventoryBatch.delete({ where: { id: batch.id } });
    }

    const layerBatch = await makeBatch("layer");
    await prisma.inventoryLayer.create({
      data: {
        tenantId: ctx.tenantAId, productId: ctx.productAId, batchId: layerBatch.id,
        batchNumber: layerBatch.batchNumber, sourceReferenceId: `CI-LAYER-${ctx.suffix}`,
        sourceReferenceType: "TEST", sourceKey: `ci-delete-layer:${ctx.suffix}`,
        quantityInitial: 2, quantityRemaining: 2, unitCost: 1
      }
    });
    await expectRestricted(layerBatch.id);

    const tenantBProduct = await prisma.product.create({
      data: { tenantId: ctx.tenantBId, name: `CI Tenant B Batch Product ${ctx.suffix}`, price: 1, cost: 1, stockQuantity: 0 }
    });
    const tenantBBatch = await makeBatch("tenant-b", ctx.tenantBId, tenantBProduct.id);
    const deviceId = `ci-batch-delete-device-${ctx.suffix}`;
    await DeviceService.registerDevice({
      deviceId, deviceName: "CI Batch Delete Device", tenantId: ctx.tenantAId,
      branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci", schemaVersion: 1
    });
    const referencedBatchSync = await SyncProcessorService.processBatch({
      envelope: {
        tenantId: ctx.tenantAId, branchId: ctx.branchAId, userId: ctx.userAId, deviceId,
        timestamp: Date.now(), schemaVersion: 1, clientVersion: "ci",
        mutations: [{
          id: randomUUID(), entity: "INVENTORY_BATCH", entityId: movementBatch.id,
          operation: "DELETE", payload: {}, idempotencyKey: randomUUID(),
          timestamp: Date.now(), version: 1
        }]
      },
      authenticatedTenantId: ctx.tenantAId,
      authenticatedUserId: ctx.userAId,
      authenticatedUserRole: "ADMIN"
    });
    expect(referencedBatchSync.results[0]).toMatchObject({
      status: "REJECTED", success: false, errorCode: "INVENTORY_BATCH_IN_USE",
      message: "لا يمكن حذف الدفعة لأنها مرتبطة بحركات مخزون أو حجوزات أو طبقات FIFO."
    });

    const syncResult = await SyncProcessorService.processBatch({
      envelope: {
        tenantId: ctx.tenantAId, branchId: ctx.branchAId, userId: ctx.userAId, deviceId,
        timestamp: Date.now(), schemaVersion: 1, clientVersion: "ci",
        mutations: [{
          id: randomUUID(), entity: "INVENTORY_BATCH", entityId: tenantBBatch.id,
          operation: "DELETE", payload: {}, idempotencyKey: randomUUID(),
          timestamp: Date.now(), version: 1
        }]
      },
      authenticatedTenantId: ctx.tenantAId,
      authenticatedUserId: ctx.userAId,
      authenticatedUserRole: "ADMIN"
    });
    expect(syncResult.results[0]).toMatchObject({
      status: "UNAUTHORIZED", success: false, errorCode: "CROSS_TENANT_VIOLATION"
    });
    expect(await prisma.inventoryBatch.count({ where: { id: tenantBBatch.id, tenantId: ctx.tenantBId } })).toBe(1);
  });



  async function setupDevice(ctx: any, suffix: string) {
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const deviceId = `ci-invoice-cancel-${suffix}-${ctx.suffix}`;
    await DeviceService.registerDevice({
      deviceId, deviceName: "CI Invoice Cancellation", tenantId: ctx.tenantAId,
      branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci", schemaVersion: 1
    });
    return deviceId;
  }

  async function createLedgerAccounts(prisma: any, tenantId: string, suffix: string) {
    const debit = await prisma.account.create({
      data: { tenantId, code: `CANCEL-D-${suffix}`, name: "Cancellation debit", type: "ASSET", balance: 0 }
    });
    const credit = await prisma.account.create({
      data: { tenantId, code: `CANCEL-C-${suffix}`, name: "Cancellation credit", type: "REVENUE", balance: 0 }
    });
    return { debit, credit };
  }

  async function seedPostedInvoice(ctx: any, kind: "SALE" | "PURCHASE", options: { cash?: boolean; allocation?: boolean } = {}) {
    const { prisma } = await import("../database/prisma.js");
    const id = randomUUID();
    const suffix = id.replace(/-/g, "").slice(0, 10);
    const amount = kind === "SALE" ? 10 : 6;
    const qty = kind === "SALE" ? 1 : 2;
    const unitCost = 3;
    const customer = kind === "SALE"
      ? await prisma.customer.create({ data: { tenantId: ctx.tenantAId, name: `Cancel customer ${suffix}`, balance: options.cash ? 0 : amount } })
      : null;
    const supplier = kind === "PURCHASE"
      ? await prisma.supplier.create({ data: { tenantId: ctx.tenantAId, name: `Cancel supplier ${suffix}`, balance: options.cash ? 0 : amount } })
      : null;
    const invoice = await prisma.invoice.create({
      data: {
        id, tenantId: ctx.tenantAId, branchId: ctx.branchAId,
        invoiceNumber: `CANCEL-${kind}-${suffix}`, date: new Date(), type: kind,
        partnerId: customer?.id || supplier?.id || null,
        partnerType: kind === "SALE" ? "CUSTOMER" : "SUPPLIER",
        subtotalAmount: amount, totalAmount: amount,
        paidAmount: options.cash ? amount : 0,
        paymentStatus: options.cash ? "PAID" : "UNPAID",
        status: "CONFIRMED", documentStatus: "POSTED"
      }
    });
    const item = await prisma.invoiceItem.create({
      data: {
        tenantId: ctx.tenantAId, invoiceId: id, productId: ctx.productAId,
        qty, price: amount / qty, cost: unitCost, total: amount
      }
    });
    const batch = await prisma.inventoryBatch.create({
      data: {
        tenantId: ctx.tenantAId, productId: ctx.productAId,
        batchNumber: `CANCEL-BATCH-${suffix}`,
        initialQty: kind === "SALE" ? 5 : qty,
        stockQuantity: kind === "SALE" ? 4 : qty,
        cost: unitCost
      }
    });
    const layer = await prisma.inventoryLayer.create({
      data: {
        tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId,
        batchId: batch.id, batchNumber: batch.batchNumber,
        sourceReferenceId: kind === "PURCHASE" ? id : `SEED-${suffix}`,
        sourceReferenceType: "INVOICE", sourceLineId: kind === "PURCHASE" ? item.id : null,
        sourceKey: `cancel-layer-${suffix}`,
        quantityInitial: kind === "SALE" ? 5 : qty,
        quantityRemaining: kind === "SALE" ? 4 : qty,
        unitCost, expiryDate: new Date(Date.now() + 365 * 86400000)
      }
    });
    const branchStock = await prisma.branchInventory.findUnique({
      where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } }
    });
    if (!branchStock) throw new Error("Test branch inventory fixture is missing");
    if (kind === "SALE") {
      await prisma.product.update({ where: { id: ctx.productAId }, data: { stockQuantity: { decrement: 1 } } });
      await prisma.branchInventory.update({
        where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } },
        data: { stockQuantity: { decrement: 1 } }
      });
      await prisma.fifoConsumption.create({
        data: {
          tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId,
          layerId: layer.id, referenceId: id, referenceType: "INVOICE", referenceLineId: item.id,
          quantity: qty, unitCost, totalCost: qty * unitCost,
          idempotencyKey: `cancel-consumption-${suffix}`
        }
      });
      await prisma.inventoryMovement.create({
        data: {
          tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId,
          batchId: batch.id, qty: -qty, type: "STOCK_OUT", referenceId: id,
          referenceType: "INVOICE", previousStock: 5, currentStock: 4
        }
      });
    } else {
      await prisma.product.update({ where: { id: ctx.productAId }, data: { stockQuantity: { increment: qty } } });
      await prisma.branchInventory.update({
        where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } },
        data: { stockQuantity: { increment: qty } }
      });
      await prisma.inventoryMovement.create({
        data: {
          tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId,
          batchId: batch.id, qty, type: "STOCK_IN", referenceId: id,
          referenceType: "INVOICE", previousStock: batch.stockQuantity - qty, currentStock: batch.stockQuantity
        }
      });
    }
    const accounts = await createLedgerAccounts(prisma, ctx.tenantAId, suffix);
    const journal = await prisma.journalEntry.create({
      data: {
        tenantId: ctx.tenantAId, branchId: ctx.branchAId, date: new Date(),
        sourceId: id, sourceType: "INVOICE", referenceId: invoice.invoiceNumber,
        status: "POSTED", debitTotal: amount, creditTotal: amount,
        description: `Posted ${kind} fixture`
      }
    });
    await prisma.journalLine.createMany({
      data: [
        { tenantId: ctx.tenantAId, entryId: journal.id, accountId: accounts.debit.id, debit: amount, credit: 0 },
        { tenantId: ctx.tenantAId, entryId: journal.id, accountId: accounts.credit.id, debit: 0, credit: amount }
      ]
    });
    await prisma.account.update({ where: { id: accounts.debit.id }, data: { balance: amount } });
    await prisma.account.update({ where: { id: accounts.credit.id }, data: { balance: -amount } });

    if (options.allocation && customer) {
      const payment = await prisma.payment.create({
        data: {
          tenantId: ctx.tenantAId, branchId: ctx.branchAId, paymentNumber: `ALLOC-${suffix}`,
          amount: 1, partnerId: customer.id, partnerType: "CUSTOMER",
          paymentMethod: "CASH", status: "POSTED"
        }
      });
      await prisma.invoicePaymentAllocation.create({
        data: { tenantId: ctx.tenantAId, branchId: ctx.branchAId, paymentId: payment.id, invoiceId: id, amount: 1, status: "ACTIVE" }
      });
    }
    return { invoice, journal, layer, batch, customer, supplier, item };
  }

  async function cancel(ctx: any, deviceId: string, invoiceId: string, mutationId = randomUUID(), idempotencyKey = randomUUID()) {
    return request(ctx, "/api/v1/sync/push", {
      method: "POST", token: ctx.tokenA,
      body: {
        deviceId, branchId: ctx.branchAId, schemaVersion: 1,
        mutations: [{
          id: mutationId, entity: "INVOICE", entityId: invoiceId, operation: "CANCEL",
          payload: { id: invoiceId, tenantId: ctx.tenantAId, branchId: ctx.branchAId, reason: "TDD cancellation" },
          idempotencyKey, timestamp: Date.now(), version: 1
        }]
      }
    });
  }

  it("rejects cancellation in a locked cancellation-date period and succeeds after it is reopened", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "period-cancel");
    const seeded = await seedPostedInvoice(ctx, "SALE");
    const currentPeriod = await prisma.accountingPeriod.findFirst({
      where: { tenantId: ctx.tenantAId, clientId: "CI-DEFAULT-A" }
    });
    expect(currentPeriod).toBeTruthy();
    const historicalInvoiceDate = new Date(currentPeriod!.startDate.getTime() - 86_400_000);
    await prisma.accountingPeriod.create({
      data: {
        tenantId: ctx.tenantAId,
        clientId: `CI-CANCEL-HIST-${ctx.suffix}`,
        startDate: new Date(historicalInvoiceDate.getTime() - 1_000),
        endDate: new Date(historicalInvoiceDate.getTime() + 1_000),
        isLocked: false
      }
    });
    await prisma.invoice.update({
      where: { id: seeded.invoice.id },
      data: { date: historicalInvoiceDate }
    });
    await prisma.journalEntry.update({
      where: { id: seeded.journal.id },
      data: { date: historicalInvoiceDate }
    });

    const locked = await request(ctx, "/api/accounting/periods/CI-DEFAULT-A/lock", {
      method: "PATCH",
      token: ctx.tokenA
    });
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);

    try {
      const rejected = await cancel(ctx, deviceId, seeded.invoice.id);
      expect(rejected.status).toBe(400);
      expect(rejected.body.results?.[0]?.errorCode).toBe("ACCOUNTING_PERIOD_LOCKED");
      expect((await prisma.invoice.findUnique({ where: { id: seeded.invoice.id } }))?.status).toBe("CONFIRMED");
      expect(await prisma.journalEntry.count({ where: { reversalOfId: seeded.journal.id } })).toBe(0);
      expect(await prisma.inventoryMovement.count({
        where: { referenceId: seeded.invoice.id, referenceType: "INVOICE_CANCELLATION" }
      })).toBe(0);
    } finally {
      const unlocked = await request(ctx, "/api/accounting/periods/CI-DEFAULT-A/unlock", {
        method: "PATCH",
        token: ctx.tokenA
      });
      expect(unlocked.status, JSON.stringify(unlocked.body)).toBe(200);
    }

    const cancellationStartedAt = Date.now();
    const accepted = await cancel(ctx, deviceId, seeded.invoice.id);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.results?.[0]?.status).toBe("SUCCESS");
    const reversal = await prisma.journalEntry.findFirst({
      where: { reversalOfId: seeded.journal.id }
    });
    expect(reversal).toBeTruthy();
    expect(reversal!.date.getTime()).toBeGreaterThanOrEqual(cancellationStartedAt);
    expect(reversal!.date.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("cancels a POSTED SALE once, reverses FIFO and journal, and preserves original records", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "sale");
    const seeded = await seedPostedInvoice(ctx, "SALE");
    const beforeStock = (await prisma.product.findUnique({ where: { id: ctx.productAId } }))!.stockQuantity;

    const response = await cancel(ctx, deviceId, seeded.invoice.id);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.results?.[0]?.status).toBe("SUCCESS");

    const updated = await prisma.invoice.findUnique({ where: { id: seeded.invoice.id } });
    expect(updated?.status).toBe("CANCELLED");
    expect(updated?.documentStatus).toBe("POSTED");
    expect(await prisma.journalEntry.count({ where: { id: seeded.journal.id, status: "REVERSED" } })).toBe(1);
    const reversal = await prisma.journalEntry.findFirst({ where: { reversalOfId: seeded.journal.id }, include: { lines: true } });
    expect(reversal).toBeTruthy();
    expect(Number(reversal?.debitTotal)).toBe(Number(reversal?.creditTotal));
    expect(reversal?.lines.length).toBe(2);
    expect(await prisma.inventoryMovement.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE" } })).toBe(1);
    expect(await prisma.inventoryMovement.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE_CANCELLATION" } })).toBe(1);
    expect((await prisma.inventoryLayer.findUnique({ where: { id: seeded.layer.id } }))?.quantityRemaining).toBe(5);
    expect((await prisma.product.findUnique({ where: { id: ctx.productAId } }))?.stockQuantity).toBe(beforeStock + 1);
    const customerAfterCancellation = await prisma.customer.findUnique({ where: { id: seeded.customer!.id } });
    expect(Number(customerAfterCancellation?.balance)).toBe(0);
    const saleAudit = await prisma.auditLog.findFirst({ where: { tenantId: ctx.tenantAId, entity: "Invoice", entityId: seeded.invoice.id }, orderBy: { createdAt: "desc" } });
    expect(JSON.parse(saleAudit!.after!).partnerReversalAmount).toBe("10");
    expect(await prisma.fifoConsumption.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE" } })).toBe(1);
    expect(await prisma.syncEvent.findFirst({
      where: { tenantId: ctx.tenantAId, entityType: "INVOICE", entityId: seeded.invoice.id, eventType: "CANCEL" }
    })).toBeTruthy();
    expect(await prisma.syncEvent.findFirst({
      where: { tenantId: ctx.tenantAId, entityType: "JOURNAL_ENTRY", entityId: reversal!.id, eventType: "CREATE" }
    })).toBeTruthy();
    expect(await prisma.syncEvent.count({
      where: { tenantId: ctx.tenantAId, entityType: "INVENTORY_MOVEMENT", eventType: "CREATE", payload: { path: ["referenceType"], equals: "INVOICE_CANCELLATION" } }
    })).toBeGreaterThan(0);

    const replay = await cancel(ctx, deviceId, seeded.invoice.id, randomUUID(), randomUUID());
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.results?.[0]?.status).toBe("SUCCESS");
    expect(await prisma.journalEntry.count({ where: { reversalOfId: seeded.journal.id } })).toBe(1);
    expect(await prisma.inventoryMovement.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE_CANCELLATION" } })).toBe(1);
  });

  it("cancels a cash SALE for a registered customer without changing customer.balance", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "cash-sale");
    const seeded = await seedPostedInvoice(ctx, "SALE", { cash: true });
    expect(Number(seeded.customer?.balance)).toBe(0);
    const response = await cancel(ctx, deviceId, seeded.invoice.id);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.results?.[0]?.status).toBe("SUCCESS");
    expect(Number((await prisma.customer.findUnique({ where: { id: seeded.customer!.id } }))?.balance)).toBe(0);
    expect((await prisma.inventoryLayer.findUnique({ where: { id: seeded.layer.id } }))?.quantityRemaining).toBe(5);
    expect(await prisma.journalEntry.count({ where: { reversalOfId: seeded.journal.id } })).toBe(1);
  });

  it("cancels a POSTED PURCHASE only when its received FIFO layer is still fully available", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "purchase");
    const seeded = await seedPostedInvoice(ctx, "PURCHASE");
    const beforeStock = (await prisma.product.findUnique({ where: { id: ctx.productAId } }))!.stockQuantity;

    const response = await cancel(ctx, deviceId, seeded.invoice.id);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.results?.[0]?.status).toBe("SUCCESS");
    expect((await prisma.invoice.findUnique({ where: { id: seeded.invoice.id } }))?.status).toBe("CANCELLED");
    expect((await prisma.inventoryLayer.findUnique({ where: { id: seeded.layer.id } }))?.quantityRemaining).toBe(0);
    expect((await prisma.product.findUnique({ where: { id: ctx.productAId } }))?.stockQuantity).toBe(beforeStock - 2);
    const supplierAfterCancellation = await prisma.supplier.findUnique({ where: { id: seeded.supplier!.id } });
    expect(Number(supplierAfterCancellation?.balance)).toBe(0);
    const purchaseAudit = await prisma.auditLog.findFirst({ where: { tenantId: ctx.tenantAId, entity: "Invoice", entityId: seeded.invoice.id }, orderBy: { createdAt: "desc" } });
    expect(JSON.parse(purchaseAudit!.after!).partnerReversalAmount).toBe("6");
    expect(await prisma.inventoryMovement.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE" } })).toBe(1);
    expect(await prisma.inventoryMovement.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE_CANCELLATION" } })).toBe(1);
    expect(await prisma.journalEntry.count({ where: { reversalOfId: seeded.journal.id } })).toBe(1);
  });

  it("rejects cancellation of a SALE with a posted linked RETURN_SALE without partial writes", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "linked-return");
    const seeded = await seedPostedInvoice(ctx, "SALE");
    const returnInvoiceId = randomUUID();
    const returnSuffix = returnInvoiceId.replace(/-/g, "").slice(0, 10);
    const returnInvoice = await prisma.invoice.create({
      data: {
        id: returnInvoiceId, tenantId: ctx.tenantAId, branchId: ctx.branchAId,
        invoiceNumber: `RETURN-CANCEL-${returnSuffix}`, type: "RETURN_SALE",
        partnerId: seeded.customer!.id, partnerType: "CUSTOMER",
        totalAmount: 10, paidAmount: 0, paymentStatus: "UNPAID",
        status: "CONFIRMED", documentStatus: "POSTED",
        items: { create: [{
          productId: ctx.productAId, qty: 1,
          price: 10, cost: 3, total: 10,
          note: `originalSaleId=${seeded.invoice.id}; originalSaleLineId=${seeded.item.id}`
        }] }
      },
      include: { items: true }
    });
    const batch = await prisma.inventoryBatch.findUnique({ where: { id: seeded.batch.id } });
    await prisma.inventoryBatch.update({ where: { id: seeded.batch.id }, data: { stockQuantity: { increment: 1 } } });
    await prisma.inventoryLayer.update({ where: { id: seeded.layer.id }, data: { quantityRemaining: { increment: 1 } } });
    await prisma.product.update({ where: { id: ctx.productAId }, data: { stockQuantity: { increment: 1 } } });
    await prisma.branchInventory.update({
      where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } },
      data: { stockQuantity: { increment: 1 } }
    });
    await prisma.inventoryLayer.create({
      data: {
        tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId,
        batchId: seeded.batch.id, batchNumber: seeded.batch.batchNumber,
        sourceReferenceId: seeded.invoice.id, sourceReferenceType: "RETURN_SALE",
        sourceLineId: seeded.item.id, sourceKey: `return-layer-${returnSuffix}`,
        quantityInitial: 1, quantityRemaining: 1, unitCost: 3
      }
    });
    await prisma.inventoryMovement.create({
      data: {
        tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId,
        batchId: seeded.batch.id, qty: 1, type: "RETURN",
        referenceId: returnInvoice.id, referenceType: "RETURN_SALE",
        reason: `مرتجع مبيعات مرتبط بالفاتورة ${seeded.invoice.invoiceNumber}`,
        previousStock: batch!.stockQuantity, currentStock: batch!.stockQuantity + 1
      }
    });
    const beforeCancelProduct = (await prisma.product.findUnique({ where: { id: ctx.productAId } }))!.stockQuantity;
    const beforeCancelLayer = (await prisma.inventoryLayer.findUnique({ where: { id: seeded.layer.id } }))!.quantityRemaining;
    const beforeCancelBalance = Number((await prisma.customer.findUnique({ where: { id: seeded.customer!.id } }))!.balance);
    const response = await cancel(ctx, deviceId, seeded.invoice.id);
    expect(response.status).toBe(400);
    expect(response.body.results?.[0]?.errorCode).toBe("INVOICE_HAS_LINKED_RETURNS");
    expect((await prisma.invoice.findUnique({ where: { id: seeded.invoice.id } }))?.status).toBe("CONFIRMED");
    expect((await prisma.journalEntry.findUnique({ where: { id: seeded.journal.id } }))?.status).toBe("POSTED");
    expect(await prisma.journalEntry.count({ where: { reversalOfId: seeded.journal.id } })).toBe(0);
    expect(await prisma.inventoryMovement.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE_CANCELLATION" } })).toBe(0);
    expect((await prisma.product.findUnique({ where: { id: ctx.productAId } }))?.stockQuantity).toBe(beforeCancelProduct);
    expect((await prisma.inventoryLayer.findUnique({ where: { id: seeded.layer.id } }))?.quantityRemaining).toBe(beforeCancelLayer);
    expect(Number((await prisma.customer.findUnique({ where: { id: seeded.customer!.id } }))?.balance)).toBe(beforeCancelBalance);
    expect((await prisma.invoice.findUnique({ where: { id: returnInvoice.id } }))?.status).toBe("CONFIRMED");
  });

  it("rejects cancellation with an active payment allocation without partial writes", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "allocation");
    const seeded = await seedPostedInvoice(ctx, "SALE", { allocation: true });
    const response = await cancel(ctx, deviceId, seeded.invoice.id);
    expect(response.status).toBe(400);
    expect(response.body.results?.[0]?.errorCode).toBe("INVOICE_HAS_ACTIVE_PAYMENT_ALLOCATIONS");
    expect((await prisma.invoice.findUnique({ where: { id: seeded.invoice.id } }))?.status).toBe("CONFIRMED");
    expect(await prisma.journalEntry.count({ where: { reversalOfId: seeded.journal.id } })).toBe(0);
    expect(await prisma.inventoryMovement.count({ where: { referenceId: seeded.invoice.id, referenceType: "INVOICE_CANCELLATION" } })).toBe(0);
    const allocations = await prisma.invoicePaymentAllocation.findMany({
      where: { tenantId: ctx.tenantAId, invoiceId: seeded.invoice.id },
      select: { paymentId: true }
    });
    await prisma.invoicePaymentAllocation.deleteMany({
      where: { tenantId: ctx.tenantAId, invoiceId: seeded.invoice.id }
    });
    await prisma.payment.deleteMany({
      where: { tenantId: ctx.tenantAId, id: { in: allocations.map(row => row.paymentId) } }
    });
  });

  it("rejects cancellation of a purchase layer already consumed by a later transaction", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "consumed-purchase");
    const seeded = await seedPostedInvoice(ctx, "PURCHASE");
    await prisma.inventoryLayer.update({ where: { id: seeded.layer.id }, data: { quantityRemaining: 1 } });
    const response = await cancel(ctx, deviceId, seeded.invoice.id);
    expect(response.status).toBe(400);
    expect(response.body.results?.[0]?.errorCode).toBe("INVOICE_CANCELLATION_INVENTORY_DEPENDENCY");
    expect((await prisma.invoice.findUnique({ where: { id: seeded.invoice.id } }))?.status).toBe("CONFIRMED");
    expect(await prisma.journalEntry.count({ where: { reversalOfId: seeded.journal.id } })).toBe(0);
  });

  it("rejects a cross-tenant invoice cancellation and keeps the invoice unchanged", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const deviceId = await setupDevice(ctx, "cross-tenant");
    const foreign = await prisma.invoice.create({
      data: {
        tenantId: ctx.tenantBId, invoiceNumber: `FOREIGN-CANCEL-${ctx.suffix}`,
        type: "SALE", status: "CONFIRMED", documentStatus: "POSTED",
        totalAmount: 10, branchId: ctx.branchBId
      }
    });
    const response = await cancel(ctx, deviceId, foreign.id);
    expect(response.status).toBe(400);
    expect(response.body.results?.[0]?.errorCode).toBe("INVOICE_NOT_FOUND_OR_FORBIDDEN");
    expect((await prisma.invoice.findUnique({ where: { id: foreign.id } }))?.status).toBe("CONFIRMED");
  });

}, { includeSyncRoutes: true, includeAccountingRoutes: true, includeReplicationRoutes: true });

describe("InvoiceCancellationService — unit", () => {
  function makeDraftInvoiceTx(overrides: Record<string, unknown> = {}) {
    const invoice = {
      id: "unit-invoice-1",
      tenantId: "unit-tenant-1",
      branchId: "unit-branch-1",
      type: "SALE",
      status: "DRAFT",
      documentStatus: "ACTIVE",
      date: new Date(),
      invoiceNumber: "UNIT-INV-1",
      ...overrides
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: invoice.id }]),
      invoice: {
        findFirst: vi.fn().mockResolvedValue(invoice),
        update: vi.fn().mockResolvedValue({ ...invoice, status: "CANCELLED" })
      },
      invoicePaymentAllocation: { count: vi.fn().mockResolvedValue(0) },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "unit-audit-1" }) }
    };
    return { invoice, tx };
  }

  it("cancels an unposted invoice using trusted tenant and branch scope and writes audit", async () => {
    const permission = vi.spyOn(AuthorizationService, "can").mockResolvedValue(true);
    const { invoice, tx } = makeDraftInvoiceTx();
    try {
      const result = await InvoiceCancellationService.cancel(
        { tx: tx as any, tenantId: invoice.tenantId, branchId: invoice.branchId, userId: "unit-user-1", userRole: "ADMIN" },
        { invoiceId: invoice.id, reason: "unit test" }
      );
      expect(result).toMatchObject({ invoiceId: invoice.id, status: "CANCELLED", reversed: false });
      expect(tx.invoice.update).toHaveBeenCalledWith({
        where: { id: invoice.id, tenantId: invoice.tenantId },
        data: { status: "CANCELLED" }
      });
      expect(tx.auditLog.create).toHaveBeenCalledOnce();
      expect(result.effects).toHaveLength(1);
      expect(permission).toHaveBeenCalledWith(
        { userId: "unit-user-1", role: "ADMIN", tenantId: invoice.tenantId },
        "sales.invoice.delete",
        { tenantId: invoice.tenantId, branchId: invoice.branchId }
      );
    } finally {
      permission.mockRestore();
    }
  });

  it("fails closed when the user lacks the type-specific cancellation permission", async () => {
    const permission = vi.spyOn(AuthorizationService, "can").mockResolvedValue(false);
    const { invoice, tx } = makeDraftInvoiceTx({ type: "PURCHASE", partnerType: "SUPPLIER" });
    try {
      await expect(InvoiceCancellationService.cancel(
        { tx: tx as any, tenantId: invoice.tenantId, branchId: invoice.branchId, userId: "unit-user-2", userRole: "CASHIER" },
        { invoiceId: invoice.id }
      )).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(permission).toHaveBeenCalledWith(
        { userId: "unit-user-2", role: "CASHIER", tenantId: invoice.tenantId },
        "purchases.invoice.delete",
        { tenantId: invoice.tenantId, branchId: invoice.branchId }
      );
      expect(tx.invoice.update).not.toHaveBeenCalled();
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    } finally {
      permission.mockRestore();
    }
  });

  it("rejects a branch-scoped lookup that cannot find the invoice in the trusted branch", async () => {
    const permission = vi.spyOn(AuthorizationService, "can");
    const { invoice, tx } = makeDraftInvoiceTx();
    tx.$queryRaw.mockResolvedValue([]);
    try {
      await expect(InvoiceCancellationService.cancel(
        { tx: tx as any, tenantId: invoice.tenantId, branchId: "other-branch", userId: "unit-user-3", userRole: "ADMIN" },
        { invoiceId: invoice.id }
      )).rejects.toMatchObject({ code: "INVOICE_NOT_FOUND_OR_FORBIDDEN" });
      expect(tx.invoice.findFirst).not.toHaveBeenCalled();
      expect(permission).not.toHaveBeenCalled();
      expect(tx.invoice.update).not.toHaveBeenCalled();
    } finally {
      permission.mockRestore();
    }
  });

});



definePostgresHttpSuite("Real PostgreSQL HTTP — Partner Sync", (getContext) => {
    it("pulls tenant partners and only the authenticated branch inventory snapshot", async () => {
      const ctx = getContext();
      const { prisma } = await import("../database/prisma.js");
      const otherBranch = await prisma.branch.create({
        data: { tenantId: ctx.tenantAId, code: `SYNC-OTHER-${ctx.suffix}`, name: "Other tenant-A branch", isActive: true }
      });
      const customerA = await prisma.customer.create({
        data: { tenantId: ctx.tenantAId, name: `Sync Customer A ${ctx.suffix}`, phone: "777000001" }
      });
      const supplierA = await prisma.supplier.create({
        data: { tenantId: ctx.tenantAId, name: `Sync Supplier A ${ctx.suffix}`, phone: "777000002" }
      });
      const customerB = await prisma.customer.create({
        data: { tenantId: ctx.tenantBId, name: `Sync Customer B ${ctx.suffix}` }
      });
  
      const batchA = await prisma.inventoryBatch.create({
        data: {
          tenantId: ctx.tenantAId, productId: ctx.productAId,
          batchNumber: `SYNC-BATCH-A-${ctx.suffix}`, initialQty: 4, stockQuantity: 4,
          cost: 2, expiryDate: new Date(Date.now() + 180 * 86400000)
        }
      });
      const batchB = await prisma.inventoryBatch.create({
        data: {
          tenantId: ctx.tenantAId, productId: ctx.productAId,
          batchNumber: `SYNC-BATCH-B-${ctx.suffix}`, initialQty: 90, stockQuantity: 90,
          cost: 2, expiryDate: new Date(Date.now() + 180 * 86400000)
        }
      });
      await prisma.branchInventory.upsert({
        where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } },
        create: { tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId, stockQuantity: 10 },
        update: { stockQuantity: 10 }
      });
      await prisma.branchInventory.create({
        data: { tenantId: ctx.tenantAId, branchId: otherBranch.id, productId: ctx.productAId, stockQuantity: 90 }
      });
      const layerA = await prisma.inventoryLayer.create({
        data: {
          tenantId: ctx.tenantAId, branchId: ctx.branchAId, batchId: batchA.id,
          productId: ctx.productAId, batchNumber: batchA.batchNumber,
          sourceReferenceId: `SYNC-SOURCE-A-${ctx.suffix}`, sourceReferenceType: "PURCHASE",
          sourceKey: `SYNC-SOURCE-A-${ctx.suffix}`, quantityInitial: 4, quantityRemaining: 4,
          unitCost: 2, expiryDate: batchA.expiryDate
        }
      });
      const layerB = await prisma.inventoryLayer.create({
        data: {
          tenantId: ctx.tenantAId, branchId: otherBranch.id, batchId: batchB.id,
          productId: ctx.productAId, batchNumber: batchB.batchNumber,
          sourceReferenceId: `SYNC-SOURCE-B-${ctx.suffix}`, sourceReferenceType: "PURCHASE",
          sourceKey: `SYNC-SOURCE-B-${ctx.suffix}`, quantityInitial: 90, quantityRemaining: 90,
          unitCost: 2, expiryDate: batchB.expiryDate
        }
      });
  
      const pull = await request(ctx, "/api/v1/sync/pull", {
        method: "POST",
        token: ctx.tokenA,
        headers: { "x-branch-id": otherBranch.id },
        body: { cursor: 0, batchSize: 100, branchId: otherBranch.id }
      });
  
      expect(pull.status, JSON.stringify(pull.body)).toBe(200);
      expect(pull.body.branchId).toBe(ctx.branchAId);
      expect(pull.body.delta.customers).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: customerA.id, tenantId: ctx.tenantAId })
      ]));
      expect(pull.body.delta.customers.some((customer: any) => customer.id === customerB.id)).toBe(false);
      expect(pull.body.delta.suppliers).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: supplierA.id, tenantId: ctx.tenantAId })
      ]));
      expect(pull.body.delta.branchInventory).toEqual(expect.arrayContaining([
        expect.objectContaining({ branchId: ctx.branchAId, productId: ctx.productAId, stockQuantity: 10 })
      ]));
      expect(pull.body.delta.branchInventory.every((row: any) => row.branchId === ctx.branchAId)).toBe(true);
      expect(pull.body.delta.inventoryLayers).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: layerA.id, branchId: ctx.branchAId, quantityRemaining: 4 })
      ]));
      expect(pull.body.delta.inventoryLayers.every((row: any) => row.branchId === ctx.branchAId)).toBe(true);
      expect(pull.body.delta.inventoryLayers.some((row: any) => row.id === layerB.id)).toBe(false);
      expect(pull.body.delta.inventoryBatches).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: batchA.id, tenantId: ctx.tenantAId, stockQuantity: 4 })
      ]));
      expect(pull.body.delta.inventoryBatches.some((row: any) => row.id === batchB.id)).toBe(false);
    });
  
    it("processes supplier mutations before dependent purchase invoices in the same sync batch", async () => {
      const ctx = getContext();
      const { DeviceService } = await import("../modules/sync/device.service.js");
      const deviceId = `ci-partner-order-device-${ctx.suffix}`;
      await DeviceService.registerDevice({
        deviceId, deviceName: "CI Partner Dependency Device", tenantId: ctx.tenantAId,
        branchId: ctx.branchAId, userId: ctx.userAId, appVersion: "ci", schemaVersion: 1
      });
  
      const { prisma } = await import("../database/prisma.js");
      await prisma.branchInventory.upsert({
        where: { branchId_productId: { branchId: ctx.branchAId, productId: ctx.productAId } },
        create: { tenantId: ctx.tenantAId, branchId: ctx.branchAId, productId: ctx.productAId, stockQuantity: 10 },
        update: { stockQuantity: 10 }
      });
      const supplierId = randomUUID();
      const invoiceId = randomUUID();
      const supplierMutationId = randomUUID();
      const purchaseMutationId = randomUUID();
      const expiryDate = new Date(Date.now() + 180 * 86400000).toISOString();
      const response = await request(ctx, "/api/v1/sync/push", {
        method: "POST",
        token: ctx.tokenA,
        body: {
          deviceId,
          branchId: ctx.branchAId,
          schemaVersion: 1,
          mutations: [
            {
              id: purchaseMutationId, entity: "PURCHASE", entityId: invoiceId, operation: "CREATE",
              payload: {
                id: invoiceId, tenantId: ctx.tenantAId, branchId: ctx.branchAId,
                purchase: {
                  id: invoiceId, invoiceNumber: `PUR-PARTNER-ORDER-${ctx.suffix}`,
                  date: new Date().toISOString(), type: "PURCHASE", status: "CONFIRMED",
                  documentStatus: "POSTED", partnerId: supplierId, partnerType: "SUPPLIER",
                  paymentStatus: "UNPAID", subtotal: 3, totalAmount: 3, isReturn: false,
                  tenantId: ctx.tenantAId, branchId: ctx.branchAId,
                  items: [{
                    productId: ctx.productAId, quantity: 1, qty: 1, unitPrice: 3,
                    unitCost: 2, total: 3, batchNumber: `PUR-PARTNER-BATCH-${ctx.suffix}`, expiryDate
                  }]
                }
              },
              idempotencyKey: randomUUID(), timestamp: Date.now(), version: 1
            },
            {
              id: supplierMutationId, entity: "SUPPLIER", entityId: supplierId, operation: "CREATE",
              payload: { id: supplierId, name: `Dependency Supplier ${ctx.suffix}`, phone: "777000003", isActive: true },
              idempotencyKey: randomUUID(), timestamp: Date.now(), version: 1
            }
          ]
        }
      });
  
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const resultById = new Map((response.body.results || []).map((result: any) => [result.mutationId, result]));
      expect(resultById.get(supplierMutationId)).toMatchObject({ status: "SUCCESS" });
      expect(resultById.get(purchaseMutationId)).toMatchObject({ status: "SUCCESS" });
      const orderedMutationIds = response.body.results.map((result: any) => result.mutationId);
      expect(orderedMutationIds.indexOf(supplierMutationId)).toBeLessThan(orderedMutationIds.indexOf(purchaseMutationId));
    });
}, { includeSyncRoutes: true, includeReplicationRoutes: true });
