// server/middleware/tenant.middleware.ts
import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../database/prisma.js";
import { runWithTenantContext, TenantContext } from "../context/tenantContext.js";
import { AuthenticatedRequest } from "./auth.middleware.js";
import { getJwtSecret, isProductionRuntime } from "../security/jwtSecrets.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";

export interface TenantScopedRequest extends AuthenticatedRequest {
  tenantContext?: TenantContext;
  tenantId?: string;
}

const isDevLocalTokenAllowed = () => {
  return !isProductionRuntime() &&
    process.env.NODE_ENV === 'development' &&
    process.env.DEV_ALLOW_LOCAL_TOKEN === 'true';
};

/**
 * Extracts and sets tenant context for request lifecycle.
 * Enforces tenant validation and active subscription checks where appropriate.
 */
export async function tenantContextMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const scopedReq = req as TenantScopedRequest;
  let tokenTenantId = scopedReq.user?.tenantId || null;
  let extractedUserId = scopedReq.user?.userId || null;
  let extractedUsername = scopedReq.user?.username || null;
  let tokenRole: string | null = scopedReq.user?.role ? String(scopedReq.user.role) : null;
  let tokenBranchId = scopedReq.user?.branchId || null;

  if (!extractedUserId) {
    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];
    if (token && isDevLocalTokenAllowed() && (token === "local-admin-token" || token.startsWith("local-"))) {
      tokenTenantId = "local-tenant-01";
      extractedUserId = "local-admin";
      extractedUsername = "Administrator";
      tokenRole = "ADMIN";
    } else if (token) {
      try {
        const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as any;
        tokenTenantId = decoded?.tenantId || null;
        extractedUserId = decoded?.userId || null;
        extractedUsername = decoded?.username || null;
        tokenRole = decoded?.role || null;
        tokenBranchId = decoded?.branchId || null;
      } catch {
        // Authentication middleware owns token errors; this middleware still fails closed below.
      }
    }
  }

  if (!extractedUserId || !tokenTenantId) {
    res.status(403).json({ error: "TRUSTED_IDENTITY_REQUIRED" });
    return;
  }

  const requestedTenantValues = [
    req.headers["x-tenant-id"],
    req.headers["tenant-id"],
    req.query?.tenantId,
    req.body?.tenantId,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim());
  const distinctTenantValues = [...new Set(requestedTenantValues)];
  if (distinctTenantValues.length > 1) {
    res.status(403).json({ error: "TENANT_CONTEXT_CONFLICT" });
    return;
  }
  const requestedTenantId = distinctTenantValues[0] || null;

  const originalPath = String(req.originalUrl || req.path || "").split("?")[0] || "";
  const isTenantManagementRoute = /^\/api\/(?:organization|rbac)(?:\/|$)/.test(originalPath) ||
    /^\/api\/auth\/register(?:\/|$)/.test(originalPath);
  const isSyncReplicationRoute = /^\/api\/(?:v1\/)?sync(?:\/|$)/.test(originalPath) ||
    /^\/api\/replication(?:\/|$)/.test(originalPath);
  const requestedBranchValues: string[] = [];
  const addBranchCandidate = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      requestedBranchValues.push(value.trim());
    }
  };
  if (!isTenantManagementRoute) {
    addBranchCandidate(req.headers["x-branch-id"]);
    addBranchCandidate(req.headers["branch-id"]);
    addBranchCandidate(req.query?.branchId);
    addBranchCandidate(req.params?.branchId);
    addBranchCandidate(req.body?.branchId);
  }
  const distinctBranchValues = [...new Set(requestedBranchValues)];
  if (distinctBranchValues.length > 1) {
    res.status(403).json({ error: "BRANCH_CONTEXT_CONFLICT" });
    return;
  }
  let extractedBranchId = distinctBranchValues[0] || (isTenantManagementRoute ? null : tokenBranchId) || null;

  if (!prisma.isConnected || !prisma.isConnected()) {
    res.status(503).json({ error: "TENANT_UNAVAILABLE" });
    return;
  }

  const isLocalDevUser = isDevLocalTokenAllowed() && extractedUserId === "local-admin";
  const isPlatformControlRoute = req.path === "/platform" || req.path.startsWith("/platform/");
  let currentRole = String(tokenRole || "").toUpperCase();
  let isPlatformOwner = false;
  let tenantMembership: { role: string } | null = null;
  let finalTenantId = tokenTenantId;

  try {
    if (!isLocalDevUser) {
      const currentUser = await prisma.user.findFirst({
        where: { id: extractedUserId, isActive: true },
        select: { role: true },
      });
      if (!currentUser) {
        res.status(401).json({ error: "ACCOUNT_INACTIVE_OR_NOT_FOUND" });
        return;
      }
      currentRole = String(currentUser.role).toUpperCase();
      isPlatformOwner = currentUser.role === "PLATFORM_OWNER";

      if (requestedTenantId && requestedTenantId !== tokenTenantId && !isPlatformOwner) {
        res.status(403).json({ error: "TENANT_CONTEXT_MISMATCH" });
        return;
      }
      if (isPlatformOwner && requestedTenantId) finalTenantId = requestedTenantId;

      tenantMembership = await prisma.tenantUser.findFirst({
        where: { tenantId: finalTenantId, userId: extractedUserId, user: { isActive: true } },
        select: { role: true },
      });
      if (!tenantMembership && !(isPlatformOwner && isPlatformControlRoute)) {
        res.status(403).json({ error: "TENANT_MEMBERSHIP_REQUIRED" });
        return;
      }

      if (isPlatformOwner && isPlatformControlRoute) {
        tokenRole = "PLATFORM_OWNER";
      } else if (tenantMembership) {
        let effectiveTenantRole = String(tenantMembership.role || "").toUpperCase();
        if (effectiveTenantRole === "STAFF") {
          const membershipCount = await prisma.tenantUser.count({
            where: { userId: extractedUserId, user: { isActive: true } },
          });
          if (membershipCount === 1) effectiveTenantRole = currentRole;
        }
        tokenRole = effectiveTenantRole;
      }

      if (extractedBranchId) {
        const branch = await prisma.branch.findFirst({
          where: { id: extractedBranchId, tenantId: finalTenantId, isActive: true },
          select: { id: true },
        });
        if (!branch) {
          res.status(403).json({ error: "BRANCH_NOT_IN_TENANT" });
          return;
        }

        if (!isPlatformControlRoute && !isTenantManagementRoute) {
          const branchMembership = await prisma.branchUser.findFirst({
            where: { tenantId: finalTenantId, userId: extractedUserId, branchId: extractedBranchId },
            select: { id: true },
          });
          if (!branchMembership) {
            if (isSyncReplicationRoute) {
              const syncScopeDecision = await AuthorizationService.evaluate(
                { userId: extractedUserId, tenantId: finalTenantId, role: tenantMembership?.role, isActive: true },
                "sync.all_branches",
                { tenantId: finalTenantId, bypassCache: true },
              );
              if (!syncScopeDecision.allowed) {
                if (syncScopeDecision.reason === "RBAC_PERMISSION_DATA_UNAVAILABLE" || syncScopeDecision.reason === "PLATFORM_IDENTITY_UNAVAILABLE") {
                  res.status(503).json({ error: "RBAC_DATA_UNAVAILABLE", reasonCode: syncScopeDecision.reason });
                  return;
                }
                res.status(403).json({ error: "BRANCH_MEMBERSHIP_REQUIRED" });
                return;
              }
            } else {
              res.status(403).json({ error: "BRANCH_MEMBERSHIP_REQUIRED" });
              return;
            }
          }
        }
      }
    } else if (requestedTenantId && requestedTenantId !== tokenTenantId) {
      res.status(403).json({ error: "TENANT_CONTEXT_MISMATCH" });
      return;
    }
  } catch (error) {
    console.error("[TenantContext] Identity or scope verification failed closed:", error);
    res.status(503).json({ error: "TENANT_AUTHORIZATION_UNAVAILABLE" });
    return;
  }

  let tenantRecord: any;
  try {
    tenantRecord = await prisma.tenant.findUnique({
      where: { id: finalTenantId },
      include: {
        subscriptions: {
          where: { isActive: true },
          include: { plan: true },
          orderBy: { endDate: "desc" },
        },
      },
    });
  } catch {
    res.status(503).json({ error: "TENANT_UNAVAILABLE" });
    return;
  }

  if (!tenantRecord) {
    res.status(503).json({ error: "TENANT_UNAVAILABLE" });
    return;
  }

  let isActive = tenantRecord.isActive;
  let subscriptionPlan = "ENTERPRISE";
  if (tenantRecord.subscriptions && tenantRecord.subscriptions.length > 0) {
    const activeSub = tenantRecord.subscriptions[0];
    subscriptionPlan = activeSub.plan?.code || "ENTERPRISE";
    if (activeSub.endDate && new Date(activeSub.endDate).getTime() < Date.now()) {
      const graceExpiry = new Date(activeSub.endDate).getTime() + (3 * 24 * 60 * 60 * 1000);
      if (Date.now() > graceExpiry) isActive = false;
    }
  }

  if (scopedReq.user) {
    scopedReq.user.tenantId = finalTenantId;
    scopedReq.user.branchId = extractedBranchId;
    if (!isLocalDevUser) scopedReq.user.role = String(tokenRole || currentRole) as any;
  }

  const context: TenantContext = {
    tenantId: finalTenantId,
    tenantName: tenantRecord.name,
    branchId: extractedBranchId,
    userId: extractedUserId,
    username: extractedUsername,
    role: String(tokenRole || currentRole) as any,
    subscriptionPlan,
    isActive,
  };

  scopedReq.tenantContext = context;
  scopedReq.tenantId = finalTenantId;

  runWithTenantContext(context, () => next());
}

/**
 * Guard middleware requiring an active, valid tenant subscription for sensitive routes.
 */
export function requireActiveTenant(req: Request, res: Response, next: NextFunction): void {
  const scopedReq = req as TenantScopedRequest;
  const context = scopedReq.tenantContext;

  if (!context || !context.tenantId) {
    res.status(401).json({
      error: "TENANT_REQUIRED",
      message: "A valid tenant context is required for this operation."
    });
    return;
  }

  if (context.isActive === false) {
    res.status(403).json({
      error: "TENANT_INACTIVE",
      message: "The tenant account is currently inactive or subscription has expired."
    });
    return;
  }

  next();
}
