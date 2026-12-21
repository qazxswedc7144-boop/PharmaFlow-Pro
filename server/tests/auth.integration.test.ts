import { expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { createHash, randomUUID } from "node:crypto";
import { AuthService } from "../../apps/api/src/modules/auth/auth.service.js";
import { getJwtSecret, getJwtRefreshSecret } from "../security/jwtSecrets.js";
import { definePostgresHttpSuite, request } from "./helpers/postgres-http.integration.helpers.js";

definePostgresHttpSuite("Real PostgreSQL HTTP — Authentication", (getContext) => {
  it("generates distinct refresh tokens for repeated issuance within the same second", () => {
    const now = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const payload = { userId: "same-second-user", tenantId: "same-second-tenant" };
      const first = AuthService.generateRefreshToken(payload);
      const second = AuthService.generateRefreshToken(payload);
      expect(first).not.toBe(second);
      expect((jwt.decode(first) as { jti?: string }).jti).toBeTruthy();
      expect((jwt.decode(second) as jwt.JwtPayload).jti).toBeTruthy();

      const accessPayload = {
        userId: "same-second-user",
        username: "same-second-user",
        role: "ADMIN" as any,
        tenantId: "same-second-tenant"
      };
      const firstAccess = AuthService.generateAccessToken(accessPayload);
      const secondAccess = AuthService.generateAccessToken(accessPayload);
      expect(firstAccess).not.toBe(secondAccess);
      expect((jwt.decode(firstAccess) as jwt.JwtPayload).jti).toBeTruthy();
      expect((jwt.decode(secondAccess) as jwt.JwtPayload).jti).toBeTruthy();
    } finally {
      dateNow.mockRestore();
    }
  });

  it("maps JWT verification errors to 401 and refresh-secret configuration failures to 500", async () => {
    const ctx = getContext();
    const invalidToken = await request(ctx, "/api/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: "not.a.valid.jwt" }
    });
    expect(invalidToken.status).toBe(401);

    const previousVercelEnv = process.env.VERCEL_ENV;
    const previousJwtSecret = process.env.JWT_SECRET;
    const previousJwtRefreshSecret = process.env.JWT_REFRESH_SECRET;
    process.env.VERCEL_ENV = "production";
    process.env.JWT_SECRET = "ci-auth-refresh-secret-which-is-at-least-32-bytes";
    delete process.env.JWT_REFRESH_SECRET;

    try {
      const configurationFailure = await request(ctx, "/api/v1/auth/refresh", {
        method: "POST",
        body: { refreshToken: "not.a.valid.jwt" }
      });
      expect(configurationFailure.status).toBe(500);
      expect(configurationFailure.body.error).toBe("INTERNAL_ERROR");
      expect(configurationFailure.body.message).not.toContain("FATAL");
    } finally {
      if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previousVercelEnv;
      if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousJwtSecret;
      if (previousJwtRefreshSecret === undefined) delete process.env.JWT_REFRESH_SECRET;
      else process.env.JWT_REFRESH_SECRET = previousJwtRefreshSecret;
    }
  });

  it("authenticates both isolated tenant users through the real login HTTP route", async () => {
    const ctx = getContext();
    const meA = await request(ctx, "/api/v1/auth/me", { token: ctx.tokenA });
    const meB = await request(ctx, "/api/v1/auth/me", { token: ctx.tokenB });

    expect(meA.status).toBe(200);
    expect(meA.body.user.tenantId).toBe(ctx.tenantAId);
    expect(meB.status).toBe(200);
    expect(meB.body.user.tenantId).toBe(ctx.tenantBId);

    const sessions = await (await import("../database/prisma.js")).prisma.session.count({
      where: { userId: { in: [ctx.userAId, ctx.userBId] } },
    });
    expect(sessions).toBe(2);
  });

  it("uses the selected TenantUser role for login and refresh without cross-tenant role leakage", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalUser = await prisma.user.findUniqueOrThrow({ where: { id: ctx.userAId }, select: { role: true } });
    const originalMembershipA = await prisma.tenantUser.findFirstOrThrow({
      where: { userId: ctx.userAId, tenantId: ctx.tenantAId },
      select: { role: true },
    });
    let addedTenantBMembership = false;
    let addedTenantBBranchMembership = false;

    try {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { role: "CASHIER" } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: "ACCOUNTANT" },
      });
      await prisma.tenantUser.create({
        data: { tenantId: ctx.tenantBId, userId: ctx.userAId, role: "INVENTORY_MANAGER" },
      });
      addedTenantBMembership = true;
      await prisma.branchUser.create({
        data: { tenantId: ctx.tenantBId, userId: ctx.userAId, branchId: ctx.branchBId, isDefault: true },
      });
      addedTenantBBranchMembership = true;

      // V1 must use the selected TenantUser role, never the global User.role.
      const v1LoginA = await request(ctx, "/api/v1/auth/login", {
        method: "POST",
        body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId },
      });
      expect(v1LoginA.status, JSON.stringify(v1LoginA.body)).toBe(200);
      expect(v1LoginA.body.user.role).toBe("ACCOUNTANT");
      const v1Payload = jwt.decode(v1LoginA.body.accessToken) as jwt.JwtPayload;
      expect(v1Payload.role).toBe("ACCOUNTANT");
      expect(v1Payload.tenantId).toBe(ctx.tenantAId);
      expect(v1Payload.branchId).toBe(ctx.branchAId);

      await prisma.tenantUser.update({ where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } }, data: { isActive: false } });
      const disabledTenantLogin = await request(ctx, "/api/auth/login", { method: "POST", body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId } });
      expect(disabledTenantLogin.status).toBe(403);
      const disabledTenantRefresh = await request(ctx, "/api/v1/auth/refresh", { method: "POST", body: { refreshToken: v1LoginA.body.refreshToken } });
      expect(disabledTenantRefresh.status).toBe(403);
      const otherTenantLogin = await request(ctx, "/api/auth/login", { method: "POST", body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantBId, branchId: ctx.branchBId } });
      expect(otherTenantLogin.status, JSON.stringify(otherTenantLogin.body)).toBe(200);
      const { AuthorizationService } = await import("../services/rbac/authorization.service.js");
      await expect(AuthorizationService.getUserEffectivePermissions(ctx.tenantAId, ctx.userAId)).rejects.toThrow("TENANT_MEMBERSHIP_INACTIVE");
      await prisma.tenantUser.update({ where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } }, data: { isActive: true } });

      // Refresh must re-resolve the current membership role and preserve tenant/branch.
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: "PHARMACIST" },
      });
      const v1Refresh = await request(ctx, "/api/v1/auth/refresh", {
        method: "POST", body: { refreshToken: v1LoginA.body.refreshToken },
      });
      expect(v1Refresh.status, JSON.stringify(v1Refresh.body)).toBe(200);
      expect((jwt.decode(v1Refresh.body.accessToken) as jwt.JwtPayload).role).toBe("PHARMACIST");
      expect((jwt.decode(v1Refresh.body.accessToken) as jwt.JwtPayload).tenantId).toBe(ctx.tenantAId);
      expect((jwt.decode(v1Refresh.body.accessToken) as jwt.JwtPayload).branchId).toBe(ctx.branchAId);
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: "ACCOUNTANT" },
      });

      // A refresh token cannot survive loss of its tenant membership.
      await prisma.tenant.update({ where: { id: ctx.tenantAId }, data: { isActive: false } });
      const revokedMembershipRefresh = await request(ctx, "/api/v1/auth/refresh", {
        method: "POST", body: { refreshToken: v1Refresh.body.refreshToken },
      });
      expect(revokedMembershipRefresh.status).toBe(403);
      await prisma.tenant.update({ where: { id: ctx.tenantAId }, data: { isActive: true } });

      const loginA = await request(ctx, "/api/auth/login", {
        method: "POST",
        body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId },
      });
      expect(loginA.status, JSON.stringify(loginA.body)).toBe(200);
      expect(loginA.body.user.role).toBe("ACCOUNTANT");
      expect((jwt.decode(loginA.body.accessToken) as jwt.JwtPayload).role).toBe("ACCOUNTANT");

      const loginB = await request(ctx, "/api/auth/login", {
        method: "POST",
        body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantBId, branchId: ctx.branchBId },
      });
      expect(loginB.status, JSON.stringify(loginB.body)).toBe(200);
      expect(loginB.body.user.role).toBe("INVENTORY_MANAGER");
      expect((jwt.decode(loginB.body.accessToken) as jwt.JwtPayload).role).toBe("INVENTORY_MANAGER");

      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantBId, userId: ctx.userAId } },
        data: { role: "PHARMACIST" },
      });
      const refreshed = await request(ctx, "/api/auth/refresh", {
        method: "POST",
        body: { refreshToken: loginB.body.refreshToken },
      });
      expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
      expect(refreshed.body.user.role).toBe("PHARMACIST");
      expect((jwt.decode(refreshed.body.accessToken) as jwt.JwtPayload).role).toBe("PHARMACIST");

      // STAFF + multiple memberships must not inherit the global User.role.
      await prisma.user.update({ where: { id: ctx.userAId }, data: { role: "ADMIN" } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: "STAFF" },
      });
      const multiTenantStaffLogin = await request(ctx, "/api/auth/login", {
        method: "POST",
        body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId },
      });
      expect(multiTenantStaffLogin.status, JSON.stringify(multiTenantStaffLogin.body)).toBe(200);
      expect(multiTenantStaffLogin.body.user.role).toBe("STAFF");
      expect((jwt.decode(multiTenantStaffLogin.body.accessToken) as jwt.JwtPayload).role).toBe("STAFF");
      const multiTenantStaffRefresh = await request(ctx, "/api/auth/refresh", {
        method: "POST", body: { refreshToken: multiTenantStaffLogin.body.refreshToken },
      });
      expect(multiTenantStaffRefresh.status, JSON.stringify(multiTenantStaffRefresh.body)).toBe(200);
      expect(multiTenantStaffRefresh.body.user.role).toBe("STAFF");
      expect((jwt.decode(multiTenantStaffRefresh.body.accessToken) as jwt.JwtPayload).role).toBe("STAFF");

      // Removing the second membership makes the legacy compatibility rule eligible.
      await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantBId, userId: ctx.userAId, branchId: ctx.branchBId } });
      await prisma.tenantUser.deleteMany({ where: { tenantId: ctx.tenantBId, userId: ctx.userAId } });
      const singleTenantStaffLogin = await request(ctx, "/api/auth/login", {
        method: "POST",
        body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId },
      });
      expect(singleTenantStaffLogin.status, JSON.stringify(singleTenantStaffLogin.body)).toBe(200);
      expect(singleTenantStaffLogin.body.user.role).toBe("ADMIN");
      expect((jwt.decode(singleTenantStaffLogin.body.accessToken) as jwt.JwtPayload).role).toBe("ADMIN");
      const singleTenantStaffRefresh = await request(ctx, "/api/auth/refresh", {
        method: "POST", body: { refreshToken: singleTenantStaffLogin.body.refreshToken },
      });
      expect(singleTenantStaffRefresh.status, JSON.stringify(singleTenantStaffRefresh.body)).toBe(200);
      expect(singleTenantStaffRefresh.body.user.role).toBe("ADMIN");
      expect((jwt.decode(singleTenantStaffRefresh.body.accessToken) as jwt.JwtPayload).role).toBe("ADMIN");

      // Explicit ACCOUNTANT remains authoritative for both Login and Refresh.
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: "ACCOUNTANT" },
      });
      const accountantLogin = await request(ctx, "/api/auth/login", {
        method: "POST",
        body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId },
      });
      expect(accountantLogin.status, JSON.stringify(accountantLogin.body)).toBe(200);
      expect(accountantLogin.body.user.role).toBe("ACCOUNTANT");
      expect((jwt.decode(accountantLogin.body.accessToken) as jwt.JwtPayload).role).toBe("ACCOUNTANT");
      const accountantRefresh = await request(ctx, "/api/auth/refresh", {
        method: "POST", body: { refreshToken: accountantLogin.body.refreshToken },
      });
      expect(accountantRefresh.status, JSON.stringify(accountantRefresh.body)).toBe(200);
      expect(accountantRefresh.body.user.role).toBe("ACCOUNTANT");
      expect((jwt.decode(accountantRefresh.body.accessToken) as jwt.JwtPayload).role).toBe("ACCOUNTANT");

      for (const platformRole of ["PLATFORM_OWNER"]) {
        await prisma.user.update({ where: { id: ctx.userAId }, data: { role: platformRole } });
        const platformLogin = await request(ctx, "/api/auth/login", {
          method: "POST",
          body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId },
        });
        expect(platformLogin.status, JSON.stringify(platformLogin.body)).toBe(200);
        expect(platformLogin.body.user.role).toBe(platformRole);
        expect((jwt.decode(platformLogin.body.accessToken) as jwt.JwtPayload).role).toBe(platformRole);
        const platformRefresh = await request(ctx, "/api/auth/refresh", {
          method: "POST", body: { refreshToken: platformLogin.body.refreshToken },
        });
        expect(platformRefresh.status, JSON.stringify(platformRefresh.body)).toBe(200);
        expect(platformRefresh.body.user.role).toBe(platformRole);
        expect((jwt.decode(platformRefresh.body.accessToken) as jwt.JwtPayload).role).toBe(platformRole);
      }
    } finally {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { role: originalUser.role } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: originalMembershipA.role },
      });
      if (addedTenantBBranchMembership) {
        await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantBId, userId: ctx.userAId, branchId: ctx.branchBId } });
      }
      if (addedTenantBMembership) {
        await prisma.tenantUser.deleteMany({ where: { tenantId: ctx.tenantBId, userId: ctx.userAId } });
      }
    }
  });

  it("resolves STAFF compatibility using active tenant memberships only", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const [originalUser, originalMembership, originalTenant] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: ctx.userAId }, select: { role: true } }),
      prisma.tenantUser.findFirstOrThrow({
        where: { userId: ctx.userAId, tenantId: ctx.tenantAId },
        select: { role: true }
      }),
      prisma.tenant.findUniqueOrThrow({ where: { id: ctx.tenantBId }, select: { isActive: true } })
    ]);

    try {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { role: "ADMIN" } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: "STAFF" }
      });
      await prisma.tenant.update({ where: { id: ctx.tenantBId }, data: { isActive: false } });

      const login = await request(ctx, "/api/auth/login", {
        method: "POST",
        body: {
          username: ctx.usernameA,
          password: "Ci-Only-Password-2026!",
          tenantId: ctx.tenantAId,
          branchId: ctx.branchAId
        }
      });

      expect(login.status, JSON.stringify(login.body)).toBe(200);
      expect(login.body.user.role).toBe("ADMIN");
      expect(login.body.user.permissions).toContain("sales.invoice.create");
    } finally {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { role: originalUser.role } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { role: originalMembership.role }
      });
      await prisma.tenant.update({ where: { id: ctx.tenantBId }, data: { isActive: originalTenant.isActive } });
    }
  });

  it("rotates legacy refresh tokens without reusing a token issued in the same second", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");

    const login = await request(ctx, "/api/auth/login", {
      method: "POST",
      body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!" }
    });
    expect(login.status).toBe(200);
    expect(login.body.refreshToken).toBeTruthy();

    const originalToken = login.body.refreshToken as string;
    const originalHash = createHash("sha256").update(originalToken).digest("hex");
    const originalPayload = jwt.decode(originalToken) as { jti?: string };

    const rotated = await request(ctx, "/api/auth/refresh", {
      method: "POST",
      body: { refreshToken: originalToken }
    });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.body.refreshToken).toBeTruthy();

    const rotatedToken = rotated.body.refreshToken as string;
    const rotatedPayload = jwt.decode(rotatedToken) as { jti?: string };
    const rotatedHash = createHash("sha256").update(rotatedToken).digest("hex");

    expect(rotatedPayload.jti).toBeTruthy();
    expect(rotatedPayload.jti).not.toBe(originalPayload.jti);
    expect(await prisma.refreshToken.findUnique({ where: { token: originalHash } })).toBeNull();
    expect(await prisma.refreshToken.findUnique({ where: { token: rotatedHash } })).toMatchObject({
      userId: ctx.userAId,
      token: rotatedHash,
      revoked: false
    });
  });

  it("allows exactly one concurrent V1 refresh rotation and rejects replay", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalToken = AuthService.generateRefreshToken({ userId: ctx.userAId, tenantId: ctx.tenantAId });
    const originalHash = AuthService.hashRefreshToken(originalToken);
    await AuthService.createRefreshTokenRecord(ctx.userAId, originalToken);

    const responses = await Promise.all([
      request(ctx, "/api/v1/auth/refresh", { method: "POST", body: { refreshToken: originalToken } }),
      request(ctx, "/api/v1/auth/refresh", { method: "POST", body: { refreshToken: originalToken } })
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 401]);

    const winner = responses.find(response => response.status === 200)!;
    const replacementHash = AuthService.hashRefreshToken(winner.body.refreshToken as string);
    expect(await prisma.refreshToken.findUnique({ where: { token: originalHash } })).toMatchObject({ userId: ctx.userAId, revoked: true });
    expect(await prisma.refreshToken.findUnique({ where: { token: replacementHash } })).toMatchObject({ userId: ctx.userAId, token: replacementHash, revoked: false });
    expect(await prisma.session.findUnique({ where: { token: winner.body.accessToken } })).toBeTruthy();

    const replay = await request(ctx, "/api/v1/auth/refresh", { method: "POST", body: { refreshToken: originalToken } });
    expect(replay.status).toBe(401);
  });

  it("rolls back V1 token consumption when replacement refresh-token persistence fails", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalToken = AuthService.generateRefreshToken({ userId: ctx.userAId, tenantId: ctx.tenantAId });
    const originalHash = AuthService.hashRefreshToken(originalToken);
    await AuthService.createRefreshTokenRecord(ctx.userAId, originalToken);
    const safeUserId = ctx.userAId.replace(/[^0-9a-f-]/gi, "");

    try {
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_refresh_rotation_insert ON public.refresh_tokens");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_refresh_rotation_insert()");
      await prisma.$executeRawUnsafe(
        "CREATE FUNCTION public.ci_fail_refresh_rotation_insert() RETURNS trigger AS $$ " +
        "BEGIN IF NEW.\"userId\" = '" + safeUserId + "' THEN RAISE EXCEPTION 'forced refresh rotation insert failure'; END IF; " +
        "RETURN NEW; END; $$ LANGUAGE plpgsql"
      );
      await prisma.$executeRawUnsafe("CREATE TRIGGER ci_fail_refresh_rotation_insert BEFORE INSERT ON public.refresh_tokens FOR EACH ROW EXECUTE FUNCTION public.ci_fail_refresh_rotation_insert()");

      const response = await request(ctx, "/api/v1/auth/refresh", { method: "POST", body: { refreshToken: originalToken } });
      expect(response.status).toBe(500);
      expect(await prisma.refreshToken.findUnique({ where: { token: originalHash } })).toMatchObject({ userId: ctx.userAId, revoked: false });
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_refresh_rotation_insert ON public.refresh_tokens");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_refresh_rotation_insert()");
    }
  });

  it("rolls back V1 token consumption when replacement session persistence fails", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalToken = AuthService.generateRefreshToken({ userId: ctx.userAId, tenantId: ctx.tenantAId });
    const originalHash = AuthService.hashRefreshToken(originalToken);
    await AuthService.createRefreshTokenRecord(ctx.userAId, originalToken);
    const previousSessionCount = await prisma.session.count({ where: { userId: ctx.userAId } });
    const safeUserId = ctx.userAId.replace(/[^0-9a-f-]/gi, "");

    try {
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_refresh_session_insert ON public.sessions");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_refresh_session_insert()");
      await prisma.$executeRawUnsafe(
        "CREATE FUNCTION public.ci_fail_refresh_session_insert() RETURNS trigger AS $$ " +
        "BEGIN IF NEW.\"userId\" = '" + safeUserId + "' THEN RAISE EXCEPTION 'forced refresh session insert failure'; END IF; " +
        "RETURN NEW; END; $$ LANGUAGE plpgsql"
      );
      await prisma.$executeRawUnsafe("CREATE TRIGGER ci_fail_refresh_session_insert BEFORE INSERT ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.ci_fail_refresh_session_insert()");

      const response = await request(ctx, "/api/v1/auth/refresh", { method: "POST", body: { refreshToken: originalToken } });
      expect(response.status).toBe(500);
      expect(await prisma.refreshToken.findUnique({ where: { token: originalHash } })).toMatchObject({ userId: ctx.userAId, revoked: false });
      expect(await prisma.session.count({ where: { userId: ctx.userAId } })).toBe(previousSessionCount);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_refresh_session_insert ON public.sessions");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_refresh_session_insert()");
    }
  });

  it("persists legacy login and refresh access tokens as database sessions and revokes them on logout", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const login = await request(ctx, "/api/auth/login", {
      method: "POST",
      body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId }
    });
    expect(login.status, JSON.stringify(login.body)).toBe(200);

    const loginSession = await prisma.session.findUnique({ where: { token: login.body.accessToken } });
    expect(loginSession).toMatchObject({ userId: ctx.userAId, token: login.body.accessToken });
    expect(loginSession!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(loginSession!.expiresAt.getTime()).toBeLessThan(Date.now() + 4 * 60 * 60 * 1000 + 5000);

    const refreshed = await request(ctx, "/api/auth/refresh", {
      method: "POST",
      body: { refreshToken: login.body.refreshToken }
    });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    const refreshedSession = await prisma.session.findUnique({ where: { token: refreshed.body.accessToken } });
    expect(refreshedSession).toMatchObject({ userId: ctx.userAId, token: refreshed.body.accessToken });
    expect(refreshedSession!.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const logout = await request(ctx, "/api/auth/logout", {
      method: "POST",
      token: refreshed.body.accessToken,
      body: { refreshToken: refreshed.body.refreshToken }
    });
    expect(logout.status).toBe(200);
    expect(await prisma.session.findUnique({ where: { token: refreshed.body.accessToken } })).toBeNull();
    const refreshHash = createHash("sha256").update(refreshed.body.refreshToken).digest("hex");
    expect(await prisma.refreshToken.findUnique({ where: { token: refreshHash } })).toBeNull();
    const afterLogout = await request(ctx, "/api/auth/me", { token: refreshed.body.accessToken });
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.body.error).toBe("SESSION_REVOKED");
  });

  it("rejects legacy access tokens after user or tenant membership deactivation and rejects a foreign tenant claim", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalUser = await prisma.user.findUniqueOrThrow({
      where: { id: ctx.userAId }, select: { isActive: true }
    });
    const originalMembership = await prisma.tenantUser.findUniqueOrThrow({
      where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
      select: { isActive: true }
    });
    const login = await request(ctx, "/api/auth/login", {
      method: "POST",
      body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!", tenantId: ctx.tenantAId, branchId: ctx.branchAId }
    });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const valid = await request(ctx, "/api/auth/me", { token: login.body.accessToken });
    expect(valid.status).toBe(200);

    const foreignToken = jwt.sign({
      userId: ctx.userAId,
      username: ctx.usernameA,
      role: "ADMIN",
      tenantId: ctx.tenantBId
    }, getJwtSecret(), { algorithm: "HS256", expiresIn: "5m" });
    const foreignPayload = jwt.decode(foreignToken) as jwt.JwtPayload;
    await prisma.session.create({
      data: { userId: ctx.userAId, token: foreignToken, expiresAt: new Date(foreignPayload.exp! * 1000) }
    });

    try {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: false } });
      const disabledUser = await request(ctx, "/api/auth/me", { token: login.body.accessToken });
      expect(disabledUser.status).toBe(401);
      expect(disabledUser.body.error).toBe("ACCOUNT_DISABLED");

      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: true } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { isActive: false }
      });
      const disabledMembership = await request(ctx, "/api/auth/me", { token: login.body.accessToken });
      expect(disabledMembership.status).toBe(403);
      expect(disabledMembership.body.error).toBe("TENANT_MEMBERSHIP_REQUIRED");

      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { isActive: true }
      });
      const foreignTenant = await request(ctx, "/api/auth/me", { token: foreignToken });
      expect(foreignTenant.status).toBe(403);
      expect(foreignTenant.body.error).toBe("TENANT_MEMBERSHIP_REQUIRED");
    } finally {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: originalUser.isActive } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { isActive: originalMembership.isActive }
      });
      await prisma.session.deleteMany({ where: { token: foreignToken } });
    }
  });

  it("allows exactly one concurrent legacy refresh rotation and rejects replay", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const login = await request(ctx, "/api/auth/login", { method: "POST", body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!" } });
    expect(login.status).toBe(200);
    const originalToken = login.body.refreshToken as string;
    const originalHash = createHash("sha256").update(originalToken).digest("hex");

    const responses = await Promise.all([
      request(ctx, "/api/auth/refresh", { method: "POST", body: { refreshToken: originalToken } }),
      request(ctx, "/api/auth/refresh", { method: "POST", body: { refreshToken: originalToken } })
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 401]);

    const winner = responses.find(response => response.status === 200)!;
    const replacementHash = createHash("sha256").update(winner.body.refreshToken as string).digest("hex");
    expect(await prisma.refreshToken.findUnique({ where: { token: originalHash } })).toBeNull();
    expect(await prisma.refreshToken.findUnique({ where: { token: replacementHash } })).toMatchObject({ userId: ctx.userAId, token: replacementHash, revoked: false });

    const replay = await request(ctx, "/api/auth/refresh", { method: "POST", body: { refreshToken: originalToken } });
    expect(replay.status).toBe(401);
  });

  it("rolls back legacy refresh-token deletion when replacement persistence fails", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const login = await request(ctx, "/api/auth/login", { method: "POST", body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!" } });
    expect(login.status).toBe(200);
    const originalToken = login.body.refreshToken as string;
    const originalHash = createHash("sha256").update(originalToken).digest("hex");
    const safeUserId = ctx.userAId.replace(/[^0-9a-f-]/gi, "");

    try {
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_legacy_refresh_insert ON public.refresh_tokens");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_legacy_refresh_insert()");
      await prisma.$executeRawUnsafe(
        "CREATE FUNCTION public.ci_fail_legacy_refresh_insert() RETURNS trigger AS $$ " +
        "BEGIN IF NEW.\"userId\" = '" + safeUserId + "' THEN RAISE EXCEPTION 'forced legacy refresh insert failure'; END IF; " +
        "RETURN NEW; END; $$ LANGUAGE plpgsql"
      );
      await prisma.$executeRawUnsafe("CREATE TRIGGER ci_fail_legacy_refresh_insert BEFORE INSERT ON public.refresh_tokens FOR EACH ROW EXECUTE FUNCTION public.ci_fail_legacy_refresh_insert()");

      const response = await request(ctx, "/api/auth/refresh", { method: "POST", body: { refreshToken: originalToken } });
      expect(response.status).toBe(500);
      expect(await prisma.refreshToken.findUnique({ where: { token: originalHash } })).toMatchObject({ userId: ctx.userAId, token: originalHash, revoked: false });
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_legacy_refresh_insert ON public.refresh_tokens");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_legacy_refresh_insert()");
    }
  });

  it("rejects legacy login when branch membership is missing and does not recreate it", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");

    await prisma.branchUser.deleteMany({
      where: { userId: ctx.userAId, tenantId: ctx.tenantAId }
    });

    try {
      const login = await request(ctx, "/api/auth/login", {
        method: "POST",
        body: { username: ctx.usernameA, password: "Ci-Only-Password-2026!" }
      });

      expect(login.status).toBe(403);
      expect(login.body.error).toBe("BRANCH_MEMBERSHIP_REQUIRED");
      const membership = await prisma.branchUser.findFirst({
        where: { userId: ctx.userAId, tenantId: ctx.tenantAId, branchId: ctx.branchAId }
      });
      expect(membership).toBeNull();
    } finally {
      // Restore the shared fixture even when an assertion fails, so following
      // branch-context tests start with the membership they require.
      await prisma.branchUser.createMany({
        data: [{
          tenantId: ctx.tenantAId,
          branchId: ctx.branchAId,
          userId: ctx.userAId,
          isDefault: true
        }],
        skipDuplicates: true
      });
    }
  });

  it("resolves only the selected branch assigned to the authenticated tenant user", async () => {
    const ctx = getContext();

    const ownBranch = await request(ctx, "/api/auth/branch-context", { token: ctx.tokenA, branchId: ctx.branchAId });
    expect(ownBranch.status).toBe(200);
    expect(ownBranch.body.data.id).toBe(ctx.branchAId);
    expect(ownBranch.body.data.tenantId).toBe(ctx.tenantAId);

    const foreignBranch = await request(ctx, "/api/auth/branch-context", {
      token: ctx.tokenA,
      branchId: ctx.branchBId
    });
    expect(foreignBranch.status).toBe(403);
    expect(foreignBranch.body.error).toBe("BRANCH_MEMBERSHIP_REQUIRED");
  });

  it("lists only active branches explicitly assigned to the authenticated user", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const extraBranch = await prisma.branch.create({
      data: {
        tenantId: ctx.tenantAId,
        code: `A-EXTRA-${ctx.suffix}`,
        name: "CI Extra Assigned Branch",
        isActive: true
      }
    });
    try {
      await prisma.branchUser.create({
        data: {
          tenantId: ctx.tenantAId,
          branchId: extraBranch.id,
          userId: ctx.userAId,
          isDefault: false
        }
      });

      const response = await request(ctx, "/api/auth/branches", { token: ctx.tokenA });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const ids = (response.body.data || []).map((branch: any) => branch.id).sort();
      expect(ids).toEqual([ctx.branchAId, extraBranch.id].sort());
      expect(ids).not.toContain(ctx.branchBId);
    } finally {
      await prisma.branchUser.deleteMany({
        where: { tenantId: ctx.tenantAId, branchId: extraBranch.id, userId: ctx.userAId }
      });
      await prisma.branch.deleteMany({ where: { id: extraBranch.id } });
    }
  });

  it("recovers from a stale same-tenant branch selection when the user has one active membership", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const staleBranch = await prisma.branch.create({
      data: {
        tenantId: ctx.tenantAId,
        code: `STALE-${ctx.suffix}`,
        name: "Unassigned stale branch",
        isActive: true
      }
    });

    const recovered = await request(ctx, "/api/auth/branch-context", {
      token: ctx.tokenA,
      branchId: staleBranch.id
    });

    expect(recovered.status).toBe(200);
    expect(recovered.body.data.id).toBe(ctx.branchAId);
    expect(recovered.body.contextCorrected).toBe(true);
  });

  it("reconciles a missing stale branch ID only when exactly one active membership exists", async () => {
    const ctx = getContext();

    const recovered = await request(ctx, "/api/auth/branch-context", {
      token: ctx.tokenA,
      branchId: "deleted-stale-branch-id"
    });

    expect(recovered.status).toBe(200);
    expect(recovered.body.data.id).toBe(ctx.branchAId);
    expect(recovered.body.data.tenantId).toBe(ctx.tenantAId);
    expect(recovered.body.contextCorrected).toBe(true);
  });


  async function promoteFixtureUserToPlatformOwner(ctx: { userAId: string; usernameA: string; tenantAId: string }): Promise<string> {
    const { prisma } = await import("../database/prisma.js");
    await prisma.user.update({ where: { id: ctx.userAId }, data: { role: "PLATFORM_OWNER" } });
    const token = jwt.sign({
      userId: ctx.userAId,
      username: ctx.usernameA,
      role: "PLATFORM_OWNER",
      tenantId: ctx.tenantAId
    }, getJwtSecret(), { expiresIn: "5m" });
    const payload = jwt.decode(token) as jwt.JwtPayload;
    await prisma.session.create({
      data: { userId: ctx.userAId, token, expiresAt: new Date(payload.exp! * 1000) }
    });
    return token;
  }

  async function restoreFixtureAdmin(userId: string, token?: string): Promise<void> {
    const { prisma } = await import("../database/prisma.js");
    if (token) await prisma.session.deleteMany({ where: { userId, token } });
    await prisma.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
  }

  function restoreResetKey(original: string | undefined): void {
    if (original === undefined) delete process.env.ADMIN_RESET_KEY;
    else process.env.ADMIN_RESET_KEY = original;
  }

  it("rejects anonymous admin-reset requests with 401", async () => {
    const ctx = getContext();
    const response = await request(ctx, "/api/auth/admin-reset", {
      method: "POST",
      body: { userId: ctx.userAId, targetTenantId: ctx.tenantAId }
    });
    expect(response.status).toBe(401);
  });

  it("T-2: TENANT_ADMIN is denied with 403", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    await prisma.user.update({ where: { id: ctx.userAId }, data: { role: "TENANT_ADMIN" } });
    const tenantAdminToken = jwt.sign({
      userId: ctx.userAId,
      username: ctx.usernameA,
      role: "TENANT_ADMIN",
      tenantId: ctx.tenantAId
    }, getJwtSecret(), { expiresIn: "5m" });
    const tenantAdminPayload = jwt.decode(tenantAdminToken) as jwt.JwtPayload;
    await prisma.session.create({
      data: { userId: ctx.userAId, token: tenantAdminToken, expiresAt: new Date(tenantAdminPayload.exp! * 1000) }
    });
    try {
      const response = await request(ctx, "/api/auth/admin-reset", {
        method: "POST",
        token: tenantAdminToken,
        headers: { "x-reset-key": "irrelevant-for-role-denial" },
        body: { userId: ctx.userAId, targetTenantId: ctx.tenantAId }
      });
      expect(response.status).toBe(403);
      expect(await prisma.user.count({ where: { id: ctx.userAId } })).toBe(1);
    } finally {
      await restoreFixtureAdmin(ctx.userAId, tenantAdminToken);
    }
  });

  it("T-3: missing ADMIN_RESET_KEY fails closed with 503", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalKey = process.env.ADMIN_RESET_KEY;
    const actorToken = await promoteFixtureUserToPlatformOwner(ctx);
    delete process.env.ADMIN_RESET_KEY;
    try {
      const response = await request(ctx, "/api/auth/admin-reset", {
        method: "POST",
        token: actorToken,
        body: { userId: ctx.userBId, targetTenantId: ctx.tenantBId }
      });
      expect(response.status).toBe(503);
      expect(await prisma.user.count({ where: { id: ctx.userBId } })).toBe(1);
    } finally {
      restoreResetKey(originalKey);
      await restoreFixtureAdmin(ctx.userAId, actorToken);
    }
  });

  it("T-4: an incorrect reset key returns 401 and deletes nothing", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalKey = process.env.ADMIN_RESET_KEY;
    const actorToken = await promoteFixtureUserToPlatformOwner(ctx);
    process.env.ADMIN_RESET_KEY = "ci-admin-reset-key";
    try {
      const response = await request(ctx, "/api/auth/admin-reset", {
        method: "POST",
        token: actorToken,
        headers: { "x-reset-key": "incorrect-reset-key" },
        body: { userId: ctx.userBId, targetTenantId: ctx.tenantBId }
      });
      expect(response.status).toBe(401);
      expect(await prisma.user.count({ where: { id: ctx.userBId } })).toBe(1);
      expect(await prisma.auditLog.count({
        where: { userId: ctx.userAId, entity: "User", entityId: ctx.userBId }
      })).toBe(0);
    } finally {
      restoreResetKey(originalKey);
      await restoreFixtureAdmin(ctx.userAId, actorToken);
    }
  });

  it("T-5: cross-tenant reset requires the exact explicit targetTenantId", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalKey = process.env.ADMIN_RESET_KEY;
    const actorToken = await promoteFixtureUserToPlatformOwner(ctx);
    process.env.ADMIN_RESET_KEY = "ci-admin-reset-key";
    try {
      const missingTenant = await request(ctx, "/api/auth/admin-reset", {
        method: "POST",
        token: actorToken,
        headers: { "x-reset-key": "ci-admin-reset-key" },
        body: { userId: ctx.userBId }
      });
      expect(missingTenant.status).toBe(400);
      const wrongTenant = await request(ctx, "/api/auth/admin-reset", {
        method: "POST",
        token: actorToken,
        headers: { "x-reset-key": "ci-admin-reset-key" },
        body: { userId: ctx.userBId, targetTenantId: ctx.tenantAId }
      });
      expect(wrongTenant.status).toBe(403);
      expect(await prisma.user.count({ where: { id: ctx.userBId } })).toBe(1);
      expect(await prisma.auditLog.count({
        where: { userId: ctx.userAId, entity: "User", entityId: ctx.userBId }
      })).toBe(0);
    } finally {
      restoreResetKey(originalKey);
      await restoreFixtureAdmin(ctx.userAId, actorToken);
    }
  });

  it("T-6: a database failure rolls back RefreshToken deletion and leaves no AuditLog", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalKey = process.env.ADMIN_RESET_KEY;
    const actorToken = await promoteFixtureUserToPlatformOwner(ctx);
    process.env.ADMIN_RESET_KEY = "ci-admin-reset-key";
    const refreshToken = "ci-admin-reset-rollback-" + randomUUID();
    const targetAccessToken = jwt.sign({ userId: ctx.userBId, username: "target-user", role: "CASHIER", tenantId: ctx.tenantBId }, getJwtSecret(), { algorithm: "HS256", expiresIn: "5m" });
    const safeUserId = ctx.userBId.replace(/[^0-9a-f-]/gi, "");
    try {
      await AuthService.createSession(ctx.userBId, targetAccessToken);
      const previousSessionCount = await prisma.session.count({ where: { userId: ctx.userBId } });
      await prisma.refreshToken.create({
        data: { userId: ctx.userBId, token: refreshToken, expiresAt: new Date(Date.now() + 3600000) }
      });
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_admin_reset_delete ON public.users");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_admin_reset_delete()");
      await prisma.$executeRawUnsafe(
        "CREATE OR REPLACE FUNCTION public.ci_fail_admin_reset_delete() RETURNS trigger AS $$ " +
        "BEGIN IF OLD.id = '" + safeUserId + "' THEN RAISE EXCEPTION 'forced admin-reset regression failure'; END IF; " +
        "RETURN OLD; END; $$ LANGUAGE plpgsql"
      );
      await prisma.$executeRawUnsafe(
        "CREATE TRIGGER ci_fail_admin_reset_delete BEFORE DELETE ON public.users " +
        "FOR EACH ROW EXECUTE FUNCTION public.ci_fail_admin_reset_delete()"
      );
      const response = await request(ctx, "/api/auth/admin-reset", {
        method: "POST",
        token: actorToken,
        headers: { "x-reset-key": "ci-admin-reset-key" },
        body: { userId: ctx.userBId, targetTenantId: ctx.tenantBId }
      });
      expect(response.status).toBe(500);
      expect(await prisma.user.count({ where: { id: ctx.userBId } })).toBe(1);
      expect(await prisma.refreshToken.count({ where: { userId: ctx.userBId, token: refreshToken } })).toBe(1);
      expect(await prisma.session.count({ where: { userId: ctx.userBId } })).toBe(previousSessionCount);
      expect(await prisma.auditLog.count({
        where: { userId: ctx.userAId, entity: "User", entityId: ctx.userBId }
      })).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS ci_fail_admin_reset_delete ON public.users");
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS public.ci_fail_admin_reset_delete()");
      await prisma.refreshToken.deleteMany({ where: { userId: ctx.userBId, token: refreshToken } });
      await prisma.session.deleteMany({ where: { userId: ctx.userBId, token: targetAccessToken } });
      restoreResetKey(originalKey);
      await restoreFixtureAdmin(ctx.userAId, actorToken);
    }
  });

  it("T-1: PLATFORM_OWNER with the correct key deletes by userId and writes an AuditLog", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalKey = process.env.ADMIN_RESET_KEY;
    const actorToken = await promoteFixtureUserToPlatformOwner(ctx);
    process.env.ADMIN_RESET_KEY = "ci-admin-reset-key";
    const targetAccessToken = jwt.sign({ userId: ctx.userBId, username: "target-user", role: "CASHIER", tenantId: ctx.tenantBId }, getJwtSecret(), { algorithm: "HS256", expiresIn: "5m" });
    try {
      await AuthService.createSession(ctx.userBId, targetAccessToken);
      await prisma.refreshToken.create({
        data: {
          userId: ctx.userBId,
          token: "ci-admin-reset-" + randomUUID(),
          expiresAt: new Date(Date.now() + 3600000)
        }
      });
      const response = await request(ctx, "/api/auth/admin-reset", {
        method: "POST",
        token: actorToken,
        headers: { "x-reset-key": "ci-admin-reset-key" },
        body: { userId: ctx.userBId, targetTenantId: ctx.tenantBId }
      });
      expect(response.status).toBe(200);
      expect(response.body.deletedCount).toBe(1);
      expect(response.body.userId).toBe(ctx.userBId);
      expect(await prisma.user.count({ where: { id: ctx.userBId } })).toBe(0);
      expect(await prisma.refreshToken.count({ where: { userId: ctx.userBId } })).toBe(0);
      expect(await prisma.session.count({ where: { userId: ctx.userBId } })).toBe(0);
      const audit = await prisma.auditLog.findFirst({
        where: {
          userId: ctx.userAId,
          action: "DELETE",
          entity: "User",
          entityId: ctx.userBId,
          tenantId: ctx.tenantBId
        },
        orderBy: { timestamp: "desc" }
      });
      expect(audit).toBeTruthy();
      expect(audit?.ipAddress).toBeTruthy();
      expect(JSON.parse(audit!.before!)).toMatchObject({
        userId: ctx.userBId,
        tenantId: ctx.tenantBId
      });
      expect(JSON.parse(audit!.after!)).toMatchObject({
        deleted: true,
        targetTenantId: ctx.tenantBId,
        actorUserId: ctx.userAId
      });
    } finally {
      restoreResetKey(originalKey);
      await restoreFixtureAdmin(ctx.userAId, actorToken);
    }
  });


  it("stores V1 refresh tokens only as SHA-256 hashes and rotates using the submitted raw token", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const rawRefreshToken = jwt.sign(
      { userId: ctx.userAId, tenantId: ctx.tenantAId, jti: randomUUID() },
      getJwtRefreshSecret(),
      { expiresIn: "7d", algorithm: "HS256" }
    );
    const tokenHash = createHash("sha256").update(rawRefreshToken).digest("hex");

    await AuthService.createRefreshTokenRecord(ctx.userAId, rawRefreshToken);

    expect(await prisma.refreshToken.findUnique({ where: { token: rawRefreshToken } })).toBeNull();
    expect(await prisma.refreshToken.findUnique({ where: { token: tokenHash } })).toMatchObject({
      userId: ctx.userAId,
      token: tokenHash,
      revoked: false
    });

    const response = await request(ctx, "/api/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: rawRefreshToken }
    });
    expect(response.status).toBe(200);
    expect(response.body.refreshToken).toBeTruthy();

    const rotatedPayload = jwt.decode(response.body.refreshToken) as jwt.JwtPayload;
    const originalPayload = jwt.decode(rawRefreshToken) as jwt.JwtPayload;
    expect(rotatedPayload.jti).toBeTruthy();
    expect(rotatedPayload.jti).not.toBe(originalPayload.jti);

    const rotatedHash = createHash("sha256").update(response.body.refreshToken).digest("hex");
    expect(await prisma.refreshToken.findUnique({ where: { token: tokenHash } })).toMatchObject({ revoked: true });
    expect(await prisma.refreshToken.findUnique({ where: { token: response.body.refreshToken } })).toBeNull();
    expect(await prisma.refreshToken.findUnique({ where: { token: rotatedHash } })).toMatchObject({
      userId: ctx.userAId,
      token: rotatedHash,
      revoked: false
    });
  });


  it("rejects inactive users and inactive tenant memberships from both legacy branch context endpoints", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalUser = await prisma.user.findUniqueOrThrow({
      where: { id: ctx.userAId }, select: { isActive: true }
    });
    const originalMembership = await prisma.tenantUser.findUniqueOrThrow({
      where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
      select: { isActive: true }
    });

    try {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: false } });
      for (const path of ["/api/auth/branch-context", "/api/auth/branches"]) {
        const response = await request(ctx, path, { token: ctx.tokenA });
        expect(response.status, path + ": " + JSON.stringify(response.body)).toBe(403);
        expect(response.body.error).toBe("ACCOUNT_DISABLED");
      }

      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: true } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { isActive: false }
      });
      for (const path of ["/api/auth/branch-context", "/api/auth/branches"]) {
        const response = await request(ctx, path, { token: ctx.tokenA });
        expect(response.status, path + ": " + JSON.stringify(response.body)).toBe(403);
        expect(response.body.error).toBe("TENANT_MEMBERSHIP_REQUIRED");
      }
    } finally {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: originalUser.isActive } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { isActive: originalMembership.isActive }
      });
    }
  });

  it("revalidates the live User and TenantUser state on /api/v1/auth/me", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const originalUser = await prisma.user.findUniqueOrThrow({
      where: { id: ctx.userAId }, select: { isActive: true }
    });
    const originalMembership = await prisma.tenantUser.findUniqueOrThrow({
      where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
      select: { isActive: true }
    });

    try {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: false } });
      const disabledUser = await request(ctx, "/api/v1/auth/me", { token: ctx.tokenA });
      expect(disabledUser.status).toBe(403);
      expect(disabledUser.body.error).toBe("ACCOUNT_SUSPENDED");

      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: true } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { isActive: false }
      });
      const disabledMembership = await request(ctx, "/api/v1/auth/me", { token: ctx.tokenA });
      expect(disabledMembership.status).toBe(403);
      expect(disabledMembership.body.error).toBe("TENANT_ACCESS_DENIED");
    } finally {
      await prisma.user.update({ where: { id: ctx.userAId }, data: { isActive: originalUser.isActive } });
      await prisma.tenantUser.update({
        where: { tenantId_userId: { tenantId: ctx.tenantAId, userId: ctx.userAId } },
        data: { isActive: originalMembership.isActive }
      });
    }
  });

  it("rejects HS384 legacy refresh tokens even when their hashed token record exists", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const rawToken = jwt.sign(
      { userId: ctx.userAId, tenantId: ctx.tenantAId, jti: randomUUID() },
      getJwtRefreshSecret(),
      { algorithm: "HS384", expiresIn: "5m" }
    );
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");

    await prisma.refreshToken.create({
      data: { userId: ctx.userAId, token: tokenHash, expiresAt: new Date(Date.now() + 300000) }
    });
    try {
      const response = await request(ctx, "/api/auth/refresh", {
        method: "POST",
        body: { refreshToken: rawToken }
      });
      expect(response.status).toBe(401);
      expect(await prisma.refreshToken.findUnique({ where: { token: tokenHash } })).toMatchObject({
        revoked: false
      });
    } finally {
      await prisma.refreshToken.deleteMany({ where: { token: tokenHash } });
    }
  });

  it("validates legacy refresh payloads strictly and rate-limits repeated requests", async () => {
    const ctx = getContext();
    const statuses: number[] = [];
    for (let index = 0; index < 35; index += 1) {
      const response = await request(ctx, "/api/auth/refresh", {
        method: "POST",
        body: { refreshToken: "invalid-token", unexpected: true }
      });
      statuses.push(response.status);
    }
    expect(statuses).toContain(400);
    expect(statuses).toContain(429);
    expect(statuses.every((status) => status === 400 || status === 429)).toBe(true);
  });

});
