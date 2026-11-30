// apps/api/src/modules/auth/auth.controller.ts
import { Response } from "express";
import { AuthenticatedRequest } from "./auth.middleware.js";
import { AuthService } from "./auth.service.js";
import jwt from "jsonwebtoken";
import { AuditService } from "../audit/audit.service.js";
import { prisma } from "../../../../../server/database/prisma.js";
import { LoginAttemptAuditError, LoginAttemptStoreError, recordFailedLoginAttempt, releaseLoginAttempt } from "../../../../../server/security/loginAttemptGuard.js";

type BranchResolution =
  | { branchId: string }
  | { status: number; error: string };

async function resolveActiveBranchMembership(
  userId: string,
  tenantId: string,
  requestedBranchId?: string | null,
): Promise<BranchResolution> {
  const selectedBranchId = requestedBranchId?.trim();
  if (selectedBranchId) {
    const membership = await prisma.branchUser.findFirst({
      where: { userId, tenantId, branchId: selectedBranchId },
      select: { branchId: true },
    });
    if (!membership) return { status: 403, error: "BRANCH_MEMBERSHIP_REQUIRED" };

    const branch = await prisma.branch.findFirst({
      where: { id: membership.branchId, tenantId, isActive: true },
      select: { id: true },
    });
    if (!branch) return { status: 403, error: "BRANCH_INACTIVE" };
    return { branchId: branch.id };
  }

  const memberships = await prisma.branchUser.findMany({
    where: { userId, tenantId },
    select: { branchId: true, isDefault: true },
  });
  const branchIds = [...new Set(memberships.map((membership) => membership.branchId))];
  const activeBranches = branchIds.length
    ? await prisma.branch.findMany({
        where: { id: { in: branchIds }, tenantId, isActive: true },
        select: { id: true },
      })
    : [];
  const activeBranchIds = new Set(activeBranches.map((branch) => branch.id));
  const activeMemberships = memberships.filter((membership) => activeBranchIds.has(membership.branchId));
  const defaults = activeMemberships.filter((membership) => membership.isDefault);

  if (defaults.length === 1) return { branchId: defaults[0]!.branchId };
  if (defaults.length === 0 && activeMemberships.length === 1) {
    return { branchId: activeMemberships[0]!.branchId };
  }
  if (activeMemberships.length > 1 || defaults.length > 1) {
    return { status: 409, error: "BRANCH_SELECTION_REQUIRED" };
  }
  return { status: 403, error: "BRANCH_MEMBERSHIP_REQUIRED" };
}

