// server/middleware/permission.middleware.ts
import { Request, Response, NextFunction } from "express";
import { AuthenticatedRequest } from "./auth.middleware.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { UserIdentityContext } from "../services/rbac/types.js";
import { resolveLockPermission, type InvoicePermissionAction } from "../services/rbac/route-permission.policy.js";
import { authorizeInvoiceTypePermission } from "../services/rbac/route-permission.authorizer.js";

export function requireAnyPermission(permissions: string[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) { res.status(401).json({ error: "UNAUTHORIZED" }); return; }
    if (!Array.isArray(permissions) || permissions.length === 0) { res.status(403).json({ error: "PERMISSION_DENIED" }); return; }
    const role = String(authReq.user.role);
    const platformOwner = role === "PLATFORM_OWNER" || role === "SUPER_ADMIN";
    const headerTenant = typeof req.headers["x-tenant-id"] === "string" ? req.headers["x-tenant-id"].trim() : undefined;
    const tenantId = authReq.user.tenantId || (platformOwner ? headerTenant : undefined);
    if (!tenantId && !platformOwner) { res.status(403).json({ error: "TENANT_REQUIRED" }); return; }
    const branchId = (req.headers["x-branch-id"] as string) ||
      (typeof req.query?.branchId === "string" ? req.query.branchId : undefined) ||
      (req.body && req.body.branchId) || authReq.user.branchId || undefined;
    const context: UserIdentityContext = {
      userId: authReq.user.userId, username: authReq.user.username,
      role: authReq.user.role, tenantId: authReq.user.tenantId, branchId
    };
    const allowed = await AuthorizationService.canAny(context, permissions, {
      tenantId: tenantId || authReq.user.tenantId || undefined, branchId
    });
    if (!allowed) { res.status(403).json({ error: "PERMISSION_DENIED", requiredPermissions: permissions }); return; }
    next();
  };
}

export function requirePermission(permission: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) {
      res.status(401).json({
        error: "UNAUTHORIZED",
        message: "يتطلب هذا الإجراء تسجيل الدخول أولاً."
      });
      return;
    }

    const userRoleStr = String(authReq.user.role);
    const isPlatformOwner = userRoleStr === 'PLATFORM_OWNER' || userRoleStr === 'SUPER_ADMIN';
    const headerTenant = typeof req.headers["x-tenant-id"] === "string" ? req.headers["x-tenant-id"].trim() : undefined;
    const tenantId = authReq.user.tenantId || (isPlatformOwner ? headerTenant : undefined);

    if (!tenantId && !isPlatformOwner) {
      res.status(401).json({
        error: "TENANT_REQUIRED",
        message: "يتطلب هذا الإجراء تحديد مؤسسة صالحة وموثوقة."
      });
      return;
    }

    if (tenantId === "default-tenant" && process.env.NODE_ENV === "production") {
      res.status(401).json({
        error: "INVALID_TENANT",
        message: "default-tenant غير مسموح به في بيئة التشغيل الفعلية."
      });
      return;
    }

    const branchId =
      (req.headers["x-branch-id"] as string) ||
      (typeof req.query?.branchId === "string" ? req.query.branchId : undefined) ||
      (typeof req.query?.originBranchId === "string" ? req.query.originBranchId : undefined) ||
      (req.body && req.body.branchId) ||
      authReq.user.branchId || undefined;

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId: authReq.user.tenantId,
      branchId: branchId || undefined
    };

    const hasAccess = await AuthorizationService.can(userContext, permission, {
      tenantId: tenantId || authReq.user.tenantId || undefined,
      branchId
    });

    if (!hasAccess) {
      res.status(403).json({
        error: "PERMISSION_DENIED",
        message: `ليس لديك الصلاحية الكافية لتنفيذ هذا الإجراء (${permission}).`,
        requiredPermission: permission
      });
      return;
    }

    next();
  };
}

/**
 * Checks a permission against a branch explicitly carried by this operation's
 * validated request body, ignoring client branch headers and query overrides.
 */
