// server/middleware/auth.middleware.ts
import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { Role } from "@prisma/client";
import { getJwtSecret, isProductionRuntime } from "../security/jwtSecrets.js";
import { prisma } from "../database/prisma.js";

export interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    username: string;
    role: Role;
    tenantId?: string | null;
    branchId?: string | null;
  };
  tenantContext?: {
    tenantId: string;
  };
}

const isDevLocalTokenAllowed = () => {
  return !isProductionRuntime() &&
    process.env.NODE_ENV === 'development' &&
    process.env.DEV_ALLOW_LOCAL_TOKEN === 'true';
};

/**
 * Validates the JWT Bearer Token in authorization headers
 */
export function authenticateToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Access token is missing in request headers."
    });
  }

  // Development Backdoor (Safe because it strictly requires NODE_ENV === 'development')
  if (isDevLocalTokenAllowed() && (token === "local-admin-token" || token.startsWith("local-"))) {
    (req as AuthenticatedRequest).user = {
      userId: "local-admin",
      username: "Administrator",
      role: Role.ADMIN,
      tenantId: "local-tenant-01"
    };
    next();
    return;
  }

  try {
    // SEC-08 FIX: Enforcing HS256 algorithm to prevent Algorithm Confusion attacks
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as any;
    
    if (!decoded || !decoded.userId) {
      return res.status(401).json({
        error: "INVALID_TOKEN",
        message: "Token payload structure is invalid."
      });
    }

    // SEC-07 FIX: Enforce tenantId exists for multi-tenant context
    if (!decoded.tenantId) {
       return res.status(403).json({
        error: "MISSING_TENANT",
        message: "Token does not contain a valid tenant context."
      });
    }

    (req as AuthenticatedRequest).user = {
      userId: decoded.userId,
      username: decoded.username || "user",
      role: decoded.role as Role,
      tenantId: decoded.tenantId,
      branchId: decoded.branchId || null
    };
    
    next();
    return;
  } catch (err) {
    return res.status(403).json({
      error: "INVALID_TOKEN",
      message: "Provided access token is expired, revoked, or malformed."
    });
  }
}

/**
 * Validates if the authenticated user possesses the correct Role from the RBAC hierarchy
 */
export function requireRoles(allowedRoles: Role[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authenticatedReq = req as AuthenticatedRequest;

    if (!authenticatedReq.user) {
      res.status(401).json({
        error: "UNAUTHORIZED",
        message: "Authentication is required to perform this action."
      });
      return;
    }

    const allowedRolesUpper = allowedRoles.map(r => String(r || "").toUpperCase());

    // Preserve the explicitly gated development-only local token.
    if (isDevLocalTokenAllowed() && authenticatedReq.user.userId === "local-admin") {
      if (allowedRolesUpper.includes(String(authenticatedReq.user.role).toUpperCase())) {
        next();
        return;
      }
    }

    try {
      // Never authorize a sensitive role from a possibly stale JWT claim.
      const currentUser = await prisma.user.findFirst({
        where: { id: authenticatedReq.user.userId, isActive: true },
        select: { role: true },
      });
      const currentRole = String(currentUser?.role || "").toUpperCase();
      if (!currentUser) {
        res.status(403).json({
          error: "ACCESS_DENIED",
          message: "The current database identity is not active or does not exist."
        });
        return;
      }

      // A route protected by PLATFORM_OWNER alone is a platform control-plane
      // route. Verify this identity from PostgreSQL, never from JWT.
      // Mixed role lists remain tenant-operational and require TenantUser.
      if (allowedRolesUpper.length === 1 && allowedRolesUpper[0] === "PLATFORM_OWNER") {
        if (currentRole !== "PLATFORM_OWNER") {
          res.status(403).json({ error: "ACCESS_DENIED", message: "A verified platform owner identity is required." });
          return;
        }
        authenticatedReq.user.role = Role.PLATFORM_OWNER;
        next();
        return;
      }

      // All other requireRoles guards protect tenant-operational routes.
      // Platform ownership alone cannot bypass TenantUser membership.
      const tenantId = authenticatedReq.user.tenantId;
      if (!tenantId) {
        res.status(403).json({ error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
        return;
      }
      const membership = await prisma.tenantUser.findFirst({
        where: { tenantId, userId: authenticatedReq.user.userId, user: { isActive: true } },
        select: { role: true },
      });
      if (!membership) {
        res.status(403).json({ error: "TENANT_MEMBERSHIP_REQUIRED" });
        return;
      }
      let effectiveRole = String(membership.role || "").toUpperCase();
      if (effectiveRole === "STAFF") {
        const membershipCount = await prisma.tenantUser.count({
          where: { userId: authenticatedReq.user.userId, user: { isActive: true } },
        });
        if (membershipCount === 1 && currentRole !== "PLATFORM_OWNER" && currentRole !== "SUPER_ADMIN") {
          effectiveRole = currentRole;
        }
      }

      // ADMIN and TENANT_ADMIN are distinct tenant roles. Do not alias
      // ADMIN into the tenant-wide administrator boundary.
      if (!allowedRolesUpper.includes(effectiveRole)) {
        res.status(403).json({
          error: "ACCESS_DENIED",
          message: "The current tenant role is not authorized for this resource."
        });
        return;
      }

      authenticatedReq.user.role = effectiveRole as Role;
      next();
    } catch (error) {
      console.error("[Auth] Role verification failed closed:", error);
      res.status(503).json({
        error: "ROLE_VERIFICATION_UNAVAILABLE",
        message: "Unable to verify the current account role."
      });
    }
  };
}
