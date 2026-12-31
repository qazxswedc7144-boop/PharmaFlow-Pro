// server/middleware/tenant.middleware.ts
import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../database/prisma.js";
import { runWithTenantContext, TenantContext } from "../context/tenantContext.js";
import { AuthenticatedRequest } from "./auth.middleware.js";
import { SaasService } from "../modules/saas/saas.service.js";
import { getJwtSecret, isProductionRuntime } from "../security/jwtSecrets.js";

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
  
  // Resolve identity only from authenticateToken's trusted request user or a verified JWT.
  let verifiedUser: {
    tenantId?: string | null;
    userId?: string | null;
    username?: string | null;
    role?: string | null;
    branchId?: string | null;
  } | null = scopedReq.user || null;

  if (!verifiedUser?.tenantId) {
    const authHeader = req.headers["authorization"];
    const token = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";

    if (token && isDevLocalTokenAllowed() && (token === "local-admin-token" || token.startsWith("local-"))) {
      verifiedUser = {
        tenantId: "local-tenant-01",
        userId: "local-admin",
        username: "Administrator",
        role: "ADMIN",
        branchId: null
      };
    } else if (token) {
      try {
        verifiedUser = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as typeof verifiedUser;
      } catch {
        verifiedUser = null;
      }
    }
  }

  const verifiedTenantId = typeof verifiedUser?.tenantId === "string"
    ? verifiedUser.tenantId.trim()
    : "";
  const extractedUserId = typeof verifiedUser?.userId === "string" ? verifiedUser.userId.trim() : "";
  const extractedUsername = typeof verifiedUser?.username === "string" ? verifiedUser.username.trim() : "";
  const extractedRole = typeof verifiedUser?.role === "string" ? verifiedUser.role.trim().toUpperCase() : "";
  const trustedBranchId = typeof verifiedUser?.branchId === "string" && verifiedUser.branchId.trim()
    ? verifiedUser.branchId.trim()
    : null;

  const headerValues = (value: string | string[] | undefined): { values: string[]; malformed: boolean } => {
    const entries = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
    const values: string[] = [];
    let malformed = false;

    for (const entry of entries) {
      if (!entry.includes(",") && entry.trim() === "") {
        continue;
      }

      for (const part of entry.split(",")) {
        const normalized = part.trim();
        if (!normalized) {
          malformed = true;
          continue;
        }
        values.push(normalized);
      }
    }

    return { values, malformed };
  };

  const tenantHeaderResults = [
    headerValues(req.headers["x-tenant-id"]),
    headerValues(req.headers["tenant-id"])
  ];

  if (!verifiedTenantId) {
    res.status(503).json({ error: "TENANT_UNAVAILABLE" });
    return;
  }

  if (tenantHeaderResults.some((result) => result.malformed)) {
    res.status(403).json({ error: "TENANT_CONTEXT_MISMATCH" });
    return;
  }

  const suppliedHeaderTenantIds = tenantHeaderResults.flatMap((result) => result.values);
  if (suppliedHeaderTenantIds.some((tenantId) => tenantId !== verifiedTenantId)) {
    res.status(403).json({ error: "TENANT_CONTEXT_MISMATCH" });
    return;
  }

  const requestPath = (req.originalUrl || req.url || req.path || "").split("?")[0] || "";
  const isPlatformOwnerActivation = req.method === "POST" &&
    requestPath === "/api/saas/activate-subscription";
  const requestedBodyTenantId = typeof req.body?.tenantId === "string" ? req.body.tenantId.trim() : "";
  if (requestedBodyTenantId && requestedBodyTenantId !== verifiedTenantId) {
    if (!isPlatformOwnerActivation) {
      res.status(403).json({ error: "TENANT_CONTEXT_MISMATCH" });
      return;
    }
    if (extractedRole !== "PLATFORM_OWNER") {
      res.status(403).json({
        success: false,
        message: "هذا الإجراء مخصص لمالك المنصة السحابية الموثّق فقط."
      });
      return;
    }
    try {
      if (!(await SaasService.isPlatformOwner(extractedUserId))) {
        res.status(403).json({
          success: false,
          message: "هذا الإجراء مخصص لمالك المنصة السحابية الموثّق فقط."
        });
        return;
      }
    } catch {
      res.status(503).json({
        error: "PLATFORM_OWNER_VERIFICATION_UNAVAILABLE",
        message: "تعذر التحقق من صلاحية مالك المنصة من قاعدة البيانات."
      });
      return;
    }
  }

  const requestedHeaderBranchResults = [
    headerValues(req.headers["x-branch-id"]),
    headerValues(req.headers["branch-id"])
  ];
  const rejectBranchContext = () => {
    res.status(403).json({
      error: "BRANCH_CONTEXT_MISMATCH",
      errorCode: "BRANCH_ACCESS_DENIED",
      message: "تم رفض الطلب لأن سياق الفرع لا يطابق الفرع الموثق أو لأن الوصول إلى الفرع غير مصرح به."
    });
  };

  if (requestedHeaderBranchResults.some((result) => result.malformed)) {
    rejectBranchContext();
    return;
  }

  const requestedHeaderBranchIds = requestedHeaderBranchResults.flatMap((result) => result.values);
  const isSyncPushRequest = requestPath.endsWith("/api/v1/sync/push");

  // On these two organization user-management endpoints, body.branchId is a
  // destination assignment target, not the actor's active request context.
  // Keep branch headers authoritative and validated below; the route must
  // authorize the destination with canAssignUserToBranch and an active,
  // tenant-scoped Branch lookup before writing membership.
  const isOrganizationUserBranchTarget =
    (req.method === "POST" && /\/api\/organization\/users\/?$/.test(requestPath)) ||
    (req.method === "PUT" && /\/api\/organization\/users\/[^/]+\/manage\/?$/.test(requestPath));
  const requestedBodyBranchIds = !isOrganizationUserBranchTarget && typeof req.body?.branchId === "string"
    ? [req.body.branchId.trim()].filter(Boolean)
    : [];
  const uniqueHeaderBranchIds = [...new Set(requestedHeaderBranchIds)];
  const uniqueBodyBranchIds = [...new Set(requestedBodyBranchIds)];

  if (uniqueHeaderBranchIds.length > 1 || uniqueBodyBranchIds.length > 1) {
    rejectBranchContext();
    return;
  }

  const requestedHeaderBranchId = uniqueHeaderBranchIds[0];
  const requestedBodyBranchId = uniqueBodyBranchIds[0];
  const headerBodyConflict = Boolean(
    requestedHeaderBranchId &&
    requestedBodyBranchId &&
    requestedHeaderBranchId !== requestedBodyBranchId
  );

  // Sync push carries a per-envelope target branch. Keep the request identity
  // pinned to the JWT branch and let SyncProcessorService validate that target
  // against tenant, device, and BranchUser ownership before each mutation.
  const syncBodyBranchIsTarget = isSyncPushRequest &&
    Boolean(requestedBodyBranchId) &&
    requestedBodyBranchId !== trustedBranchId &&
    (!requestedHeaderBranchId || requestedHeaderBranchId === trustedBranchId);

  if (headerBodyConflict && !syncBodyBranchIsTarget) {
    rejectBranchContext();
    return;
  }

  let extractedBranchId = trustedBranchId;
  const requestedBranchId = requestedHeaderBranchId || requestedBodyBranchId;
  const organizationWideRoles = new Set(["OWNER", "TENANT_ADMIN", "ADMIN", "PLATFORM_OWNER"]);
  const shouldDeferSyncTarget = syncBodyBranchIsTarget;

  if (requestedHeaderBranchId && requestedHeaderBranchId !== trustedBranchId) {
    if (!organizationWideRoles.has(extractedRole)) {
      rejectBranchContext();
      return;
    }
  }

  if (
    requestedBranchId &&
    requestedBranchId !== trustedBranchId &&
    !shouldDeferSyncTarget
  ) {
    if (!organizationWideRoles.has(extractedRole)) {
      rejectBranchContext();
      return;
    }

    try {
      const targetBranch = await prisma.branch.findFirst({
        where: {
          id: requestedBranchId,
          tenantId: verifiedTenantId,
          isActive: true
        },
        select: { id: true }
      });

      if (!targetBranch) {
        rejectBranchContext();
        return;
      }
      extractedBranchId = requestedBranchId;
    } catch {
      res.status(503).json({ error: "BRANCH_CONTEXT_UNAVAILABLE" });
      return;
    }
  }

  const finalTenantId = verifiedTenantId;

  // Fail closed: the verified tenant context must be present and checked against the database.

  let tenantRecord: any;
  try {
    if (!prisma.isConnected || !prisma.isConnected()) {
      throw new Error("TENANT_DATABASE_DISCONNECTED");
    }

    tenantRecord = await prisma.tenant.findUnique({
      where: { id: finalTenantId },
      include: {
        subscriptions: {
          where: { isActive: true },
          include: { plan: true },
          orderBy: { endDate: "desc" }
        }
      }
    });
  } catch {
    res.status(503).json({ error: "TENANT_UNAVAILABLE" });
    return;
  }

  if (!tenantRecord) {
    res.status(503).json({ error: "TENANT_UNAVAILABLE" });
    return;
  }

  let tenantName = tenantRecord.name;
  let isActive = tenantRecord.isActive;
  const activeSub = tenantRecord.subscriptions?.[0];
  const subscriptionPlan = activeSub?.plan?.code || null;

  if (activeSub) {

    // Check if subscription has expired, preserving the existing 3-day grace period.
    if (activeSub.endDate && new Date(activeSub.endDate).getTime() < Date.now()) {
      const graceExpiry = new Date(activeSub.endDate).getTime() + (3 * 24 * 60 * 60 * 1000);
      if (Date.now() > graceExpiry) {
        isActive = false;
      }
    }
  }

  const safeTenantId = finalTenantId;

  const context: TenantContext = {
    tenantId: safeTenantId,
    tenantName,
    branchId: extractedBranchId || undefined,
    userId: extractedUserId,
    username: extractedUsername,
    role: extractedRole,
    subscriptionPlan,
    isActive
  };

  // Attach context to request
  scopedReq.tenantContext = context;
  scopedReq.tenantId = safeTenantId;

  // Run downstream handlers inside AsyncLocalStorage context
  runWithTenantContext(context, () => {
    next();
  });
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
