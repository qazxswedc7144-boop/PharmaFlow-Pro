import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { definePostgresHttpSuite } from "./helpers/postgres-http.integration.helpers.js";

definePostgresHttpSuite("Real PostgreSQL — Sync processor atomic post-sale authorization", (getContext) => {
  it("enforces snapshot DENY/ALLOW for manual sale price and keeps posting idempotent", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { DeviceService } = await import("../modules/sync/device.service.js");
    const { SyncProcessorService } = await import("../modules/sync/sync-processor.service.js");
    const { RoleService } = await import("../services/rbac/role.service.js");

    const role = await RoleService.createRole(ctx.tenantAId, {
      name: `CI Atomic Sale Snapshot ${ctx.suffix}`,
      permissions: ["sales.invoice.create", "sales.invoice.approve", "sales.price.override"],
    });
    const deviceId = `ci-atomic-sale-snapshot-${ctx.suffix}`;
    const permission = await prisma.permission.findUnique({ where: { key: "sales.price.override" } });
    if (!permission) throw new Error("CI fixture is missing sales.price.override permission");

    try {
      await RoleService.assignUserRoles(ctx.tenantAId, ctx.userAId, [role.id], ctx.branchAId);
      await DeviceService.registerDevice({
        deviceId,
        deviceName: "CI Atomic Sale Snapshot",
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId,
        userId: ctx.userAId,
        appVersion: "ci",
        schemaVersion: 1,
      });

      const makeEnvelope = (mutationId: string, idempotencyKey: string) => ({
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId,
        userId: ctx.userAId,
        deviceId,
        timestamp: Date.now(),
        schemaVersion: 1,
        clientVersion: "ci",
        mutations: [{
          id: mutationId,
          entity: "SALE",
          entityId: mutationId,
          operation: "POST",
          payload: {
            invoiceNumber: `SYNC-SNAPSHOT-SALE-${mutationId.slice(0, 8)}`,
            type: "SALE",
            partnerType: "CUSTOMER",
            totalAmount: 11,
            paymentStatus: "UNPAID",
            items: [{ productId: ctx.productAId, qty: 1, price: 11 }],
          },
          idempotencyKey,
          timestamp: Date.now(),
          version: 1,
        }],
      });

      const beforeProduct = await prisma.product.findUnique({ where: { id: ctx.productAId } });
      const deniedEnvelope = makeEnvelope(randomUUID(), randomUUID());
      await RoleService.setUserPermissionOverride(
        ctx.tenantAId, ctx.userAId, "sales.price.override", "DENY", ctx.userAId,
      );
      const denied = await SyncProcessorService.processBatch({
        envelope: deniedEnvelope,
        authenticatedTenantId: ctx.tenantAId,
        authenticatedUserId: ctx.userAId,
        authenticatedUserRole: "TENANT_ADMIN",
      });
      expect(denied.results[0]?.success).toBe(false);
      expect(denied.results[0]?.errorCode).toBe("PRICE_OVERRIDE_FORBIDDEN");
      expect(await prisma.invoice.count({
        where: { tenantId: ctx.tenantAId, invoiceNumber: deniedEnvelope.mutations[0].payload.invoiceNumber },
      })).toBe(0);
      expect((await prisma.product.findUnique({ where: { id: ctx.productAId } }))?.stockQuantity)
        .toBe(beforeProduct?.stockQuantity);

      await RoleService.setUserPermissionOverride(
        ctx.tenantAId, ctx.userAId, "sales.price.override", "ALLOW", ctx.userAId,
      );
      const allowedEnvelope = makeEnvelope(randomUUID(), randomUUID());
      const allowed = await SyncProcessorService.processBatch({
        envelope: allowedEnvelope,
        authenticatedTenantId: ctx.tenantAId,
        authenticatedUserId: ctx.userAId,
        authenticatedUserRole: "TENANT_ADMIN",
      });
      expect(allowed.results[0]?.status, JSON.stringify(allowed.results[0])).toBe("SUCCESS");

      const invoice = await prisma.invoice.findFirst({
        where: { tenantId: ctx.tenantAId, invoiceNumber: allowedEnvelope.mutations[0].payload.invoiceNumber },
        include: { items: true },
      });
      expect(invoice).toBeTruthy();
      expect(invoice?.documentStatus).toBe("POSTED");
      expect(Number(invoice?.items[0]?.price)).toBe(11);
      const afterPost = await prisma.product.findUnique({ where: { id: ctx.productAId } });
      expect(afterPost?.stockQuantity).toBe((beforeProduct?.stockQuantity ?? 0) - 1);

      const replay = await SyncProcessorService.processBatch({
        envelope: allowedEnvelope,
        authenticatedTenantId: ctx.tenantAId,
        authenticatedUserId: ctx.userAId,
        authenticatedUserRole: "TENANT_ADMIN",
      });
      expect(replay.results[0]?.status).toBe("DUPLICATE");
      expect(await prisma.invoice.count({
        where: { tenantId: ctx.tenantAId, invoiceNumber: allowedEnvelope.mutations[0].payload.invoiceNumber },
      })).toBe(1);
      expect((await prisma.product.findUnique({ where: { id: ctx.productAId } }))?.stockQuantity)
        .toBe((beforeProduct?.stockQuantity ?? 0) - 1);
    } finally {
      await prisma.userPermissionOverride.deleteMany({
        where: { tenantId: ctx.tenantAId, userId: ctx.userAId, permissionId: permission.id },
      });
      await prisma.userRole.deleteMany({ where: { tenantId: ctx.tenantAId, userId: ctx.userAId, roleId: role.id } });
      await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
      await prisma.customRole.deleteMany({ where: { id: role.id, tenantId: ctx.tenantAId } });
      await prisma.deviceRegistration.deleteMany({ where: { tenantId: ctx.tenantAId, deviceId } });
    }
  });
});
