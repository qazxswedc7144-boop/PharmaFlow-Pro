import { expect, it } from "vitest";
import { definePostgresHttpSuite, request } from "./helpers/postgres-http.integration.helpers.js";

definePostgresHttpSuite("Real PostgreSQL HTTP — Public multi-tenant signup", (getContext) => {
  it("creates isolated OWNER tenants, keeps TRIAL usage-only, and denies cross-tenant invoice access", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const tenantIds: string[] = [];
    const userIds: string[] = [];
    const branchIds: string[] = [];
    const signupUsernames: string[] = [];

    try {
      const password = "SignupStrongPass123";
      const usernameA = `signup_a_${ctx.suffix}`;
      const usernameB = `signup_b_${ctx.suffix}`;
      signupUsernames.push(usernameA, usernameB);
      const signupA = await request(ctx, "/api/auth/public-signup", {
        method: "POST",
        body: { pharmacyName: `CI Pharmacy A ${ctx.suffix}`, username: usernameA, password },
      });
      const signupB = await request(ctx, "/api/auth/public-signup", {
        method: "POST",
        body: { pharmacyName: `CI Pharmacy B ${ctx.suffix}`, username: usernameB, password },
      });
      expect(signupA.status, JSON.stringify(signupA.body)).toBe(201);
      expect(signupB.status, JSON.stringify(signupB.body)).toBe(201);

      const [userA, userB] = await Promise.all([
        prisma.user.findUniqueOrThrow({ where: { username: usernameA } }),
        prisma.user.findUniqueOrThrow({ where: { username: usernameB } }),
      ]);
      userIds.push(userA.id, userB.id);
      const [membershipA, membershipB] = await Promise.all([
        prisma.tenantUser.findFirstOrThrow({ where: { userId: userA.id }, include: { tenant: true } }),
        prisma.tenantUser.findFirstOrThrow({ where: { userId: userB.id }, include: { tenant: true } }),
      ]);
      tenantIds.push(membershipA.tenantId, membershipB.tenantId);
      expect(membershipA.role).toBe("OWNER");
      expect(membershipB.role).toBe("OWNER");
      expect(userA.role).toBe("TENANT_ADMIN");
      expect(userB.role).toBe("TENANT_ADMIN");
      expect(membershipA.tenantId).not.toBe(membershipB.tenantId);

      const [branchA, branchB, usageA, usageB, cashA, cashB, subscriptionA, subscriptionB] = await Promise.all([
        prisma.branch.findFirstOrThrow({ where: { tenantId: membershipA.tenantId, isActive: true } }),
        prisma.branch.findFirstOrThrow({ where: { tenantId: membershipB.tenantId, isActive: true } }),
        prisma.usageCounter.findUniqueOrThrow({ where: { tenantId: membershipA.tenantId } }),
        prisma.usageCounter.findUniqueOrThrow({ where: { tenantId: membershipB.tenantId } }),
        prisma.account.findFirstOrThrow({ where: { tenantId: membershipA.tenantId, code: { startsWith: "1001-" } } }),
        prisma.account.findFirstOrThrow({ where: { tenantId: membershipB.tenantId, code: { startsWith: "1001-" } } }),
        prisma.tenantSubscription.findFirstOrThrow({ where: { tenantId: membershipA.tenantId, isActive: true }, include: { plan: true } }),
        prisma.tenantSubscription.findFirstOrThrow({ where: { tenantId: membershipB.tenantId, isActive: true }, include: { plan: true } }),
      ]);
      const [branchUserA, branchUserB] = await Promise.all([
        prisma.branchUser.findFirstOrThrow({ where: { tenantId: membershipA.tenantId, branchId: branchA.id, userId: userA.id } }),
        prisma.branchUser.findFirstOrThrow({ where: { tenantId: membershipB.tenantId, branchId: branchB.id, userId: userB.id } }),
      ]);
      branchIds.push(branchA.id, branchB.id);
      expect(branchA.id).not.toBe(branchB.id);
      expect(branchUserA.tenantId).toBe(membershipA.tenantId);
      expect(branchUserB.tenantId).toBe(membershipB.tenantId);
      expect(branchUserA.userId).toBe(userA.id);
      expect(branchUserB.userId).toBe(userB.id);
      expect(branchA.tenantId).toBe(membershipA.tenantId);
      expect(branchB.tenantId).toBe(membershipB.tenantId);
      expect(usageA.transactionCount).toBe(0);
      expect(usageB.transactionCount).toBe(0);
      expect(usageA.tenantId).not.toBe(usageB.tenantId);
      expect(cashA.tenantId).toBe(membershipA.tenantId);
      expect(cashB.tenantId).toBe(membershipB.tenantId);
      expect(cashA.id).not.toBe(cashB.id);
      expect(subscriptionA.plan.code).toBe("TRIAL");
      expect(subscriptionB.plan.code).toBe("TRIAL");
      expect(subscriptionA.endDate.getUTCFullYear()).toBe(9999);
      expect(subscriptionB.endDate.getUTCFullYear()).toBe(9999);

      const [loginA, loginB] = await Promise.all([
        request(ctx, "/api/auth/login", { method: "POST", body: { username: usernameA, password, tenantId: membershipA.tenantId, branchId: branchA.id } }),
        request(ctx, "/api/auth/login", { method: "POST", body: { username: usernameB, password, tenantId: membershipB.tenantId, branchId: branchB.id } }),
      ]);
      expect(loginA.status, JSON.stringify(loginA.body)).toBe(200);
      expect(loginB.status, JSON.stringify(loginB.body)).toBe(200);
      expect(loginA.body.user.role).toBe("OWNER");
      expect(loginB.body.user.role).toBe("OWNER");
      const tokenA = loginA.body.accessToken as string;
      const tokenB = loginB.body.accessToken as string;

      const invoiceB = await prisma.invoice.create({
        data: {
          tenantId: membershipB.tenantId,
          branchId: branchB.id,
          invoiceNumber: `SIGNUP-FOREIGN-${ctx.suffix}`,
          type: "SALE",
          totalAmount: 25,
          status: "DRAFT",
          paymentStatus: "UNPAID",
          documentStatus: "ACTIVE",
        },
      });
      const listA = await request(ctx, "/api/invoices", { token: tokenA });
      expect(listA.status, JSON.stringify(listA.body)).toBe(200);
      expect((listA.body.invoices || []).some((item: any) => item.id === invoiceB.id)).toBe(false);
      const listB = await request(ctx, "/api/invoices", { token: tokenB });
      expect(listB.status, JSON.stringify(listB.body)).toBe(200);
      expect((listB.body.invoices || []).some((item: any) => item.id === invoiceB.id)).toBe(true);

      const crossTenantPost = await request(ctx, "/api/invoices/post", {
        method: "POST",
        token: tokenA,
        body: { invoiceId: invoiceB.id },
      });
      expect(crossTenantPost.status).toBe(404);
      expect(crossTenantPost.body.error).toBe("INVOICE_NOT_FOUND");
      expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceB.id }, select: { status: true, tenantId: true } }))
        .toMatchObject({ status: "DRAFT", tenantId: membershipB.tenantId });

      // A stale endDate must not expire TRIAL; only the 200 posted-operation ceiling applies.
      await prisma.tenantSubscription.updateMany({
        where: { tenantId: membershipA.tenantId, isActive: true },
        data: { endDate: new Date("2000-01-01T00:00:00.000Z") },
      });
      await prisma.usageCounter.update({
        where: { tenantId: membershipA.tenantId },
        data: { transactionCount: 199 },
      });
      const { SaasService } = await import("../modules/saas/saas.service.js");
      expect(await SaasService.checkSubscriptionLimit(membershipA.tenantId, userA.id)).toMatchObject({
        allowed: true, current: 199, limit: 200, status: "WARNING",
      });
      expect(await SaasService.getSubscriptionStatus(membershipA.tenantId, branchA.id)).toMatchObject({
        allowed: true, isBlocked: false, isWarning: true, expiresAt: null,
      });
      await prisma.usageCounter.update({
        where: { tenantId: membershipA.tenantId },
        data: { transactionCount: 200 },
      });
      expect(await SaasService.checkSubscriptionLimit(membershipA.tenantId, userA.id)).toMatchObject({
        allowed: false, current: 200, limit: 200, status: "BLOCKED", blockReason: "TRIAL_LIMIT_REACHED",
      });
      const readAtLimit = await request(ctx, "/api/invoices", { token: tokenA });
      expect(readAtLimit.status, JSON.stringify(readAtLimit.body)).toBe(200);
    } finally {
      // Resolve any partially-created signup graph too, so a failed second signup cannot leak fixtures.
      if (signupUsernames.length) {
        const foundUsers = await prisma.user.findMany({ where: { username: { in: signupUsernames } }, select: { id: true } });
        userIds.push(...foundUsers.map((user: any) => user.id).filter((id: string) => !userIds.includes(id)));
      }
      if (userIds.length) {
        const foundMemberships = await prisma.tenantUser.findMany({ where: { userId: { in: userIds } }, select: { tenantId: true } });
        tenantIds.push(...foundMemberships.map((membership: any) => membership.tenantId).filter((id: string) => !tenantIds.includes(id)));
      }
      if (tenantIds.length) {
        const foundBranches = await prisma.branch.findMany({ where: { tenantId: { in: tenantIds } }, select: { id: true } });
        branchIds.push(...foundBranches.map((branch: any) => branch.id).filter((id: string) => !branchIds.includes(id)));
      }
      if (tenantIds.length || userIds.length) {
        await prisma.$transaction(async (tx) => {
          await tx.auditLog.deleteMany({ where: { OR: [{ tenantId: { in: tenantIds } }, { userId: { in: userIds } }] } });
          await tx.session.deleteMany({ where: { userId: { in: userIds } } });
          await tx.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
          await tx.invoice.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.branchUser.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.branchSettings.deleteMany({ where: { branchId: { in: branchIds } } });
          await tx.account.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.license.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.usageCounter.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.tenantSubscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.tenantUser.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.branch.deleteMany({ where: { tenantId: { in: tenantIds } } });
          await tx.user.deleteMany({ where: { id: { in: userIds } } });
          await tx.tenant.deleteMany({ where: { id: { in: tenantIds } } });
        });
      }
    }
  }, 90000);
}, { includeInvoiceRoutes: true });
