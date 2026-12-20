import { expect, it } from "vitest";
import { definePostgresHttpSuite, request } from "./helpers/postgres-http.integration.helpers.js";

definePostgresHttpSuite("Real PostgreSQL HTTP — /api/auth/register security", (getContext) => {
  it.each(["PLATFORM_OWNER", "TENANT_ADMIN", "SUPER_ADMIN"])(
    "rejects ADMIN privilege escalation to %s without creating a user",
    async (elevatedRole) => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const username = `ci_escalate_${ctx.suffix}`;

    const response = await request(ctx, "/api/auth/register", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        username,
        password: "Register-Test-Password-2026!",
        role: elevatedRole,
        tenantId: ctx.tenantAId,
        branchId: ctx.branchAId
      }
    });

    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.error).toBe("PRIVILEGE_ESCALATION_FORBIDDEN");
    expect(await prisma.user.findUnique({ where: { username } })).toBeNull();
    }
  );

  it("ignores a client-supplied tenantId and creates the user only in the ADMIN's tenant", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const username = `ci_tenant_spoof_${ctx.suffix}`;

    const response = await request(ctx, "/api/auth/register", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        username,
        password: "Register-Test-Password-2026!",
        role: "CASHIER",
        tenantId: ctx.tenantBId,
        branchId: ctx.branchAId
      }
    });

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const created = await prisma.user.findUnique({ where: { username } });
    expect(created).toBeTruthy();
    expect(await prisma.tenantUser.findFirst({
      where: { userId: created!.id, tenantId: ctx.tenantAId }
    })).toBeTruthy();
    expect(await prisma.tenantUser.findFirst({
      where: { userId: created!.id, tenantId: ctx.tenantBId }
    })).toBeNull();
    expect(await prisma.branchUser.findFirst({
      where: { userId: created!.id, tenantId: ctx.tenantAId, branchId: ctx.branchAId }
    })).toBeTruthy();
  });

  it("rejects a branch belonging to a different tenant even when that tenantId is supplied", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const username = `ci_foreign_branch_${ctx.suffix}`;

    const response = await request(ctx, "/api/auth/register", {
      method: "POST",
      token: ctx.tokenA,
      body: {
        username,
        password: "Register-Test-Password-2026!",
        role: "CASHIER",
        tenantId: ctx.tenantBId,
        branchId: ctx.branchBId
      }
    });

    // The generic permission guard remains bound to the authenticated session branch.
    // The route then rejects the requested branch because it belongs to another tenant.
    expect(response.status, JSON.stringify(response.body)).toBe(400);
    expect(response.body.error).toBe("BRANCH_NOT_FOUND");
    expect(await prisma.user.findUnique({ where: { username } })).toBeNull();
  });
  it("rejects a non-admin actor with users.create from registering ADMIN, OWNER, or PLATFORM_OWNER", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const { PermissionService } = await import("../services/rbac/permission.service.js");
    let downgraded = false;
    try {
      const permission = await prisma.permission.upsert({ where: { key: "users.create" }, update: {}, create: { key: "users.create", module: "users", action: "create" } });
      downgraded = true;
      await prisma.user.update({ where: { id: ctx.userAId }, data: { role: "CASHIER" } });
      await prisma.tenantUser.update({ where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } }, data: { role: "CASHIER" } });
      await prisma.userPermissionOverride.create({ data: { tenantId: ctx.tenantAId, userId: ctx.userAId, permissionId: permission.id, effect: "ALLOW" } });
      PermissionService.invalidateUserCache(ctx.tenantAId, ctx.userAId);
      const login = await request(ctx, "/api/v1/auth/login", { method: "POST", body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!" } });
      expect(login.status, JSON.stringify(login.body)).toBe(200);
      for (const requestedRole of ["ADMIN", "OWNER", "PLATFORM_OWNER"]) {
        const username = `ci_staff_escalate_${requestedRole.toLowerCase()}_${ctx.suffix}`;
        const response = await request(ctx, "/api/auth/register", { method: "POST", token: login.body.accessToken,
          body: { username, password: "Register-Test-Password-2026!", role: requestedRole, tenantId: ctx.tenantAId, branchId: ctx.branchAId } });
        expect(response.status, `${requestedRole}: ${JSON.stringify(response.body)}`).toBe(403);
        expect(response.body.error).toBe("PRIVILEGE_ESCALATION_FORBIDDEN");
        expect(await prisma.user.findUnique({ where: { username } })).toBeNull();
      }
    } finally {
      if (downgraded) {
        await prisma.userPermissionOverride.deleteMany({ where: { tenantId: ctx.tenantAId, userId: ctx.userAId } });
        await prisma.user.update({ where: { id: ctx.userAId }, data: { role: "ADMIN" } });
        await prisma.tenantUser.update({ where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } }, data: { role: "TENANT_ADMIN" } });
        PermissionService.invalidateUserCache(ctx.tenantAId, ctx.userAId);
      }
    }
  });

});