export function requireBodyBranchPermission(permission: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId?.trim();
    const branchId = typeof req.body?.branchId === "string" ? req.body.branchId.trim() : "";

    if (!authReq.user || !tenantId || !authReq.user.userId || !branchId) {
      res.status(403).json({ error: "BRANCH_PERMISSION_CONTEXT_INVALID" });
      return;
    }

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId,
      branchId
    };
    const allowed = await AuthorizationService.can(userContext, permission, {
      tenantId,
      branchId
    });

    if (!allowed) {
      res.status(403).json({
        error: "PERMISSION_DENIED",
        requiredPermission: permission,
        branchId
      });
      return;
    }

    next();
  };
}

/**
 * Selects invoice create/approve permission from the validated invoice type.
 * Unknown types, missing tenant, or missing authenticated branch fail closed.
 */
export function requireInvoiceTypePermission(action: InvoicePermissionAction) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId?.trim();

    if (!authReq.user || !tenantId || !authReq.user.userId) {
      res.status(403).json({ error: "INVOICE_PERMISSION_CONTEXT_INVALID" });
      return;
    }

    const branchId = authReq.user.branchId?.trim() ||
      await AuthorizationService.resolveDefaultBranchId(tenantId, authReq.user.userId);
    if (!branchId) {
      res.status(403).json({ error: "INVOICE_PERMISSION_CONTEXT_INVALID" });
      return;
    }
    authReq.user.branchId = branchId;

    const decision = await authorizeInvoiceTypePermission(
      authReq.user,
      req.body?.type,
      action,
      branchId
    );
    if (!decision.allowed) {
      res.status(403).json({
        error: "PERMISSION_DENIED",
        requiredPermission: decision.permission,
        branchId
      });
      return;
    }

    next();
  };
}

/**
 * Enforces a permission against the branch bound to the authenticated session.
 * Client-provided branch headers/body fields cannot switch the authorization scope.
 */
export function requireAuthenticatedBranchPermission(permission: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId?.trim();

    if (!authReq.user || !tenantId || !authReq.user.userId) {
      res.status(403).json({ error: "AUTHENTICATED_BRANCH_REQUIRED" });
      return;
    }

    const branchId = authReq.user.branchId?.trim() ||
      await AuthorizationService.resolveDefaultBranchId(tenantId, authReq.user.userId);
    if (!branchId) {
      res.status(403).json({ error: "AUTHENTICATED_BRANCH_REQUIRED" });
      return;
    }
    authReq.user.branchId = branchId;

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId,
      branchId
    };
    const allowed = await AuthorizationService.can(userContext, permission, {
      tenantId,
      branchId
    });

    if (!allowed) {
      res.status(403).json({
        error: "PERMISSION_DENIED",
        requiredPermission: permission,
        branchId
      });
      return;
    }

    next();
  };
}

/**
 * Maps the operational lock domain to its corresponding permission and verifies
 * membership in the exact target branch before acquiring the lock.
 */
export function requireLockTypePermission() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId?.trim();
    const branchId = typeof req.body?.branchId === "string" ? req.body.branchId.trim() : "";
    const permission = resolveLockPermission(req.body?.lockType);

    if (!authReq.user || !tenantId || !authReq.user.userId || !branchId || !permission) {
      res.status(403).json({ error: "LOCK_PERMISSION_CONTEXT_INVALID" });
      return;
    }

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId,
      branchId
    };

    const allowed = await AuthorizationService.can(userContext, permission, {
      tenantId,
      branchId
    });

    if (!allowed) {
      res.status(403).json({
        error: "PERMISSION_DENIED",
        requiredPermission: permission,
        branchId
      });
      return;
    }

    next();
  };
}

/**
 * Enforces a tenant-wide permission without inheriting the user's active branch.
 * The tenant is always taken from the authenticated session, never request headers.
 */
