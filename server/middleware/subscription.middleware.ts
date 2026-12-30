// server/middleware/subscription.middleware.ts
import { Response, NextFunction } from "express";
import { AuthenticatedRequest } from "./auth.middleware.js";
import { SaasService } from "../modules/saas/saas.service.js";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../security/jwtSecrets.js";

/**
 * Route-level interceptor that filters all mutations (POST, PUT, PATCH, DELETE).
 * If a tenant has made >= 200 operations under trial/enforced limit,
 * abort mutations with a status code 402 Payment Required.
 */
export async function subscriptionGuard(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  // Only intercept mutating methods
  const isMutation = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  if (!isMutation) {
    return next();
  }

  // Exempt only the exact public/authentication and subscription-management endpoints.
  // Decode once and match the complete pathname; query strings are not part of req.path.
  let normalizedPath = "";
  try {
    normalizedPath = decodeURIComponent(req.path || "/");
  } catch {
    normalizedPath = "";
  }
  normalizedPath = normalizedPath.replace(/\/+$/, "") || "/";
  const exemptPathPatterns = [
    /^\/(?:api\/)?auth\/(?:login|refresh|logout)$/,
    /^\/(?:api\/)?v1\/auth\/(?:login|refresh|logout)$/,
    /^\/(?:api\/)?saas\/(?:register-tenant|seed-plans|activate-subscription|subscription-status(?:\/[^/]+)?)$/,
    /^\/(?:api\/)?platform\/tenants\/[^/]+\/plan$/,
    // These POST endpoints only render/export reports or clear report caches;
    // they do not post financial/operational transactions and remain available at TRIAL cap.
    /^\/(?:api\/)?reports\/(?:export|cache\/clear)$/,
  ];
  if (exemptPathPatterns.some((pattern) => pattern.test(normalizedPath))) {
    return next();
  }

  let tenantId = req.user?.tenantId;
  if (!tenantId) {
    // Decode authorization header as fallback
    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];
    if (token) {
      try {
        const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as any;
        tenantId = decoded?.tenantId || null;
      } catch (e) {
        // Safe to ignore, auth middleware will catch
      }
    }
  }

  if (!tenantId) {
    return res.status(503).json({ error: "SUBSCRIPTION_UNAVAILABLE" });
  }

  try {
    const limitCheck = await SaasService.checkSubscriptionLimit(tenantId, req.user?.userId);
    if (!limitCheck.allowed) {
      return res.status(402).json({
        error: "PAYMENT_REQUIRED",
        message: limitCheck.reason || "انتهت فترة التجربة المجانية: تم بلوغ حد 200 معاملة. يرجى ترقية الاشتراك للمتابعة.",
        current: limitCheck.current,
        limit: limitCheck.limit,
        isBlocked: true,
        blockReason: limitCheck.blockReason || null
      });
    }
  } catch (err: any) {
    console.error(`[Subscription Guard] Verification failure for tenant ${tenantId}:`, err);
    return res.status(503).json({ error: "SUBSCRIPTION_UNAVAILABLE" });
  }

  return next();
}

