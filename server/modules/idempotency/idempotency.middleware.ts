// server/modules/idempotency/idempotency.middleware.ts
import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { IdempotencyService } from "./idempotency.service.js";
import { getTenantContext } from "../../context/tenantContext.js";
import { getJwtSecret } from "../../security/jwtSecrets.js";

export interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    username: string;
    role: any;
    tenantId?: string;
  };
  tenantId?: string;
}

/**
 * Enterprise Idempotency Middleware.
 * Enforces transaction uniqueness based on 'Idempotency-Key' and SHA-256 integrity signature of the request payload.
 */
export function shouldApplyIdempotency(req: Pick<Request, "method" | "path" | "originalUrl">): boolean {
  const method = req.method.toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return false;

  const rawPath = (req.path || req.originalUrl || "/").split("?")[0] || "/";
  let requestPath = rawPath;

  // Remove trailing slashes without regular expressions.
  while (requestPath.length > 1 && requestPath.endsWith("/")) {
    requestPath = requestPath.slice(0, -1);
  }

  // Sync pull is a read operation despite using POST for its transport contract.
  const normalizedPath = requestPath.toLowerCase();
  return normalizedPath !== "/api/sync/pull" &&
    normalizedPath !== "/api/v1/sync/pull";
}

export async function idempotencyMiddleware(req: Request, res: Response, next: NextFunction) {
  const keyHeader = req.headers["idempotency-key"];
  
  if (!keyHeader) {
    // No idempotency key supplied; bypass validation
    return next();
  }

  const rawKey = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
  const key = rawKey || "";

  // Enforce basic spacing/length rules
  if (!key.trim()) {
    return res.status(400).json({
      error: "BAD_REQUEST",
      message: "Idempotency-Key header is supplied but cannot be empty."
    });
  }

  const authReq = req as AuthenticatedRequest;
  let userId = authReq.user?.userId || null;
  let tenantId = getTenantContext()?.tenantId || authReq.tenantId || authReq.user?.tenantId || null;

  // Resilient JWT decode fallback if loaded globally before main authenticateToken
  if ((!userId || !tenantId) && req.headers["authorization"]) {
    try {
      const authHeader = req.headers["authorization"];
      const token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : null;
      if (token) {
        const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as any;
        if (!userId) userId = decoded?.userId || null;
        if (!tenantId) tenantId = decoded?.tenantId || null;
      }
    } catch {
      // safe fallback
    }
  }

  if (!tenantId) {
    const headerTenant = req.headers["x-tenant-id"] || req.headers["tenant-id"];
    if (typeof headerTenant === "string" && headerTenant.trim()) {
      tenantId = headerTenant.trim();
    }
  }

  if (!tenantId && req.body && typeof req.body === "object") {
    if (typeof req.body.tenantId === "string" && req.body.tenantId.trim()) {
      tenantId = req.body.tenantId.trim();
    }
  }

  const endpoint = req.originalUrl || req.path;
  const method = req.method;

  if (!tenantId) {
    // 🚨 FIX: If no tenant context is found, we cannot safely enforce idempotency 
    // without risking collisions or breaking public/pre-auth routes. Proceed without idempotency.
    return next();
  }

  try {
    const result = await IdempotencyService.handlePreRequest(
      key,
      endpoint,
      method,
      req.body,
      userId,
      tenantId
    );

    if (result.status === "REPLAY") {
      // Replay original response payload
      res.setHeader("X-Cache-Lookup", "HIT - Idempotent Replay");
      return res.status(result.code).json(result.body);
    }

    // Capture response to persist upon completion
    const originalSend = res.send;
    let answered = false;

    res.send = function (chunk: any) {
      if (answered) {
        return originalSend.apply(this, arguments as any);
      }
      answered = true;

      const responseStatus = res.statusCode;
      let parsedBody = chunk;

      if (typeof chunk === "string") {
        try {
          parsedBody = JSON.parse(chunk);
        } catch {
          // Keep raw string if not JSON format
        }
      }

      const isLockedPeriodRejection =
        responseStatus === 423 &&
        typeof parsedBody === "object" &&
        parsedBody !== null &&
        (parsedBody.error === "ACCOUNTING_PERIOD_LOCKED" ||
          parsedBody.errorCode === "ACCOUNTING_PERIOD_LOCKED");

      if (isLockedPeriodRejection) {
        const sendArgs = arguments;
        IdempotencyService.releaseLock(key, tenantId)
          .catch((err) => {
            console.error(`[Idempotency] Failed to release lock on locked accounting period for: ${key}`, err);
          })
          .finally(() => {
            originalSend.apply(this, sendArgs as any);
          });
        return this;
      }

      // Finalize idempotency state before acknowledging the response. Otherwise,
      // an immediate retry/replay can race the asynchronous cache write and be
      // rejected by the process-local in-flight guard with a false 409.
      const sendArgs = arguments;
      const finalization = responseStatus < 500
        ? IdempotencyService.resolveRequest(key, responseStatus, parsedBody, tenantId)
        : IdempotencyService.releaseLock(key, tenantId);

      finalization
        .catch((err) => {
          if (responseStatus < 500) {
            console.error(`[Idempotency] Failed to resolve key cache for: ${key}`, err);
          } else {
            console.error(`[Idempotency] Failed to release lock on server error for: ${key}`, err);
          }
        })
        .finally(() => {
          originalSend.apply(this, sendArgs as any);
        });

      return this;
    };

    // Connection closed prematurely safety
    res.on("close", () => {
      if (!answered) {
        IdempotencyService.releaseLock(key, tenantId).catch(() => {});
      }
    });

    next();
  } catch (error: any) {
    if (error.message === "CONCURRENT_LOCK") {
      return res.status(409).json({
        error: "CONFLICT",
        message: "A parallel request with this Idempotency-Key is already in progress, or locked in transaction."
      });
    }

    if (error.message === "HASH_MISMATCH") {
      return res.status(409).json({
        error: "CONFLICT",
        message: "Idempotency key reuse detected with different payload"
      });
    }

    console.error(`[Idempotency] Middleware fatal error for key ${key}:`, {
      message: error?.message || String(error),
      stack: error?.stack,
    });
    const isProduction = process.env.NODE_ENV === "production";
    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
      message: isProduction
        ? "An internal error occurred. Please try again later."
        : error.message || String(error),
    });
  }
}
