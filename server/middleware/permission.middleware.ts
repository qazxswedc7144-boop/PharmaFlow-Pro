// server/middleware/permission.middleware.ts
import { Request, Response, NextFunction } from "express";
import { AuthenticatedRequest, requireRoles } from "./auth.middleware.js";
import { Role } from "@prisma/client";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { UserIdentityContext } from "../services/rbac/types.js";
import { PolicyEngine } from "../services/rbac/policy.engine.js";
import { prisma } from "../database/prisma.js";

interface ResolvedBranchContext {
  userContext: UserIdentityContext;
  tenantId: string;
  targetBranchId?: string;
}

/**
 * Resolve the selected branch as a resource, never as the caller's identity.
 * The caller's branch is sourced only from a signed claim corroborated by
 * BranchUser, or from an authoritative BranchUser membership in PostgreSQL.
 */
async function resolveBranchContext(
  authReq: AuthenticatedRequest,
  req: Request,
  targetBranchId?: string | null,
  allowPlatformControl = false,
): Promise<ResolvedBranchContext | null> {
  const actor = authReq.user;
  if (!actor) return null;

  let isPlatformOwner = false;
  try {
    const platformIdentity = await prisma.user.findFirst({
      where: { id: actor.userId, isActive: true },
      select: { role: true },
    });
    isPlatformOwner = platformIdentity?.role === "PLATFORM_OWNER";
  } catch {
    return null;
  }
  const headerTenant =
    typeof req.headers["x-tenant-id"] === "string"
      ? req.headers["x-tenant-id"].trim()
      : undefined;
  const tenantId = actor.tenantId || (isPlatformOwner ? headerTenant : undefined);
  if (!tenantId || (tenantId === "default-tenant" && process.env.NODE_ENV === "production")) {
    return null;
  }

  // A tenant membership is required for tenant-scoped actors. Platform owners
  // may enter a tenant explicitly, but are still constrained to that tenant
  // for this branch operation.
  const tenantMembership = await prisma.tenantUser.findFirst({
    where: { tenantId, userId: actor.userId },
    select: { role: true },
  });
  if (!tenantMembership && !(isPlatformOwner && allowPlatformControl)) return null;

  const claimedBranchId = actor.branchId || undefined;
  let trustedBranchId: string | undefined;

  if (claimedBranchId) {
    const claimedMembership = await prisma.branchUser.findFirst({
      where: { tenantId, userId: actor.userId, branchId: claimedBranchId },
      select: { branchId: true },
    });
    if (claimedMembership) {
      const activeClaimedBranch = await prisma.branch.findFirst({
        where: { id: claimedMembership.branchId, tenantId, isActive: true },
        select: { id: true },
      });
      if (activeClaimedBranch) trustedBranchId = activeClaimedBranch.id;
    }
  }

  // Do not silently choose an arbitrary branch when the session has no
  // verified branch claim. No context means tenant-wide permissions only.

  const userContext: UserIdentityContext = {
    userId: actor.userId,
    username: actor.username,
    role: actor.role,
    tenantId,
    // Never populate this field from request headers, params, or body.
    branchId: trustedBranchId,
  };

  if (!targetBranchId) {
    return {
      userContext,
      tenantId,
      ...(trustedBranchId ? { targetBranchId: trustedBranchId } : {}),
    };
  }

  // Query with the actor's tenant in the WHERE clause. A foreign-tenant
  // branch therefore fails closed before the policy engine is consulted.
  const targetBranch = await prisma.branch.findFirst({
    where: { id: targetBranchId, tenantId, isActive: true },
    select: { id: true, tenantId: true },
  });
  if (!targetBranch) return null;

  const targetMembership = await prisma.branchUser.findFirst({
    where: { tenantId, userId: actor.userId, branchId: targetBranch.id },
    select: { branchId: true },
  });

  const tenantRole = String(tenantMembership?.role || "").toUpperCase();

  // Operational branch access always requires a real BranchUser row.
  // Tenant administrators manage organization resources through tenant-scoped
  // permission checks, not through an operational branch bypass.
  if (!targetMembership) return null;

  const policyContext: UserIdentityContext = {
    ...userContext,
    role: isPlatformOwner ? "STAFF" : (tenantRole || actor.role),
    branchId: targetMembership.branchId,
  };

  if (!PolicyEngine.canAccessBranchInTenant(policyContext, targetBranch.id, targetBranch.tenantId)) {
    return null;
  }

  return {
    userContext: { ...userContext, branchId: targetBranch.id },
    tenantId,
    targetBranchId: targetBranch.id,
  };
}

function requestedBranchId(req: Request): string | undefined | null {
  const candidates = [
    req.headers["x-branch-id"],
    req.params?.branchId,
    req.body && typeof req.body.branchId === "string" ? req.body.branchId : undefined,
    typeof req.query?.branchId === "string" ? req.query.branchId : undefined,
  ]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map((value) => value.trim());

  // If the same request names two different branches, do not let middleware
  // authorize one while the route handler consumes the other.
  if (new Set(candidates).size > 1) return null;
  return candidates[0];
}