export class AuthController {
  /**
   * Safe login execution with tenant isolation and audit logging.
   */
  static async login(req: AuthenticatedRequest, res: Response) {
    try {
      const { username, password, tenantId: requestedTenantId } = req.body;

      const user = await prisma.user.findUnique({
        where: { username },
        include: {
          tenantUsers: {
            include: { tenant: true }
          }
        }
      });

      // 🚨 فحص أمني: لا نكشف إن كان المستخدم موجوداً أو لا
      if (!user || user.passwordHash === "") {
        await recordFailedLoginAttempt(username, req.ip);
        return res.status(401).json({ error: "INVALID_CREDENTIALS", message: "خطأ في اسم المستخدم أو كلمة المرور." });
      }

      const isValid = await AuthService.verifyPassword(password, user.passwordHash);
      if (!isValid) {
        // نحتاج لمعرفة المؤسسة لتسجيل الفشل بدقة (نستخدم الأولى كاحتياط)
        const fallbackTenantId = user.tenantUsers[0]?.tenantId;
        await recordFailedLoginAttempt(username, req.ip, user.id, fallbackTenantId);
        return res.status(401).json({ error: "INVALID_CREDENTIALS", message: "خطأ في اسم المستخدم أو كلمة المرور." });
      }

      // Release the failed-attempt reservation immediately after password verification.
      await releaseLoginAttempt(req);

      if (!user.isActive) {
        return res.status(403).json({ error: "ACCOUNT_SUSPENDED", message: "حساب المستخدم معطل حالياً." });
      }

      // Resolve tenant explicitly. A multi-tenant account must select its tenant;
      // never silently bind a login to the first database row.
      const activeTenantMemberships = user.tenantUsers.filter((membership) => membership.tenant.isActive);
      let activeTenantId: string | undefined;
      if (requestedTenantId) {
        const membership = activeTenantMemberships.find((entry) => entry.tenantId === requestedTenantId);
        if (!membership) {
          return res.status(403).json({ error: "TENANT_ACCESS_DENIED", message: "لا تملك صلاحية الوصول لهذه المؤسسة." });
        }
        activeTenantId = membership.tenantId;
      } else if (activeTenantMemberships.length === 1) {
        activeTenantId = activeTenantMemberships[0]!.tenantId;
      } else if (activeTenantMemberships.length > 1) {
        return res.status(409).json({ error: "TENANT_SELECTION_REQUIRED" });
      }

      if (!activeTenantId) {
        return res.status(403).json({ error: "NO_ACTIVE_TENANT", message: "لا يوجد حساب مؤسسة نشط لهذا المستخدم." });
      }

      const branchResolution = await resolveActiveBranchMembership(user.id, activeTenantId, req.body.branchId);
      if (!("branchId" in branchResolution)) {
        return res.status(branchResolution.status).json({ error: branchResolution.error });
      }
      const branchId = branchResolution.branchId;

      // Explicit payload prevents passwordHash leakage and binds both tenant and branch.
      const tokenPayload = {
        userId: user.id,
        username: user.username,
        role: user.role,
        tenantId: activeTenantId,
        branchId
      };

      const accessToken = AuthService.generateAccessToken(tokenPayload);
      const refreshToken = AuthService.generateRefreshToken(tokenPayload);

      // Persist active sessions
      await AuthService.createSession(user.id, accessToken, req.ip, req.headers["user-agent"]);
      await AuthService.createRefreshTokenRecord(user.id, refreshToken);

      // ✅ تسجيل النجاح مع الـ tenantId الصحيح
      await AuditService.logLoginAttempt(activeTenantId, user.id, username, "SUCCESS", req.ip);

      return res.json({
        success: true,
        accessToken,
        refreshToken,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          tenantId: activeTenantId,
          branchId
        }
      });
    } catch (err: any) {
      console.error("[AUTH] Login error:", err);
      if (err instanceof LoginAttemptAuditError || err instanceof LoginAttemptStoreError) {
        return res.status(503).json({
          error: "AUTH_TEMPORARILY_UNAVAILABLE",
          message: "تعذر تسجيل محاولة الدخول بأمان. يرجى المحاولة لاحقاً."
        });
      }
      return res.status(500).json({ 
        error: "INTERNAL_ERROR", 
        message: process.env.NODE_ENV === 'production' ? "خطأ داخلي في الخادم." : err.message 
      });
    }
  }

  /**
   * Refreshes access token with valid rotation.
   */
  static async refresh(req: AuthenticatedRequest, res: Response) {
    try {
      const { refreshToken } = req.body;
      if (!refreshToken) {
        return res.status(400).json({ error: "REFRESH_TOKEN_REQUIRED", message: "رمز التحديث مطلوب." });
      }

      let decoded;
      try {
        decoded = AuthService.verifyRefreshToken(refreshToken);
      } catch (err) {
        if (err instanceof jwt.JsonWebTokenError) {
          return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "رمز التحديث غير صالح أو منتهي الصلاحية." });
        }
        throw err;
      }

      const refreshTokenHash = AuthService.hashRefreshToken(refreshToken);
      const record = await prisma.refreshToken.findUnique({
        where: { token: refreshTokenHash }
      });

      if (!record || record.revoked || record.expiresAt < new Date()) {
        return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "رمز التحديث تالف أو ملغى أو منتهي الصلاحية." });
      }
      if (typeof decoded.userId !== "string" || !decoded.userId || record.userId !== decoded.userId) {
        return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "مالك رمز التحديث غير مطابق للسجل المحفوظ." });
      }

      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        include: { tenantUsers: { include: { tenant: true } } }
      });

      if (!user || !user.isActive) {
        return res.status(401).json({ error: "USER_INACTIVE", message: "لم يعد حساب المستخدم المرتبط نشطاً." });
      }

      const activeTenantMemberships = user.tenantUsers.filter((membership) => membership.tenant.isActive);
      const tokenTenantId = typeof decoded.tenantId === "string" ? decoded.tenantId.trim() : "";
      let activeTenantId: string | undefined;
      if (tokenTenantId) {
        activeTenantId = activeTenantMemberships.find((membership) => membership.tenantId === tokenTenantId)?.tenantId;
      } else if (activeTenantMemberships.length === 1) {
        // Legacy refresh tokens without tenantId are safe only for single-tenant accounts.
        activeTenantId = activeTenantMemberships[0]!.tenantId;
      }
      if (!activeTenantId) {
        return res.status(403).json({ error: "TENANT_MEMBERSHIP_REQUIRED" });
      }

      const requestedBranchId = String(req.headers["x-branch-id"] || decoded.branchId || "").trim() || null;
      const branchResolution = await resolveActiveBranchMembership(user.id, activeTenantId, requestedBranchId);
      if (!("branchId" in branchResolution)) {
        return res.status(branchResolution.status).json({ error: branchResolution.error });
      }
      const branchId = branchResolution.branchId;

      const tokenPayload = {
        userId: user.id,
        username: user.username,
        role: user.role,
        tenantId: activeTenantId,
        branchId
      };

      const newAccessToken = AuthService.generateAccessToken(tokenPayload);
      
      // Consume the old token and persist both replacement credentials atomically.
      const newRefreshToken = AuthService.generateRefreshToken(tokenPayload);
      const rotationSucceeded = await prisma.$transaction(async (tx) => {
        const consumed = await tx.refreshToken.updateMany({
          where: {
            token: refreshTokenHash,
            revoked: false,
            expiresAt: { gt: new Date() }
          },
          data: { revoked: true }
        });

        // A concurrent request may have consumed the same token while this
        // request was validating the user and tenant context.
        if (consumed.count !== 1) return false;

        await AuthService.createRefreshTokenRecord(user.id, newRefreshToken, tx);
        await AuthService.createSession(user.id, newAccessToken, req.ip, req.headers["user-agent"], tx);
        return true;
      });

      if (!rotationSucceeded) {
        return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "رمز التحديث مستخدم أو ملغى أو منتهي الصلاحية." });
      }

      return res.json({
        success: true,
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        user: { id: user.id, username: user.username, role: user.role, tenantId: activeTenantId, branchId }
      });
    } catch (err: any) {
      console.error("[AUTH] Refresh operation failed:", err);
      return res.status(500).json({
        error: "INTERNAL_ERROR",
        message: "تعذر تحديث الجلسة حالياً."
      });
    }
  }

  /**
   * Logs out and terminates running sessions.
   */
  static async logout(req: AuthenticatedRequest, res: Response) {
    try {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        const token = authHeader.split(" ")[1];
        if (token) {
          await AuthService.revokeSession(token);
        }
      }

      const { refreshToken } = req.body;
      if (refreshToken) {
        await AuthService.revokeRefreshToken(refreshToken);
      }

      if (req.user) {
        // ✅ إصلاح: القيمة الصحيحة من الـ Enum + إضافة tenantId و ip
        // (ملاحظة: JSON.stringify و USER_LOGIN سيتم تعديلهما لاحقاً عند تحديث الـ Audit Schema)
        await AuditService.log({
          tenantId: (req.user as any).tenantId || "SYSTEM",
          userId: req.user.userId,
          action: "USER_LOGIN", 
          entity: "User",
          entityId: req.user.userId,
          after: JSON.stringify({ event: "LOGOUT", message: "Sessions invalidated cleanly" }),
          ipAddress: req.ip
        });
      }

      return res.json({ success: true, message: "تم تسجيل الخروج بنجاح وتدمير الرموز المفتوحة." });
    } catch (err: any) {
      console.error("[AUTH] Logout error:", err);
      return res.status(500).json({ 
        error: "INTERNAL_ERROR", 
        message: process.env.NODE_ENV === 'production' ? "خطأ داخلي." : err.message 
      });
    }
  }

  /**
   * Retrieves active identity context.
   */
  static me(req: AuthenticatedRequest, res: Response) {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "جلسة العمل مفقودة." });
    }
    return res.json({
      success: true,
      user: {
        id: req.user.userId,
        username: req.user.username,
        role: req.user.role,
        tenantId: (req.user as any).tenantId,
        branchId: (req.user as any).branchId,
      }
    });
  }
}
