// apps/api/src/modules/auth/auth.controller.ts
import { Response } from "express";
import { AuthenticatedRequest } from "./auth.middleware.js";
import { AuthService } from "./auth.service.js";
import { resolveAuthenticatedRole } from "../../../../../server/services/auth/tenant-session-role.js";
import { Role } from "@prisma/client";
import jwt from "jsonwebtoken";
import { AuditService } from "../audit/audit.service.js";
import { prisma } from "../../../../../server/database/prisma.js";
import { LoginAttemptAuditError, LoginAttemptStoreError, recordFailedLoginAttempt, releaseLoginAttempt } from "../../../../../server/security/loginAttemptGuard.js";

export class AuthController {
  /**
   * Safe login execution with tenant isolation and audit logging.
   */
  static async login(req: AuthenticatedRequest, res: Response) {
    try {
      const { username, password, tenantId: requestedTenantId, branchId: requestedBranchId } = req.body;

      const user = await prisma.user.findUnique({
        where: { username },
        include: {
          tenantUsers: {
            where: { isActive: true },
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

      // 🚨 إصلاح جوهري: تحديد المؤسسة (Tenant) التي سيدخل بها المستخدم
      let activeTenantId: string | undefined;
      if (requestedTenantId) {
        // التحقق أن المستخدم فعلاً عضو في المؤسسة المطلوبة
        const membership = user.tenantUsers.find(tu => tu.tenantId === requestedTenantId && tu.tenant.isActive);
        if (!membership) {
          return res.status(403).json({ error: "TENANT_ACCESS_DENIED", message: "لا تملك صلاحية الوصول لهذه المؤسسة." });
        }
        activeTenantId = membership.tenantId;
      } else {
        const activeMemberships = user.tenantUsers.filter(tu => tu.tenant.isActive);
        if (activeMemberships.length !== 1) {
          return res.status(403).json({
            error: activeMemberships.length ? "TENANT_SELECTION_REQUIRED" : "NO_ACTIVE_TENANT",
            message: activeMemberships.length ? "يرجى تحديد المؤسسة المطلوبة لتسجيل الدخول." : "لا يوجد حساب مؤسسة نشط لهذا المستخدم."
          });
        }
        activeTenantId = activeMemberships[0]?.tenantId;
      }

      if (!activeTenantId) {
        return res.status(403).json({ error: "NO_ACTIVE_TENANT", message: "لا يوجد حساب مؤسسة نشط لهذا المستخدم." });
      }

      const selectedMembership = user.tenantUsers.find(tu => tu.tenantId === activeTenantId && tu.tenant.isActive);
      if (!selectedMembership) {
        return res.status(403).json({ error: "TENANT_ACCESS_DENIED", message: "عضوية المؤسسة غير نشطة أو غير موجودة." });
      }
      const activeMembershipCount = user.tenantUsers.filter(tu => tu.tenant.isActive).length;
      const authenticatedRole = resolveAuthenticatedRole(user.role, selectedMembership.role, activeMembershipCount);
      if (!authenticatedRole) {
        return res.status(403).json({ error: "TENANT_ROLE_INVALID", message: "دور عضوية المؤسسة غير صالح." });
      }

      let activeBranchId: string | undefined;
      const branchMemberships = await prisma.branchUser.findMany({
        where: { userId: user.id, tenantId: activeTenantId, branch: { isActive: true } },
        select: { branchId: true, isDefault: true }
      });
      if (requestedBranchId) {
        const selectedBranch = branchMemberships.find(item => item.branchId === requestedBranchId);
        if (!selectedBranch) {
          return res.status(403).json({ error: "BRANCH_ACCESS_DENIED", message: "لا تملك عضوية نشطة في الفرع المحدد." });
        }
        activeBranchId = selectedBranch.branchId;
      } else if (branchMemberships.length === 1) {
        activeBranchId = branchMemberships[0]?.branchId;
      } else if (branchMemberships.length > 1) {
        const defaultBranches = branchMemberships.filter(item => item.isDefault);
        if (defaultBranches.length !== 1) {
          return res.status(403).json({ error: "BRANCH_SELECTION_REQUIRED", message: "يرجى تحديد الفرع المطلوب لتسجيل الدخول." });
        }
        activeBranchId = defaultBranches[0]?.branchId;
      }

      // V1 identity is resolved from the selected active membership, never User.role alone.
      const tokenPayload = {
        userId: user.id,
        username: user.username,
        role: authenticatedRole as Role,
        tenantId: activeTenantId,
        ...(activeBranchId ? { branchId: activeBranchId } : {})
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
          role: authenticatedRole,
          tenantId: activeTenantId,
          branchId: activeBranchId ?? null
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

      if (!record || record.userId !== decoded.userId || record.revoked || record.expiresAt < new Date()) {
        return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "رمز التحديث تالف أو ملغى أو منتهي الصلاحية." });
      }

      // جلب المستخدم مع مؤسساته
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        include: { tenantUsers: { where: { isActive: true }, include: { tenant: true } } }
      });

      if (!user || !user.isActive) {
        return res.status(401).json({ error: "USER_INACTIVE", message: "لم يعد حساب المستخدم المرتبط نشطاً." });
      }

      // Refresh is bound to the tenant embedded in the original signed token.
      // Never fall back to the user's first tenant or migrate a token across tenants.
      const activeTenantId = typeof decoded.tenantId === "string" ? decoded.tenantId : undefined;
      if (!activeTenantId) {
        return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "رمز التحديث لا يحتوي على سياق مؤسسة صالح." });
      }
      const selectedMembership = user.tenantUsers.find(tu => tu.tenantId === activeTenantId && tu.tenant.isActive);
      if (!selectedMembership) {
        return res.status(403).json({ error: "TENANT_ACCESS_DENIED", message: "عضوية المؤسسة المرتبطة بالجلسة لم تعد نشطة." });
      }
      const activeMembershipCount = user.tenantUsers.filter(tu => tu.tenant.isActive).length;
      const authenticatedRole = resolveAuthenticatedRole(user.role, selectedMembership.role, activeMembershipCount);
      if (!authenticatedRole) {
        return res.status(403).json({ error: "TENANT_ROLE_INVALID", message: "دور عضوية المؤسسة غير صالح." });
      }

      const branchId = typeof (decoded as any).branchId === "string" ? (decoded as any).branchId : undefined;
      if (branchId) {
        const branchMembership = await prisma.branchUser.findFirst({
          where: { userId: user.id, tenantId: activeTenantId, branchId, branch: { isActive: true } },
          select: { branchId: true }
        });
        if (!branchMembership) {
          return res.status(403).json({ error: "BRANCH_ACCESS_DENIED", message: "عضوية الفرع المرتبطة بالجلسة لم تعد نشطة." });
        }
      }

      const tokenPayload = {
        userId: user.id,
        username: user.username,
        role: authenticatedRole as Role,
        tenantId: activeTenantId,
        ...(branchId ? { branchId } : {})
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
        refreshToken: newRefreshToken // ✅ تم عكس الرمز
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
  static async me(req: AuthenticatedRequest, res: Response) {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "جلسة العمل مفقودة." });
    }