export function requireTenantPermission(permission: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId?.trim();

    if (!authReq.user || !tenantId || !authReq.user.userId) {
      res.status(401).json({ error: "TENANT_REQUIRED" });
      return;
    }

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId,
      branchId: null
    };

    const allowed = await AuthorizationService.can(userContext, permission, {
      tenantId,
      branchId: null
    });

    if (!allowed) {
      res.status(403).json({
        error: "PERMISSION_DENIED",
        message: `ليس لديك الصلاحية المطلوبة لتنفيذ هذا الإجراء (${permission}).`,
        requiredPermission: permission
      });
      return;
    }

    next();
  };
}

export function requireAnyPermission(permissions: string[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) {
      res.status(401).json({
        error: "UNAUTHORIZED",
        message: "يتطلب هذا الإجراء تسجيل الدخول أولاً."
      });
      return;
    }

    const userRoleStr = String(authReq.user.role);
    const isPlatformOwner = userRoleStr === 'PLATFORM_OWNER' || userRoleStr === 'SUPER_ADMIN';
    const headerTenant = typeof req.headers["x-tenant-id"] === "string" ? req.headers["x-tenant-id"].trim() : undefined;
    const tenantId = authReq.user.tenantId || (isPlatformOwner ? headerTenant : undefined);

    if (!tenantId && !isPlatformOwner) {
      res.status(401).json({
        error: "TENANT_REQUIRED",
        message: "يتطلب هذا الإجراء تحديد مؤسسة صالحة وموثوقة."
      });
      return;
    }

    if (tenantId === "default-tenant" && process.env.NODE_ENV === "production") {
      res.status(401).json({
        error: "INVALID_TENANT",
        message: "default-tenant غير مسموح به في بيئة التشغيل الفعلية."
      });
      return;
    }

    const branchId = (req.headers["x-branch-id"] as string) || (req.body && req.body.branchId) || undefined;

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId: authReq.user.tenantId,
      branchId: branchId || undefined
    };

    const hasAccess = await AuthorizationService.canAny(userContext, permissions, {
      tenantId,
      branchId
    });

    if (!hasAccess) {
      res.status(403).json({
        error: "PERMISSION_DENIED",
        message: "ليس لديك أي من الصلاحيات المطلوبة لتنفيذ هذا الإجراء.",
        requiredPermissions: permissions
      });
      return;
    }

    next();
  };
}

export function requireBranchAccess(branchIdExtractor?: (req: Request) => string | undefined) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) {
      res.status(401).json({
        error: "UNAUTHORIZED",
        message: "يتطلب هذا الإجراء تسجيل الدخول أولاً."
      });
      return;
    }

    const targetBranchId = branchIdExtractor 
      ? branchIdExtractor(req) 
      : (req.headers["x-branch-id"] as string) || (req.params && req.params.branchId) || (req.body && req.body.branchId);

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId: authReq.user.tenantId
    };

    const allowed = AuthorizationService.canAccessBranch(userContext, targetBranchId);
    if (!allowed) {
      res.status(403).json({
        error: "BRANCH_ACCESS_DENIED",
        message: `تم رفض الوصول: المستخدم غير مصرح له بالعمل على الفرع (${targetBranchId}).`,
        targetBranchId
      });
      return;
    }

    next();
  };
}

export function requireRole(roleName: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) {
      res.status(401).json({
        error: "UNAUTHORIZED",
        message: "يتطلب هذا الإجراء تسجيل الدخول أولاً."
      });
      return;
    }

    const userContext: UserIdentityContext = {
      userId: authReq.user.userId,
      username: authReq.user.username,
      role: authReq.user.role,
      tenantId: authReq.user.tenantId
    };

    if (!AuthorizationService.hasRole(userContext, roleName)) {
      res.status(403).json({
        error: "ROLE_DENIED",
        message: `يتطلب هذا الإجراء دور (${roleName}).`,
        requiredRole: roleName
      });
      return;
    }

    next();
  };
}