function requiresOperationalBranch(permissionKey: string): boolean {
  return /^(sales|purchases|inventory|accounting)\./.test(permissionKey);
}

function denyPermission(res: Response, permission?: string, permissions?: string[]): void {
  res.status(403).json({
    error: "PERMISSION_DENIED",
    message: "ليس لديك الصلاحية الكافية لتنفيذ هذا الإجراء.",
    ...(permission ? { requiredPermission: permission } : {}),
    ...(permissions ? { requiredPermissions: permissions } : {}),
  });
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

    try {
      const isPlatformControl = permission.startsWith("platform.") || permission === "system.admin_reset";
      const targetBranchId = isPlatformControl ? undefined : requestedBranchId(req);
      if (targetBranchId === null) {
        denyPermission(res, permission);
        return;
      }
      const resolved = await resolveBranchContext(authReq, req, targetBranchId, isPlatformControl);
      if (!resolved) {
        denyPermission(res, permission);
        return;
      }

      if (requiresOperationalBranch(permission) && !resolved.targetBranchId) {
        res.status(403).json({ error: "TRUSTED_BRANCH_CONTEXT_REQUIRED", requiredPermission: permission });
        return;
      }
      const hasAccess = await AuthorizationService.can(resolved.userContext, permission, {
        tenantId: resolved.tenantId,
        ...(resolved.targetBranchId ? { branchId: resolved.targetBranchId } : {}),
      });

      if (!hasAccess) {
        denyPermission(res, permission);
        return;
      }

      next();
    } catch (error) {
      // Database or policy resolution failures must never fall back to allow.
      console.error("[RBAC] Branch authorization failed closed:", error);
      denyPermission(res, permission);
    }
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

    try {
      const isPlatformControl = permissions.length > 0 && permissions.every((key) => key.startsWith("platform.") || key === "system.admin_reset");
      const targetBranchId = isPlatformControl ? undefined : requestedBranchId(req);
      if (targetBranchId === null) {
        denyPermission(res, undefined, permissions);
        return;
      }
      const resolved = await resolveBranchContext(authReq, req, targetBranchId, isPlatformControl);
      if (!resolved) {
        denyPermission(res, undefined, permissions);
        return;
      }

      if (permissions.some(requiresOperationalBranch) && !resolved.targetBranchId) {
        res.status(403).json({ error: "TRUSTED_BRANCH_CONTEXT_REQUIRED", requiredPermissions: permissions });
        return;
      }
      const hasAccess = await AuthorizationService.canAny(resolved.userContext, permissions, {
        tenantId: resolved.tenantId,
        ...(resolved.targetBranchId ? { branchId: resolved.targetBranchId } : {}),
      });

      if (!hasAccess) {
        denyPermission(res, undefined, permissions);
        return;
      }

      next();
    } catch (error) {
      console.error("[RBAC] Branch authorization failed closed:", error);
      denyPermission(res, undefined, permissions);
    }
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

    try {
      const requested = requestedBranchId(req);
      const extracted = branchIdExtractor ? branchIdExtractor(req) : undefined;
      if (requested === null || (extracted && requested && extracted !== requested)) {
        res.status(403).json({
          error: "BRANCH_ACCESS_DENIED",
          message: "تعارضت معرفات الفروع في الطلب.",
        });
        return;
      }
      const targetBranchId = extracted || requested || authReq.user.branchId || undefined;

      if (!targetBranchId) {
        res.status(403).json({
          error: "BRANCH_ACCESS_DENIED",
          message: "تعذر تحديد الفرع المطلوب والتحقق من صلاحية الوصول إليه.",
        });
        return;
      }

      const resolved = await resolveBranchContext(authReq, req, targetBranchId);
      if (!resolved) {
        res.status(403).json({
          error: "BRANCH_ACCESS_DENIED",
          message: "تم رفض الوصول: الفرع غير تابع للمؤسسة أو لا توجد عضوية فرع موثقة.",
          targetBranchId,
        });
        return;
      }

      next();
    } catch (error) {
      console.error("[RBAC] Branch access check failed closed:", error);
      res.status(403).json({
        error: "BRANCH_ACCESS_DENIED",
        message: "تعذر التحقق من صلاحية الوصول إلى الفرع.",
      });
    }
  };
}

export function requireRole(roleName: string) {
  return requireRoles([roleName as Role]);
}


export function requireTenantPermission(permission: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId;
    if (!authReq.user?.userId || !tenantId || tenantId === "default-tenant" || tenantId === "TEN-DEV-001") {
      res.status(403).json({ error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    try {
      const allowed = await AuthorizationService.can(
        { userId: authReq.user.userId, tenantId, role: authReq.user.role },
        permission,
        { tenantId }
      );
      if (!allowed) {
        denyPermission(res, permission);
        return;
      }
      next();
    } catch (error) {
      console.error("[RBAC] Tenant-wide authorization failed closed:", error);
      res.status(503).json({ error: "AUTHORIZATION_UNAVAILABLE", requiredPermission: permission });
    }
  };
}
