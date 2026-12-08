// apps/api/src/modules/auth/auth.middleware.ts
import { Request, Response, NextFunction } from "express";
import { AuthService } from "./auth.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AuthorizationService } from "../../../../../server/services/rbac/authorization.service.js";
import type { UserIdentityContext } from "../../../../../server/services/rbac/types.js";

export interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    username: string;
    role: string;
    tenantId?: string;
    branchId?: string;
  };
}

/**
 * Standard V1 JWT authenticator. The token carries a tenant-bound identity;
 * permission checks below always re-resolve persisted membership and overrides.
 */
export async function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void | Response> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "رمز الدخول مفقود أو غير صالح." });
    }

    const token = authHeader.split(" ")[1];
    if (!token) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "رمز الدخول مفقود أو غير صالح." });
    }

    const decoded = AuthService.verifyAccessToken(token);
    if (!decoded.userId || !decoded.tenantId) {
      return res.status(401).json({ error: "INVALID_TOKEN", message: "سياق هوية المؤسسة غير مكتمل." });
    }

    req.user = {
      userId: decoded.userId,
      username: decoded.username,
      role: decoded.role,
      tenantId: decoded.tenantId,
      ...(decoded.branchId ? { branchId: decoded.branchId } : {})
    };
    return next();
  } catch (err: any) {
    AuditService.logFailedAuth(req.ip || "unknown", `Verification error: ${err.message}`)
      .catch((auditErr) => console.error("[Auth Middleware] Audit Log Failed:", auditErr));
    return res.status(401).json({ error: "UNAUTHORIZED", message: "جلسة العمل متهالكة أو منتهية. يرجى تسجيل الدخول مجدداً." });
  }
}

/**
 * V1 authorization is server-authoritative: tenant membership, current role,
 * branch membership, role grants, and user DENY overrides are resolved on each
 * request by AuthorizationService. This facade never authorizes from JWT role.
 */
export function requirePermission(permission: string) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void | Response> => {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "يرجى إرسال الترويسة الصحيحة وتوفير رمز هوية نشط." });
    }

    const tenantId = req.user.tenantId;
    if (!tenantId) {
      return res.status(403).json({ error: "TENANT_REQUIRED", message: "سياق المؤسسة مطلوب." });
    }

    const branchId =
      (typeof req.headers["x-branch-id"] === "string" ? req.headers["x-branch-id"] : undefined) ||
      (typeof req.params?.branchId === "string" ? req.params.branchId : undefined) ||
      (typeof req.query?.branchId === "string" ? req.query.branchId : undefined) ||
      (typeof req.body?.branchId === "string" ? req.body.branchId : undefined) ||
      req.user.branchId;

    const userContext: UserIdentityContext = {
      userId: req.user.userId,
      username: req.user.username,
      tenantId,
      branchId,
      isActive: true
    };

    let authorized = false;
    try {
      authorized = await AuthorizationService.can(userContext, permission, { tenantId, branchId });
    } catch (error) {
      console.error("[V1 Auth] Authorization verification failed closed:", error);
    }

    if (!authorized) {
      AuditService.log({
        userId: req.user.userId,
        tenantId,
        action: "FORBIDDEN_ATTEMPT" as any,
        entity: "PermissionGuard",
        entityId: permission,
        after: JSON.stringify({ event: "FORBIDDEN_ATTEMPT", requiredPermission: permission, branchId }),
        ipAddress: req.ip
      }).catch((auditErr) => console.error("[V1 Auth] Audit Log Failed:", auditErr));

      return res.status(403).json({
        error: "FORBIDDEN",
        message: `عفواً، لا يملك حسابك الصلاحية المطلوبة: [${permission}]`,
        requiredPermission: permission
      });
    }

    return next();
  };
}