    const userId = req.user.userId;
    const tenantId = typeof req.user.tenantId === "string" ? req.user.tenantId.trim() : "";
    if (!userId || !tenantId) {
      return res.status(403).json({ error: "TRUSTED_AUTH_CONTEXT_REQUIRED" });
    }

    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, username: true, isActive: true }
      });
      if (!user) {
        return res.status(401).json({ error: "USER_NOT_FOUND", message: "جلسة المستخدم غير صالحة." });
      }
      if (!user.isActive) {
        return res.status(403).json({ error: "ACCOUNT_SUSPENDED", message: "حساب المستخدم معطل حالياً." });
      }

      const membership = await prisma.tenantUser.findFirst({
        where: {
          userId,
          tenantId,
          isActive: true,
          tenant: { isActive: true }
        },
        select: { id: true }
      });
      if (!membership) {
        return res.status(403).json({ error: "TENANT_ACCESS_DENIED", message: "عضوية المؤسسة غير نشطة أو غير موجودة." });
      }

      res.setHeader("Cache-Control", "private, no-store");
      return res.json({
        success: true,
        user: {
          id: user.id,
          username: user.username,
          role: req.user.role,
          tenantId,
          branchId: req.user.branchId ?? null
        }
      });
    } catch {
      return res.status(503).json({ error: "AUTHORIZATION_CONTEXT_UNAVAILABLE", message: "تعذر التحقق من حالة الحساب وعضوية المؤسسة." });
    }
  }
}
