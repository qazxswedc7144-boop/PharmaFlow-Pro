// server/modules/idempotency/idempotency.middleware.ts
import { Request, Response, NextFunction } from "express";
import { IdempotencyService } from "./idempotency.service.js";
import { getTenantContext } from "../../context/tenantContext.js";

export interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    username: string;
    role: any;
    tenantId?: string;
  };
  tenantId?: string;
  tenantContext?: {
    tenantId?: string | null;
    userId?: string | null;
  };
}

/**
 * Enterprise Idempotency Middleware.
 * Enforces transaction uniqueness based on 'Idempotency-Key' and SHA-256 integrity signature of the request payload.
 */
export function shouldApplyIdempotency(req: Pick<Request, "method" | "path" | "originalUrl">): boolean {
  const method = req.method.toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return false;

  // Express strips the mounted "/api" prefix from req.path inside app.use("/api", ...).
  // originalUrl preserves the public route; fall back to path for direct/unit invocation.
  const rawPath = (req.originalUrl || req.path || "/").split("?")[0] || "/";
  let requestPath = rawPath;

  // Remove trailing slashes without regular expressions.
  while (requestPath.length > 1 && requestPath.endsWith("/")) {
    requestPath = requestPath.slice(0, -1);
  }

  // Sync pull is a read operation despite using POST for its transport contract.
  const normalizedPath = requestPath.toLowerCase();
  return !new Set([
    "/api/sync/pull",
    "/api/v1/sync/pull",
    "/sync/pull",
    "/v1/sync/pull",
  ]).has(normalizedPath);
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
  const tenantContext = getTenantContext();
  const userId = authReq.user?.userId || tenantContext?.userId || authReq.tenantContext?.userId || null;
  // tenantContextMiddleware attaches its verified context to the request before next().
  // Prefer AsyncLocalStorage, but retain that same server-created context if an adapter
  // boundary does not preserve the ALS store. Never read tenant scope from headers/body.
  const tenantId = tenantContext?.tenantId || authReq.tenantContext?.tenantId || null;

  // Authentication is deliberately owned by authenticateToken, mounted before this
  // middleware. If a bearer header is present but no user was attached, let that
  // authentication layer reject it; do not attempt replay or lock lookup here.
  if (!userId && req.headers.authorization) {
    return next();
  }

  // Requests reaching this middleware without an authenticated user or verified tenant
  // context fail closed before any idempotency lookup.
  if (!userId || !tenantId) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Authenticated user and trusted tenant context are required."
    });
  }

  const endpoint = req.originalUrl || req.path;
  const method = req.method;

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
