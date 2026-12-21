// server/middleware/auth.middleware.ts
import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { Role } from "@prisma/client";
import { prisma } from "../database/prisma.js";
import { getJwtSecret, isProductionRuntime } from "../security/jwtSecrets.js";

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
export async function authenticateToken(req: Request, res: Response, next: NextFunction): Promise<void | Response> {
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
    return next();
  }

  let decoded: any;
  try {
    // SEC-08 FIX: Enforcing HS256 algorithm to prevent Algorithm Confusion attacks.
    decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as any;
  } catch {
    return res.status(403).json({
      error: "INVALID_TOKEN",
      message: "Provided access token is expired, revoked, or malformed."
    });
  }

  if (
    !decoded ||
    typeof decoded.userId !== "string" ||
    !decoded.userId.trim() ||
    typeof decoded.tenantId !== "string" ||
    !decoded.tenantId.trim()
  ) {
    return res.status(401).json({
      error: "INVALID_TOKEN",
      message: "Token payload structure or tenant context is invalid."
    });
  }

  try {
    const now = new Date();
    const session = await prisma.session.findUnique({
      where: { token },
      select: { userId: true, expiresAt: true }
    });

    if (!session || session.userId !== decoded.userId || !(session.expiresAt instanceof Date) || session.expiresAt <= now) {
      return res.status(401).json({
        error: "SESSION_REVOKED",
        message: "The access-token session is missing, revoked, expired, or does not match its user."
      });
    }

    const [user, membership] = await Promise.all([
      prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, isActive: true }
      }),
      prisma.tenantUser.findUnique({
        where: {
          tenantId_userId: {
            tenantId: decoded.tenantId,
            userId: decoded.userId
          }
        },
        select: {
          userId: true,
          tenantId: true,
          isActive: true,
          tenant: { select: { isActive: true } }
        }
      })
    ]);

    if (!user || user.isActive !== true) {
      return res.status(401).json({
        error: "ACCOUNT_DISABLED",
        message: "The authenticated user is missing or inactive."
      });
    }

    if (
      !membership ||
      membership.userId !== decoded.userId ||
      membership.tenantId !== decoded.tenantId ||
      membership.isActive !== true ||
      membership.tenant?.isActive !== true
    ) {
      return res.status(403).json({
        error: "TENANT_MEMBERSHIP_REQUIRED",
        message: "The authenticated user has no active membership in the token tenant."
      });
    }

    (req as AuthenticatedRequest).user = {
      userId: decoded.userId,
      username: decoded.username || "user",
      role: decoded.role as Role,
      tenantId: decoded.tenantId,
      branchId: decoded.branchId || null
    };

    return next();
  } catch (err) {
    console.error("[Auth Middleware] Database session verification failed:", err);
    return res.status(503).json({
      error: "AUTHENTICATION_UNAVAILABLE",
      message: "Authentication state could not be verified."
    });
  }
}

/**
 * Validates if the authenticated user possesses the correct Role from the RBAC hierarchy
 */
export function requireRoles(allowedRoles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authenticatedReq = req as AuthenticatedRequest;
    
    if (!authenticatedReq.user) {
      return res.status(401).json({
        error: "UNAUTHORIZED",
        message: "Authentication is required to perform this action."
      });
    }

    const userRoleStr = (authenticatedReq.user.role || "").toString().toUpperCase();
    const allowedRolesUpper = allowedRoles.map(r => (r || "").toString().toUpperCase());

    // 🚨 SEC-09 FIX: Strict Role Check. No implicit super-admin bypass.
    // If an admin needs access, Role.ADMIN must be explicitly passed in the allowedRoles array.
    const isAllowed = allowedRolesUpper.includes(userRoleStr);

    if (!isAllowed) {
      console.warn(`[RBAC] Access denied for role '${userRoleStr}'. Required one of: [${allowedRolesUpper.join(', ')}]`);
      return res.status(403).json({
        error: "ACCESS_DENIED",
        message: `Your role (${authenticatedReq.user.role}) is unauthorized to access this resource.`
      });
    }

    next();
    return;
  };
}
